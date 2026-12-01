import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterNextRender, inject, signal } from '@angular/core';
import { Router } from '@angular/router';

import { LandingFooter } from '../landing/landing-footer';
import { LandingNav } from '../landing/landing-nav';
import { Reveal, still } from '../landing/motion';
import { PageMeta } from '../landing/page-meta';

interface Item {
  icon: string;
  title: string;
  text: string;
}

/** The sections, in page order: the side list and the body both read from here. */
const SECTIONS = [
  { id: 'collect', title: 'What we collect' },
  { id: 'extension', title: 'The Chrome extension' },
  { id: 'use', title: 'How we use it' },
  { id: 'share', title: 'Who we share it with' },
  { id: 'keep', title: 'How long we keep it' },
  { id: 'choices', title: 'Your choices' },
  { id: 'security', title: 'Security' },
  { id: 'contact', title: 'Contact' },
] as const;

/**
 * The privacy policy at `/privacy-policy`: public like the blog. The header is the blog's ink panel (blog.scss);
 * the body is a summary strip, then the policy beside a sticky list of its sections.
 */
@Component({
  selector: 'app-privacy',
  imports: [LandingFooter, LandingNav, Reveal],
  templateUrl: './privacy.html',
  styleUrls: ['../blog/blog.scss', './privacy.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Privacy {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected readonly email = 'info@wuzie.in';
  protected readonly updated = '2026-11-30';
  protected readonly sections = SECTIONS;
  protected readonly active = signal<string>(SECTIONS[0].id);

  protected readonly promises: readonly Item[] = [
    { icon: 'ti-shield-lock', title: 'Never sold', text: 'We do not sell personal data or use it for advertising.' },
    { icon: 'ti-adjustments', title: 'Yours to control', text: 'Delete contacts, files and campaigns whenever you like.' },
    { icon: 'ti-puzzle', title: 'Extension stays put', text: 'Wuzie Sender runs only on WhatsApp Web and Wuzie.' },
  ];

  protected readonly collected: readonly Item[] = [
    { icon: 'ti-user', title: 'Your account', text: 'Name, business name, email, phone number and password (stored only as a hash).' },
    { icon: 'ti-address-book', title: 'Your contacts', text: 'The names, numbers and other columns you upload or type in, so messages can reach them.' },
    { icon: 'ti-message-circle', title: 'Your messages', text: 'What you send, the replies your customers send back, and each message’s delivery and read status.' },
    { icon: 'ti-link', title: 'Your WhatsApp link', text: 'The session that keeps a linked number signed in, stored encrypted on our server.' },
    { icon: 'ti-receipt', title: 'Plan and payments', text: 'Your plan, its dates and the payments you record with us. We never take or store card details.' },
    { icon: 'ti-mail', title: 'Enquiries', text: 'What you write in the contact form on our website.' },
  ];

  protected readonly uses: readonly string[] = [
    'To send your messages and campaigns, and to show you their results.',
    'To answer customers automatically when you turn on automatic replies.',
    'To keep your number safe: pacing sends, counting against your plan and warning you about problems.',
    'To email you about your account, and to reply when you contact us.',
  ];

  protected readonly partners: readonly Item[] = [
    { icon: 'ti-brand-whatsapp', title: 'WhatsApp (Meta)', text: 'Carries your messages, under its own terms.' },
    { icon: 'ti-sparkles', title: 'Our AI provider', text: 'Gets the message text only when you ask for variations, only to write them.' },
    { icon: 'ti-send', title: 'Our email provider', text: 'Delivers the emails about your account.' },
  ];

  constructor() {
    const meta = inject(PageMeta);
    meta.set({
      title: 'Privacy policy - Wuzie',
      description: 'What Wuzie and the Wuzie Sender Chrome extension collect, why, who it is shared with, and how to have it deleted.',
      path: '/privacy-policy',
      type: 'article',
    });
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => meta.clear());
    // The router keeps the last page's scroll (no scroll restoration in app.config.ts); a fresh load keeps the browser's.
    if (inject(Router).navigated) afterNextRender(() => window.scrollTo(0, 0));

    // The side list marks the section being read: the last one whose top has passed the upper third of the screen.
    // Measured on every scroll (captured, so an inner scroller counts too), not with an observer band, which skipped
    // short sections and missed some scrolls.
    afterNextRender(() => {
      const els = SECTIONS.map((s) => this.host.querySelector<HTMLElement>(`#${s.id}`));
      let frame = 0;
      const update = (): void => {
        frame = 0;
        const line = innerHeight / 3;
        let current: string = SECTIONS[0].id;
        els.forEach((el, i) => {
          if (el && el.getBoundingClientRect().top <= line) current = SECTIONS[i].id;
        });
        this.active.set(current);
      };
      const onScroll = (): void => {
        frame ||= requestAnimationFrame(update);
      };
      document.addEventListener('scroll', onScroll, { capture: true, passive: true });
      update();
      destroyRef.onDestroy(() => {
        document.removeEventListener('scroll', onScroll, { capture: true });
        cancelAnimationFrame(frame);
      });
    });
  }

  /** A bare `#id` would resolve against `<base href="/">` and open the landing page, so scroll here. */
  protected go(event: Event, id: string): void {
    event.preventDefault();
    const el = this.host.querySelector<HTMLElement>(`#${id}`);
    el?.scrollIntoView({ behavior: still() ? 'auto' : 'smooth', block: 'start' });
    el?.focus({ preventScroll: true });
    this.active.set(id);
  }

  protected skip(event: Event): void {
    event.preventDefault();
    this.host.querySelector<HTMLElement>('#main')?.focus();
  }
}
