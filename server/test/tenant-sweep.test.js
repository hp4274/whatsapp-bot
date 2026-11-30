/**
 * One business never reaches another's records by id (OPS13): for each kind of record a business makes, a second
 * business asking for it, changing it or deleting it by the same id gets "not found" (or "not allowed"), and the
 * record is untouched. Each module scoped its own queries; this is the one check across all of them.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, it } from 'node:test';

import { closeApp } from '../src/app.js';
import { DEFAULTS, TRANSPORT_SANDBOX } from '../src/config.js';
import { Database } from '../src/db.js';
import { createTestApp, sessionFor } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-sweep-'));
let app;
let server;
let base;
let db;
let a;
let b;

const call = async (token, method, url, body) => {
    const res = await fetch(base + url, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json };
};

before(async () => {
    db = new Database(path.join(tmp, 'sweep.db'));
    app = createTestApp({ db, dataDir: tmp, config: { ...DEFAULTS, transport: TRANSPORT_SANDBOX, rateLimitPerSecond: 1000, rateLimitBurst: 1000 } });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    const other = app.locals.tenancy.createTenant('Other Shop', 'other-shop-sweep').id;
    a = sessionFor(app, { tenantId: 1, role: 'owner' });
    b = sessionFor(app, { tenantId: other, role: 'owner' });
});

after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await closeApp(app);
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

/** [what, how A makes it, where its id is in the answer, the item path] */
const RECORDS = [
    ['contact', ['POST', '/api/contacts', { phone: '+919811177001', name: 'Asha' }], (r) => r.contact?.id, (id) => `/api/contacts/${id}`],
    ['campaign', ['POST', '/api/campaigns', { name: 'Sweep', body: 'Hi {name}', audience: [{ name: 'A', phone: '919811177002' }] }],
        (r) => r.campaign?.id, (id) => `/api/campaigns/${id}`],
    ['template', ['POST', '/api/templates', { name: 'sweep_tpl', body: 'Hello there' }], (r) => r.template?.id, (id) => `/api/templates/${id}`],
    ['auto reply', ['POST', '/api/auto-replies', { matchType: 'EXACT', keywords: ['sweepword'], replyBody: 'Hi' }],
        (r) => r.rule?.id ?? r.autoReply?.id ?? r.id, (id) => `/api/auto-replies/${id}`],
    ['segment', ['POST', '/api/contacts/segments', { name: 'Sweep seg', filter: { tags: ['x'] } }],
        (r) => r.segment?.id ?? r.id, (id) => `/api/contacts/segments/${id}`],
];

it('another business cannot read, change or delete a record by its id', async () => {
    const checked = [];
    for (const [what, [method, url, body], idOf, itemPath] of RECORDS) {
        const made = await call(a, method, url, body);
        if (made.status >= 400) continue; // a module not on this test app's plan: nothing to cross
        const id = idOf(made.body ?? {});
        assert.ok(id != null, `${what}: no id in ${JSON.stringify(made.body).slice(0, 200)}`);
        const item = itemPath(id);
        for (const [m, payload] of [['GET'], ['PUT', { name: 'Taken' }], ['PATCH', { name: 'Taken' }], ['DELETE']]) {
            const res = await call(b, m, item, payload);
            // Refused, or a delete that found nothing of its own to delete ({ deleted: 0 }): the record is checked below.
            const refused = [400, 403, 404, 405].includes(res.status) || (m === 'DELETE' && res.body?.deleted === 0);
            assert.ok(refused, `${what}: ${m} ${item} by another business answered ${res.status} ${JSON.stringify(res.body).slice(0, 160)}`);
        }
        // Still its owner's, unchanged: by the item route, or in the owner's list where there is no item route.
        const still = await call(a, 'GET', item);
        const listed = still.status === 200 ? still : await call(a, 'GET', url);
        assert.equal(listed.status, 200, `${what}: its owner reads it`);
        assert.ok(JSON.stringify(listed.body).includes(`"id":${id}`), `${what}: its owner still has it`);
        assert.ok(!JSON.stringify(listed.body).includes('"Taken"'), `${what}: and nobody renamed it`);
        checked.push(what);
    }
    assert.ok(checked.length >= 4, `checked: ${checked.join(', ')}`);
});
