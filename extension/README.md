# Wuzie Sender (Chrome extension)

Sign in with a Wuzie business account, pick a CSV/Excel list, write a message (optionally with one attachment),
and it sends from the WhatsApp Web tab open in your browser. Every send is recorded on Wuzie, so it counts toward
the plan's message cap and shows in History. **More features** opens the dashboard already signed in.

## Install (unpacked)
1. Set `API_BASE` in `config.js` (`http://localhost:3000` for `npm run dev`). A new origin also goes in
   `host_permissions` in `manifest.json`.
2. `chrome://extensions` → Developer mode → **Load unpacked** → this folder.
3. Open `https://web.whatsapp.com` and sign in there with the phone.

## Dashboard inside the panel
The panel frames the dashboard itself (`APP_BASE` in `config.js`): **New campaign** is the real wizard, **Reports** the
campaigns list and each campaign's report, so they always match the dashboard. The dashboard drops its sidebar when
framed (`EMBEDDED` in `web/src/app/core/sender-extension.ts`), and `dashboard.js` runs in that frame (`all_frames`), so
the wizard's **Send with → WhatsApp Web** reaches the extension. The server allows this framing (`frame-ancestors` in
`server/src/security/headers.js`).

## Popup
The toolbar button (or the logo tab on WhatsApp Web's right edge) opens `popup.html` as a card over the right of
WhatsApp Web, full height under the address bar (`content.js`; `>>` or the toolbar button closes it). Not Chrome's
toolbar popup, which tops out at 800 × 600. Closing it never stops a send: that runs in the WhatsApp Web tab.

**With `npm run dev`:** Chrome blocks a public page (WhatsApp Web) from framing `localhost`, so the dashboard inside
the popup shows "refused to connect". Turn off `chrome://flags/#local-network-access-check` while developing.
Production (`https://wuzie.in`) is not affected. With the extension installed, the dashboard's plain **New campaign** opens
WhatsApp Web with this panel, signed in as the dashboard user (`wuzie:open-sender` → `dashboard.js`). Edit,
duplicate, a template or picked contacts still open the wizard. The gap between messages is set by the list size
set by the super admin (admin Campaigns page, `server/src/campaign/extensionPace.js`) and handed over with each campaign:
a random gap, and a break every so many sends, at whose start WhatsApp Web reloads for a fresh session (`content.js`).
`pace` in `lib.js` (by list size) is only for a campaign from a server that sends none.

## Campaigns from the dashboard
In the campaign wizard, **Send with → WhatsApp Web** starts the campaign for the extension
(`POST /api/campaigns/:id/extension/start`: the server writes each person's message as a QUEUED row) and hands
the list to `dashboard.js`, which opens WhatsApp Web. Each result is reported against its row
(`/api/campaigns/:id/extension/report`), so the campaign page and the island show progress and the campaign closes
by itself. Stop works from either side. Pause and resume live in the bar on the WhatsApp tab.
With the extension installed, the "Link your WhatsApp number" gate no longer blocks the app.

The install card downloads `web/public/downloads/wuzie-sender.zip`. **Rebuild it after any change here** with
`npm run build:extension`: it sets `config.js` to production (https://wuzie.in, or pass another base) and drops the
localhost entries from the manifest, so no local page is ever trusted as the dashboard.

## How it works
- `popup.js`: sign in (`/api/auth/login`), import (`/api/campaign/import/preview` + `/audit`, the campaign
  wizard's own import), cap check (`/api/campaign/extension/quota`), then writes the `job` to `chrome.storage.local`.
- `content.js`: runs in the WhatsApp Web tab. Opens each chat in place by clicking a WhatsApp link (no reload); if
  WhatsApp does not take it within 8 s, falls back to a page load (`/send?phone=…`). Progress is in storage, so a
  reload carries on where it stopped. Stops at the cap, on Stop, or when the list is done.
- `background.js`: records each result (`/api/campaigns/:id/extension/report`); the content script cannot call Wuzie
  itself because of CORS on web.whatsapp.com.
- `lib.js`: the server's `personalize` and spintax, copied. `node --test extension/` checks they still agree.
- `page.js` + `wppconnect-wa.js`: buttons, lists and carousels. WhatsApp Web's message box only takes text, so these
  run inside WhatsApp Web's own page (`"world": "MAIN"` in `manifest.json`) and send them through
  [wa-js](https://github.com/wppconnect-team/wa-js) (WPPConnect, Apache-2.0: `wppconnect-wa.LICENSE`), in the shapes the
  linked number sends. The server hands each person's block over as `native` (and the same as a typed menu in `text`,
  kept as the row's message). They never get the typed menu instead: the user wants the real thing or a clear failure.
  WhatsApp's server refuses these messages to the sending number itself (`ERROR_UNKNOWN, message_sent_ack_error`;
  text to yourself goes), so page.js stops those with a clear "yourself" error. Testing with your own number in the
  list looked like "the first goes, the rest are refused": it was only ever the own number refused.
  Their chat opens as usual, "typing…" shows for a random 3 to 9 s (`TYPING_MS`; a fixed wait reads as automation),
  then page.js sends. The person is counted only after those waits, so a reload during them redoes the person. wa-js
  gets up to 90 s to be ready on a page; if it is not, the send pauses (no automatic refresh): refresh WhatsApp Web,
  then Resume on the bar. A refusal is
  recorded as FAILED with WhatsApp's reason.
  The shapes other libraries use to get past refusals (a `<quality_control source_type="third_party">` biz node, hosted
  privacy-mode attributes) dress the message up as a Meta-hosted business's: an evasion trick, deliberately not used.
  `node --test extension/` checks the shapes page.js passes to wa-js.

## When it breaks
WhatsApp changes its page from time to time. Everything the extension reads from it is in `SELECTORS` at the top of
`content.js`: fix it there. The attachment step (paste into the chat, then the preview's Send) is the most fragile.
Buttons that stop going out (the send pauses with "did not load the buttons", or fails in page.js): update wa-js with
`npm pack @wppconnect/wa-js@latest` and copy its `dist/wppconnect-wa.js` (and `.LICENSE.txt`) over the ones here.
