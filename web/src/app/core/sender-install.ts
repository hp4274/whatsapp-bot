import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Router } from '@angular/router';

import { Auth } from './auth';
import { MIN_SENDER_VERSION, SENDER_STORE_URL, SenderExtension } from './sender-extension';

/** Where "New campaign" lands without Wuzie Sender (or with an old one): campaigns are made in the extension only. */
@Component({
  selector: 'app-sender-install',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="s-card s-enter">
      <div class="s-empty">
        <i class="ti ti-brand-chrome" aria-hidden="true"></i>
        <h1>{{ extension.outdated() ? 'Update Wuzie Sender' : 'Add Wuzie Sender to Chrome' }}</h1>
        @if (extension.outdated()) {
          <p>
            Your Wuzie Sender is {{ extension.version }}; {{ min }} is out. Remove the old one in chrome://extensions,
            add it again from the Chrome Web Store, then reload this page.
          </p>
        } @else {
          @if (stillMissing) {
            <p class="miss" role="alert">
              Wuzie Sender is still not showing in this Chrome. Check it is switched on in chrome://extensions, and that
              you added it in this same Chrome profile.
            </p>
          }
          <p>
            Campaigns are made and sent from Wuzie Sender, on WhatsApp Web on this computer. Add it from the Chrome
            Web Store, then reload this page.
          </p>
        }
        <div class="acts">
          <a class="btn primary" [href]="storeUrl" target="_blank" rel="noopener">
            <i class="ti ti-brand-chrome" aria-hidden="true"></i>
            {{ extension.outdated() ? 'Open Chrome Web Store' : 'Add to Chrome' }}
          </a>
          <button type="button" class="btn" (click)="reload()">
            <i class="ti ti-refresh" aria-hidden="true"></i> I've added it
          </button>
        </div>
      </div>
    </section>
  `,
  styleUrl: './sender-install.scss',
})
export class SenderInstallView {
  protected readonly extension = inject(SenderExtension);
  protected readonly storeUrl = SENDER_STORE_URL;
  protected readonly min = MIN_SENDER_VERSION;
  /** Back from "I've added it" and the extension is still not seen: say so, rather than the same page again. */
  protected readonly stillMissing = read() === '1' && !this.extension.installed();

  constructor() {
    write(null);
    // Back from "I've added it" (or here with it already added): WhatsApp Web opens with the panel, as "New campaign" does.
    if (this.extension.installed() && !this.extension.outdated()) {
      this.extension.openPanel(inject(Auth).token());
      void inject(Router).navigateByUrl('/campaigns', { replaceUrl: true });
    }
  }

  // Chrome adds an extension's page script only to pages loaded after it was added, so this tab must reload to see it.
  protected reload(): void {
    write('1');
    location.reload();
  }
}

const KEY = 'wuzie-sender-check';
const read = (): string | null => {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
};
const write = (value: string | null): void => {
  try {
    if (value) sessionStorage.setItem(KEY, value);
    else sessionStorage.removeItem(KEY);
  } catch {
    // private mode: the reload still checks, only the "still not showing" note is lost
  }
};
