/**
 * Runs in WhatsApp Web's own page (manifest "world": "MAIN"), just before wppconnect-wa.js (wa-js 4.8.5,
 * https://github.com/wppconnect-team/wa-js), which exposes WhatsApp Web's own send functions as `WPP`. WhatsApp Web's
 * message box cannot make buttons, lists or carousels; these can, as WhatsApp's own tappable messages, in the shapes
 * the linked number sends (server/src/transports/baileys.js #deliverNativeFlow, #deliverCarouselNative).
 *
 * content.js asks through window.postMessage ({ wuzieAsk: id, type: 'ready' | 'typing' | 'send', ... }) and gets
 * { wuziePage: id, ready }, { wuziePage: id } (typing done), { wuziePage: id, id } or { wuziePage: id, error } back.
 */

// Read by wa-js as it loads: no Google Analytics from the user's WhatsApp tab.
window.WPPConfig = { disableGoogleAnalytics: true };

window.addEventListener('message', async (event) => {
    const { wuzieAsk: id, type, ...ask } = event.data ?? {};
    if (event.source !== window || !id) return;
    let answer;
    try {
        answer = type === 'ready' ? { ready: await ready() } : type === 'typing' ? await typing(ask) : await send(ask);
    } catch (err) {
        answer = { error: String(err?.message ?? err).slice(0, 300) };
    }
    window.postMessage({ wuziePage: id, ...answer }, location.origin);
});

/**
 * True once wa-js found WhatsApp's modules and its main connection. False if not in 90 s: after a hard refresh it all
 * loads from the network, and 30 s ran out (content.js then refreshes again).
 */
let readiness = null;
function ready() {
    readiness ??= new Promise((resolve) => {
        if (!window.WPP) return resolve(false);
        if (WPP.isFullReady) return resolve(true);
        setTimeout(() => resolve(Boolean(WPP.isFullReady)), 90_000);
        WPP.loader.onFullReady(() => resolve(true));
    });
    return readiness;
}

/** "typing…" in this person's chat for `ms`, then back to idle, as a person writing. Only looks: a failure just waits. */
async function typing({ phone, ms }) {
    try {
        const chat = await WPP.chat.find(`${phone}@c.us`);
        await WPP.chat.markIsComposing(chat.id, ms);
    } catch {
        await new Promise((resolve) => setTimeout(resolve, ms));
    }
    return {};
}

const BUTTON = {
    reply: (b) => ({ id: b.id, text: b.title }),
    url: (c) => ({ url: c.value, text: c.title }),
    call: (c) => ({ phoneNumber: c.value, text: c.title }),
    copy: (c) => ({ code: c.value, text: c.title }),
};

/** Resolves to the sent message's id, or throws why WhatsApp did not take it (all it said: ERROR_UNKNOWN alone is no clue). */
async function sent(sending) {
    const out = await sending;
    const { messageSendResult: result, failureReason, failureErrorName } = out?.sendMsgResult ?? {};
    if (result && result !== 'OK') {
        console.warn('[Wuzie Sender] WhatsApp did not send it', out);
        throw new Error(`WhatsApp did not send it (${[result, failureReason, failureErrorName].filter(Boolean).join(', ')}).`);
    }
    return out?.id ?? null;
}

/**
 * One person's message: `interactive` is the campaign's block personalised by the server (messaging/interactive.js),
 * `file` the campaign's attachment ({ name, type, data }), `cards` each carousel image by its mediaId (data URLs).
 * Never the typed menu instead: a refusal is an error (the user wants the real thing or a clear failure).
 */
async function send({ phone, text, interactive: m, file, cards }) {
    // A page loaded on the chat can be asked before wa-js is up.
    if (!await ready()) throw new Error('WhatsApp Web did not load its buttons. Refresh this tab, then press Resume.');
    const found = await WPP.contact.queryWidExists(`${phone}@c.us`);
    if (!found) throw new Error('This number is not on WhatsApp.');
    // WhatsApp's server refuses these to the sender's own number (ERROR_UNKNOWN, message_sent_ack_error); text goes.
    if (found.wid.user === WPP.conn.getMyUserId()?.user) {
        throw new Error('This is the WhatsApp number sending the campaign: WhatsApp does not deliver buttons, lists or carousels to yourself.');
    }
    const to = found.wid;
    // A list has no header for a picture, so its attachment (or audio, with anything) goes first, on its own.
    const first = Boolean(file) && m.type !== 'carousel' && (m.type === 'list' || String(file.type).startsWith('audio/'));
    if (first) await sent(WPP.chat.sendFileMessage(to, file.data, { type: 'auto-detect', filename: file.name }));
    // As the linked number's native carousel: the cards carry the pictures, so the attachment is not sent.
    const header = first || m.type === 'carousel' ? null : file;
    return { id: await sendInteractive(to, text, m, header, cards) };
}

/** Buttons, a list or a carousel as WhatsApp's own; `file` (buttons only) rides as their header. */
async function sendInteractive(to, text, m, file, cards) {
    if (m.type === 'carousel') {
        return sent(WPP.chat.sendCarouselMessage(to, {
            body: text,
            cards: m.carousel.cards.map((c, i) => {
                if (!cards?.[c.mediaId]) throw new Error(`The picture of card ${i + 1} is missing.`);
                return {
                    image: cards[c.mediaId], description: c.text ?? '',
                    buttons: m.carousel.kind === 'url' ? c.cta.map(BUTTON.url) : c.buttons.map(BUTTON.reply),
                };
            }),
        }));
    }

    if (m.type === 'list') {
        return sent(WPP.chat.sendListMessage(to, {
            buttonText: m.list.button, description: text, title: m.header, footer: m.footer,
            sections: m.list.sections.map((s) => ({
                title: s.title ?? '',
                rows: s.rows.map((r) => ({ rowId: r.id, title: r.title, description: r.description ?? '' })),
            })),
        }));
    }
    const buttons = m.type === 'buttons' ? m.buttons.map(BUTTON.reply) : m.cta.map((c) => (BUTTON[c.kind] ?? BUTTON.url)(c));
    if (file) {
        // One header only: a title beside a picture goes into the text, in bold (as the linked number does).
        const type = String(file.type ?? '');
        return sent(WPP.chat.sendFileMessage(to, file.data, {
            type: type.startsWith('image/') ? 'image' : type.startsWith('video/') ? 'video' : 'document',
            filename: file.name, mimetype: type, buttons, footer: m.footer,
            caption: m.header ? `*${m.header}*\n\n${text}` : text,
        }));
    }
    return sent(WPP.chat.sendTextMessage(to, text, { buttons, title: m.header, footer: m.footer }));
}
