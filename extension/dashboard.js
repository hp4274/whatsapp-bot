/**
 * On the Wuzie dashboard: tells the page the extension is installed, and takes a campaign from it to send.
 *
 * The page (web/src/app/core/sender-extension.ts) reads `data-wuzie-sender` on <html>, set here at document_start so
 * it is there before the app starts. To send, it posts { type: 'wuzie:send-campaign', token, campaign } after
 * starting the campaign on the server (POST /api/campaigns/:id/extension/start); this writes the job content.js runs
 * and focuses WhatsApp Web. The page's session token signs the extension in as the same person.
 */

document.documentElement.dataset.wuzieSender = chrome.runtime.getManifest().version;

const answer = (type, detail) => window.postMessage({ type, ...detail }, location.origin);

window.addEventListener('message', async (event) => {
    // Only this page itself, never a frame or another site.
    if (event.source !== window || event.origin !== location.origin) return;
    // "New campaign": sign the extension in as this user and open WhatsApp Web with the panel showing.
    if (event.data?.type === 'wuzie:open-sender') {
        // Opening the side panel needs the click's user gesture, so it is asked for before anything is awaited.
        chrome.runtime.sendMessage({ type: 'openPanel', whatsapp: true });
        if (typeof event.data.token === 'string') await chrome.storage.local.set({ token: event.data.token });
        return;
    }
    if (event.data?.type !== 'wuzie:send-campaign') return;
    const { token, campaign } = event.data;
    try {
        // Reloading or updating the extension cuts this page's copy off (chrome.storage is gone) until it is refreshed.
        if (!chrome.runtime?.id) throw new Error('Wuzie Sender was updated. Refresh this page, then send again.');
        const { job: current } = await chrome.storage.local.get('job');
        if (current && ['running', 'paused'].includes(current.state)) {
            throw new Error('Wuzie Sender is already sending. Stop that send in the extension first.');
        }
        // Taken: the page now waits for the downloads below instead of giving up after its first 30 s (EXT6).
        answer('wuzie:campaign-received', { campaignId: campaign.id });
        const load = async (id, what) => {
            const res = await fetch(`/api/media/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${token}` } });
            if (!res.ok) throw new Error(`Could not load ${what}.`);
            return asDataUrl(await res.blob());
        };
        const jobFile = campaign.media ? await load(campaign.media.id, 'the campaign\'s attachment') : null;
        // A carousel's pictures, by mediaId: the same for everyone, so loaded once (content.js hands them to page.js).
        const jobCards = {};
        for (const r of campaign.recipients) {
            for (const card of r.native?.interactive?.carousel?.cards ?? []) {
                jobCards[card.mediaId] ??= await load(card.mediaId, 'a carousel picture');
            }
        }
        const job = {
            id: crypto.randomUUID(), state: 'running', error: null, note: null, touchedAt: Date.now(),
            // The account it was handed with: reports and a Stop go there even if the panel signs in elsewhere (EXT8).
            token,
            campaignId: campaign.id, channelId: campaign.channelId ?? null, name: campaign.name,
            contacts: campaign.recipients.map(({ messageId, phone, name, text, native }) => ({ messageId, phone, name, text, native })),
            text: '', file: campaign.media && { name: campaign.media.name, type: campaign.media.type },
            // The super admin's speed (admin Campaigns page); the list-size tiers only for an older Wuzie.
            ...(campaign.pace ?? wuzie.pace(campaign.recipients.length)),
            index: 0, sent: 0, failed: 0, left: null, unreported: [], nextAt: 0,
        };
        await chrome.storage.local.set({ token, job, jobFile, jobCards });
        await chrome.runtime.sendMessage({ type: 'openWhatsApp' });
        answer('wuzie:campaign-accepted', { campaignId: campaign.id });
    } catch (err) {
        answer('wuzie:campaign-refused', { campaignId: campaign?.id, error: err.message });
    }
});

const asDataUrl = (blob) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read the attachment.'));
    reader.readAsDataURL(blob);
});
