import { Injectable, inject, signal } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';

import type { ExtensionCampaign } from './api';
import { Auth } from './auth';

/** Wuzie Sender on the Chrome Web Store: every "get" and "update" link goes here. */
export const SENDER_STORE_URL = 'https://chromewebstore.google.com/detail/hlkcggpolhinlmeghhidlinajlfleecg';
/** What an outdated install is told: an old unpacked copy never updates, so it goes and the store's comes in. */
export const SENDER_UPDATE_TEXT = 'Wuzie Sender needs an update: remove it in chrome://extensions, add it again from the '
  + 'Chrome Web Store, then reload this page.';

/** This page is shown inside the Wuzie Sender panel on WhatsApp Web (extension/popup.html frames it). */
export const EMBEDDED = window !== window.top;

/** How long the extension may take to accept a campaign: it first downloads the attachment, up to 16 MB. */
const HANDOFF_TIMEOUT_MS = 30_000;
/** Once the extension said it has the campaign: how long its downloads (attachment, carousel pictures) may take. */
const RECEIVED_TIMEOUT_MS = 5 * 60_000;

/**
 * The version live on the Chrome Web Store, and the oldest this page sends to: anything older is asked to update.
 * Raise it to extension/manifest.json's version only once the store has published that version: before then
 * nobody can update to it, and every send would be refused.
 */
export const MIN_SENDER_VERSION = '1.0.0';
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
 * Campaigns are made in Wuzie Sender only: on the dashboard, "New campaign" without it (or with an old one) lands on
 * its install page, and with it opens WhatsApp Web with its panel instead of the wizard.
 * Edit, duplicate, a template or picked contacts (query params or navigation state) still open the wizard there,
 * which then sends through the extension.
 */
export const senderGuard: CanActivateFn = (route) => {
  const extension = inject(SenderExtension);
  const router = inject(Router);
  if (EMBEDDED) return true;
  if (!extension.installed() || extension.outdated()) return router.parseUrl('/get-sender');
  if (Object.keys(route.queryParams).length || router.currentNavigation()?.extras.state) return true;
  extension.openPanel(inject(Auth).token());
  // Typed or reloaded /campaign has no page to stay on.
  return router.navigated ? false : router.parseUrl('/campaigns');
};

@Injectable({ providedIn: 'root' })
export class SenderExtension {
  /** The installed version (extension/dashboard.js marks it), or '' without the extension. */
  readonly version = document.documentElement.dataset['wuzieSender'] ?? '';
  readonly installed = signal(Boolean(this.version));
  /** Installed but older than this page sends to: the install card asks for the new zip instead. */
  readonly outdated = signal(this.installed() && olderThan(this.version, MIN_SENDER_VERSION));

  /** Opens WhatsApp Web with the Wuzie Sender panel showing, signed in as this user. */
  openPanel(token: string | null): void {
    window.postMessage({ type: 'wuzie:open-sender', token }, location.origin);
  }

  /**
   * Hands a campaign the server started for the extension (POST /campaigns/:id/extension/start) to it; the extension
   * then opens WhatsApp Web. `token` signs the extension in as this user, so its reports land on this business.
   */
  send(token: string, started: ExtensionCampaign): Promise<void> {
    const { campaign, recipients, media, pace } = started;
    if (this.outdated()) {
      return Promise.reject(new Error(SENDER_UPDATE_TEXT));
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
          campaign: { id: campaign.id, channelId: campaign.channelId, name: campaign.name, recipients, media, pace },
        },
        location.origin,
      );
    });
  }
}
