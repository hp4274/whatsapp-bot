import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { type Subscription, filter, map } from 'rxjs';

import { type ChannelDetail, OpsApi } from './admin/ops-api';
import { SERVICE_META, SOON_SERVICES } from './admin/service-meta';
import { TenancyApi } from './core/api';
import { Auth, Role, Tenant } from './core/auth';
import { AccountDialog } from './core/account-dialog';
import { ConnectGate } from './core/connect-gate';
import { LinkPopup } from './core/link-popup';
import { ConfirmDialog } from './core/confirm-dialog';
import { SendIsland } from './core/send-island';
import { EMBEDDED, MIN_SENDER_VERSION, SENDER_STORE_URL, SenderExtension } from './core/sender-extension';
import { AdminNotifications } from './admin/admin-notifications';
import { AdminWaiting } from './admin/admin-waiting';
import { type AdminSection, sectionOfUrl } from './admin/admin-sections';
import { Store, ThemeMode, isBare } from './core/store';
import { rememberReferral } from './core/referral';
import { installDatePicker } from './core/date-picker';
import { type Guide, GUIDES, guideFor } from './core/guides';
import { PageGuide } from './core/page-guide';

type NavItem = {
  path: string;
  label: string;
  icon: string;
  min?: Role;
  service?: string;
  /** A service not open yet: shown with "Soon", not a link. */
  soon?: boolean;
  /** What waits there, counted on the right of the item (super admin): new leads, or limit requests. */
  count?: 'leads' | 'requests';
  /** Platform pages: the staff-role section that opens it (Auth.can). */
  section?: AdminSection | 'settings';
};

/** One block of the sidebar, as the template renders it; an empty heading renders no label. */
interface NavSection {
  readonly heading: string;
  readonly items: readonly NavItem[];
}

/** Tabler glyphs, rendered as `ti ti-<icon>`. */
const ICONS = {
  replies: 'message-bolt',
  payment: 'cash',
  history: 'history',
  team: 'users',
  tenants: 'building',
  plans: 'crown',
  usage: 'chart-histogram',
  health: 'heart-rate-monitor',
  audit: 'list-search',
  channels: 'device-mobile',
  contacts: 'address-book',
  school: 'school',
};

const SERVICE_GROUPS = [
  {
    heading: 'Messaging',
    services: [
      'school_whatsapp_bot',
      'whatsapp_channels',
      'templates',
      'auto_replies',
      'campaigns',
      'otp',
    ],
  },
  {
    heading: 'Customers',
    services: ['contacts', 'payment_reminders', 'faq', 'tickets', 'appointments'],
  },
  {
    heading: 'Commerce',
    services: ['orders', 'catalog', 'leads', 'subscriptions', 'events'],
  },
  {
    heading: 'Platform',
    services: ['workflows', 'api', 'analytics', 'integrations', 'ai'],
  },
];

/** Theme choices for the account foot, in the order the segmented control shows them. */
const THEMES: readonly { value: ThemeMode; label: string; icon: string }[] = [
  { value: 'auto', label: 'Auto', icon: 'device-desktop' },
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
];

const COLLAPSE_KEY = 'wsender.sidebar-collapsed';

/** A channel's contribution to the platform average; disabled (`off`) channels do not count. */
const HEALTH_SCORE: Readonly<Record<string, number>> = { ok: 100, warn: 50, bad: 0 };

const HEALTH_REFRESH_MS = 60_000;

/** Reads still work past the grace days (server app.js 402 gate is writes-only), so the banner says what stopped. */
const SUBSCRIPTION_ENDED_TEXT =
  'Your subscription has ended. You can still see your data, but nothing is sent and changes are off. Contact your provider to renew.';

/** Web Storage throws outright in some privacy modes, so the read is guarded. */
function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === 'true';
  } catch {
    return false;
  }
}

/** The page guide stays open across reloads until the user closes it. */
const GUIDE_KEY = 'wuzie.guide.open';

/** The guide's width when the user has dragged it; without one the stylesheet's own width applies. */
const GUIDE_WIDTH_KEY = 'wuzie.guide.width';
const GUIDE_MIN = 300;
const GUIDE_MAX = 760;

function readGuideWidth(): number | null {
  try {
    const n = Number(localStorage.getItem(GUIDE_WIDTH_KEY));
    return n >= GUIDE_MIN && n <= GUIDE_MAX ? n : null;
  } catch {
    return null;
  }
}

function readGuideOpen(): boolean {
  try {
    return localStorage.getItem(GUIDE_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * The signed-in shell: two detached panels on the page ground, after the
 * Kardlyz dashboard layout. The sidebar carries the brand, the workspace and
 * its connection status, the navigation and — pinned at its foot — the
 * account with theme, sign-out and leave-tenant. The content panel holds the
 * routed page and is the only thing that scrolls.
 *
 * On wide screens the sidebar can fold to an icon rail (remembered, since a
 * rail someone chose is a preference). Below `lg` it becomes a drawer, so the
 * content panel grows a slim top bar to open it.
 */
@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, SendIsland, AccountDialog, ConfirmDialog, AdminNotifications, ConnectGate, LinkPopup, PageGuide],
  templateUrl: './app.html',
  styleUrl: './app.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'closeNav()',
    '(document:wheel)': 'keepNumber($event)',
    '(document:keydown)': 'keepNumber($event)',
  },
})
export class App {
  protected readonly store = inject(Store);
  protected readonly auth = inject(Auth);
  private readonly router = inject(Router);
  private readonly tenancy = inject(TenancyApi);
  private readonly ops = inject(OpsApi);
  private readonly destroyRef = inject(DestroyRef);

  /** The tenant a super admin has opened, so the rail can show what that tenant sees. */
  private readonly acting = signal<Tenant | null>(null);

  /** What waits on the super admin: the bell loads it; the sidebar shows its counts. */
  protected readonly waiting = inject(AdminWaiting);

  /** A super admin looking at the whole platform rather than inside one tenant. */
  protected readonly platformView = computed(
    () => this.auth.isSuperAdmin() && this.auth.actingTenantId() === null,
  );

  /** The fleet poll reads Health: a staff role without it would only collect 403s. */
  private readonly fleetAllowed = computed(
    () => this.auth.can('health') || this.auth.can('services'),
  );

  /** Every channel on the platform; null until the first load lands, 'error' if it failed. */
  private readonly fleet = signal<readonly ChannelDetail[] | 'error' | null>(null);

  /**
   * The subscription-ended banner. `/api/auth/me` says so on load; a 402 says so
   * when the grace ran out while the page was open (`Auth.blocked`).
   */
  protected readonly subscriptionEnded = computed(
    () =>
      this.auth.blocked() ??
      (this.auth.tenant()?.subscription?.state === 'expired' ? SUBSCRIPTION_ENDED_TEXT : null),
  );

  constructor() {
    // A marketer's link can land on any page; the code waits for the visitor's request for an account.
    rememberReferral(location.search);
    // Every date and time field's pop-up in the theme (the browser's own cannot be styled): core/date-picker.ts.
    installDatePicker();
    // In the Wuzie Sender popup the theme toggle is the extension's (extension/popup.js posts it to this frame).
    if (EMBEDDED) {
      window.addEventListener('message', (event) => {
        const mode = event.data?.type === 'wuzie:theme' ? event.data.mode : null;
        if (event.source !== window.parent || (mode !== 'light' && mode !== 'dark')) return;
        // From the popup's theme button: the same wave as here, from that button (x/y in this frame, so above it).
        const { x, y } = event.data;
        const from = Number.isFinite(x) && Number.isFinite(y) ? new MouseEvent('click', { clientX: x, clientY: y }) : undefined;
        this.store.setTheme(mode, from);
      });
      // Which page is showing, so the popup marks its tab (Send goes straight to the campaign's report).
      this.router.events
        .pipe(filter((event): event is NavigationEnd => event instanceof NavigationEnd), takeUntilDestroyed())
        .subscribe((event) => window.parent.postMessage({ type: 'wuzie:page', path: event.urlAfterRedirects }, '*'));
    }
    // A 402 means /me is stale: re-read it, so a renewal (which re-reads it too) can lift the banner.
    effect(() => {
      if (this.auth.blocked()) untracked(() => this.auth.refresh());
    });
    // Renewed: /me no longer says expired, so the 402's banner goes. Tracks the tenant only,
    // or the 402 above would clear itself before /me caught up.
    effect(() => {
      const state = this.auth.tenant()?.subscription?.state;
      if (state && state !== 'expired') untracked(() => this.auth.blocked.set(null));
    });

    // The theme belongs to the dashboard: the landing page and sign-in stay light whatever was picked here.
    effect(() => this.store.setPublicPage(this.bare()));

    // Only the platform view needs the fleet, so nobody else pays for the poll. The
    // computed above flips only on a real view change, which keeps the timer from
    // restarting whenever the user object is refreshed.
    effect((onCleanup) => {
      if (!this.platformView() || !this.fleetAllowed()) {
        this.fleet.set(null);
        return;
      }
      let inflight: Subscription | undefined;
      const load = () => {
        inflight?.unsubscribe();
        inflight = this.ops
          .health()
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe({
            next: ({ channels }) => this.fleet.set(channels),
            error: () => this.fleet.set('error'),
          });
      };
      load();
      const timer = setInterval(() => document.hidden || load(), HEALTH_REFRESH_MS);
      onCleanup(() => {
        clearInterval(timer);
        inflight?.unsubscribe();
      });
    });

    effect(() => {
      const id = this.auth.actingTenantId();
      if (!this.auth.isSuperAdmin() || id === null) {
        this.acting.set(null);
        return;
      }
      this.tenancy.tenants().subscribe({
        next: ({ tenants }) => this.acting.set(tenants.find((t) => t.id === id) ?? null),
        error: () => this.acting.set(null),
      });
    });

    // A staff role changed while its page is open (AdminNotifications re-reads /me): off a page it no longer opens.
    effect(() => {
      if (!this.platformView() || !this.auth.user()) return;
      const home = this.auth.adminHome();
      untracked(() => {
        const section = sectionOfUrl(this.router.url);
        if (section && !this.auth.can(section) && home) this.router.navigateByUrl(home);
      });
    });

    // A drawer left open over the page it just opened would hide that page.
    this.router.events
      .pipe(
        filter((event) => event instanceof NavigationEnd),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => this.closeNav());
  }

  /** Shown inside the Wuzie Sender panel on WhatsApp Web: the page without the shell. */
  protected readonly embedded = EMBEDDED;

  private readonly sender = inject(SenderExtension);
  protected readonly senderStoreUrl = SENDER_STORE_URL;
  /**
   * After sign-in, a business on a computer without Wuzie Sender (or with an old one) is asked to get it from the
   * Chrome Web Store. Not on a phone (no extensions there), nor in the super admin's platform view.
   */
  protected readonly senderPrompt = computed(() => {
    if (EMBEDDED || !this.auth.tenant() || this.platformView() || /Mobi|Android/i.test(navigator.userAgent)) return null;
    if (!this.sender.installed()) {
      return { update: false, text: 'Add Wuzie Sender to Chrome to send campaigns from WhatsApp Web on this computer.' };
    }
    if (this.sender.outdated()) {
      return {
        update: true,
        text: `Your Wuzie Sender is ${this.sender.version}; ${MIN_SENDER_VERSION} is out. Remove the old one in `
          + 'chrome://extensions and add it again from the Chrome Web Store.',
      };
    }
    return null;
  });
  protected reloadPage(): void {
    location.reload();
  }

  /** The landing page and the sign-in screen are full-bleed: no sidebar, no content panel. */
  protected readonly bare = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => isBare(event.urlAfterRedirects)),
    ),
    { initialValue: isBare(location.pathname) },
  );

  protected readonly themes = THEMES;

  /** Folded to an icon rail; only honoured at `lg` and up, where the sidebar is in the flow. */
  protected readonly collapsed = signal(readCollapsed());

  /** The sidebar as a drawer, below `lg`. */
  protected readonly navOpen = signal(false);

  private readonly url = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects),
    ),
    { initialValue: location.pathname },
  );

  /** The written guide for this page (tenant dashboard only), or null when the page has none. */
  protected readonly guide = computed<Guide | null>(() => {
    if (this.platformView()) return null;
    const key = guideFor(this.url());
    return key ? (GUIDES[key] ?? null) : null;
  });

  /** The last guide shown, so the panel keeps its words while it slides shut on a page without one. */
  protected readonly shownGuide = linkedSignal<Guide | null, Guide | null>({
    source: this.guide,
    computation: (next, prev) => next ?? prev?.value ?? null,
  });

  /** Open/closed is the user's choice: clicks in the page never close it, and a reload keeps it. */
  protected readonly guideOpen = signal(readGuideOpen());

  protected setGuideOpen(open: boolean): void {
    this.guideOpen.set(open);
    try {
      localStorage.setItem(GUIDE_KEY, open ? '1' : '0');
    } catch {
      // Storage blocked: it still works for this visit.
    }
  }

  /** Dragged width of the guide in px (null: the default). The page panel is its flex sibling, so it takes the rest. */
  protected readonly guideWidth = signal(readGuideWidth());
  protected readonly guideResizing = signal(false);

  protected setGuideWidth(px: number): void {
    const width = Math.round(Math.min(GUIDE_MAX, Math.max(GUIDE_MIN, px)));
    this.guideWidth.set(width);
    try {
      localStorage.setItem(GUIDE_WIDTH_KEY, String(width));
    } catch {
      // Storage blocked: it still works for this visit.
    }
  }

  /** Drag the guide's left edge: its right edge stays put, so the width is the distance from the pointer to it. */
  protected startGuideResize(event: PointerEvent, guide: HTMLElement): void {
    const grip = event.currentTarget as HTMLElement;
    grip.setPointerCapture(event.pointerId);
    this.guideResizing.set(true);
    const right = guide.getBoundingClientRect().right;
    const move = (e: PointerEvent): void => this.setGuideWidth(right - e.clientX);
    const stop = (): void => {
      this.guideResizing.set(false);
      grip.removeEventListener('pointermove', move);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', stop, { once: true });
    grip.addEventListener('pointercancel', stop, { once: true });
  }

  /** The same with the keyboard: left widens, right narrows. */
  protected nudgeGuide(guide: HTMLElement, by: number): void {
    this.setGuideWidth(guide.getBoundingClientRect().width + by);
  }

  /**
   * A tenant's sidebar, grouped by what someone came to do: send, look after
   * customers, see results, or set things up. Home stands alone above them.
   * Items the tenant lacks the service or role for drop out, and a section
   * left with nothing drops with them.
   */
  private readonly tenantNav: readonly NavSection[] = [
    { heading: '', items: [{ path: '/home', label: 'Home', icon: 'smart-home' }] },
    {
      heading: 'Messaging',
      items: [
        { path: '/campaigns', label: 'Campaigns', icon: 'speakerphone', service: 'campaigns' },
        { path: '/templates', label: 'Templates', icon: 'file-text', service: 'templates' },
        { path: '/auto-replies', label: 'Auto-Replies', icon: ICONS.replies, service: 'auto_replies' },
        { path: '/storage', label: 'Storage', icon: 'folders', service: 'campaigns' },
        { path: '/school', label: 'School Assistant', icon: ICONS.school, service: 'school_whatsapp_bot' },
        { path: '/otp', label: 'WhatsApp OTP', icon: 'password', service: 'otp' },
      ],
    },
    {
      heading: 'Customers',
      items: [
        { path: '/contacts', label: 'Contacts', icon: ICONS.contacts, service: 'contacts' },
        { path: '/tickets', label: 'Tickets', icon: 'ticket', service: 'tickets' },
        { path: '/knowledge', label: 'FAQ', icon: 'help-circle', service: 'faq' },
        { path: '/payment-reminder', label: 'Payment Reminder', icon: ICONS.payment, service: 'payment_reminders' },
        { path: '/records/appointment', label: 'Appointments', icon: 'calendar-event', service: 'appointments' },
        { path: '/records/order', label: 'Orders', icon: 'shopping-cart', service: 'orders' },
        { path: '/catalog', label: 'WhatsApp Catalog', icon: 'building-store', service: 'catalog' },
        { path: '/records/lead', label: 'Leads', icon: 'user-search', service: 'leads' },
        { path: '/records/subscription', label: 'Subscriptions', icon: 'refresh', service: 'subscriptions' },
        { path: '/records/event', label: 'Events', icon: 'confetti', service: 'events' },
      ],
    },
    {
      heading: 'Insights',
      items: [
        { path: '/analytics', label: 'Analytics', icon: 'chart-bar', service: 'analytics' },
        { path: '/history', label: 'History', icon: ICONS.history },
      ],
    },
    {
      heading: 'Settings',
      items: [
        { path: '/whatsapp', label: 'WhatsApp', icon: 'brand-whatsapp', service: 'whatsapp_channels', min: 'admin' },
        { path: '/team', label: 'Team', icon: ICONS.team, min: 'admin' },
        { path: '/workflows', label: 'Workflows', icon: 'hierarchy-3', service: 'workflows' },
        { path: '/developer', label: 'API & Webhooks', icon: 'api', service: 'api' },
      ],
    },
  ];

  /** The super admin's own pages, above the per-service settings on the platform view. */
  private readonly platformNav: readonly NavItem[] = [
    { path: '/admin/tenants', label: 'Tenants', icon: ICONS.tenants, count: 'requests', section: 'tenants' },
    { path: '/admin/leads', label: 'Leads', icon: 'user-plus', count: 'leads', section: 'leads' },
    { path: '/admin/plans', label: 'Plans & billing', icon: ICONS.plans, section: 'plans' },
    { path: '/admin/payments', label: 'Payments', icon: 'cash', section: 'payments' },
    { path: '/admin/referrals', label: 'Referrals', icon: 'affiliate', section: 'referrals' },
    { path: '/admin/wuzie', label: 'Wuzie WhatsApp', icon: 'brand-whatsapp', section: 'wuzie' },
    { path: '/admin/usage', label: 'Usage', icon: ICONS.usage, section: 'usage' },
    { path: '/admin/health', label: 'Health', icon: ICONS.health, section: 'health' },
    { path: '/admin/number-collections', label: 'Number collections', icon: 'address-book', section: 'number_collections' },
    { path: '/admin/audit-logs', label: 'Audit logs', icon: ICONS.audit, section: 'audit' },
  ];

  /** The platform's own setup, at the foot of the sidebar: who works on it and what each of them opens. */
  private readonly settingsNav: readonly NavItem[] = [
    { path: '/admin/settings', label: 'Roles & staff', icon: 'user-shield', section: 'settings' },
  ];

  /**
   * Tenant users see the services they have.  A super admin on the platform view
   * sees each service as its own settings page; once inside a tenant they get
   * that tenant's sections like anyone else, owner-level.
   */
  protected readonly sections = computed<NavSection[]>(() => {
    if (!this.auth.user()) return [];
    const superAdmin = this.auth.isSuperAdmin();
    if (this.platformView()) {
      // A staff role sees the pages it opens; Settings is the full admin's alone.
      const can = (item: NavItem) => !item.section || this.auth.can(item.section);
      return [
        { heading: 'Platform', items: this.platformNav.filter(can) },
        ...(this.auth.can('services') ? SERVICE_GROUPS : []).map((group) => ({
          heading: group.heading,
          items: group.services
            .filter((key) => SERVICE_META[key])
            .map((key) => {
              const meta = SERVICE_META[key];
              return { path: `/admin/services/${key}`, label: meta.label, icon: meta.icon, soon: SOON_SERVICES.has(key) };
            }),
        })),
        { heading: 'Settings', items: this.settingsNav.filter(can) },
      ].filter((section) => section.items.length);
    }
    const owned = superAdmin ? this.acting()?.services : this.auth.tenant()?.services;
    const visible = (item: NavItem) =>
      // A business sees only what it can use: coming-soon services are listed on the platform view alone.
      !(item.service && (SOON_SERVICES.has(item.service) || (owned && !owned.includes(item.service)))) &&
      (superAdmin || !item.min || this.auth.atLeast(item.min));
    return this.tenantNav
      .map((section) => ({
        heading: section.heading,
        items: section.items.filter(visible),
      }))
      .filter((section) => section.items.length);
  });

  /**
   * A number box changes only by typing: the wheel scrolls the page instead of the value (the box lets go of focus),
   * and the arrow keys do not step it. Every number box in the app, wherever it is.
   */
  protected keepNumber(event: Event): void {
    const box = event.target;
    if (!(box instanceof HTMLInputElement) || box.type !== 'number') return;
    if (event.type === 'wheel') {
      if (document.activeElement === box) box.blur();
    } else if ((event as KeyboardEvent).key === 'ArrowUp' || (event as KeyboardEvent).key === 'ArrowDown') {
      event.preventDefault();
    }
  }

  /** The count on the right of a sidebar item: what waits there, or nothing. */
  protected navCount(item: NavItem): number {
    if (item.count === 'leads') return this.waiting.leads();
    if (item.count === 'requests') return this.waiting.requests();
    return 0;
  }

  /** What the header calls the current workspace. */
  protected readonly workspace = computed(() => {
    const user = this.auth.user();
    if (!user) return 'Wuzie';
    if (user.role !== 'super_admin') return this.auth.tenant()?.name ?? 'Wuzie';
    const acting = this.auth.actingTenantId();
    return acting === null ? 'Platform admin' : (this.acting()?.name ?? `Tenant ${acting}`);
  });

  /** Average score and online count over the enabled channels; null/'error' mirror `fleet`. */
  private readonly fleetHealth = computed(() => {
    const rows = this.fleet();
    if (rows === null || rows === 'error') return rows;
    const live = rows.filter((c) => c.severity !== 'off');
    const total = live.reduce((sum, c) => sum + (HEALTH_SCORE[c.severity] ?? 0), 0);
    return {
      count: live.length,
      online: live.filter((c) => c.state === 'connected').length,
      score: live.length ? Math.round(total / live.length) : 0,
    };
  });

  /** Dot colour in the platform view: the store's tone describes one tenant's number, not the fleet. */
  private readonly platformTone = computed<'muted' | 'primary' | 'warning' | 'danger'>(() => {
    const health = this.fleetHealth();
    if (!health || health === 'error' || !health.count) return 'muted';
    return health.score >= 90 ? 'primary' : health.score >= 60 ? 'warning' : 'danger';
  });

  protected readonly subtitle = computed(() => {
    const connection = this.store.connection();
    if (!this.auth.user()) return 'Signed out';
    if (this.platformView()) {
      if (!this.fleetAllowed()) return 'Platform staff';
      const health = this.fleetHealth();
      if (health === null) return 'Checking connections...';
      if (health === 'error') return 'Connection health unavailable';
      if (!health.count) return 'No connections yet';
      return `Avg connection health ${health.score}% · ${health.online} of ${health.count} online`;
    }
    if (!this.store.streamOnline()) return 'Backend not reachable';
    return connection.connected ? `Connected - ${connection.name}` : 'Not connected';
  });

  protected readonly toneColor = computed(() => {
    const tone = this.platformView() ? this.platformTone() : this.store.statusTone();
    return {
      muted: 'var(--text-muted)',
      primary: 'var(--primary)',
      warning: 'var(--warning)',
      danger: 'var(--danger)',
    }[tone];
  });

  /** Two letters for the avatar glyph, from the name or, failing that, the email. */
  protected readonly initials = computed(() => {
    const user = this.auth.user();
    const source = (user?.name || user?.email || '?').trim();
    const words = source.split(/[\s@._-]+/).filter(Boolean);
    const letters = words.length > 1 ? words[0][0] + words[1][0] : source.slice(0, 2);
    return letters.toUpperCase();
  });

  /** The role as people say it: `super_admin` reads "Super admin". */
  protected readonly roleLabel = computed(() => {
    if (this.auth.user()?.access) return 'Staff';
    const role = this.auth.user()?.role ?? '';
    const words = role.replace(/_/g, ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  });

  /** Closes the drawer: Escape, the scrim, or a navigation. */
  protected closeNav(): void {
    this.navOpen.set(false);
  }

  protected toggleCollapsed(): void {
    this.collapsed.update((value) => !value);
    try {
      localStorage.setItem(COLLAPSE_KEY, String(this.collapsed()));
    } catch {
      // Private windows and blocked site data: the rail still folds, it simply
      // will not be remembered.
    }
  }

  /** The icon rail has room for one theme button, so it steps auto → light → dark. */
  protected cycleTheme(event: Event): void {
    const index = THEMES.findIndex((theme) => theme.value === this.store.theme());
    this.store.setTheme(THEMES[(index + 1) % THEMES.length].value, event);
  }

  /** Glyph for the rail's single theme button, matching the mode it is in. */
  protected readonly themeIcon = computed(
    () => THEMES.find((theme) => theme.value === this.store.theme())?.icon ?? 'sun-moon',
  );

  /** Your own email and password (AccountDialog), from the account row. */
  protected readonly accountOpen = signal(false);

  /** Sign-out asks first, with the same dialog as deleting a tenant. */
  protected readonly confirmSignOut = signal(false);

  protected signOut() {
    this.confirmSignOut.set(false);
    this.auth.logout();
    this.store.stop();
    this.router.navigate(['/login']);
  }

  /** Back to the platform view: drop the tenant and close its stream. */
  protected leaveTenant() {
    this.auth.actAs(null);
    this.store.stop();
    this.router.navigate(['/admin/tenants']);
  }
}
