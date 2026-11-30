/**
 * A campaign sent by the Chrome extension (campaigns/store.js startOnExtension): its rows are written QUEUED with the
 * text rendered, the extension reports each back, and the campaign closes by itself. The number's engine never
 * touches it, even with no number connected at all.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { closeApp } from '../src/app.js';
import { CampaignStore } from '../src/campaigns/store.js';
import { DEFAULTS, TRANSPORT_SANDBOX } from '../src/config.js';
import { Database } from '../src/db.js';
import { tenantSentSince } from '../src/policy/campaignOps.js';
import { createTestApp } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-camp-ext-'));

describe('campaign sent through the extension', () => {
    let app;
    let server;
    let base;
    let db;

    before(async () => {
        db = new Database(path.join(tmp, 'ext.db'));
        app = createTestApp({ db, config: { ...DEFAULTS, transport: TRANSPORT_SANDBOX } });
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
    });
    after(async () => {
        await closeApp(app);
        server?.close();
        db?.close();
    });

    const api = async (method, url, body) => {
        const res = await fetch(base + url, {
            method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
        });
        return { status: res.status, body: await res.json() };
    };
    const create = async (name, audience, extra = {}) =>
        (await api('POST', '/api/campaigns', { name, body: 'Hi {name}', audience, ...extra })).body.campaign.id;
    const people = (n, tag) => Array.from({ length: n }, (_, i) => ({ name: `${tag}${i}`, phone: `9198${tag}0000${i}`.slice(0, 12) }));

    it('starts with no number connected, renders each text, and closes once every message is reported', async () => {
        const audience = [...people(3, '11'), people(1, '11')[0]]; // a repeated number goes once
        const id = await create('Ext', audience);
        const started = await api('POST', `/api/campaigns/${id}/extension/start`);
        assert.equal(started.status, 200, JSON.stringify(started.body));
        assert.equal(started.body.campaign.status, 'running');
        assert.equal(started.body.recipients.length, 3);
        assert.deepEqual(started.body.recipients.map((r) => r.text).sort(), ['Hi 110', 'Hi 111', 'Hi 112']);
        assert.equal(started.body.media, null);

        const rows = db.db.prepare(`SELECT * FROM messages WHERE campaign_id = 'camp-${id}'`).all();
        assert.equal(rows.length, 3);
        assert.ok(rows.every((r) => r.status === 'QUEUED' && r.channel_id === null));
        assert.equal((await api('GET', `/api/campaigns/${id}/stats`)).body.stats.pending, 3);
        assert.deepEqual(new CampaignStore(db.forTenant(1).forChannel(1)).onNumber('running', true), [], 'no offline hold reaches it');

        const [a, b, c] = started.body.recipients;
        const first = await api('POST', `/api/campaigns/${id}/extension/report`, {
            results: [{ messageId: a.messageId, status: 'SENT' }, { messageId: b.messageId, status: 'FAILED', error: 'Not on WhatsApp' }],
        });
        assert.deepEqual(first.body, { recorded: 2, skipped: [], status: 'running', reason: null });
        assert.equal(tenantSentSince(db.db, 1, '2000-01-01T00:00:00Z'), 1, 'the SENT one counts toward the cap');
        const again = await api('POST', `/api/campaigns/${id}/extension/report`, { results: [{ messageId: a.messageId, status: 'FAILED' }] });
        assert.equal(again.body.recorded, 0, 'a reported row is not rewritten');

        const last = await api('POST', `/api/campaigns/${id}/extension/report`, { results: [{ messageId: c.messageId, status: 'SENT' }] });
        assert.equal(last.body.status, 'done');
        const stats = (await api('GET', `/api/campaigns/${id}/stats`)).body.stats;
        assert.equal(stats.sent, 2);
        assert.equal(stats.failed, 1);
    });

    it('goes out in a random order and shows the person being sent to as SENDING', async () => {
        const audience = people(8, '55');
        const id = await create('Order', audience);
        const { recipients } = (await api('POST', `/api/campaigns/${id}/extension/start`)).body;
        assert.deepEqual(recipients.map((r) => r.phone).sort(), audience.map((p) => p.phone).sort(), 'everyone, once');
        // 1 in 40320 that a shuffle of 8 keeps the list's order.
        assert.notDeepEqual(recipients.map((r) => r.phone), audience.map((p) => p.phone), 'not in list order');

        const [now] = recipients;
        const sending = await api('POST', `/api/campaigns/${id}/extension/report`, { results: [{ messageId: now.messageId, status: 'SENDING' }] });
        assert.equal(sending.body.recorded, 1);
        const row = () => db.db.prepare('SELECT status FROM messages WHERE message_id = ?').get(now.messageId).status;
        assert.equal(row(), 'SENDING');
        assert.equal((await api('GET', `/api/campaigns/${id}/stats`)).body.stats.pending, 8, 'still waiting to finish');
        await api('POST', `/api/campaigns/${id}/extension/report`, { results: [{ messageId: now.messageId, status: 'SENT' }] });
        assert.equal(row(), 'SENT');
        assert.equal((await api('POST', `/api/campaigns/${id}/cancel`)).status, 200);
    });

    it('Stop on the website reaches the extension; a message already on its way still counts', async () => {
        const id = await create('Stopped', people(3, '22'));
        const { recipients } = (await api('POST', `/api/campaigns/${id}/extension/start`)).body;
        assert.equal((await api('POST', `/api/campaigns/${id}/pause`)).status, 409, 'pause lives in the extension');
        assert.equal((await api('POST', `/api/campaigns/${id}/cancel`)).status, 200);
        const late = await api('POST', `/api/campaigns/${id}/extension/report`, { results: [{ messageId: recipients[0].messageId, status: 'SENT' }] });
        assert.deepEqual([late.body.recorded, late.body.status], [1, 'cancelled']);
        assert.equal((await api('POST', `/api/campaigns/${id}/retry-failed`)).status, 409);
    });

    it('hands buttons over to send natively, with a numbered text menu to fall back to; refuses a second start and bad reports', async () => {
        const buttons = await create('Buttons', people(1, '33'), {
            options: { interactive: { type: 'buttons', header: 'For {name}', buttons: [{ id: 'y', title: 'Yes' }, { id: 'n', title: 'No' }] } },
        });
        const started = await api('POST', `/api/campaigns/${buttons}/extension/start`);
        assert.equal(started.status, 200);
        const [row] = started.body.recipients;
        assert.match(row.text, /Reply 1 or 2:\n1\. Yes\n2\. No/, 'the menu typed if WhatsApp Web cannot send buttons');
        assert.equal(row.native.text, 'Hi 330', 'the message alone: the buttons ride beside it');
        assert.equal(row.native.interactive.header, 'For 330', 'personalised per person');
        assert.deepEqual(row.native.interactive.buttons.map((b) => [b.id, b.title]), [['y', 'Yes'], ['n', 'No']]);
        assert.equal(started.body.recipients.find((r) => !r.native), undefined);
        assert.equal((await api('POST', `/api/campaigns/${buttons}/cancel`)).status, 200);

        const id = await create('Twice', people(1, '44'));
        assert.equal((await api('POST', `/api/campaigns/${id}/extension/start`)).status, 200);
        assert.equal((await api('POST', `/api/campaigns/${id}/extension/start`)).status, 409);
        assert.equal((await api('POST', `/api/campaigns/${id}/extension/report`, { results: [{ messageId: 'x', status: 'READ' }] })).status, 400);
        assert.equal((await api('POST', `/api/campaigns/${id}/extension/report`, { results: [] })).status, 400);

        const normal = await create('Normal', people(1, '55'));
        assert.equal((await api('POST', `/api/campaigns/${normal}/extension/report`, { results: [{ messageId: 'x', status: 'SENT' }] })).status, 409);
    });

    it('mid-run: someone who opted out is skipped, and the kill switch stops the campaign (SND3)', async () => {
        const rt = app.locals.runtimeFor(1);
        const state = rt.runtimeFor(rt.channels.getDefault()).state;
        const id = await create('Midrun', people(3, '77'));
        const [a, b, c] = (await api('POST', `/api/campaigns/${id}/extension/start`)).body.recipients;
        state.db.addOptOut(b.phone);
        const skip = await api('POST', `/api/campaigns/${id}/extension/report`, {
            results: [{ messageId: a.messageId, status: 'SENT' }, { messageId: b.messageId, status: 'SENDING' }],
        });
        assert.deepEqual(skip.body.skipped, [b.messageId], 'their row was cancelled: the extension must not send it');
        assert.equal(skip.body.status, 'running');
        const killSwitch = state.manager.killSwitch;
        state.manager.killSwitch = () => 'Bulk sending is paused by the platform.';
        try {
            const stopped = await api('POST', `/api/campaigns/${id}/extension/report`, { results: [{ messageId: c.messageId, status: 'SENDING' }] });
            assert.equal(stopped.body.status, 'cancelled');
            assert.match(stopped.body.reason ?? '', /paused by the platform/);
            assert.deepEqual(stopped.body.skipped, [c.messageId]);
        } finally {
            state.manager.killSwitch = killSwitch;
        }
    });

    it("knows its own sends for 10 minutes, so their echo from WhatsApp Web does not pause the bot", async () => {
        const id = await create('Echo', people(2, '66'));
        const [sending, waiting] = (await api('POST', `/api/campaigns/${id}/extension/start`)).body.recipients;
        await api('POST', `/api/campaigns/${id}/extension/report`, { results: [{ messageId: sending.messageId, status: 'SENDING' }] });
        const store = new CampaignStore(db.forTenant(1).forChannel(1));
        assert.equal(store.sentFromExtension(sending.phone), true, 'its chat is opening: the echo is the extension');
        assert.equal(store.sentFromExtension(`+${sending.phone}`), true, 'any spelling of the number');
        assert.equal(store.sentFromExtension(waiting.phone), false, 'not sent to yet: a message to them is a person');
        assert.equal(store.sentFromExtension(sending.phone, undefined, sending.text), true, 'its own text is the echo');
        assert.equal(store.sentFromExtension(sending.phone, undefined, 'Yes, it ships tomorrow'), false,
            'the owner answering them in that window is a person (IN10)');
        const later = new Date(Date.now() + 11 * 60_000).toISOString();
        assert.equal(store.sentFromExtension(sending.phone, later), false, 'long after: a person answering again');
        assert.equal((await api('POST', `/api/campaigns/${id}/cancel`)).status, 200);
    });
});
