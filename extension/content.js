/**
 * Sends the job (popup.js) from this WhatsApp Web tab, one person at a time:
 * open web.whatsapp.com/send?phone=… (a full page load each time, so a reload or a crash just carries on from
 * job.index), wait for the chat, press Send, record the result on Wuzie (background.js), wait a random gap, next.
 * Buttons, lists and carousels: their chat opens as usual, "typing…" shows for a random few seconds, then page.js
 * sends them as WhatsApp's own (sendNative); never the typed menu instead.
 *
 * Everything that reads WhatsApp's page is in SELECTORS. When WhatsApp changes its page, that is what to fix.
 * shortcut: one sending tab is assumed; WhatsApp Web itself only lets one tab be active ("Use here").
 */

const SELECTORS = {
    /** The chat list: present once WhatsApp Web is signed in. */
    signedIn: '#side, #pane-side',
    /** The message box of the open chat (#main; the chat search box lives in #side). */
    compose: 'footer div[contenteditable="true"], #main div[contenteditable="true"][role="textbox"]',
    /** By icon first: the aria-label is in the user's language. */
    send: '[data-icon="send"], [data-icon="wds-ic-send-filled"], [data-icon="send-light"], [data-testid="send"], '
        + '[data-testid="compose-btn-send"], button[aria-label="Send"]',
    /** The caption box on the attachment preview. */
    caption: 'div[contenteditable="true"][aria-placeholder*="caption" i], div[contenteditable="true"][aria-label*="caption" i]',
    /** "Phone number shared via url is invalid" and other popups. */
    dialog: 'div[role="dialog"], div[data-animate-modal-popup="true"]',
    /** The clock on a message that has not left yet. */
    pending: 'span[data-icon="msg-time"]',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** What the sender is doing, in the console ([Wuzie Sender]) and on the bar, so a stuck step shows itself. */
let stepNote = '';
function trace(note, detail) {
    stepNote = note;
    console.info('[Wuzie Sender]', note, detail ?? '');
    if (overlay) overlay.querySelector('small').textContent = note;
}
const random = (lo, hi) => lo + Math.random() * (hi - lo);
/** Before each button, list or carousel: "typing…" in the chat for a random time, as a person writing. Never a fixed wait. */
const TYPING_MS = [3_000, 9_000];
/** A break about every job.breakEvery sends (a quarter either way), about job.breakMinutes long (a third either way),
 *  as a person stepping away; WhatsApp Web is reloaded at its start for a fresh session. Both are the super admin's
 *  (admin Campaigns page); a job from an older Wuzie has neither and takes these. */
const breakEvery = (job) => Math.round(random(0.75, 1.25) * (job.breakEvery ?? 20));
const breakMs = (job) => random(0.67, 1.33) * (job.breakMinutes ?? 3) * 60_000;

/** Resolves to the first element matching `selector` (or passing `test`), or null after `ms`. */
async function waitFor(selector, ms, test = () => true) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const el = [...document.querySelectorAll(selector)].find(test);
        if (el) return el;
        await sleep(250);
    }
    return null;
}

// ---------------------------------------------------------------- job state --
async function readJob() {
    return (await chrome.storage.local.get('job')).job ?? null;
}

/** Read-modify-write, so a Stop pressed in the popup meanwhile is never overwritten. */
async function patchJob(id, fn) {
    const job = await readJob();
    if (!job || job.id !== id) return null;
    // When it last moved: a send found running long after (the tab was closed) asks before carrying on (EXT5).
    const next = { ...job, ...fn(job), touchedAt: Date.now() };
    if (job.state === 'stopped') next.state = 'stopped';
    await chrome.storage.local.set({ job: next });
    return next;
}

/** Sends the unrecorded results to Wuzie. A failure pauses the job: nothing more goes out unrecorded. */
async function flush(job) {
    if (!job?.unreported.length) return job;
    const batch = job.unreported.slice(0, 50);
    const res = await chrome.runtime.sendMessage({
        type: 'report', results: batch, campaignId: job.campaignId ?? null, channelId: job.channelId ?? null,
    }).catch(() => null);
    if (!res?.ok) return patchJob(job.id, () => ({ state: 'paused', error: res?.error ?? 'Could not record the sends on Wuzie.' }));
    // A dashboard campaign answers with its status: stopped (or finished) on the website ends the send here too.
    const ended = job.campaignId != null && res.status && res.status !== 'running';
    return patchJob(job.id, (j) => ({
        unreported: j.unreported.slice(batch.length),
        left: res.left ?? null,
        ...(res.left === 0 && j.index < j.contacts.length && { state: 'stopped', error: res.reason }),
        ...(ended && j.index < j.contacts.length && { state: 'stopped', error: res.reason || 'Stopped on the Wuzie website.' }),
    }));
}

// ------------------------------------------------------------------ sending --
let busy = false;
/** This tab's id (background.js), so only one WhatsApp Web tab sends a job. */
const myTab = chrome.runtime.sendMessage({ type: 'tabId' }).then((r) => r?.id ?? null, () => null);
/** How long the sending tab may be quiet before another tab takes the job over (a closed tab, a crashed one). */
const TAB_IDLE_MS = 5 * 60_000;
/** Set once this page has looked for a send that stopped moving while WhatsApp Web was closed. */
let checkedStale = false;
/** A running send that has not moved for this long was cut short (the tab or Chrome closed): it waits for Resume. */
const STALE_MS = 30 * 60_000;
/** A tick asked for while one ran (a send started or resumed meanwhile): it runs once that one ends. */
let again = false;

async function tick() {
    if (busy) {
        again = true;
        return;
    }
    busy = true;
    try {
        if (!checkedStale) {
            checkedStale = true;
            const job = await readJob();
            if (job?.state === 'running' && job.touchedAt && Date.now() - job.touchedAt > STALE_MS) {
                await patchJob(job.id, () => ({ state: 'paused', error: 'Paused while WhatsApp Web was closed. Press Resume to carry on.' }));
                return;
            }
        }
        await step();
    } catch (err) {
        // Reloading or updating the extension cuts this tab's copy off (chrome.storage is gone) until it is refreshed.
        if (!chrome.runtime?.id) return trace('Wuzie Sender was updated: refresh this tab to carry on sending.');
        trace(`Error: ${err.message}`, err);
        const job = await readJob();
        if (job) await patchJob(job.id, () => ({ state: 'paused', error: `Something went wrong: ${err.message}` }));
    } finally {
        busy = false;
        if (chrome.runtime?.id) renderOverlay(await readJob());
        if (again) {
            again = false;
            setTimeout(tick, 0);
        }
    }
}

async function step() {
    let job = await flush(await readJob());
    renderOverlay(job);
    if (job) trace(`Job ${job.state}`, { index: job.index, current: job.current, error: job.error });
    if (!job || job.state !== 'running') return;
    // One tab sends. Another WhatsApp Web tab only shows the bar: two ran the same person, and one with WhatsApp's
    // "Use here" screen paused the send asking to sign in (EXT7). A sending tab gone quiet for TAB_IDLE_MS is taken over.
    const me = await myTab;
    if (me != null && job.tabId != null && job.tabId !== me && Date.now() - (job.touchedAt ?? 0) < TAB_IDLE_MS) return;
    if (me != null && job.tabId !== me) job = await patchJob(job.id, () => ({ tabId: me }));
    if (!job) return;
    if (job.index >= job.contacts.length) {
        await patchJob(job.id, () => ({ state: 'done' }));
        return;
    }
    if (job.left !== null && job.left <= 0) {
        await patchJob(job.id, () => ({ state: 'stopped', error: 'Your business has no messages left this period.' }));
        return;
    }
    if (!await waitFor(SELECTORS.signedIn, 60_000)) {
        await patchJob(job.id, () => ({ state: 'paused', error: 'Sign in to WhatsApp Web in this tab (scan the QR with your phone), then press Resume.' }));
        return;
    }

    const contact = job.contacts[job.index];
    // Back from the page load that opens this person's chat. Not read from the address: WhatsApp rewrites
    // /send?phone=… to / as soon as the chat opens, and reading it sent the script round in circles, drafting forever.
    const mine = job.current?.phone === contact.phone ? job.current : null;
    const arrived = Boolean(mine?.loading);
    trace(`Person ${job.index + 1} of ${job.contacts.length}: +${contact.phone}`, { arrived, url: location.href });
    // Buttons, a list or a carousel go as WhatsApp's own through page.js (wa-js) once it is up on this page: 90 s, as
    // after a reload it all loads from the network. Never the typed menu instead (the user's choice).
    const native = Boolean(contact.native)
        && (arrived || await (nativeReady ??= askPage('ready', {}, 95_000).then((a) => a.ready === true)));
    if (arrived) {
        job = await patchJob(job.id, (j) => ({ current: { ...j.current, loading: false } }));
    } else {
        // The gap between messages, counted from the last send even across a reload.
        if (job.nextAt - Date.now() > 60_000) trace(`Short break, carrying on at ${new Date(job.nextAt).toLocaleTimeString()}`);
        while (Date.now() < job.nextAt) {
            await sleep(1000);
            job = await readJob();
            if (job?.state !== 'running') return;
        }
        // A dashboard campaign's text comes written by the server; a CSV send's is written here.
        // Message variants (job.texts) take turns at random.
        const texts = job.texts ?? [job.text];
        const draft = contact.text ?? wuzie.personalize(texts[Math.floor(Math.random() * texts.length)], contact.context);
        job = await patchJob(job.id, () => ({ current: { phone: contact.phone, text: draft } }));
        // The campaign's report shows this person as Sending while their chat opens. Its answer is the campaign's
        // status: Stop pressed on the website during the gap ends the send here, before this person (EXT2).
        if (job.campaignId != null && contact.messageId) {
            const res = await chrome.runtime.sendMessage({
                type: 'report', results: [{ messageId: contact.messageId, status: 'SENDING' }],
                campaignId: job.campaignId, channelId: job.channelId ?? null,
            }).catch(() => null);
            if (res?.ok && res.status && res.status !== 'running') {
                await patchJob(job.id, () => ({ state: 'stopped', error: res.reason || 'Stopped on the Wuzie website.' }));
                return;
            }
            // They opted out since the send started: Wuzie cancelled their row, so they are left out.
            if (res?.ok && res.skipped?.includes(contact.messageId)) {
                trace('Skipped: they opted out');
                await patchJob(job.id, (j) => ({ index: j.index + 1, current: null }));
                return void setTimeout(tick, 0);
            }
        }
        if (contact.native && !native) {
            // wa-js did not come up on this page: the send pauses (no automatic refresh, the user's choice), never the
            // typed menu instead. Resume after refreshing WhatsApp Web carries on with this person.
            await patchJob(job.id, () => ({
                state: 'paused',
                error: 'WhatsApp Web did not load the buttons. Refresh WhatsApp Web, then press Resume.',
            }));
            return;
        }
        const { text } = job.current;
        // With an attachment the text goes in its caption instead of the message box; page.js sends a native one.
        const prefill = native || job.file || !text ? '' : `&text=${encodeURIComponent(text)}`;
        trace('Opening the chat');
        if (!await openChat(contact.phone, prefill)) {
            trace('Opening the chat by reloading the page');
            await patchJob(job.id, (j) => ({ current: { ...j.current, loading: true } }));
            location.href = `https://web.whatsapp.com/send?phone=${contact.phone}${prefill}`;
            return; // the page reloads; this script runs again there
        }
    }

    const result = await sendHere(job, contact, job.current.text, native);
    // Stopped, or replaced by another send, while this person's chat opened: nothing went yet, so nothing is counted.
    const live = await readJob();
    if (live?.id !== job.id || live.state !== 'running') return void setTimeout(tick, 0);
    const sent = result.status === 'SENT';
    // A job without a break count yet takes its first after about breakEvery sends.
    const resting = (job.sinceBreak ?? 0) + 1 >= (job.breakAt ?? job.breakEvery ?? 20);
    const gap = resting ? breakMs(job) : random(job.gapMin, job.gapMax) * 1000;
    // Counted before the send (below, in result.send): a reload right after Send must not send it twice.
    job = await patchJob(job.id, (j) => ({
        index: j.index + 1, current: null, nextAt: Date.now() + gap,
        sinceBreak: resting ? 0 : (j.sinceBreak ?? 0) + 1,
        breakAt: resting || !j.breakAt ? breakEvery(j) : j.breakAt,
        sent: j.sent + (sent ? 1 : 0), failed: j.failed + (sent ? 0 : 1),
        unreported: [...j.unreported, {
            messageId: contact.messageId, phone: contact.phone, name: contact.name, message: job.current.text,
            status: result.status, error: result.error,
        }],
    }));
    if (job && result.send) { // null: the job was replaced in the instant since the check above, so nothing goes
        // Counted as sent above (before pressing, so a reload never sends twice); corrected if WhatsApp did not take it.
        const error = await result.send();
        if (error) {
            job = await patchJob(job.id, (j) => ({
                sent: j.sent - 1, failed: j.failed + 1,
                unreported: j.unreported.map((u, i) => (i === j.unreported.length - 1 ? { ...u, status: 'FAILED', error } : u)),
            }));
        }
        await sleep(1500);
        // Give the message time to leave before the next page load; WhatsApp keeps a pending one anyway.
        const end = Date.now() + 15_000;
        while (document.querySelector(SELECTORS.pending) && Date.now() < end) await sleep(500);
    }
    job = await flush(job);
    if (resting && job?.state === 'running' && job.index < job.contacts.length) {
        // A fresh WhatsApp Web session for the next stretch. The root, not reload(): the address may still be the last
        // person's /send?phone=…&text=…. The wait carries on after the load (nextAt).
        trace('Short break: refreshing WhatsApp Web');
        location.href = 'https://web.whatsapp.com/';
        return;
    }
    setTimeout(tick, 0);
}

/**
 * The message box that was up when the last chat was opened: the previous person's. WhatsApp keeps it mounted behind
 * its "Starting chat" popup, so nothing may be typed or pasted into it for this person (EXT1). Null after a page load.
 */
let previousBox = null;

/**
 * Opens the chat without reloading the page: clicks a WhatsApp link, which WhatsApp Web opens in place, as it does
 * for a link in a message. Answers false when no chat (or "invalid number" popup) appeared, so the caller falls back
 * to a page load. shortcut: relies on WhatsApp handling that click and swapping the message box per chat; the
 * fallback keeps it sending, just with a reload each time.
 */
async function openChat(phone, prefill) {
    const before = document.querySelector(SELECTORS.compose);
    previousBox = before;
    const link = document.createElement('a');
    link.href = `https://api.whatsapp.com/send?phone=${phone}${prefill}`;
    link.hidden = true;
    // If WhatsApp does not take the click, it must not navigate this tab to api.whatsapp.com either.
    const block = (event) => event.target === link && event.preventDefault();
    window.addEventListener('click', block);
    (document.querySelector(SELECTORS.signedIn) ?? document.body).append(link);
    link.click();
    link.remove();
    window.removeEventListener('click', block);
    return Boolean(await waitFor(`${SELECTORS.compose}, ${SELECTORS.dialog}`, 8_000, (el) => el !== before));
}

/**
 * On this contact's chat: puts the message (and attachment) in, and returns how to press Send, or why not.
 * `native`: the chat only has to open; page.js sends the buttons, list or carousel (sendNative).
 */
async function sendHere(job, contact, text, native = false) {
    // The chat's message box, holding the message when it came in with the link. WhatsApp shows a "Starting chat"
    // dialog while it looks the number up, so a dialog is not an answer: only one still up when no chat opened is
    // (e.g. "Phone number shared via url is invalid").
    trace('Waiting for the chat');
    // This person's own box, never the previous chat's still showing behind the popup.
    const fresh = (el) => el !== previousBox;
    const compose = await waitFor(SELECTORS.compose, 30_000, (el) => native || (fresh(el) && (job.file || !text || el.innerText.trim())));
    if (!compose) {
        const dialog = document.querySelector(SELECTORS.dialog);
        const why = dialog?.innerText.trim().split('\n')[0] || 'The chat did not open.';
        dialog?.querySelector('button')?.click();
        trace(`Not sent: ${why}`, dialog?.outerHTML.slice(0, 300));
        return { status: 'FAILED', error: why.slice(0, 300) };
    }
    trace('Chat open');
    if (native) {
        // "Starting chat" stays up while WhatsApp looks the number up (the last chat's box behind it): send once it
        // is gone. A number not on WhatsApp keeps its popup, and page.js answers that it is not on WhatsApp.
        for (let i = 0; i < 40 && document.querySelector(SELECTORS.dialog); i += 1) await sleep(250);
        // These waits come before step() counts this person, so a reload during them redoes the person (nothing has
        // gone yet): wa-js on a page loaded onto the chat (already up otherwise), then "typing…" for a random while.
        await (nativeReady ??= askPage('ready', {}, 95_000).then((a) => a.ready === true));
        const ms = random(...TYPING_MS);
        trace(`Typing for ${Math.round(ms / 1000)} s`);
        await askPage('typing', { phone: contact.phone, ms }, ms + 10_000);
        return { status: 'SENT', send: () => sendNative(job, contact) };
    }

    if (job.file) {
        const { jobFile } = await chrome.storage.local.get('jobFile');
        if (!jobFile) return { status: 'FAILED', error: 'The attachment was lost. Start the send again.' };
        const blob = await (await fetch(jobFile)).blob();
        const file = new File([blob], job.file.name, { type: job.file.type || blob.type });
        // WhatsApp Web opens its attachment preview for a pasted file, as for one pasted by hand.
        const data = new DataTransfer();
        data.items.add(file);
        compose.focus();
        compose.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        const send = await waitFor(SELECTORS.send, 20_000, (el) => !el.closest('footer'));
        if (!send) return { status: 'FAILED', error: 'WhatsApp did not take the attachment.' };
        if (text) {
            const caption = await waitFor(SELECTORS.caption, 5_000);
            if (!caption) return { status: 'FAILED', error: 'Could not find the caption box.' };
            caption.focus();
            document.execCommand('insertText', false, text);
        }
        // Gone once the preview closes, which is when WhatsApp took it.
        const box = (await waitFor(SELECTORS.caption, 1_000)) ?? send;
        return { status: 'SENT', send: () => pressSend(box, send) };
    }

    // Text came in through the address (&text=); WhatsApp fills the box a moment after the chat opens.
    const box = await waitFor(SELECTORS.compose, 8_000, (el) => fresh(el) && el.innerText.trim());
    trace(box ? 'Message is in the box' : 'The message did not reach the box');
    if (!box) return { status: 'FAILED', error: 'The message did not reach the message box.' };
    return { status: 'SENT', send: () => pressSend(box, null) };
}

/**
 * Buttons, a list or a carousel as WhatsApp's own tappable message, sent by page.js (wa-js) in WhatsApp Web's page.
 * Answers null once it left, else why not: a refusal is WhatsApp's own reason, never the typed menu instead.
 */
async function sendNative(job, contact) {
    const { jobFile, jobCards } = await chrome.storage.local.get(['jobFile', 'jobCards']);
    if (job.file && !jobFile) return 'The attachment was lost. Start the send again.';
    trace(`Sending the ${contact.native.interactive.type} as WhatsApp's own`);
    // 2 min covers the uploads (wa-js is already up: sendHere waited for it).
    const answer = await askPage('send', {
        phone: contact.phone, ...contact.native, cards: jobCards ?? {},
        file: job.file ? { ...job.file, data: jobFile } : null,
    }, 120_000);
    trace(answer.error ? `Not sent: ${answer.error}` : `Sent the ${contact.native.interactive.type}`);
    return answer.error ?? null;
}

/**
 * Asks page.js, which runs in WhatsApp Web's own page (content scripts cannot reach its functions), over postMessage.
 * shortcut: a send that outlasts `ms` is reported FAILED though WhatsApp may still deliver it; 2 min covers uploads.
 */
let asked = 0;
/** Whether page.js can send WhatsApp's own buttons: asked once per page load (it answers within 30 s). */
let nativeReady = null;
function askPage(type, detail = {}, ms = 35_000) {
    const id = `wuzie-${Date.now()}-${(asked += 1)}`;
    return new Promise((resolve) => {
        const done = (answer) => {
            clearTimeout(timer);
            window.removeEventListener('message', heard);
            resolve(answer);
        };
        const heard = (event) => event.source === window && event.data?.wuziePage === id && done(event.data);
        const timer = setTimeout(() => done({ error: 'WhatsApp Web did not answer.' }), ms);
        window.addEventListener('message', heard);
        window.postMessage({ wuzieAsk: id, type, ...detail }, location.origin);
    });
}

/**
 * Presses Send and answers null once the message left (the box it was typed in empties, or closes for an attachment's
 * preview), else why not. Clicks WhatsApp's Send button; if the text is still there, presses Enter, as a person would.
 */
async function pressSend(box, button) {
    const left = () => !box.isConnected || !(box.innerText ?? '').trim() || box.matches(SELECTORS.send);
    const target = button ?? [...document.querySelectorAll(SELECTORS.send)].find((el) => el.offsetParent !== null);
    const clickable = target?.closest('button, [role="button"]') ?? target;
    trace(clickable ? 'Pressing Send' : 'Send button not found, pressing Enter', clickable?.outerHTML.slice(0, 300));
    clickable?.click();
    for (let i = 0; i < 8 && !left(); i += 1) await sleep(250);
    if (box.isConnected && !box.matches(SELECTORS.send) && (box.innerText ?? '').trim()) {
        trace('Still in the box after Send: pressing Enter', box.outerHTML.slice(0, 300));
        box.focus();
        for (const type of ['keydown', 'keypress', 'keyup']) {
            box.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        }
        for (let i = 0; i < 12 && box.isConnected && (box.innerText ?? '').trim(); i += 1) await sleep(250);
    }
    // An attachment's preview: its Send button disappears once WhatsApp took it.
    const went = box.matches(SELECTORS.send) ? !box.isConnected || box.offsetParent === null
        : !box.isConnected || !(box.innerText ?? '').trim();
    trace(went ? 'Sent' : 'WhatsApp kept the message in the box');
    return went ? null : 'WhatsApp did not send it: the message stayed in the box.';
}

// ------------------------------------------------------------------ overlay --
let overlay = null;

function renderOverlay(job) {
    renderDot(job);
    if (!job) {
        overlay?.remove();
        overlay = null;
        return;
    }
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.setAttribute('role', 'status');
        overlay.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:99999;display:flex;gap:10px;align-items:center;'
            + 'padding:10px 14px;border-radius:12px;background:#111;color:#fff;font:13px system-ui,sans-serif;'
            + 'box-shadow:0 6px 24px rgba(0,0,0,.25);max-width:420px';
        const button = 'font:inherit;font-weight:600;border:0;border-radius:8px;padding:4px 10px;cursor:pointer';
        overlay.innerHTML = '<div style="display:grid;gap:2px"><span></span><small style="opacity:.7"></small></div>'
            + `<button type="button" data-act="resume" style="${button};background:#fff;color:#111">Resume</button>`
            + `<button type="button" data-act="stop" style="${button};background:#ed7e25;color:#fff">Stop</button>`;
        overlay.querySelector('small').textContent = stepNote;
        overlay.querySelector('[data-act="stop"]').addEventListener('click', async () => {
            const current = await readJob();
            if (current) await chrome.storage.local.set({ job: { ...current, state: 'stopped' } });
        });
        // Every pause says "press Resume" (signed out, Wuzie unreachable, buttons not loading): this is it. Only a job
        // still paused moves, so a late click never brings back one stopped meanwhile; onChanged then ticks.
        overlay.querySelector('[data-act="resume"]').addEventListener('click', async () => {
            const current = await readJob();
            if (current?.state === 'paused') await chrome.storage.local.set({ job: { ...current, state: 'running', error: null } });
        });
        document.body.append(overlay);
    }
    const label = { running: 'Wuzie is sending', paused: 'Wuzie paused', stopped: 'Wuzie stopped', done: 'Wuzie finished' }[job.state]
        + (job.name ? ` "${job.name}"` : '');
    overlay.querySelector('span').textContent = `${label}: ${job.sent} sent · ${job.failed} failed · `
        + `${job.contacts.length - job.index} to go${job.error ? `. ${job.error}` : ''}`;
    overlay.querySelector('[data-act="stop"]').hidden = job.state !== 'running' && job.state !== 'paused';
    overlay.querySelector('[data-act="resume"]').hidden = job.state !== 'paused';
}

// -------------------------------------------------------------------- panel --
// popup.html as a popup card over the right of WhatsApp Web, full height under the address bar. The toolbar button
// and the logo tab on the edge open it, ">>" closes it (all through `panelOpen` in storage).
// shortcut: Chrome blocks a public page (WhatsApp Web) from framing localhost, so with `npm run dev` the dashboard
// inside it needs chrome://flags/#local-network-access-check off; production (https://wuzie.in) is not affected.
// Slides in from the right edge, where its tab is: decelerating in (the dashboard's ease-out), accelerating out and
// quicker, so closing never feels in the way. Only transform and opacity move (GPU, no layout).
const STILL = matchMedia('(prefers-reduced-motion: reduce)').matches;
const MOTION = {
    open: { ms: STILL ? 0 : 420, ease: 'cubic-bezier(.16,1,.3,1)' },
    close: { ms: STILL ? 0 : 220, ease: 'cubic-bezier(.4,0,1,1)' },
};
const AWAY = 'translateX(28px)';
const panel = document.createElement('iframe');
// Chrome's light or dark: a frame's own prefers-color-scheme follows WhatsApp Web's theme instead (popup.js).
panel.src = chrome.runtime.getURL(`popup.html?scheme=${matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'}`);
panel.title = 'Wuzie Sender';
panel.allow = 'local-network-access; local-network; loopback-network; clipboard-write';
// Wide enough (past 1000 px on a 1366 px screen) for the dashboard's two-column wizard: form beside the phone preview.
panel.style.cssText = 'position:fixed;top:8px;right:8px;bottom:8px;width:clamp(560px,76vw,1180px);max-width:calc(100vw - 16px);'
    + 'height:calc(100vh - 16px);border:0;border-radius:16px;z-index:99998;background:transparent;'
    + 'box-shadow:0 24px 64px rgba(0,0,0,.26),0 2px 10px rgba(0,0,0,.1);will-change:transform,opacity;'
    + `transform:${AWAY};opacity:0;visibility:hidden`;
const handle = document.createElement('button');
handle.type = 'button';
handle.title = 'Open Wuzie Sender';
handle.setAttribute('aria-label', 'Open Wuzie Sender');
handle.innerHTML = `<img src="${chrome.runtime.getURL('logo.svg')}" alt="" style="width:22px;height:22px;display:block">`;
handle.style.cssText = 'position:fixed;right:0;top:50%;z-index:99998;display:grid;place-items:center;width:38px;height:46px;'
    + 'border:0;border-radius:12px 0 0 12px;background:#fff;box-shadow:-4px 0 16px rgba(0,0,0,.2);cursor:pointer';
handle.addEventListener('click', () => chrome.storage.local.set({ panelOpen: true }));
// The send's state on the closed tab (sending goes on with the panel closed): green blinking while sending, red when
// it stopped on a problem, blue once done. The white ring keeps it apart from the orange logo.
const dot = document.createElement('span');
dot.style.cssText = 'position:absolute;top:5px;left:5px;width:10px;height:10px;border-radius:50%;'
    + 'box-shadow:0 0 0 2px #fff;display:none';
handle.append(dot);
let blink = null;
document.body.append(panel, handle);

function renderDot(job) {
    const tone = !job ? null
        : job.state === 'running' ? 'running'
            : job.state === 'paused' || job.error ? 'problem'
                : job.state === 'done' ? 'done' : null;
    dot.style.display = tone ? 'block' : 'none';
    dot.style.background = { running: '#22c55e', problem: '#ef4444', done: '#3b82f6' }[tone] ?? '';
    const say = { running: 'sending', problem: 'needs a look', done: 'finished' }[tone];
    handle.title = `Open Wuzie Sender${say ? ` (${say})` : ''}`;
    handle.setAttribute('aria-label', handle.title);
    if (tone === 'running' && !blink && !STILL) {
        blink = dot.animate([{ opacity: 1 }, { opacity: 0.25 }], { duration: 800, iterations: Infinity, direction: 'alternate', easing: 'ease-in-out' });
    } else if (tone !== 'running' && blink) {
        blink.cancel();
        blink = null;
    }
}

/** `animate` false on page load, so a reload while sending does not replay the opening. */
function renderPanel(open, animate) {
    const { ms, ease } = animate ? MOTION[open ? 'open' : 'close'] : { ms: 0, ease: 'linear' };
    // Hidden (out of the tab order) only once it has slid away; shown at once when it comes in.
    const gone = (shown) => `visibility 0s linear ${shown ? 0 : ms}ms`;
    panel.style.transition = `transform ${ms}ms ${ease}, opacity ${ms}ms ${ease}, ${gone(open)}`;
    // The tab on the edge hands over to the panel: it slides out as the panel slides in, and back.
    handle.style.transition = `transform ${ms}ms ${ease}, opacity ${ms}ms ${ease}, ${gone(!open)}`;
    requestAnimationFrame(() => {
        panel.style.transform = open ? 'none' : AWAY;
        panel.style.opacity = open ? '1' : '0';
        panel.style.visibility = open ? 'visible' : 'hidden';
        handle.style.transform = open ? 'translateX(100%)' : 'none';
        handle.style.opacity = open ? '0' : '1';
        handle.style.visibility = open ? 'hidden' : 'visible';
    });
}
chrome.storage.local.get('panelOpen').then(({ panelOpen }) => renderPanel(Boolean(panelOpen), false));

// Started, resumed or stopped from the panel; the panel opened or closed.
chrome.storage.onChanged.addListener((changes) => {
    if (changes.panelOpen) renderPanel(Boolean(changes.panelOpen.newValue), true);
    if (!changes.job) return;
    renderOverlay(changes.job.newValue ?? null);
    if (changes.job.newValue?.state === 'running' && changes.job.oldValue?.state !== 'running') tick();
});

tick();
