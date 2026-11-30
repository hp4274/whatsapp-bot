/** The Chrome extension's two routes: the business's remaining cap, and recording what it sent through WhatsApp Web. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { closeApp } from '../src/app.js';
import { BillingStore } from '../src/billing/store.js';
import { DEFAULTS, TRANSPORT_SANDBOX } from '../src/config.js';
import { Database } from '../src/db.js';
import { tenantSentSince } from '../src/policy/campaignOps.js';
import { createTestApp, sessionFor } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-extension-'));

describe('extension send reporting', () => {
    let app;
    let server;
    let base;
    let db;
    let sup;
    let owner;
    let agent;
    let other;
    let tenantId;
    const call = async (token, method, url, body) => {
        const res = await fetch(base + url, {
            method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    const sent = (phone) => ({ phone, name: 'Asha', message: 'Hi Asha', status: 'SENT' });

    before(async () => {
        db = new Database(path.join(tmp, 'app.db'));
        app = createTestApp({ db, dataDir: tmp, config: { ...DEFAULTS, transport: TRANSPORT_SANDBOX } });
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
        tenantId = app.locals.tenancy.createTenant('Ext Co', 'ext-co').id;
        new BillingStore(db.forTenant(tenantId)).subscribe(tenantId, 'business');
        const otherId = app.locals.tenancy.createTenant('Other Co', 'other-co').id;
        sup = sessionFor(app, { role: 'super_admin' });
        owner = sessionFor(app, { tenantId, role: 'owner' });
        agent = sessionFor(app, { tenantId, role: 'agent' });
        other = sessionFor(app, { tenantId: otherId, role: 'owner' });
        assert.equal((await call(sup, 'PUT', `/api/admin/policy/tenant:${tenantId}`, { values: { 'bulk.monthlyCap': 3 } })).status, 200);
    });
    after(async () => {
        await closeApp(app);
        server.close();
    });

    it('needs a session', async () => {
        assert.equal((await call('not-a-session', 'GET', '/api/campaign/extension/quota')).status, 401);
    });

    it('reports the cap; the loose "sent" report is gone, so nobody can write sends that never happened', async () => {
        assert.equal((await call(owner, 'GET', '/api/campaign/extension/quota')).body.left, 3);
        assert.equal((await call(other, 'GET', '/api/campaign/extension/quota')).body.left, null, 'no cap set for them');
        for (const who of [owner, agent]) {
            const res = await call(who, 'POST', '/api/campaign/extension/sent', { results: [sent('919800000001')] });
            assert.ok([403, 404].includes(res.status), `answered ${res.status}`);
        }
        assert.equal(tenantSentSince(db.db, tenantId, '2000-01-01T00:00:00Z'), 0);
    });
});
