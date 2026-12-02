import { ChangeDetectionStrategy, Component, inject } from '@angular/core';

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

  protected reload(): void {
    location.reload();
  }
}
