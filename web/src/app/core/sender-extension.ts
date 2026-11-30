import { Injectable, inject, signal } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

import type { ExtensionCampaign } from './api';
import { Auth } from './auth';

/**
 * Where the install card sends people: a zip of extension/, loaded unpacked (web/public/downloads).
 * shortcut: unpacked install; swap for the Chrome Web Store listing once it is published.
 */
export const SENDER_DOWNLOAD_URL = '/downloads/wuzie-sender.zip';

/** This page is shown inside the Wuzie Sender panel on WhatsApp Web (extension/popup.html frames it). */
export const EMBEDDED = window !== window.top;

/** How long the extension may take to accept a campaign: it first downloads the attachment, up to 16 MB. */
const HANDOFF_TIMEOUT_MS = 30_000;
/** Once the extension said it has the campaign: how long its downloads (attachment, carousel pictures) may take. */
const RECEIVED_TIMEOUT_MS = 5 * 60_000;

/**
 * The oldest Wuzie Sender this page sends to: an older install never updates by itself, and one before 0.20.5 types
 * buttons as a menu, sends attachments into the previous chat or ignores a Stop (EXT10). Raise it with each protocol
 * change (extension/manifest.json).
 */
export const MIN_SENDER_VERSION = '0.20.5';
const olderThan = (version: string, min: string): boolean => {
  const a = version.split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
};

/**
 * The Wuzie Sender Chrome extension, seen from the page.
 *
 * Its dashboard.js marks `<html data-wuzie-sender>` at document_start, before this app starts, so `installed` is
 * right from the first render and needs no polling; installing it takes a reload, which the install card says.
 * A campaign goes over by window.postMessage, the only channel a page and a content script share without the
 * extension's id, and the answer comes back the same way.
 */
/**
 * "New campaign" with the extension installed opens WhatsApp Web with its panel instead of the wizard.
 * Edit, duplicate, a template or picked contacts (query params or navigation state) still open the wizard.
 */
export const senderGuard: CanActivateFn = (route) => {
  const extension = inject(SenderExtension);
  const router = inject(Router);
  if (EMBEDDED || !extension.installed() || Object.keys(route.queryParams).length || router.currentNavigation()?.extras.state) {
    return true;
  }
  extension.openPanel(inject(Auth).token());
  // Typed or reloaded /campaign has no page to stay on.
  return router.navigated ? false : router.parseUrl('/campaigns');
};

@Injectable({ providedIn: 'root' })
export class SenderExtension {
  readonly installed = signal(Boolean(document.documentElement.dataset['wuzieSender']));
  /** Installed but older than this page sends to: the install card asks for the new zip instead. */
  readonly outdated = signal(olderThan(document.documentElement.dataset['wuzieSender'] || '0', MIN_SENDER_VERSION) && this.installed());

  /** Opens WhatsApp Web with the Wuzie Sender panel showing, signed in as this user. */
  openPanel(token: string | null): void {
    window.postMessage({ type: 'wuzie:open-sender', token }, location.origin);
  }

  /**
   * Hands a campaign the server started for the extension (POST /campaigns/:id/extension/start) to it; the extension
   * then opens WhatsApp Web. `token` signs the extension in as this user, so its reports land on this business.
   */
  send(token: string, started: ExtensionCampaign): Promise<void> {
    const { campaign, recipients, media } = started;
    if (this.outdated()) {
      return Promise.reject(new Error('Wuzie Sender needs an update: download it again from the install card, '
        + 'load it in Chrome (Extensions, Load unpacked, or replace the folder), then reload this page.'));
    }
    return new Promise((resolve, reject) => {
      const finish = (): void => {
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
      };
      const giveUp = (): void => {
        finish();
        reject(new Error('Wuzie Sender did not answer. Reload this page and try again.'));
      };
      let timer = setTimeout(giveUp, HANDOFF_TIMEOUT_MS);
      const onMessage = (event: MessageEvent): void => {
        if (event.source !== window || event.data?.campaignId !== campaign.id) return;
        // It has the campaign and is downloading its attachment: a big file takes longer than the first wait, and
        // giving up then cancelled a campaign the extension went on to send (EXT6).
        if (event.data.type === 'wuzie:campaign-received') {
          clearTimeout(timer);
          timer = setTimeout(giveUp, RECEIVED_TIMEOUT_MS);
        } else if (event.data.type === 'wuzie:campaign-accepted') {
          finish();
          resolve();
        } else if (event.data.type === 'wuzie:campaign-refused') {
          finish();
          reject(new Error(String(event.data.error ?? 'Wuzie Sender could not take this campaign.')));
        }
      };
      window.addEventListener('message', onMessage);
      window.postMessage(
        {
          type: 'wuzie:send-campaign',
          token,
          campaign: { id: campaign.id, channelId: campaign.channelId, name: campaign.name, recipients, media },
        },
        location.origin,
      );
    });
  }
}
