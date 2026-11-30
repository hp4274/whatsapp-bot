/**
 * Calls the Wuzie API for the content scripts. On web.whatsapp.com a fetch from the content script is blocked by
 * CORS; here the extension's host_permissions let it through. Also opens WhatsApp Web for dashboard.js, which has
 * no tabs API.
 */

importScripts('config.js');

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg?.type === 'report') {
        report(msg).then(reply);
        return true; // reply comes later
    }
    if (msg?.type === 'openPanel') {
        // The dashboard's "New campaign": the popup in WhatsApp Web, signed in as that user (dashboard.js).
        chrome.storage.local.set({ panelOpen: true }).then(openWhatsApp).catch(() => {});
        return false;
    }
    if (msg?.type === 'openWhatsApp') {
        openWhatsApp().then(() => reply({ ok: true }));
        return true;
    }
    // A WhatsApp tab asks which tab it is: only the one sending a job runs it (content.js, EXT7).
    if (msg?.type === 'tabId') {
        reply({ id: sender.tab?.id ?? null });
        return false;
    }
    if (msg?.type === 'hardReload') {
        // A hard refresh (Ctrl+Shift+R) of the WhatsApp tab that asked, before each button message (content.js):
        // content scripts cannot bypass the cache themselves. Answered first: the reload ends the asking page.
        const tabId = sender.tab?.id;
        reply({ ok: tabId != null });
        if (tabId != null) chrome.tabs.reload(tabId, { bypassCache: true }).catch(() => {});
        return false;
    }
    return false;
});

/**
 * Records sends on the server, against the campaign's own rows.
 * Answers { ok, left, reason, status } or { ok: false, status, error }.
 */
async function report({ results, campaignId = null, channelId = null }) {
    // The job's own account first (dashboard.js): signing in elsewhere meanwhile must not send its reports there (EXT8).
    const { token: signedIn, job: running } = await chrome.storage.local.get(['token', 'job']);
    const token = running?.token ?? signedIn;
    if (!token) return { ok: false, status: 401, error: 'Signed out. Open the extension and sign in again.' };
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    if (channelId != null) headers['x-channel-id'] = String(channelId);
    // Every job is a dashboard campaign (dashboard.js): its rows are reported against the campaign's own messages.
    if (campaignId == null) return { ok: false, status: 400, error: 'This send has no campaign. Start it again from Wuzie.' };
    const path = `/api/campaigns/${campaignId}/extension/report`;
    const body = results.map(({ messageId, status, error }) => ({ messageId, status, error }));
    try {
        const res = await fetch(API_BASE + path, { method: 'POST', headers, body: JSON.stringify({ results: body }) });
        const data = await res.json().catch(() => ({}));
        if (res.ok) return { ok: true, left: data.left ?? null, reason: data.reason ?? null, status: data.status ?? null, skipped: data.skipped ?? [] };
        return { ok: false, status: res.status, error: data.errors?.[0] ?? `Wuzie answered ${res.status}.` };
    } catch {
        return { ok: false, status: 0, error: 'Could not reach Wuzie. Check your internet connection.' };
    }
}

// Stop pressed in the extension (popup or the bar on WhatsApp Web): the dashboard campaign stops too, so its page does
// not read "Sending" with people still waiting. A stop that came from the website is not sent back.
chrome.storage.onChanged.addListener(async (changes) => {
    const before = changes.job?.oldValue;
    const job = changes.job?.newValue;
    if (job?.campaignId == null || job.state !== 'stopped' || before?.state === 'stopped' || job.id !== before?.id) return;
    if (job.error === 'Stopped on the Wuzie website.' || job.index >= job.contacts.length) return;
    // The job's own account first (dashboard.js): signing in elsewhere meanwhile must not send its reports there (EXT8).
    const { token: signedIn, job: running } = await chrome.storage.local.get(['token', 'job']);
    const token = running?.token ?? signedIn;
    const headers = { authorization: `Bearer ${token}` };
    if (job.channelId != null) headers['x-channel-id'] = String(job.channelId);
    await fetch(`${API_BASE}/api/campaigns/${job.campaignId}/cancel`, { method: 'POST', headers }).catch(() => {});
});

// The toolbar button: the popup in WhatsApp Web (content.js). On WhatsApp Web already, it opens or closes it.
chrome.action.onClicked.addListener(async (tab) => {
    if (tab.url?.startsWith('https://web.whatsapp.com/')) {
        const { panelOpen } = await chrome.storage.local.get('panelOpen');
        await chrome.storage.local.set({ panelOpen: !panelOpen });
        return;
    }
    await chrome.storage.local.set({ panelOpen: true });
    await openWhatsApp();
});

/** Focus the open WhatsApp Web tab (content.js picks the job up from storage), or open one. */
async function openWhatsApp() {
    const [tab] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' });
    if (!tab) return chrome.tabs.create({ url: 'https://web.whatsapp.com/' });
    await chrome.windows.update(tab.windowId, { focused: true });
    return chrome.tabs.update(tab.id, { active: true });
}
