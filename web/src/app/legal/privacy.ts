import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, inject } from '@angular/core';

import { LandingFooter } from '../landing/landing-footer';
import { LandingNav } from '../landing/landing-nav';
import { PageMeta } from '../landing/page-meta';

/** The privacy policy at `/privacy-policy`: public like the blog, with the blog's reading column (blog.scss). */
@Component({
  selector: 'app-privacy',
  imports: [LandingFooter, LandingNav],
  templateUrl: './privacy.html',
  styleUrls: ['../blog/blog.scss'],
  // The blog's column ends on its share block; this page ends on text, so it needs room before the footer.
  styles: '.prose { padding-bottom: clamp(56px, 8vw, 96px); }',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Privacy {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected readonly email = 'connection@zarklyx.com';
  protected readonly updated = '2026-11-30';

  constructor() {
    const meta = inject(PageMeta);
    meta.set({
      title: 'Privacy policy - Wuzie',
      description: 'What Wuzie and the Wuzie Sender Chrome extension collect, why, who it is shared with, and how to have it deleted.',
      path: '/privacy-policy',
      type: 'article',
    });
    inject(DestroyRef).onDestroy(() => meta.clear());
  }

  /** The bare `#main` would resolve against `<base href="/">` and open the landing page, so focus it here. */
  protected skip(event: Event): void {
    event.preventDefault();
    this.host.querySelector<HTMLElement>('#main')?.focus();
  }
}
