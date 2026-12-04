import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  inject,
  signal,
} from '@angular/core';
import { Router } from '@angular/router';
import Lenis from 'lenis';
import { animate, inView, scroll, stagger } from 'motion';

import { SENDER_STORE_URL } from '../core/sender-extension';
import { ChatPreview } from './chat-preview';
import { LandingFooter } from './landing-footer';
import { LandingNav } from './landing-nav';
import { LeadForm } from './lead-form';
import { CountUp, EASE_OUT, FanOut, Reveal, SPRING, still } from './motion';
import { FAQS } from './faq';
import { PageMeta } from './page-meta';
import { SenderDemo } from './sender-demo';

/** The hero's slides: a photo of customers getting a message, with its own headline and line.
 *  `mobile` is a portrait cut of the same scene for phones; without one the wide photo is cropped. */
const SLIDES: readonly { readonly image: string; readonly mobile?: string; readonly who: string; readonly title: string; readonly lede: string }[] = [
  {
    image: 'hero-shop.jpg',
    mobile: 'hero-shop-m.jpg',
    who: 'a clothes shop',
    title: 'Send bulk WhatsApp messages',
    lede: 'Reach every customer at once from the WhatsApp number you already use. Each message carries the person’s name, goes out at a careful pace that protects your number, and replies come straight back to it.',
  },
  {
    image: 'hero-studio.jpg',
    mobile: 'hero-studio-m.jpg',
    who: 'a pottery studio',
    title: 'Remind every class at once',
    lede: 'Class times, changes and fee reminders reach every student by name, from the number they already know, and their replies come straight back to it.',
  },
  {
    image: 'hero-music.jpg',
    mobile: 'hero-music-m.jpg',
    who: 'a music club',
    title: 'Fill every seat on Saturday',
    lede: 'Announce the line-up to your whole list with the poster and a booking link. Each message greets them by name and goes out at a pace that keeps your number safe.',
  },
  {
    image: 'hero-campus.jpg',
    who: 'a campus club',
    title: 'Reach every member on campus',
    lede: 'Passes, schedules and reminders go out to every student in one send, each with their own name, and replies come straight back to your number.',
  },
];

/** What Wuzie Sender does, in the order a send happens. Every line must match extension/ as it is today. */
const PHASES: readonly {
  readonly name: string;
  readonly items: readonly { readonly icon: string; readonly name: string; readonly text: string }[];
}[] = [
  {
    name: 'Before it sends',
    items: [
      { icon: 'file-spreadsheet', name: 'Your list, checked', text: 'Excel or CSV. Bad numbers and duplicates are flagged before anything goes.' },
      { icon: 'user-edit', name: 'A message for each person', text: 'Fields like {name} and word variations, so no two messages match.' },
      { icon: 'layout-cards', name: 'Buttons, lists and carousels', text: 'Real WhatsApp buttons, and an image, PDF or video with the text.' },
    ],
  },
  {
    name: 'While it sends',
    items: [
      { icon: 'keyboard', name: 'Typing first', text: '“typing…” shows in each chat for a few seconds before the message.' },
      { icon: 'clock-pause', name: 'Gaps and breaks', text: 'A random gap between messages, and a short break every so often.' },
      { icon: 'player-pause', name: 'Pause, resume or stop', text: 'From the bar on the WhatsApp tab. After a reload it carries on where it stopped.' },
    ],
  },
  {
    name: 'After it sends',
    items: [
      { icon: 'report-analytics', name: 'Every result recorded', text: 'Sent or failed for each person, in the campaign report and History.' },
      { icon: 'gauge', name: 'Kept to your plan', text: 'It counts every message and stops by itself when your plan’s messages run out.' },
      { icon: 'layout-dashboard', name: 'Your dashboard in the panel', text: 'New campaign and Reports open beside your chats, already signed in.' },
    ],
  },
];

/** How long each hero slide stays up. */
const SLIDE_MS = 4000;

/** Everything beyond bulk sending, grouped the way the app's sidebar groups them; `tone` picks the tint and the picture. */
const FACILITIES: readonly {
  readonly heading: string;
  readonly tone: 'blue' | 'green' | 'violet';
  readonly items: readonly { readonly icon: string; readonly name: string; readonly text: string; readonly soon?: boolean }[];
}[] = [
  {
    heading: 'Messaging',
    tone: 'blue',
    items: [
      { icon: 'device-mobile', name: 'Multiple numbers', text: 'Manage sales and support from one login.' },
      { icon: 'file-text', name: 'Message templates', text: 'Save and reuse frequent replies.' },
      { icon: 'school', name: 'School assistant', text: 'Handle fee notices and parent questions.', soon: true },
    ],
  },
  {
    heading: 'Customers',
    tone: 'green',
    items: [
      { icon: 'user', name: 'Contacts', text: 'Keep each customer’s message history together.' },
      { icon: 'credit-card', name: 'Payment reminders', text: 'Follow up on invoices until they’re paid.', soon: true },
      { icon: 'message-bolt', name: 'Auto replies', text: 'Answer common questions, even after hours.', soon: true },
    ],
  },
  {
    heading: 'Team & integrations',
    tone: 'violet',
    items: [
      { icon: 'hierarchy-3', name: 'Workflows', text: 'Automate thank-yous and follow-ups.', soon: true },
      { icon: 'code', name: 'API & webhooks', text: 'Send messages and receive replies in your software.', soon: true },
      { icon: 'users', name: 'Team roles', text: 'Set access for agents, admins and owners.' },
    ],
  },
];

/** The Messaging picture: one login, several linked numbers. */
const NUMBERS = [
  { icon: 'shopping-bag', tone: 'green', name: 'Sales', phone: '+91 98200 45678' },
  { icon: 'headset', tone: 'blue', name: 'Support', phone: '+91 98200 76543' },
  { icon: 'file-invoice', tone: 'yellow', name: 'Accounts', phone: '+91 98200 10987' },
] as const;

/** Who it is for; the agency line is the multi-business tenancy the platform is built on. */
const AUDIENCES: readonly { readonly icon: string; readonly name: string; readonly text: string }[] = [
  { icon: 'building-store', name: 'Shops and online brands', text: 'Sale announcements, new arrivals and order updates to every customer at once.' },
  { icon: 'school', name: 'Schools and coaching', text: 'Fee reminders, holiday notices and results to every parent, each with their child’s name.' },
  { icon: 'stethoscope', name: 'Clinics and services', text: 'Tomorrow’s appointment reminders sent in one go, confirmations collected by reply.' },
  { icon: 'briefcase', name: 'Agencies', text: 'Run bulk campaigns for many clients, each on its own number with its own contacts.' },
];

/**
 * Pricing is hidden for now (the section is commented out in landing.html); kept so it can come back as it was.
 *
 * The default plan catalogue, mirrored from `server/src/billing/plans.js`.
 * shortcut: an operator can override a plan in the database and this will not follow; add a public
 * plans endpoint if prices start to be edited there.
 */
const PLANS: readonly {
  readonly name: string;
  readonly price: string;
  readonly per: string;
  readonly text: string;
  readonly featured: boolean;
  readonly items: readonly string[];
}[] = [
  {
    name: 'Starter',
    price: '₹999',
    per: 'a month',
    text: 'For a single shop getting started.',
    featured: false,
    items: [
      '1,000 messages a month',
      '1,000 contacts, up to 1,000 per campaign',
      '1 WhatsApp number, 2 team members',
      'Auto-replies and templates',
    ],
  },
  {
    name: 'Business',
    price: '₹2,999',
    per: 'a month',
    text: 'For a growing team sending every week.',
    featured: true,
    items: [
      '25,000 messages a month',
      '25,000 contacts, up to 25,000 per campaign',
      '5 WhatsApp numbers, 15 team members',
      'Payment reminders and tickets',
      'Workflows, analytics and the API',
    ],
  },
  {
    name: 'Enterprise',
    price: 'Custom',
    per: 'per contract',
    text: 'Every service, no limits.',
    featured: false,
    items: [
      'Unlimited messages, numbers and contacts',
      'Every service, including AI and the school assistant',
      'Sending limits tuned to your numbers',
    ],
  },
];

/** The tab title, as the route gives it, and the line search results show under it. */
const TITLE = 'Wuzie - Bulk WhatsApp messaging from your own number';
const DESCRIPTION =
  'Send bulk WhatsApp messages from the number you already use: personal to each customer, paced to protect your number, with replies straight back to you.';

/** Where the FAQ's "Write to us" goes; account requests use the form (LeadForm). */
const CONTACT_EMAIL = 'connection@zarklyx.com';

/**
 * The public front page for a visitor from search: Wuzie is bulk WhatsApp
 * messaging first, so the hero shows customers getting their message, and the
 * rest follow. Signed-in users see it too; the bar then offers Dashboard in place of Sign in.
 *
 * Colour follows 60-30-10 on the dashboard's tokens: the ground and cards are
 * the 60, the brand navy fields (hero, the health and access cards, close) the 30, the brand blue
 * only on actions and live state the 10.
 *
 * Motion (the `motion` package) drives the scroll work: the reading bar, the
 * nav marking the section on screen, the hero's spring entrance and every
 * section's reveal. Lenis smooths the page's scrolling, in-page links included (`jump`).
 */
@Component({
  selector: 'app-landing',
  imports: [Reveal, FanOut, CountUp, ChatPreview, LandingFooter, LandingNav, LeadForm, SenderDemo],
  templateUrl: './landing.html',
  styleUrls: ['./landing.scss', './landing-access.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(click)': 'jump($event)' },
})
export class Landing {
  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  protected readonly slides = SLIDES;
  /** The hero slide on show, and the one sliding out to the left as it comes in. */
  protected readonly slide = signal(0);
  protected readonly prev = signal(-1);
  private timer?: ReturnType<typeof setInterval>;
  protected readonly facilities = FACILITIES;
  protected readonly numbers = NUMBERS;
  protected readonly audiences = AUDIENCES;
  protected readonly plans = PLANS;
  protected readonly faqs = FAQS;
  protected readonly storeUrl = SENDER_STORE_URL;
  protected readonly phases = PHASES;
  /** The section on screen, for the nav's highlight. */
  protected readonly active = signal('');

  /** Smooth scrolling for this page only; it is torn down on leaving, as the app shell scrolls its own panel. */
  private lenis: Lenis | null = null;

  constructor() {
    const destroyRef = inject(DestroyRef);
    const meta = inject(PageMeta);
    meta.set({ title: TITLE, description: DESCRIPTION, path: '/' });
    destroyRef.onDestroy(() => meta.clear());
    // Arriving from another page of the app (the blog's links to /#faq and the like), not a fresh load: the window
    // still holds that page's scroll, and the router has no scroll restoration (app.config.ts).
    const routed = inject(Router).navigated;
    afterNextRender(() => {
      // Lenis honours reduced motion by itself: scrolling then tracks the input 1:1 and jumps are instant.
      this.lenis = new Lenis({ autoRaf: true });
      destroyRef.onDestroy(() => this.lenis?.destroy());
      let target: HTMLElement | null = null;
      try {
        target = location.hash.length > 1 ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null;
      } catch {
        // A malformed hash (`/#%`): start at the top rather than skip the rest of this setup.
      }
      if (target) this.lenis.scrollTo(target, { immediate: true });
      else if (routed) window.scrollTo(0, 0);

      const preloader = document.getElementById('landing-preloader');
      if (preloader && !preloader.hidden && !still()) {
        animate([
          ['.preloader-message', { x: [0, 38, 54], y: [0, -10, 28], scale: [1, 0.58], opacity: [1, 0] }, { at: 0, duration: 0.24 }],
          ['.preloader-receipt', { scale: [1, 1.13, 1] }, { at: 0.09, duration: 0.22 }],
          ['.preloader-receipt svg', { opacity: [0, 1], y: [4, 0] }, { at: 0.09, duration: 0.18 }],
          [preloader, { opacity: [1, 0] }, { at: 0.25, duration: 0.19 }],
        ], { defaultTransition: { ease: EASE_OUT } }).then(() => preloader.remove());
      } else {
        preloader?.remove();
      }

      // A band across the middle of the screen: whichever section crosses it is "current".
      // The callback returns a leave handler: without one, inView stops watching after the first entry.
      const stops = [...this.el.querySelectorAll<HTMLElement>('section[id]')].map((s) =>
        inView(
          s,
          () => {
            this.active.set(s.id);
            return () => undefined;
          },
          { margin: '-45% 0px -45% 0px' },
        ),
      );
      // Reduced motion keeps the slider still; the dots still switch it.
      if (!still()) this.autoplay();
      destroyRef.onDestroy(() => clearInterval(this.timer));

      if (!still()) {
        const bar = this.el.querySelector('.progress');
        if (bar) stops.push(scroll(animate(bar, { scaleX: [0, 1] }, { ease: 'linear' })));
        // The hero's first slide: the headline wipes up out of a mask, the rest rises after it.
        const h1 = this.el.querySelector('#hero-title');
        if (h1) animate(h1, { clipPath: ['inset(-10% -4% 100% -4%)', 'inset(-10% -4% -12% -4%)'], y: [28, 0] }, { duration: 0.9, ease: EASE_OUT });
        animate(this.el.querySelectorAll('.hero-live > .hero-lede, .hero-copy > :not(.hero-text)'), { opacity: [0, 1], y: [24, 0] }, { ...SPRING, delay: stagger(0.08, { startDelay: 0.25 }) });
        stops.push(...this.senderMotion());
        // The footer's wordmark rises into place as the close scrolls into view.
        const giant = this.el.querySelector('.giant');
        if (giant) stops.push(scroll(animate(giant, { y: ['45%', '0%'] }, { ease: 'linear' }), { target: giant, offset: ['start end', 'end end'] }));
      }
      destroyRef.onDestroy(() => stops.forEach((stop) => stop()));
    });
  }

  /**
   * Wuzie Sender's quiet moves: on first view the store listing's button is pressed and turns to "Added", and in
   * How it works the extension's icon pops and Chrome's "added" note drops from it; in What Wuzie Sender does the
   * send runs along the track, phase by phase, while it is on screen. Returns the watchers to stop. The hidden
   * start is written here, so without script nothing is hidden.
   */
  private senderMotion(): (() => void)[] {
    const stops: (() => void)[] = [];
    const omni = this.el.querySelector<HTMLElement>('.omni');
    const ext = omni?.querySelector('.omni-ext');
    const note = omni?.querySelector<HTMLElement>('.omni-added');
    if (omni && ext && note) {
      note.style.opacity = '0';
      stops.push(
        inView(
          omni,
          () => {
            animate(ext, { scale: [0.6, 1.14, 1] }, { duration: 0.6, ease: EASE_OUT });
            animate(note, { opacity: [0, 1], y: [-12, 0], scale: [0.92, 1] }, { ...SPRING, delay: 0.4 });
          },
          { amount: 0.6 },
        ),
      );
    }
    // The store listing's button is pressed and turns to "Added", as installing does.
    const storeBtn = this.el.querySelector<HTMLElement>('.store-btn');
    if (storeBtn) {
      stops.push(
        inView(
          storeBtn,
          () => {
            animate(storeBtn, { scale: [1, 0.92, 1] }, { duration: 0.35, ease: EASE_OUT, delay: 0.9 }).then(() =>
              storeBtn.classList.add('added'),
            );
          },
          { amount: 0.8 },
        ),
      );
    }
    return stops;
  }

  /** Shows hero slide `i`; a chosen slide gets its full time before the next one comes. */
  protected go(i: number): void {
    if (i === this.slide()) return;
    this.prev.set(this.slide());
    this.slide.set(i);
    if (this.timer !== undefined) this.autoplay();
  }

  private autoplay(): void {
    clearInterval(this.timer);
    this.timer = setInterval(() => document.hidden || this.go((this.slide() + 1) % SLIDES.length), SLIDE_MS);
  }

  /**
   * In-page links (`#id`) glide there with Lenis, landing below the floating bar. Lenis's own anchor option
   * would leave the browser's instant jump in place and skip the focus move the skip link exists for.
   */
  protected jump(event: MouseEvent): void {
    const link = (event.target as Element | null)?.closest<HTMLAnchorElement>('a[href^="#"]');
    const target = link && document.getElementById(link.hash.slice(1));
    if (!link || !target) return;
    event.preventDefault();
    // Lenis honours the section's scroll-margin-top (landing.scss), so it lands below the floating bar.
    if (this.lenis) this.lenis.scrollTo(target);
    else target.scrollIntoView();
    if (link.classList.contains('skip-to-content')) target.focus({ preventScroll: true });
  }

  /** A mailto with the subject and a short brief filled in, so the request arrives answerable. */
  protected mail(subject: string): string {
    const body =
      'Hi Wuzie team,\n\nBusiness name:\nWhat we do:\nWhatsApp numbers we would link:\nRoughly how many contacts:\n\nThanks';
    return `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  }
}
