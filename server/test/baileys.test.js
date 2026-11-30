/** Baileys transport: media, text, native interactive messages, inbound, receipts, reconnect, retries - no network. */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

import { CampaignManager } from '../src/campaign/manager.js';
import { DEFAULTS } from '../src/config.js';
import { Database } from '../src/db.js';
import { applySendingPolicy } from '../src/policy/levels.js';
import { Status } from '../src/protocol.js';
import { BaileysTransport, extractContent, mediaCache, ownDeviceCopy, ownJid, quietLogger, toJid } from '../src/transports/baileys.js';

class FakeSock {
    ev = new EventEmitter();
    user = { id: '15550000001:7@s.whatsapp.net' };
    sends = [];
    ended = false;
    loggedOut = false;
    constructor({ onWhatsApp, sendResult } = {}) {
        this.onWhatsAppFn = onWhatsApp;
        this.sendResult = sendResult;
    }
    async sendMessage(jid, content) {
        this.sends.push({ jid, content });
        if (this.sendResult) return this.sendResult(jid, content, this.sends.length);
        return { key: { id: `BAE5${this.sends.length}`, remoteJid: jid, fromMe: true } };
    }
    relays = [];
    async relayMessage(jid, message, opts) { this.relays.push({ jid, message, opts }); return opts.messageId; }
    async waUploadToServer() { return { mediaUrl: 'https://mmg.test/x', directPath: '/v/x' }; }
    async onWhatsApp(...jids) {
        return this.onWhatsAppFn ? this.onWhatsAppFn(...jids) : jids.map((jid) => ({ jid, exists: true }));
    }
    async logout() { this.loggedOut = true; }
    async end() { this.ended = true; }
}

const closeWith = (statusCode, message = 'closed') => ({
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode, payload: { message } }, message }, date: new Date() },
});

function makeTransport({ first = 'open', sockOptions = {}, ...deps } = {}) {
    const socks = [];
    const transport = new BaileysTransport({ ...DEFAULTS }, {
        sessionDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-baileys-')),
        createSocket: async () => {
            const sock = new FakeSock(sockOptions);
            socks.push(sock);
            setImmediate(() => sock.ev.emit('connection.update', first === 'open' ? { connection: 'open' } : { qr: 'QR-DATA' }));
            return sock;
        },
        setTimeoutFn: (fn) => setTimeout(fn, 0),
        randomFn: () => 0,
        ...deps,
    });
    return { transport, socks, sock: () => socks[socks.length - 1] };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

const png = () => ({ filename: 'pic.png', mimetype: 'image/png', buffer: Buffer.from('89504e470d0a1a0a', 'hex') });

it('connects, reports the account, and sends plain text', async () => {
    const { transport, sock } = makeTransport();
    const ready = [];
    transport.events.on('ready', (info) => ready.push(info));
    const info = await transport.connect();
    assert.equal(info.connected, true);
    assert.equal(info.account, '15550000001');
    assert.equal(transport.isConnected(), true);
    assert.equal(ready.length, 1);
    const result = await transport.sendMessage('+91 98000 00001', 'Hello');
    assert.equal(result.status, Status.SENT);
    assert.equal(result.providerId, 'BAE51');
    assert.deepEqual(sock().sends[0], { jid: '919800000001@s.whatsapp.net', content: { text: 'Hello' } });
    assert.equal(transport.getStatus('BAE51'), Status.SENT);
});

it('sends an image with caption and mimetype from the stored bytes', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    const media = png();
    const result = await transport.sendMessage('919800000002', 'Look', { media });
    assert.equal(result.status, Status.SENT);
    const { content } = sock().sends[0];
    assert.equal(content.caption, 'Look');
    assert.equal(content.mimetype, 'image/png');
    assert.ok(Buffer.isBuffer(content.image) && content.image.equals(media.buffer));
    assert.equal(content.document, undefined);
});

it('sends a video from disk as a video message', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-baileys-'));
    const filePath = path.join(dir, 'med_0123456789ab_clip.mp4');
    const bytes = Buffer.from('00000018667479706d703432', 'hex');
    fs.writeFileSync(filePath, bytes);
    await transport.sendMessage('919800000003', 'Watch', { media: { filePath, filename: 'clip.mp4', mimetype: 'video/mp4' } });
    const { content } = sock().sends[0];
    assert.deepEqual(content.video, { url: filePath }); // by path, so Baileys' mediaCache can reuse the upload
    assert.equal(content.mimetype, 'video/mp4');
    assert.equal(content.caption, 'Watch');
});

it('sends a PDF as a document with its file name', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    await transport.sendMessage('919800000004', 'Invoice', {
        media: { filename: 'Invoice 42.pdf', mimetype: 'application/pdf', buffer: Buffer.from('%PDF-1.4') },
    });
    const { content } = sock().sends[0];
    assert.equal(content.document.toString(), '%PDF-1.4');
    assert.equal(content.mimetype, 'application/pdf');
    assert.equal(content.fileName, 'Invoice 42.pdf');
    assert.equal(content.caption, 'Invoice');
});

it('fails a missing attachment file without retrying', async () => {
    const { transport } = makeTransport();
    await transport.connect();
    await assert.rejects(
        transport.sendMessage('919800000004', 'x', { media: { filePath: '/nope/missing.png', mimetype: 'image/png' } }),
        (err) => err.retryable === false && /attachment file is missing/.test(err.message),
    );
});

it('sends 3gp and other non-mp4 video as a document, so it opens on every device', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    await transport.sendMessage('919800000003', 'Clip', { media: { filename: 'clip.3gp', mimetype: 'video/3gpp', buffer: Buffer.from('3gp') } });
    const { content } = sock().sends[0];
    assert.equal(content.video, undefined);
    assert.equal(content.document.toString(), '3gp');
    assert.equal(content.fileName, 'clip.3gp');
    assert.equal(content.caption, 'Clip');
});

it('sends reply buttons as WhatsApp reply buttons, never a text menu', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    const interactive = { type: 'buttons', header: 'Order 7', buttons: [{ id: 'YES', title: 'Yes' }, { id: 'NO', title: 'No' }], footer: 'Reply soon' };
    const result = await transport.sendMessage('919800000005', 'Confirm?', { interactive });
    assert.equal(sock().sends.length, 0);
    assert.equal(sock().relays.length, 1);
    const { message, opts } = sock().relays[0];
    // the classic buttons message: the form phones and Web all draw
    const msg = message.buttonsMessage;
    assert.deepEqual([msg.text, msg.headerType, msg.contentText, msg.footerText], ['Order 7', 2, 'Confirm?', 'Reply soon']);
    assert.deepEqual(msg.buttons.map((b) => [b.buttonId, b.buttonText.displayText, b.type]), [['YES', 'Yes', 1], ['NO', 'No', 1]]);
    assert.equal(message.messageContextInfo.messageSecret.length, 32, 'a secret, as every ordinary message has');
    assert.equal(result.providerId, opts.messageId);
    assert.equal(result.parts, undefined);
});

it('marks a tappable message the way phones need: the biz node with its attributes, and no AI bot node', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    await transport.sendMessage('919800000005', 'Confirm?', { interactive: { type: 'buttons', buttons: [{ id: 'Y', title: 'Yes' }] } });
    await transport.sendMessage('919800000005', 'Pick', { interactive: { type: 'list', list: { button: 'Slots', sections: [{ rows: [{ id: 'A', title: '9 AM' }] }] } } });
    const [buttons, list] = sock().relays.map((r) => r.opts.additionalNodes);
    for (const nodes of [buttons, list]) {
        assert.deepEqual(nodes.map((n) => n.tag), ['biz'], 'one node: a bot node would mark the message as an AI reply');
        const { actual_actors: actors, host_storage: storage, privacy_mode_ts: ts } = nodes[0].attrs;
        assert.deepEqual([actors, storage], ['2', '2']);
        assert.ok(Math.abs(Number(ts) - Date.now() / 1000) < 5, 'the time, in seconds');
        assert.deepEqual(nodes[0].content[1], { tag: 'quality_control', attrs: { source_type: 'third_party' } });
    }
    assert.deepEqual(buttons[0].content[0], { tag: 'interactive', attrs: { type: 'native_flow', v: '1' }, content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }] });
    assert.deepEqual(list[0].content[0], { tag: 'list', attrs: { v: '2', type: 'product_list' } });
});

it('sends lists and link buttons as native messages, and media as the header', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    await transport.sendMessage('919800000005', 'Links', { interactive: { type: 'cta', cta: [
        { kind: 'url', title: 'Open', value: 'https://x.test' }, { kind: 'call', title: 'Call', value: '+919800000001' },
    ] } });
    await transport.sendMessage('919800000005', 'Pick', { interactive: { type: 'list', list: { button: 'Slots', sections: [
        { title: 'Morning', rows: [{ id: 'A', title: '9 AM', description: 'Early' }] },
    ] } } });
    await transport.sendMessage('919800000005', 'Look', { media: png(), interactive: { type: 'buttons', header: 'New', buttons: [{ id: 'Y', title: 'Yes' }] } });
    assert.equal(sock().sends.length, 0);
    const [cta, list, media] = sock().relays.map((r) => r.message);
    // link and call buttons exist only as a native-flow interactive message
    assert.deepEqual(cta.interactiveMessage.nativeFlowMessage.buttons.map((b) => [b.name, JSON.parse(b.buttonParamsJson)]), [
        ['cta_url', { display_text: 'Open', url: 'https://x.test', merchant_url: 'https://x.test' }],
        ['cta_call', { display_text: 'Call', phone_number: '+919800000001' }],
    ]);
    // a list menu: the classic list message
    assert.deepEqual(list.listMessage, {
        title: '', description: 'Pick', buttonText: 'Slots', footerText: '', listType: 1,
        sections: [{ title: 'Morning', rows: [{ title: '9 AM', description: 'Early', rowId: 'A' }] }],
    });
    // a picture is the buttons message's header, so a title goes into the text
    assert.equal(media.buttonsMessage.headerType, 4);
    assert.ok(media.buttonsMessage.imageMessage);
    assert.equal(media.buttonsMessage.contentText, '*New*\n\nLook');
});

it('a list menu with a picture sends the picture first, then the list', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    await transport.sendMessage('919800000005', 'Pick', { media: png(), interactive: { type: 'list', list: { button: 'Slots', sections: [{ rows: [{ id: 'A', title: '9 AM' }] }] } } });
    assert.equal(sock().sends.length, 1, 'the picture, as its own message');
    assert.ok(sock().relays[0].message.listMessage);
});

it('a carousel sends the main text, then one captioned image per card, and counts every message as a part', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    const media = { buffer: Buffer.from('png'), mimetype: 'image/png' };
    const buttons = (t) => [{ id: t, title: t }];
    const interactive = { type: 'carousel', carousel: { kind: 'reply', cards: [
        { mediaId: 'a', text: 'One', media, buttons: buttons('Buy') },
        { mediaId: 'b', text: 'Two', media, buttons: buttons('Buy') },
    ] } };
    const result = await transport.sendMessage('919800000005', 'Hello', { interactive });
    assert.equal(sock().sends.length, 3);
    assert.deepEqual(sock().sends[0].content, { text: 'Hello' });
    assert.equal(sock().sends[1].content.caption, 'One\n\nReply 1:\n1. Buy');
    assert.equal(sock().sends[2].content.caption, 'Two\n\nReply 2:\n2. Buy');
    // No album message: iPhones never showed photos tied to one.
    assert.ok(sock().sends.every((s) => !s.content.album && !s.content.albumParentKey));
    assert.equal(result.providerId, 'BAE51', 'the receipt is the first message');
    assert.equal(result.parts, 3);
});

it('a one-card carousel, or one with a document card, goes card by card', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    const image = { buffer: Buffer.from('png'), mimetype: 'image/png' };
    const pdf = { buffer: Buffer.from('pdf'), mimetype: 'application/pdf', filename: 'menu.pdf' };
    const send = (cards) => transport.sendMessage('919800000005', 'Hello', { interactive: { type: 'carousel', carousel: { kind: 'reply', cards } } });
    assert.equal((await send([{ mediaId: 'a', text: 'One', media: image }])).parts, 2);
    assert.equal((await send([{ mediaId: 'a', text: 'One', media: image }, { mediaId: 'b', text: 'Menu', media: pdf }])).parts, 3);
    assert.ok(sock().sends.every((s) => !s.content.album && !s.content.albumParentKey));
});

it('a native carousel is one interactive message: each card an uploaded image, its text and its buttons', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    const media = png();
    const interactive = { type: 'carousel', carousel: { kind: 'reply', cards: [
        { mediaId: 'a', text: 'One', media, buttons: [{ id: 'BUY_1', title: 'Buy' }] },
        { mediaId: 'b', text: 'Two', media, buttons: [{ id: 'BUY_2', title: 'Buy' }] },
    ] } };
    const result = await transport.sendMessage('919800000006', 'Our picks', { interactive, nativeCarousel: true });
    assert.equal(sock().sends.length, 0, 'nothing goes as separate messages');
    assert.equal(sock().relays.length, 1);
    const msg = sock().relays[0].message.interactiveMessage;
    assert.equal(msg.body.text, 'Our picks');
    const cards = msg.carouselMessage.cards;
    assert.equal(cards.length, 2);
    assert.equal(cards[1].body.text, 'Two');
    assert.ok(cards[0].header.imageMessage, 'each card carries its uploaded image');
    assert.equal(sock().relays[0].opts.additionalNodes?.[0]?.tag, 'biz', 'phones need the biz node to show it');
    assert.deepEqual(JSON.parse(cards[1].nativeFlowMessage.buttons[0].buttonParamsJson), { display_text: 'Buy', id: 'BUY_2' });
    assert.equal(result.parts, 1);
    assert.equal(result.providerId, sock().relays[0].opts.messageId);
});

it('a native carousel whose image upload fails sends nothing and may be tried again', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    sock().waUploadToServer = async () => { throw new Error('upload socket hang up'); };
    const media = { buffer: Buffer.from('89504e470d0a1a0a00', 'hex'), mimetype: 'image/png' };
    const interactive = { type: 'carousel', carousel: { kind: 'reply', cards: [
        { mediaId: 'u1', text: 'One', media, buttons: [{ id: 'A', title: 'A' }] },
        { mediaId: 'u2', text: 'Two', media, buttons: [{ id: 'B', title: 'B' }] },
    ] } };
    await assert.rejects(
        transport.sendMessage('919800000008', 'Our picks', { interactive, nativeCarousel: true }),
        (err) => err.retryable === true && /upload failed/.test(err.message),
    );
    assert.equal(sock().relays.length + sock().sends.length, 0);
});

it("the sender's own devices get the carousel unwrapped; other messages pass through", () => {
    const interactiveMessage = { body: { text: 'Our picks' } };
    const ctx = { deviceListMetadataVersion: 2 };
    const dsm = { deviceSentMessage: { destinationJid: 'x@s.whatsapp.net', message: { viewOnceMessage: { message: { messageContextInfo: ctx, interactiveMessage } } } } };
    const own = ownDeviceCopy(dsm);
    assert.equal(own.deviceSentMessage.message.interactiveMessage, interactiveMessage);
    assert.equal(own.deviceSentMessage.destinationJid, 'x@s.whatsapp.net');
    assert.equal(own.messageContextInfo, ctx);
    const plain = { conversation: 'hi' };
    assert.equal(ownDeviceCopy(plain), plain);
    const recipient = dsm.deviceSentMessage.message;
    assert.equal(ownDeviceCopy(recipient), recipient, 'recipients keep the wrapped message');
});

it('a carousel campaign on a QR number counts each part against the day', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-baileys-carousel-'));
    const db = new Database(path.join(tmp, 'm.db'));
    const { transport, sock } = makeTransport();
    await transport.connect();
    const manager = new CampaignManager(db, transport, { ...DEFAULTS, transport: 'baileys', safetyEnabled: false, rateLimitPerSecond: 1000, pacingMode: 'fixed' });
    // The admin turned sending.carouselImages on (off by default): one image per card, which every device shows.
    applySendingPolicy(manager.quota, { 'sending.carouselImages': true });
    const card = (n) => {
        const filePath = path.join(tmp, `c${n}.png`);
        fs.writeFileSync(filePath, png().buffer);
        return { mediaId: `m${n}`, text: `Card ${n}`, media: { filePath, mimetype: 'image/png' }, cta: [{ title: 'Open', value: `https://x.test/${n}` }] };
    };
    try {
        manager.enqueueContacts([{ name: 'A', phone: '919855550201' }], 'Hi {name}', { interactive: { type: 'carousel', carousel: { kind: 'url', cards: [card(1), card(2)] } } });
        manager.start();
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && manager.quota.usedToday() < 3) await new Promise((r) => setTimeout(r, 25));
        // Main text, then a plain image per card: every device shows them.
        const [, ...cards] = sock().sends.map((s) => s.content);
        assert.equal(sock().sends.length, 3);
        assert.ok(cards.every((c) => c.image && !c.albumParentKey));
        assert.match(cards[1].caption, /Card 2[\s\S]*https:\/\/x\.test\/2/);
        manager.quota.invalidate();
        assert.equal(manager.quota.usedToday(), 3);
    } finally {
        await manager.shutdown();
        db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

it('a carousel that fails partway is retried from where it stopped: nobody gets the first messages twice', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-baileys-carousel-'));
    const db = new Database(path.join(tmp, 'm.db'));
    // The second card is refused (a socket hiccup): the main text and card 1 are already on the phone.
    const { transport, sock } = makeTransport({ sockOptions: { sendResult: (jid, content, n) => {
        if (n === 3) throw new Error('Connection Closed');
        return { key: { id: `BAE5${n}`, remoteJid: jid, fromMe: true } };
    } } });
    await transport.connect();
    const manager = new CampaignManager(db, transport, { ...DEFAULTS, transport: 'baileys', safetyEnabled: false, rateLimitPerSecond: 1000, pacingMode: 'fixed', maxRetries: 3 });
    applySendingPolicy(manager.quota, { 'sending.carouselImages': true });
    const card = (n) => {
        const filePath = path.join(tmp, `c${n}.png`);
        fs.writeFileSync(filePath, png().buffer);
        return { mediaId: `m${n}`, text: `Card ${n}`, media: { filePath, mimetype: 'image/png' }, cta: [{ title: 'Open', value: `https://x.test/${n}` }] };
    };
    try {
        manager.enqueueContacts([{ name: 'A', phone: '919855550202' }], 'Hi {name}', { interactive: { type: 'carousel', carousel: { kind: 'url', cards: [card(1), card(2)] } } });
        manager.start();
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline && manager.stats.processed < 1) await new Promise((r) => setTimeout(r, 25));
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(sock().sends.length, 4, 'main text, card 1, the refused card 2, then card 2 only');
        assert.equal(sock().sends.filter((s) => s.content.text === 'Hi A').length, 1, 'the main text went once');
        const row = db.history({ limit: 5 }).find((m) => m.recipient === '919855550202');
        assert.equal(row.status, Status.SENT);
        assert.equal(db.db.prepare('SELECT parts_sent FROM messages WHERE recipient = ?').get('919855550202').parts_sent, 3);
    } finally {
        await manager.shutdown();
        db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

it('a carousel card whose file is gone sends nothing at all', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    const media = { buffer: Buffer.from('png'), mimetype: 'image/png' };
    const interactive = { type: 'carousel', carousel: { kind: 'reply', cards: [
        { mediaId: 'a', text: 'One', media, buttons: [{ id: 'A', title: 'A' }] },
        { mediaId: 'b', text: 'Two', media: { filePath: path.join(os.tmpdir(), 'wsender-nope', 'gone.png'), mimetype: 'image/png' }, buttons: [{ id: 'B', title: 'B' }] },
    ] } };
    await assert.rejects(transport.sendMessage('919800000007', 'Hello', { interactive }));
    assert.equal(sock().sends.length, 0, 'not even the main text');
});

it('emits restricted on a 475 ack and on a reach-out timelock, at least 24h out; never on a 463', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    const restricted = [];
    transport.events.on('restricted', (r) => restricted.push(r));
    const day = Date.now() + 24 * 3_600_000;
    sock().ev.emit('messages.update', [{ key: { id: 'A' }, update: { status: 0, messageStubParameters: ['463'] } }]);
    assert.equal(restricted.length, 0, 'a 463 is one contact missing a token, not the number');
    sock().ev.emit('messages.update', [{ key: { id: 'B' }, update: { status: 0, messageStubParameters: ['475'] } }]);
    assert.equal(restricted.length, 1);
    assert.equal(restricted[0].code, '475');
    assert.ok(Math.abs(Date.parse(restricted[0].until) - day) < 5000);
    sock().ev.emit('messages.update', [{ key: { id: 'B2' }, update: { status: 0, messageStubParameters: ['475'] } }]);
    assert.equal(restricted.length, 1, 'a burst of failed acks is one restriction');
    sock().ev.emit('messages.update', [{ key: { id: 'C' }, update: { status: 0, messageStubParameters: ['479'] } }]);
    const later = new Date(Date.now() + 3 * 86_400_000);
    sock().ev.emit('connection.update', { reachoutTimeLock: { isActive: true, timeEnforcementEnds: later } });
    assert.equal(restricted.length, 2);
    assert.equal(restricted[1].until, later.toISOString());
    assert.equal(restricted[1].code, 'timelock');
    sock().ev.emit('connection.update', { reachoutTimeLock: { isActive: false } });
    assert.equal(restricted.length, 2);
});

it('answers retry requests from the stored proto by id after a reconnect, undefined on a miss', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-baileys-proto-'));
    const db = new Database(path.join(tmp, 'm.db'));
    const factoryArgs = [];
    const { transport, socks, sock } = makeTransport({
        messageStore: db,
        sockOptions: { sendResult: (jid, content, n) => ({ key: { id: `BAE5${n}`, remoteJid: jid, fromMe: true }, message: { conversation: content.text } }) },
    });
    const create = transport.createSocket;
    transport.createSocket = async (args) => { factoryArgs.push(args); return create(args); };
    try {
        await transport.connect();
        await transport.sendMessage('919800000001', 'Keep me');
        sock().ev.emit('connection.update', closeWith(515, 'restart required'));
        await tick();
        await tick();
        assert.equal(socks.length, 2);
        const { getMessage } = factoryArgs[1];
        const msg = await getMessage({ remoteJid: '123@lid', id: 'BAE51' });
        assert.equal(msg.conversation, 'Keep me');
        assert.equal(await getMessage({ remoteJid: '919800000001@s.whatsapp.net', id: 'NOPE' }), undefined);
        assert.equal(factoryArgs[0].msgRetryCounterCache, factoryArgs[1].msgRetryCounterCache, 'one retry cache across reconnects');
        assert.equal(typeof factoryArgs[0].msgRetryCounterCache.get, 'function');
    } finally {
        await transport.disconnect();
        db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

it('prunes stored protos after 14 days', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-baileys-prune-'));
    const db = new Database(path.join(tmp, 'm.db'));
    try {
        db.saveSentProto('OLD', Buffer.from([1]));
        db.db.prepare("UPDATE sent_protos SET at = '2000-01-01T00:00:00.000Z' WHERE id = 'OLD'").run();
        db.saveSentProto('NEW', Buffer.from([2]));
        assert.equal(db.sentProto('OLD'), null);
        assert.deepEqual([...db.sentProto('NEW')], [2]);
    } finally {
        db.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

it('surfaces the retry-miss debug line as a warning', () => {
    const logger = quietLogger();
    const warn = console.warn;
    const lines = [];
    console.warn = (...args) => lines.push(args.join(' '));
    try {
        logger.debug({ jid: '1@s.whatsapp.net', id: 'X' }, 'recv retry request, but message not available');
        logger.debug({}, 'something else');
    } finally {
        console.warn = warn;
    }
    assert.deepEqual(lines, ['[baileys] recv retry request, but message not available 1@s.whatsapp.net X']);
});

it('refuses numbers that are not on WhatsApp, permanently', async () => {
    const { transport } = makeTransport({ sockOptions: { onWhatsApp: async (jid) => [{ jid, exists: false }] } });
    await transport.connect();
    await assert.rejects(transport.sendMessage('919800000006', 'Hi'), (err) => err.retryable === false && /not on WhatsApp/.test(err.message));
});

it('maps inbound text, captions and button/list replies', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    const inbound = [];
    transport.events.on('inbound', (m) => inbound.push(m));
    const upsert = (messages) => sock().ev.emit('messages.upsert', { type: 'notify', messages });
    upsert([
        { key: { remoteJid: '919800000007@s.whatsapp.net', fromMe: false, id: 'M1' }, pushName: 'Asha', messageTimestamp: 1700000000, message: { conversation: 'hello' } },
        { key: { remoteJid: '919800000007@s.whatsapp.net', fromMe: true, id: 'M2' }, message: { conversation: 'mine' } },
        { key: { remoteJid: '120363@g.us', fromMe: false, id: 'M3' }, message: { conversation: 'group' } },
        { key: { remoteJid: '5551@lid', remoteJidAlt: '919800000008@s.whatsapp.net', fromMe: false, id: 'M4' }, message: { imageMessage: { caption: 'pic' } } },
        { key: { remoteJid: '919800000009@s.whatsapp.net', fromMe: false, id: 'M5' }, message: { buttonsResponseMessage: { selectedButtonId: 'YES', selectedDisplayText: 'Yes' } } },
        { key: { remoteJid: '919800000009@s.whatsapp.net', fromMe: false, id: 'M6' }, message: { listResponseMessage: { title: 'Slot A', singleSelectReply: { selectedRowId: 'SLOT_A' } } } },
        { key: { remoteJid: '919800000009@s.whatsapp.net', fromMe: false, id: 'M7' }, message: { protocolMessage: {} } },
        { key: { remoteJid: '919800000009@s.whatsapp.net', fromMe: false, id: 'M8' }, message: { viewOnceMessage: { message: { interactiveResponseMessage: { body: { text: 'Yes' }, nativeFlowResponseMessage: { name: 'quick_reply', paramsJson: '{"display_text":"Yes","id":"YES"}' } } } } } },
        { key: { remoteJid: '919800000009@s.whatsapp.net', fromMe: false, id: 'M9' }, message: { interactiveResponseMessage: { body: { text: '9 AM' }, nativeFlowResponseMessage: { name: 'single_select', paramsJson: '{"id":"SLOT_A"}' } } } },
        { key: { remoteJid: '919800000009@s.whatsapp.net', fromMe: false, id: 'M10' }, message: { templateButtonReplyMessage: { selectedId: 'T1', selectedDisplayText: 'Ok' } } },
    ]);
    // 'append': only a customer's message WhatsApp queued while we were offline (recent, not ours) is handled.
    const now = Math.floor(Date.now() / 1000);
    sock().ev.emit('messages.upsert', { type: 'append', messages: [
        { key: { remoteJid: '919800000001@s.whatsapp.net', id: 'H' }, message: { conversation: 'history' } },
        { key: { remoteJid: '919800000001@s.whatsapp.net', id: 'OLD' }, message: { conversation: 'old' }, messageTimestamp: now - 3 * 86400 },
        { key: { remoteJid: '919800000001@s.whatsapp.net', id: 'MINE', fromMe: true }, message: { conversation: 'ours' }, messageTimestamp: now },
        { key: { remoteJid: '919800000011@s.whatsapp.net', id: 'OFF' }, message: { conversation: 'STOP' }, messageTimestamp: now - 60 },
    ] });
    await tick();
    assert.deepEqual(inbound.map((m) => [m.messageId, m.sender, m.body, m.replyId, m.mediaType]), [
        ['M1', '919800000007', 'hello', null, null],
        ['M4', '919800000008', 'pic', null, 'image'],
        ['M5', '919800000009', 'Yes', 'YES', null],
        ['M6', '919800000009', 'Slot A', 'SLOT_A', null],
        ['M8', '919800000009', 'Yes', 'YES', null],
        ['M9', '919800000009', '9 AM', 'SLOT_A', null],
        ['M10', '919800000009', 'Ok', 'T1', null],
        ['OFF', '919800000011', 'STOP', null, null],
    ]);
    assert.equal(inbound[0].senderName, 'Asha');
    assert.equal(inbound[0].timestamp, '2023-11-14T22:13:20.000Z');
});

it('maps receipts to DELIVERED/READ/FAILED and ignores pending', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    const receipts = [];
    transport.events.on('receipt', (r) => receipts.push([r.providerId, r.status, r.error]));
    sock().ev.emit('messages.update', [
        { key: { id: 'A' }, update: { status: 1 } },
        { key: { id: 'A' }, update: { status: 2 } },
        { key: { id: 'A' }, update: { status: 3 } },
        { key: { id: 'B' }, update: { status: 4 } },
        { key: { id: 'C' }, update: { status: 0 } },
    ]);
    sock().ev.emit('message-receipt.update', [
        { key: { id: 'D' }, receipt: { receiptTimestamp: 1 } },
        { key: { id: 'D' }, receipt: { readTimestamp: 2 } },
    ]);
    assert.deepEqual(receipts, [
        ['A', Status.SENT, null],
        ['A', Status.DELIVERED, null],
        ['B', Status.READ, null],
        ['C', Status.FAILED, 'WhatsApp reported a send failure'],
        ['D', Status.DELIVERED, null],
        ['D', Status.READ, null],
    ]);
    assert.equal(transport.getStatus('A'), Status.DELIVERED);
    assert.equal(transport.getStatus('B'), Status.READ);
});

it('a 463 resends the message once (Baileys fetches the missing privacy token); a second 463 fails that message only', async () => {
    const { proto } = await import('@whiskeysockets/baileys');
    const bytes = proto.Message.encode({ conversation: 'Hi' }).finish();
    const { transport, sock } = makeTransport({ messageStore: { sentProto: (id) => (id === 'M1' ? bytes : null), saveSentProto() {} } });
    await transport.connect();
    const receipts = [];
    const restricted = [];
    transport.events.on('receipt', (r) => receipts.push([r.providerId, r.status]));
    transport.events.on('restricted', (r) => restricted.push(r));
    const key = { id: 'M1', remoteJid: '919800000001@s.whatsapp.net', fromMe: true };

    sock().ev.emit('messages.update', [{ key, update: { status: 0, messageStubParameters: ['463'] } }]);
    await tick();
    assert.deepEqual(receipts, [], 'no failure yet: it is being resent');
    assert.deepEqual(restricted, [], 'one 463 is not a restriction');
    assert.equal(sock().relays.length, 1);
    assert.equal(sock().relays[0].opts.messageId, 'M1', 'same id, so the job hears the answer');
    assert.equal(sock().relays[0].message.conversation, 'Hi');

    sock().ev.emit('messages.update', [{ key, update: { status: 0, messageStubParameters: ['463'] } }]);
    assert.deepEqual(receipts, [['M1', Status.FAILED]]);
    assert.equal(restricted.length, 0, 'one contact refused is not the whole number restricted');
});

it('a failed ack says which WhatsApp error it was', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    const errors = [];
    transport.events.on('receipt', (r) => errors.push(r.error));
    sock().ev.emit('messages.update', [
        { key: { id: 'A' }, update: { status: 0, messageStubParameters: ['463'] } },
        { key: { id: 'B' }, update: { status: 0, messageStubParameters: ['421'] } },
    ]);
    assert.match(errors[0], /error 463.*privacy token/);
    assert.equal(errors[1], 'WhatsApp rejected the message (error 421).');
});

it('reconnects with a fresh socket after a close (restart required after QR scan)', async () => {
    const { transport, socks, sock } = makeTransport();
    const states = [];
    transport.events.on('state', (s) => states.push(s.state));
    await transport.connect();
    sock().ev.emit('connection.update', closeWith(515, 'restart required'));
    assert.equal(transport.isConnected(), false);
    await tick();
    await tick();
    assert.equal(socks.length, 2);
    assert.equal(transport.isConnected(), true);
    assert.ok(states.includes('reconnecting') && !states.includes('disconnected'), '515 is a restart, not a drop');
    assert.equal(states.filter((s) => s === 'ready').length, 2);
});

it('stops and reports auth_failure when the session is logged out', async () => {
    const { transport, socks, sock } = makeTransport();
    const states = [];
    transport.events.on('state', (s) => states.push(s));
    await transport.connect();
    sock().ev.emit('connection.update', closeWith(401, 'logged out'));
    await tick();
    await tick();
    assert.equal(socks.length, 1);
    assert.equal(transport.isConnected(), false);
    const last = states.at(-1);
    assert.equal(last.state, 'auth_failure');
    assert.match(last.detail, /logged out/);
    await assert.rejects(transport.sendMessage('919800000001', 'x'), /reconnecting/);
});

it('does not fight another socket for the login (440 replaced): no reconnect, session kept', async () => {
    const { transport, socks, sock } = makeTransport();
    const states = [];
    transport.events.on('state', (s) => states.push(s));
    await transport.connect();
    fs.mkdirSync(transport.authDir, { recursive: true });
    sock().ev.emit('connection.update', closeWith(440, 'Stream Errored (conflict)'));
    await tick();
    await tick();
    assert.equal(socks.length, 1, 'no reconnect, or the two sockets kick each other forever');
    assert.equal(transport.replaced, true);
    assert.equal(transport.reconnectTimer, null);
    assert.equal(states.at(-1).state, 'error');
    assert.ok(fs.existsSync(transport.authDir), 'the session is still valid, so it is kept');

    await transport.connect(); // a manual Connect takes the number back
    assert.equal(transport.replaced, false);
    assert.equal(transport.isConnected(), true);
});

it('a banned number (403) stops for good: no reconnect, session kept, state banned', async () => {
    const { transport, socks, sock } = makeTransport();
    const states = [];
    transport.events.on('state', (s) => states.push(s));
    await transport.connect();
    fs.mkdirSync(transport.authDir, { recursive: true });
    sock().ev.emit('connection.update', closeWith(403, 'Connection Failure'));
    await tick();
    await tick();
    assert.equal(socks.length, 1, 'retrying a banned number only deepens the ban');
    assert.equal(transport.banned, true);
    assert.equal(transport.reconnectTimer, null);
    assert.equal(states.at(-1).state, 'banned');
    assert.match(states.at(-1).detail, /banned this number/);
    assert.ok(fs.existsSync(transport.authDir), 'a temporary ban can lift, so the session is kept');

    await transport.connect(); // a manual Connect tries again
    assert.equal(transport.banned, false);
});

it('a 403 during the first connect rejects at once, not after the 60s timeout', async () => {
    const { transport } = makeTransport();
    transport.createSocket = async () => {
        const sock = new FakeSock();
        setImmediate(() => sock.ev.emit('connection.update', closeWith(403, 'Connection Failure')));
        return sock;
    };
    await assert.rejects(transport.connect(), (err) => err.retryable === false && /banned this number/.test(err.message));
    assert.equal(transport.banned, true);
});

it('hands the QR to the caller and the events when the session is new', async () => {
    const { transport } = makeTransport({ first: 'qr' });
    const qrs = [];
    transport.events.on('qr', (qr) => qrs.push(qr));
    const info = await transport.connect();
    assert.equal(info.connected, false);
    assert.equal(info.qr, 'QR-DATA');
    assert.deepEqual(qrs, ['QR-DATA']);
});

it('logout unlinks the device and wipes the cached session', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    fs.mkdirSync(transport.authDir, { recursive: true });
    fs.writeFileSync(path.join(transport.authDir, 'creds.json'), '{}');
    await transport.logout();
    assert.equal(sock().loggedOut, true);
    assert.equal(sock().ended, true);
    assert.equal(fs.existsSync(transport.authDir), false);
    assert.equal(transport.isConnected(), false);
});

it('logout does not hang when WhatsApp never answers: the session is dropped after the timeout', async (t) => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    sock().logout = () => new Promise(() => {}); // never settles
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const done = transport.logout();
    t.mock.timers.tick(5000);
    await done;
    assert.equal(fs.existsSync(transport.authDir), false);
    assert.equal(transport.isConnected(), false);
});

it('a campaign with an attachment reaches Baileys as an image with the personalised caption', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-baileys-campaign-'));
    const db = new Database(path.join(tmp, 'm.db'));
    const { transport, sock } = makeTransport();
    await transport.connect();
    // Sending levels would hold media until level 4; this is about the media path, not the levels.
    const manager = new CampaignManager(db, transport, { ...DEFAULTS, safetyEnabled: false, rateLimitPerSecond: 1000, pacingMode: 'fixed' });
    const media = { mediaId: 'med_aaaaaaaaaaaa', ...png(), size: 8, filePath: 'x' };
    manager.enqueueContacts([{ name: 'A', phone: '919855550101' }, { name: 'B', phone: '919855550102' }], 'Hi {name}', { media });
    manager.start();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && sock().sends.length < 2) await new Promise((r) => setTimeout(r, 25));
    await manager.shutdown();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.equal(sock().sends.length, 2);
    assert.deepEqual(sock().sends.map((s) => [s.jid, s.content.caption, s.content.mimetype, Buffer.isBuffer(s.content.image)]).sort(), [
        ['919855550101@s.whatsapp.net', 'Hi A', 'image/png', true],
        ['919855550102@s.whatsapp.net', 'Hi B', 'image/png', true],
    ]);
});

it('normalises recipients to jids and parses envelopes', () => {
    assert.equal(toJid('919800000001@c.us'), '919800000001@s.whatsapp.net');
    assert.equal(toJid('123@lid'), '123@lid');
    assert.equal(toJid('abc'), null);
    assert.deepEqual(extractContent({ ephemeralMessage: { message: { extendedTextMessage: { text: 'hi' } } } }), { body: 'hi', replyId: null, mediaType: null });
    assert.deepEqual(extractContent({ documentMessage: { caption: 'doc' } }), { body: 'doc', replyId: null, mediaType: 'document' });
    assert.deepEqual(extractContent({ interactiveResponseMessage: { body: { text: 'Yes' }, nativeFlowResponseMessage: { paramsJson: '{"id":"YES"}' } } }), { body: 'Yes', replyId: 'YES', mediaType: null });
});

it('hands back the provider id without waiting for the "paused" presence, and keeps a receipt that lands meanwhile', async () => {
    const { transport, sock } = makeTransport();
    await transport.connect();
    sock().sendPresenceUpdate = async (state) => {
        if (state !== 'paused') return;
        // The phone answers during the presence round trip; it hangs long enough to prove we do not wait.
        sock().ev.emit('messages.update', [{ key: { id: 'BAE51' }, update: { status: 3 } }]);
        await new Promise((resolve) => setTimeout(resolve, 300));
    };
    const started = Date.now();
    const result = await transport.sendMessage('+91 98000 00001', 'Hello', { typingMs: 1 });
    assert.equal(result.providerId, 'BAE51');
    assert.ok(Date.now() - started < 250, 'sendMessage must not wait on the paused presence');
    await tick();
    assert.equal(transport.getStatus('BAE51'), Status.DELIVERED, 'a late SENT must not overwrite the receipt');
});

it('tags a 429 as RATE_LIMITED, and 3 in an hour turn on the restricted brake', async () => {
    const limit = Object.assign(new Error('rate-overlimit'), { data: 429 });
    const { transport } = makeTransport({ sockOptions: { sendResult: () => { throw limit; } } });
    const restricted = [];
    transport.events.on('restricted', (r) => restricted.push(r));
    await transport.connect();
    for (let i = 0; i < 2; i += 1) {
        await assert.rejects(transport.sendMessage('919800000001', 'x', { registered: true }), (err) => err.code === 'RATE_LIMITED' && err.retryable);
    }
    assert.equal(restricted.length, 0);
    await assert.rejects(transport.sendMessage('919800000001', 'x', { registered: true }), /rate-overlimit/);
    assert.equal(restricted.length, 1);
    assert.equal(restricted[0].code, '429');
});

it('bad session (500) clears the stored login only on the 3rd in a row with no open between', async () => {
    const { transport, socks, sock } = makeTransport();
    const states = [];
    transport.events.on('state', (s) => states.push(s));
    await transport.connect();
    fs.mkdirSync(transport.authDir, { recursive: true });
    // Baileys also says 500 for network and stream errors: one alone reconnects and keeps the login.
    sock().ev.emit('connection.update', closeWith(500, 'bad session'));
    for (let i = 0; i < 5 && socks.length < 2; i += 1) await tick();
    await tick();
    assert.equal(socks.length, 2, 'reconnected');
    assert.equal(fs.existsSync(transport.authDir), true, 'login kept');
    // From here every new socket closes with 500 before it opens (the open above reset the count).
    transport.createSocket = async () => {
        const s = new FakeSock();
        socks.push(s);
        setImmediate(() => s.ev.emit('connection.update', closeWith(500, 'bad session')));
        return s;
    };
    sock().ev.emit('connection.update', closeWith(500, 'bad session'));
    for (let i = 0; i < 50 && states.at(-1)?.state !== 'auth_failure'; i += 1) await tick();
    await tick();
    assert.equal(socks.length, 4, 'the open socket and two failed reconnects');
    assert.equal(fs.existsSync(transport.authDir), false);
    assert.match(states.findLast((s) => s.state === 'auth_failure').detail, /scan/);
    assert.equal(transport.reconnectsLastHour, 2, 'only closes of an open socket are drops');
});

for (const [code, why] of [[411, 'multidevice mismatch']]) {
    it(`${why} (${code}) clears the stored login and asks for a re-scan instead of looping`, async () => {
        const { transport, socks, sock } = makeTransport();
        const states = [];
        transport.events.on('state', (s) => states.push(s));
        await transport.connect();
        fs.mkdirSync(transport.authDir, { recursive: true });
        sock().ev.emit('connection.update', closeWith(code, why));
        await tick();
        await tick();
        assert.equal(socks.length, 1, 'no reconnect');
        assert.equal(fs.existsSync(transport.authDir), false);
        assert.equal(states.at(-1).state, 'auth_failure');
        assert.match(states.at(-1).detail, /scan a new QR/);
        assert.equal(transport.reconnectsLastHour, 0, 'not a drop');
    });
}

it('counts socket drops per login in memory: over 8 in an hour is unstable; a fresh process starts at 0', async () => {
    const { transport, sock } = makeTransport();
    const unstable = [];
    transport.events.on('unstable', (u) => unstable.push(u));
    await transport.connect();
    const drop = async () => {
        sock().ev.emit('connection.update', closeWith(428, 'Connection Closed'));
        await tick();
        await tick();
    };
    for (let i = 0; i < 8; i += 1) await drop();
    assert.equal(transport.reconnectsLastHour, 8);
    assert.equal(unstable.length, 0, '8 is not more than 8');
    sock().ev.emit('connection.update', closeWith(515, 'restart required'));
    await tick();
    await tick();
    assert.equal(transport.reconnectsLastHour, 8, 'a 515 restart is not a drop');
    await drop();
    assert.deepEqual(unstable, [{ reconnects: 9 }]);
    // A new transport on the same login in this process keeps counting; a restarted process (a fresh module) starts at 0.
    const again = new BaileysTransport({ ...DEFAULTS }, { sessionDir: transport.sessionDir });
    assert.equal(again.reconnectsLastHour, 9);
    const restarted = await import(`../src/transports/baileys.js?restart=${Date.now()}`);
    assert.equal(new restarted.BaileysTransport({ ...DEFAULTS }, { sessionDir: transport.sessionDir }).reconnectsLastHour, 0);
    await transport.disconnect();
});

it('reports an unexpected logout, never our own', async () => {
    const { transport, sock } = makeTransport();
    const out = [];
    transport.events.on('logged_out', (e) => out.push(e));
    await transport.connect();
    sock().ev.emit('connection.update', closeWith(401, 'logged out'));
    await tick();
    assert.equal(out.length, 1);

    const own = makeTransport();
    own.transport.events.on('logged_out', (e) => out.push(e));
    await own.transport.connect();
    own.sock().logout = async function logout() { own.sock().ev.emit('connection.update', closeWith(401, 'logged out')); };
    await own.transport.logout();
    assert.equal(out.length, 1);
});

it('mediaCache returns an upload until it expires, and drops the oldest when full', () => {
    const { ttlMs, max } = mediaCache;
    try {
        mediaCache.set('image:/a.png', 'A');
        assert.equal(mediaCache.get('image:/a.png'), 'A');
        mediaCache.ttlMs = -1;
        mediaCache.set('image:/b.png', 'B');
        assert.equal(mediaCache.get('image:/b.png'), undefined);
        mediaCache.ttlMs = ttlMs;
        mediaCache.max = 1;
        mediaCache.set('image:/c.png', 'C');
        assert.equal(mediaCache.entries.size, 1);
        assert.equal(mediaCache.get('image:/c.png'), 'C');
    } finally {
        Object.assign(mediaCache, { ttlMs, max });
        mediaCache.entries.clear();
    }
});

// --- WhatsApp Business catalog: the profile over the socket (raw nodes), products and collections over HTTPS ------

const n = (tag, content, attrs = {}) => ({ tag, attrs, content: typeof content === 'string' ? Buffer.from(content) : content });
const waError = (code, text) => Object.assign(new Error(text), { data: code, output: { statusCode: 500 } });
const product = (id, extra = {}) => ({ id, name: `Item ${id}`, price: '60000', currency: 'INR', is_hidden: 'ISHIDDEN_FALSE', ...extra });
const PROFILE = n('iq', [n('business_profile', [n('profile', [
    n('description', 'Home bakery'), n('address', '12 MG Road'), n('email', 'hi@bakes.test'),
    n('website', 'https://bakes.test'), n('website', 'https://instagram.com/bakes'),
    n('categories', [n('category', 'Bakery', { id: '1' })]),
    n('business_hours', [
        { tag: 'business_hours_config', attrs: { day_of_week: 'mon', mode: 'specific_hours', open_time: '540', close_time: '1080' } },
        { tag: 'business_hours_config', attrs: { day_of_week: 'sun', mode: 'open_24h' } },
    ], { timezone: 'Asia/Kolkata' }),
], { jid: '15550000001@s.whatsapp.net' })])]);

/**
 * A connected transport, `platform` as paired. `answer({ kind, node })` answers both wires: the socket's
 * business_profile query (node = the raw request node) and the HTTPS catalog calls (kind 'product_catalog' or
 * 'collections', node = that request's variables). A thrown waError becomes WhatsApp's GraphQL error body.
 */
async function catalogTransport({ platform, answer }) {
    const queries = [];
    const made = makeTransport({
        createSocket: async () => {
            const sock = new FakeSock();
            sock.authState = { creds: { platform, me: { id: '15550000001:7@s.whatsapp.net', lid: '99887766:7@lid', name: 'Bakes' } } };
            sock.query = async (iq) => {
                const node = iq.content[0];
                queries.push({ kind: node.tag, node });
                return answer({ kind: node.tag, node });
            };
            setImmediate(() => sock.ev.emit('connection.update', { connection: 'open' }));
            return sock;
        },
        catalogFetch: async (url, init) => {
            const sent = JSON.parse(init.body);
            const [kind, node] = Object.entries(sent.variables.request)[0];
            queries.push({ kind, node, url, sent });
            let data;
            try {
                data = await answer({ kind, node });
            } catch (err) {
                if (!err.data) throw err; // a network failure, not an answer
                return { ok: false, status: 400, json: async () => ({ error: { code: err.data, message: err.message } }) };
            }
            return { ok: true, status: 200, json: async () => ({ data: { xwa_answer: kind === 'collections' ? data : { product_catalog: data } } }) };
        },
    });
    const info = await made.transport.connect();
    return { transport: made.transport, info, queries };
}

it('reads the whole catalog over HTTPS: every picture, sale price, review status, collections and the business profile', async () => {
    const { transport, queries } = await catalogTransport({
        platform: 'smba',
        answer: ({ kind, node }) => {
            if (kind === 'business_profile') return PROFILE;
            if (kind === 'collections') {
                return { collections: [
                    { id: 'c1', name: 'Bakes', status_info: { status: 'APPROVED', can_appeal: false }, products: [{ id: 'p1' }, { id: 'p3' }] },
                    { id: 'c2', name: 'Big', products: [{ id: 'p2' }], paging: { after: 'more' } },
                ] };
            }
            if (!node.after) {
                return { products: [
                    product('p1', {
                        description: 'Fudgy', retailer_id: 'BR1', url: 'https://bakes.test/p1', availability: 'in stock',
                        sale_price: { price: '45000' }, status_info: { status: 'REJECTED', can_appeal: true },
                        media: { images: [
                            { request_image_url: 'https://cdn.test/p1-800.jpg', original_image_url: 'https://cdn.test/p1.jpg' },
                            { request_image_url: 'https://cdn.test/p1b-800.jpg' },
                            { original_image_url: 'https://cdn.test/p1c.jpg' },
                        ] },
                    }),
                    product('p2'),
                ], paging: { after: 'CUR1' } };
            }
            assert.equal(node.after, 'CUR1');
            return { products: [product('p3', { is_hidden: 'ISHIDDEN_TRUE' })], paging: { after: null } };
        },
    });
    const catalog = await transport.catalog();
    assert.deepEqual(catalog.products.map((p) => p.id), ['p1', 'p2', 'p3']);
    assert.equal(catalog.truncated, false);
    const [p1, , p3] = catalog.products;
    assert.deepEqual(p1.images, [
        { original: 'https://cdn.test/p1.jpg', requested: 'https://cdn.test/p1-800.jpg' },
        { original: '', requested: 'https://cdn.test/p1b-800.jpg' },
        { original: 'https://cdn.test/p1c.jpg', requested: '' },
    ]);
    assert.deepEqual(
        { price: p1.price, salePrice: p1.salePrice, currency: p1.currency, retailerId: p1.retailerId, url: p1.url, description: p1.description },
        { price: 60000, salePrice: 45000, currency: 'INR', retailerId: 'BR1', url: 'https://bakes.test/p1', description: 'Fudgy' });
    assert.deepEqual([p1.reviewStatus.whatsapp, p1.canAppeal, p1.availability, p1.isHidden], ['REJECTED', true, 'in stock', false]);
    assert.deepEqual([p3.isHidden, p3.salePrice, p3.images], [true, null, []]);
    assert.deepEqual(catalog.collections, [
        { id: 'c1', name: 'Bakes', productIds: ['p1', 'p3'], status: 'APPROVED', canAppeal: false, truncated: false },
        { id: 'c2', name: 'Big', productIds: ['p2'], status: '', canAppeal: false, truncated: true },
    ]);
    assert.deepEqual(catalog.business, {
        name: 'Bakes', description: 'Home bakery', address: '12 MG Road', email: 'hi@bakes.test', category: 'Bakery',
        websites: ['https://bakes.test', 'https://instagram.com/bakes'],
        hours: { timezone: 'Asia/Kolkata', days: [
            { day: 'mon', mode: 'specific_hours', open: '09:00', close: '18:00' },
            { day: 'sun', mode: 'open_24h', open: null, close: null },
        ] },
    });
    // the request WhatsApp Web sends: its endpoint, token and query id, the phone jid (no device part, not the LID)
    const first = queries.find((q) => q.kind === 'product_catalog');
    assert.equal(first.url, 'https://graph.whatsapp.com/graphql/catalog');
    assert.match(first.sent.access_token, /^WA\|/);
    assert.equal(first.sent.doc_id, '30445081048424116');
    assert.equal(first.node.jid, '15550000001@s.whatsapp.net');
    assert.equal(first.node.allow_shop_source, 'ALLOWSHOPSOURCE_TRUE');
    assert.equal(queries.find((q) => q.kind === 'collections').node.biz_jid, '15550000001@s.whatsapp.net');
    // never the socket request WhatsApp no longer answers
    assert.deepEqual([...new Set(queries.filter((q) => !q.url).map((q) => q.kind))], ['business_profile']);
});

it('pages the catalog to its end, and says so when it stops early', async () => {
    let pages = 0;
    const paged = (failAt) => catalogTransport({
        platform: 'smbi',
        answer: ({ kind, node }) => {
            if (kind !== 'product_catalog') return kind === 'collections' ? { collections: [] } : n('iq', []);
            const page = Number(node.after ?? 0);
            pages = page + 1;
            if (page === failAt) throw waError(500, 'internal-server-error');
            return { products: [product(`p${page}`)], paging: { after: page < 6 ? String(page + 1) : null } };
        },
    });
    const all = await (await paged(-1)).transport.catalog();
    assert.equal(all.products.length, 7);
    assert.equal(all.truncated, false);
    assert.equal(pages, 7);
    // a page that fails later keeps what was read
    const part = await (await paged(3)).transport.catalog();
    assert.deepEqual(part.products.map((p) => p.id), ['p0', 'p1', 'p2']);
    assert.equal(part.truncated, true);
    // a cursor that never ends stops at the cap instead of looping
    const endless = await catalogTransport({
        platform: 'smba',
        answer: ({ kind, node }) => {
            if (kind !== 'product_catalog') return kind === 'collections' ? { collections: [] } : n('iq', []);
            const page = Number(node.after ?? 0);
            return { products: [product(`e${page}`)], paging: { after: String(page + 1) } };
        },
    });
    const capped = await endless.transport.catalog();
    assert.equal(capped.products.length, 20);
    assert.equal(capped.truncated, true);
});

it('an account WhatsApp knows by its LID only is asked again by the LID', async () => {
    const { transport, queries } = await catalogTransport({
        platform: 'smba',
        answer: ({ kind, node }) => {
            if (kind === 'business_profile') return PROFILE;
            if (kind === 'collections') return { collections: [] };
            if (!node.jid.endsWith('@lid')) throw waError(400, 'Invalid parameter');
            return { products: [product('p1')] };
        },
    });
    assert.deepEqual((await transport.catalog()).products.map((p) => p.id), ['p1']);
    assert.deepEqual(queries.filter((q) => q.kind === 'product_catalog').map((q) => q.node.jid), ['15550000001@s.whatsapp.net', '99887766@lid']);
    assert.equal(queries.find((q) => q.kind === 'collections').node.biz_jid, '99887766@lid');
});

it('a failing collections call still returns the products', async () => {
    const { transport } = await catalogTransport({
        platform: 'smba',
        answer: ({ kind }) => {
            if (kind === 'collections') throw waError(400, 'bad-request');
            if (kind === 'business_profile') throw new Error('Timed Out');
            return { products: [product('p1')] };
        },
    });
    const catalog = await transport.catalog();
    assert.deepEqual(catalog.products.map((p) => p.id), ['p1']);
    assert.deepEqual(catalog.collections, []);
    assert.equal(catalog.business.name, 'Bakes');
    assert.equal(catalog.business.hours, null);
});

it('a login with no platform on record is a business when WhatsApp has a business profile for it', async () => {
    const business = await catalogTransport({
        platform: undefined,
        answer: ({ kind }) => (kind === 'business_profile' ? PROFILE : kind === 'collections' ? { collections: [] } : { products: [product('p1')] }),
    });
    await tick();
    assert.equal(business.info.accountType, 'business');
    assert.equal(business.queries[0].node.content[0].attrs.jid, '15550000001@s.whatsapp.net');
    assert.equal(business.queries.filter((q) => q.kind === 'business_profile').length, 1, 'asked once as it opens');
    assert.equal((await business.transport.catalog()).products.length, 1);

    // no profile and WhatsApp refuses the catalog: not a business number
    const unknown = await catalogTransport({
        platform: undefined,
        answer: ({ kind }) => {
            if (kind === 'business_profile') return n('iq', [n('business_profile', [])]);
            throw waError(404, 'item-not-found');
        },
    });
    await tick();
    assert.equal(unknown.info.accountType, null);
    await assert.rejects(unknown.transport.catalog(), (err) => err.code === 'not_business');

    // regular WhatsApp by its platform: WhatsApp is not even asked
    const personal = await catalogTransport({ platform: 'android', answer: () => { throw new Error('must not ask'); } });
    assert.equal(personal.info.accountType, 'personal');
    await assert.rejects(personal.transport.catalog(), (err) => err.code === 'not_business');
    assert.equal(personal.queries.length, 0);
});

it('says why WhatsApp refused the catalog', async () => {
    const refusing = (error) => catalogTransport({
        platform: 'smba',
        answer: ({ kind }) => {
            if (kind === 'product_catalog') throw error;
            return kind === 'collections' ? { collections: [] } : n('iq', []);
        },
    });
    await assert.rejects((await refusing(waError(403, 'forbidden'))).transport.catalog(),
        (err) => err.code === 'catalog_failed' && /refused the catalog request \(403 forbidden\)/.test(err.message));
    await assert.rejects((await refusing(waError(429, 'rate-overlimit'))).transport.catalog(),
        (err) => err.code === 'catalog_failed' && /limiting catalog requests/.test(err.message));
    // the HTTPS call itself timing out or failing
    await assert.rejects((await refusing(Object.assign(new Error('aborted'), { name: 'TimeoutError' }))).transport.catalog(),
        (err) => err.code === 'catalog_failed' && /did not answer the catalog request in time/.test(err.message));
    // a business with no catalog yet: empty, not an error
    const empty = await (await refusing(waError(404, 'item-not-found'))).transport.catalog();
    assert.deepEqual(empty.products, []);
    assert.equal(empty.truncated, false);
});

it('creates a catalog product over the same HTTPS catalog endpoint', async () => {
    const saved = process.env.WHATSAPP_CATALOG_WRITE_DOC_ID;
    process.env.WHATSAPP_CATALOG_WRITE_DOC_ID = 'WRITE_DOC_1';
    try {
        const { transport, queries } = await catalogTransport({
            platform: 'smba',
            answer: ({ kind, node }) => {
                const fields = kind === 'product_catalog' ? (node.product_catalog ?? node) : null;
                if (kind === 'product_catalog' && fields?.name) return { id: 'new1', name: fields.name, price: fields.price };
                return { products: [product('p1')], collections: [] };
            },
        });
        const made = await transport.createProduct({ name: 'New item', price: 50, currency: 'INR', url: '', retailerId: '', availability: 'in stock', hidden: false, salePrice: 0 });
        assert.deepEqual(made, { id: 'new1', name: 'New item', price: 50000 });
        const write = queries.find((q) => q.sent.doc_id === 'WRITE_DOC_1');
        assert.ok(write, 'sent a write GraphQL call');
        assert.equal(write.kind, 'product_catalog');
        assert.equal(write.node.biz_jid, '15550000001@s.whatsapp.net');
        assert.equal(write.node.name, 'New item');
        assert.equal(write.node.price, 50000); // thousandths
        assert.equal(write.node.currency, 'INR');
        // pictures: one already on WhatsApp's CDN is kept as it is, and none named means none sent
        assert.equal(write.node.media, undefined);
        await transport.createProduct({ name: 'With photo', price: 50, currency: 'INR', images: [{ url: 'https://media.cdn.whatsapp.net/v/p1.jpg' }] });
        assert.deepEqual(queries.at(-1).node.media, { images: [{ url: 'https://media.cdn.whatsapp.net/v/p1.jpg' }] });
    } finally {
        process.env.WHATSAPP_CATALOG_WRITE_DOC_ID = saved;
    }
});

it('updates a catalog product with its id in the request', async () => {
    const saved = process.env.WHATSAPP_CATALOG_WRITE_DOC_ID;
    process.env.WHATSAPP_CATALOG_WRITE_DOC_ID = 'WRITE_DOC_1';
    try {
        const { transport, queries } = await catalogTransport({
            platform: 'smba',
            answer: ({ kind, node }) => {
                const fields = kind === 'product_catalog' ? (node.product_catalog ?? node) : null;
                return { id: fields?.id, name: fields?.name };
            },
        });
        const made = await transport.updateProduct('p1', { name: 'Renamed', price: 70, currency: 'INR', url: '', retailerId: '', availability: 'in stock', hidden: false, salePrice: 0 });
        assert.deepEqual(made, { id: 'p1', name: 'Renamed' });
        const write = queries.find((q) => q.sent.doc_id === 'WRITE_DOC_1');
        assert.equal(write.node.id, 'p1');
        assert.equal(write.node.name, 'Renamed');
        assert.equal(write.node.price, 70000);
    } finally {
        process.env.WHATSAPP_CATALOG_WRITE_DOC_ID = saved;
    }
});

it('deletes a catalog product with the delete doc id', async () => {
    const savedWrite = process.env.WHATSAPP_CATALOG_WRITE_DOC_ID;
    const savedDelete = process.env.WHATSAPP_CATALOG_DELETE_DOC_ID;
    process.env.WHATSAPP_CATALOG_WRITE_DOC_ID = 'WRITE_DOC_1';
    process.env.WHATSAPP_CATALOG_DELETE_DOC_ID = 'DELETE_DOC_1';
    try {
        const { transport, queries } = await catalogTransport({
            platform: 'smba',
            answer: ({ kind, node }) => {
                const fields = kind === 'product_catalog' ? (node.product_catalog ?? node) : null;
                return { deleted: true, id: fields?.id };
            },
        });
        const made = await transport.deleteProduct('p1');
        assert.deepEqual(made, { deleted: true, id: 'p1' });
        const del = queries.find((q) => q.sent.doc_id === 'DELETE_DOC_1');
        assert.ok(del, 'sent a delete GraphQL call');
        assert.equal(del.node.id, 'p1');
        assert.equal(del.node.biz_jid, '15550000001@s.whatsapp.net');
    } finally {
        process.env.WHATSAPP_CATALOG_WRITE_DOC_ID = savedWrite;
        process.env.WHATSAPP_CATALOG_DELETE_DOC_ID = savedDelete;
    }
});

it('refuses catalog writes when not connected', async () => {
    const { transport } = await catalogTransport({ platform: 'smba', answer: () => ({ products: [] }) });
    transport.connected = false;
    transport.sock = null;
    await assert.rejects(transport.createProduct({ name: 'x', price: 1, currency: 'INR', url: '', retailerId: '', availability: 'in stock', hidden: false, salePrice: 0 }),
        (err) => err.code === 'not_connected');
});

it('refuses catalog writes on a personal number', async () => {
    const saved = process.env.WHATSAPP_CATALOG_WRITE_DOC_ID;
    process.env.WHATSAPP_CATALOG_WRITE_DOC_ID = 'WRITE_DOC_1';
    try {
        const { transport } = await catalogTransport({ platform: 'android', answer: () => ({ products: [] }) });
        await assert.rejects(transport.createProduct({ name: 'x', price: 1, currency: 'INR', url: '', retailerId: '', availability: 'in stock', hidden: false, salePrice: 0 }),
            (err) => err.code === 'not_business');
    } finally {
        process.env.WHATSAPP_CATALOG_WRITE_DOC_ID = saved;
    }
});

it('refuses catalog writes when the write doc id is not configured', async () => {
    const saved = process.env.WHATSAPP_CATALOG_WRITE_DOC_ID;
    process.env.WHATSAPP_CATALOG_WRITE_DOC_ID = '';
    try {
        const { transport } = await catalogTransport({ platform: 'smba', answer: () => ({ products: [] }) });
        await assert.rejects(transport.createProduct({ name: 'x', price: 1, currency: 'INR', url: '', retailerId: '', availability: 'in stock', hidden: false, salePrice: 0 }),
            (err) => err.code === 'catalog_failed' && /not configured/.test(err.message));
    } finally {
        process.env.WHATSAPP_CATALOG_WRITE_DOC_ID = saved;
    }
});

it('ownJid is the phone jid without the device, the LID only as a last resort', () => {
    assert.equal(ownJid({ user: { id: '15550000001:7@s.whatsapp.net' } }), '15550000001@s.whatsapp.net');
    assert.equal(ownJid({ authState: { creds: { me: { id: '99887766:3@lid' } } }, user: { id: '15550000001:7@s.whatsapp.net' } }), '15550000001@s.whatsapp.net');
    assert.equal(ownJid({ user: { id: '99887766:3@lid' } }), '99887766@lid');
    assert.equal(ownJid({}), '');
});

it('a Disconnect while the socket is being made ends that socket: it never goes live (TR2)', async () => {
    let release;
    const made = new Promise((resolve) => { release = resolve; });
    const socks = [];
    const transport = new BaileysTransport({ ...DEFAULTS }, {
        sessionDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-baileys-')),
        createSocket: async () => {
            await made; // the version fetch and login read take seconds in real life
            const sock = new FakeSock();
            socks.push(sock);
            setImmediate(() => sock.ev.emit('connection.update', { connection: 'open' }));
            return sock;
        },
        setTimeoutFn: (fn) => setTimeout(fn, 0),
        randomFn: () => 0,
    });
    const connecting = transport.connect();
    await tick();
    await transport.disconnect();
    release();
    await assert.rejects(connecting, /closed while it started/);
    assert.equal(transport.isConnected(), false);
    assert.equal(socks[0].ended ?? socks[0].closed ?? true, true);
});

it('a ban found while reconnecting is reported once, as a ban (TR10)', async () => {
    let n = 0;
    const transport = new BaileysTransport({ ...DEFAULTS }, {
        sessionDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-baileys-')),
        createSocket: async () => {
            const sock = new FakeSock();
            n += 1;
            const first = n === 1;
            setImmediate(() => sock.ev.emit('connection.update', first ? { connection: 'open' } : closeWith(403, 'forbidden')));
            return sock;
        },
        setTimeoutFn: (fn) => setTimeout(fn, 0),
        randomFn: () => 0,
    });
    const states = [];
    transport.events.on('state', (s) => states.push(s.state));
    await transport.connect();
    transport.sock.ev.emit('connection.update', closeWith(408, 'timed out'));
    for (let i = 0; i < 50 && !states.includes('banned'); i += 1) await tick();
    await tick();
    assert.equal(states.filter((s) => s === 'banned').length, 1);
    assert.ok(!states.includes('auth_failure'), states.join(', '));
});
