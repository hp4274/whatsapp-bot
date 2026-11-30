// node --test extension/   (from the repo root) - page.js hands each interactive block to wa-js in the shape it takes.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { it } from 'node:test';
import vm from 'node:vm';

function load() {
    const calls = [];
    const answers = [];
    let listener;
    const reply = (name) => async (...args) => {
        calls.push([name, ...args]);
        return { id: `m${calls.length}`, sendMsgResult: { messageSendResult: 'OK' } };
    };
    const sandbox = {
        location: { origin: 'https://web.whatsapp.com' },
        addEventListener: (type, fn) => { listener = fn; },
        postMessage: (data) => answers.push(data),
        WPP: {
            isFullReady: true,
            // A Wid: its number in `user`; serialised as "wid:<id>" so the calls read plainly.
            contact: { queryWidExists: async (id) => (id.startsWith('000') ? null : { wid: { user: id.split('@')[0], toJSON: () => `wid:${id}` } }) },
            conn: { getMyUserId: () => ({ user: '919811111111' }) },
            chat: Object.fromEntries(['sendTextMessage', 'sendFileMessage', 'sendListMessage', 'sendCarouselMessage'].map((n) => [n, reply(n)])),
        },
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(new URL('./page.js', import.meta.url), 'utf8'), sandbox);
    const win = vm.runInContext('window', sandbox); // the page's own `window`, what event.source is checked against
    const ask = async (type, detail = {}) => {
        await listener({ source: win, data: { wuzieAsk: 'q', type, ...detail } });
        return JSON.parse(JSON.stringify(answers.at(-1))); // out of the vm's realm, for deepEqual
    };
    return { ask, calls: () => JSON.parse(JSON.stringify(calls)), sandbox };
}

const image = { name: 'a.jpg', type: 'image/jpeg', data: 'data:image/jpeg;base64,AA' };

it('reply buttons, with a picture as their header and the title in bold', async () => {
    const page = load();
    assert.deepEqual(await page.ask('ready'), { wuziePage: 'q', ready: true });
    assert.equal(page.sandbox.WPPConfig.disableGoogleAnalytics, true);
    const answer = await page.ask('send', {
        phone: '919800000001', text: 'Hi Asha', file: image,
        interactive: { type: 'buttons', header: 'Offer', footer: 'Shop', buttons: [{ id: 'YES', title: 'Yes' }, { id: 'NO', title: 'No' }] },
    });
    assert.deepEqual(answer, { wuziePage: 'q', id: 'm1' });
    assert.deepEqual(page.calls(), [['sendFileMessage', 'wid:919800000001@c.us', image.data, {
        type: 'image', filename: 'a.jpg', mimetype: 'image/jpeg', footer: 'Shop', caption: '*Offer*\n\nHi Asha',
        buttons: [{ id: 'YES', text: 'Yes' }, { id: 'NO', text: 'No' }],
    }]]);
});

it('link, call and copy buttons on a text message', async () => {
    const page = load();
    await page.ask('send', {
        phone: '91', text: 'Hi', file: null,
        interactive: { type: 'cta', header: 'T', cta: [{ kind: 'url', title: 'Open', value: 'https://x.in' }, { kind: 'call', title: 'Call', value: '+91 98' }] },
    });
    assert.deepEqual(page.calls(), [['sendTextMessage', 'wid:91@c.us', 'Hi', {
        title: 'T', buttons: [{ url: 'https://x.in', text: 'Open' }, { phoneNumber: '+91 98', text: 'Call' }],
    }]]);
    await page.ask('send', { phone: '91', text: 'Hi', interactive: { type: 'cta', cta: [{ kind: 'copy', title: 'Code', value: 'C10' }] } });
    assert.deepEqual(page.calls()[1][3].buttons, [{ code: 'C10', text: 'Code' }]);
});

it('a list, its attachment first (a list has no header)', async () => {
    const page = load();
    await page.ask('send', {
        phone: '91', text: 'Pick', file: image,
        interactive: { type: 'list', list: { button: 'Menu', sections: [{ title: 'A', rows: [{ id: 'R1', title: 'One' }, { id: 'R2', title: 'Two', description: 'd' }] }] } },
    });
    const [first, list] = page.calls();
    assert.deepEqual(first, ['sendFileMessage', 'wid:91@c.us', image.data, { type: 'auto-detect', filename: 'a.jpg' }]);
    assert.deepEqual(list, ['sendListMessage', 'wid:91@c.us', {
        buttonText: 'Menu', description: 'Pick',
        sections: [{ title: 'A', rows: [{ rowId: 'R1', title: 'One', description: '' }, { rowId: 'R2', title: 'Two', description: 'd' }] }],
    }]);
});

it('a carousel from its pictures by mediaId; a missing picture or number is an error', async () => {
    const page = load();
    const carousel = {
        kind: 'reply',
        cards: [{ mediaId: 'p1', text: 'Red', buttons: [{ id: 'BUY_1', title: 'Buy' }] }, { mediaId: 'p2', text: 'Blue', buttons: [{ id: 'BUY_2', title: 'Buy' }] }],
    };
    const cards = { p1: 'data:image/png;base64,AQ', p2: 'data:image/png;base64,Ag' };
    await page.ask('send', { phone: '91', text: 'Look', file: image, cards, interactive: { type: 'carousel', carousel } });
    assert.deepEqual(page.calls(), [['sendCarouselMessage', 'wid:91@c.us', {
        body: 'Look',
        cards: [
            { image: cards.p1, description: 'Red', buttons: [{ id: 'BUY_1', text: 'Buy' }] },
            { image: cards.p2, description: 'Blue', buttons: [{ id: 'BUY_2', text: 'Buy' }] },
        ],
    }]], 'the cards carry the pictures: no separate attachment');

    assert.match((await page.ask('send', { phone: '91', text: 'x', cards: { p1: cards.p1 }, interactive: { type: 'carousel', carousel } })).error, /card 2/);
    assert.match((await page.ask('send', { phone: '000', text: 'x', interactive: { type: 'cta', cta: [] } })).error, /not on WhatsApp/);
});

it('a carousel WhatsApp refuses is an error with its reason, and no text goes instead', async () => {
    const page = load();
    page.sandbox.console = { warn() {} };
    page.sandbox.WPP.chat.sendCarouselMessage = async () => (
        { id: 'c', sendMsgResult: { messageSendResult: 'ERROR_UNKNOWN', failureReason: 'message_sent_ack_error' } });
    const carousel = { kind: 'reply', cards: [{ mediaId: 'p1', text: 'Red', buttons: [{ id: 'B', title: 'Buy' }] }] };
    const answer = await page.ask('send', {
        phone: '91', text: 'Look', menu: 'typed menu', cards: { p1: 'data:image/png;base64,AQ' }, interactive: { type: 'carousel', carousel },
    });
    assert.equal(answer.error, 'WhatsApp did not send it (ERROR_UNKNOWN, message_sent_ack_error).');
    assert.deepEqual(page.calls(), [], 'no text message, no file');
});

it('to the sending number itself: a clear error, nothing sent (WhatsApp refuses these to yourself)', async () => {
    const page = load();
    const answer = await page.ask('send', { phone: '919811111111', text: 'Hi', interactive: { type: 'buttons', buttons: [{ id: 'Y', title: 'Yes' }] } });
    assert.match(answer.error, /yourself/);
    assert.deepEqual(page.calls(), []);
});

it('typing: "typing…" in the person\'s chat for the time asked; a failure only waits', async () => {
    const page = load();
    const seen = [];
    page.sandbox.setTimeout = setTimeout;
    page.sandbox.WPP.chat.find = async (id) => ({ id: `chat:${id}` });
    page.sandbox.WPP.chat.markIsComposing = async (chatId, ms) => { seen.push([chatId, ms]); };
    assert.deepEqual(await page.ask('typing', { phone: '91', ms: 4000 }), { wuziePage: 'q' });
    assert.deepEqual(seen, [['chat:91@c.us', 4000]]);

    page.sandbox.WPP.chat.find = async () => { throw new Error('chat_not_found'); };
    const started = Date.now();
    assert.deepEqual(await page.ask('typing', { phone: '91', ms: 30 }), { wuziePage: 'q' });
    assert.ok(Date.now() - started >= 25, 'still waits the time');
});

it('sends nothing until wa-js is up', async () => {
    const page = load();
    page.sandbox.WPP = undefined;
    const answer = await page.ask('send', { phone: '91', text: 'Hi', interactive: { type: 'buttons', buttons: [{ id: 'Y', title: 'Yes' }] } });
    assert.match(answer.error, /did not load its buttons/);
});
