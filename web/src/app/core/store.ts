/**
 * Shared application state as signals, fed by the server's event stream.
 *
 * The server is the source of truth: the UI never invents a status.  Events
 * arrive over SSE (connection changes, campaign stats, QR codes) and land in
 * signals the components read directly.
 */

import { DestroyRef, Injectable, NgZone, computed, effect, inject, signal, untracked } from '@angular/core';

import { Api, CampaignStats, ConnectionState, SafetyStatus } from './api';
import { Auth } from './auth';

/** `auto` follows the operating system. */
export type ThemeMode = 'auto' | 'light' | 'dark';

/** Where the wave starts: the pointer, or the button's centre for a keyboard "click". */
function clickPoint(event: Event): { x: number; y: number } {
  const { clientX, clientY } = event as MouseEvent;
  if (clientX || clientY) return { x: clientX, y: clientY };
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

/** One message from the SSE stream; `type` selects the handler, the rest is payload. */
export interface ServerEvent {
  type: string;
  [key: string]: unknown;
}

/** What the dashboard shows before the first stats arrive. */
export const EMPTY_STATS: CampaignStats = {
  total: 0,
  successful: 0,
  failed: 0,
  processed: 0,
  pending: 0,
  duplicates: 0,
  state: 'RUNNING',
};

/** The connection card before the server has said anything. */
const EMPTY_CONNECTION: ConnectionState = {
  connected: false,
  transport: 'baileys',
  name: null,
  account: '',
  detail: '',
  realDelivery: false,
  supportsReceipts: false,
  qr: null,
};

/** Live app state; see the file header for how events reach it. */
@Injectable({ providedIn: 'root' })
export class Store {
  private readonly api = inject(Api);
  private readonly zone = inject(NgZone);
  private readonly auth = inject(Auth);

  /** Mirror of the active number's transport state. */
  readonly connection = signal<ConnectionState>(EMPTY_CONNECTION);
  /**
   * The active number is QR-linked (server QR_TRANSPORTS): it runs on sending levels, and buttons
   * go out as a numbered text menu.
   */
  readonly qrNumber = computed(() => this.connection().transport === 'baileys');
  readonly stats = signal<CampaignStats>(EMPTY_STATS);
  readonly qr = signal<string | null>(null);
  readonly safety = signal<SafetyStatus | null>(null);
  /**
   * Set while the engine is deliberately waiting between messages. `until` is when the wait ends
   * on this browser's clock: the server says "wait 12s" once, the countdown is ours.
   */
  readonly pacing = signal<{ seconds: number; resting: boolean; until: number } | null>(null);
  /** Wall clock, ticking every second while the stream is open: countdowns read it instead of timers of their own. */
  readonly now = signal(Date.now());
  readonly statusLine = signal('Ready.');
  readonly statusTone = signal<'muted' | 'primary' | 'warning' | 'danger'>('muted');
  readonly connecting = signal(false);
  readonly streamOnline = signal(false);
  /** Bumped whenever the server says the history table changed. */
  readonly historyRevision = signal(0);
  readonly theme = signal<ThemeMode>(readStoredTheme());
  /**
   * The landing page and sign-in are always light: the theme is a dashboard setting, and a visitor never chose
   * one. Read from the address at boot so a reload on /login does not flash dark; the shell keeps it current.
   */
  private publicPage = isBare(location.pathname);
  /** Which WhatsApp number the UI is working on; owned by Auth, mirrored here. */
  readonly channelId = this.auth.channelId;
  /** The numbers the QR popup (core/link-popup.ts) links one after another; null = closed. */
  readonly linkAsk = signal<readonly number[] | null>(null);

  /**
   * A campaign's "Connect number": the QR popup for its numbers that are not connected, or its own number when
   * none reads down (held for it all the same).
   */
  linkCampaign(c: { channelId: number | null; numbers?: readonly { channelId: number }[] }, isDown: (id: number) => boolean) {
    const ids = [...new Set([c.channelId, ...(c.numbers ?? []).map((n) => n.channelId)])].filter((id): id is number => id !== null);
    const down = ids.filter(isDown);
    if (ids.length) this.linkAsk.set(down.length ? down : ids.slice(0, 1));
  }

  /** Whole seconds left of the current wait between messages; 0 once it is over. */
  readonly pacingLeft = computed(() => {
    const wait = this.pacing();
    return wait ? Math.max(0, Math.ceil((wait.until - this.now()) / 1000)) : 0;
  });

  /** 0 to 1 share of the current campaign already processed. */
  readonly progress = computed(() => {
    const { total, processed } = this.stats();
    return total > 0 ? Math.min(1, processed / total) : 0;
  });

  private readonly listeners = new Set<(topic: string) => void>();
  private source: EventSource | null = null;
  private clock: ReturnType<typeof setInterval> | null = null;
  /** Whether this session's stream has said hello before, so the next hello is a reconnect. */
  private everOpened = false;
  private reopen: ReturnType<typeof setTimeout> | null = null;
  /** Refused reopens in a row; each waits longer, so a stream the server keeps refusing does not spin. */
  private refusals = 0;
  /** The stream was closed because the page went into the back/forward cache. */
  private resumeOnShow = false;

  constructor() {
    this.applyTheme(this.theme());
    // "Auto" follows the OS live: without this a day/night switch needs a reload.
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (this.theme() === 'auto') this.applyTheme('auto');
    });
    // A 401 clears the token without going through sign-out: close the stream it was using.
    effect(() => {
      if (!this.auth.token()) untracked(() => this.stop());
    });
    // A page kept in the back/forward cache keeps its stream open, so a few reloads use up the browser's six
    // connections to this host and the next page hangs blank. Close it on the way out and reopen it on return;
    // that hello counts as a reconnect, so pages reload whatever they missed.
    addEventListener('pagehide', (event) => {
      if (!event.persisted || !this.source) return;
      this.dispose();
      this.resumeOnShow = true;
    });
    addEventListener('pageshow', (event) => {
      if (!event.persisted || !this.resumeOnShow) return;
      this.resumeOnShow = false;
      this.zone.run(() => this.start());
    });
  }

  /**
   * Open the stream for the signed-in user.  Nothing talks to the API before
   * this: an anonymous visitor would only get 401s, and a super admin has no
   * tenant to stream until they pick one.
   */
  start() {
    if (this.source) return;
    // An answer for a number the page has since left is dropped: one number's "connected" painted onto the next
    // closed its link popup mid-link (the link card read it as "this number linked").
    const at = this.channelId();
    this.api.connection().subscribe({
      next: (state) => {
        if (this.channelId() !== at) return;
        this.connection.set(state);
        if (state.qr) this.qr.set(state.qr);
      },
      error: () => this.channelId() === at && this.setStatus('Backend not reachable', 'danger'),
    });
    this.refreshStats();
    this.listen();
    // A hidden tab skips the tick (every countdown and "x min ago" re-renders on it); the next one after it shows catches up.
    this.clock ??= setInterval(() => document.hidden || this.now.set(Date.now()), 1000);
  }

  /** A send keeps running on the server after a tab closes, so ask where it got to. */
  refreshStats() {
    const at = this.channelId();
    this.api.stats().subscribe({
      // Another number's counts would show as this one's (the island, the wizard's estimates).
      next: ({ stats }) => this.channelId() === at && this.takeStats(stats),
      error: () => undefined,
    });
  }

  /**
   * Switch the number every later request acts on, and re-open the stream. Open pages show the old number's
   * data (or, after a stale pick, the 404s it caused), so every watcher reloads once against the new one.
   */
  useChannel(channelId: number | null) {
    if (this.channelId() === channelId) return;
    this.auth.useChannel(channelId);
    const live = Boolean(this.source);
    this.stop();
    // The new stream's hello is not a reconnect: the reload below is the one each page gets for the switch.
    this.everOpened = false;
    if (live) this.start();
    this.notify('*');
  }

  /**
   * Close the stream on sign-out, or when switching tenant or number. The live state goes with
   * it: the next session must not paint the last one's QR, stats or connection while it loads
   * (`start()` fetches them again).
   */
  stop() {
    this.dispose();
    this.refusals = 0;
    this.streamOnline.set(false);
    this.qr.set(null);
    this.connecting.set(false);
    this.stats.set(EMPTY_STATS);
    this.safety.set(null);
    this.pacing.set(null);
    this.connection.set(EMPTY_CONNECTION);
    this.setStatus('Ready.');
  }

  /** The one-line status shown in the shell; tone picks its colour. */
  setStatus(text: string, tone: 'muted' | 'primary' | 'warning' | 'danger' = 'muted') {
    this.statusLine.set(text);
    this.statusTone.set(tone);
  }

  /** The shell calls this on every navigation; leaving the dashboard drops to light, coming back restores the choice. */
  setPublicPage(on: boolean) {
    if (on === this.publicPage) return;
    this.publicPage = on;
    this.applyTheme(this.theme());
  }

  /** Persist the choice and apply it to the document right away. */
  setTheme(mode: ThemeMode, from?: Event) {
    this.theme.set(mode);
    localStorage.setItem('wsender.theme', mode);
    this.applyTheme(mode, from);
  }

  private applyTheme(mode: ThemeMode, from?: Event) {
    const dark =
      !this.publicPage &&
      (mode === 'dark' || (mode === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches));
    const root = document.documentElement;
    const next = dark ? 'dark' : 'light';
    if (root.dataset['theme'] === next) return;
    const set = () => (root.dataset['theme'] = next);
    // Only a click gets the wave; boot, OS changes and reduced-motion users switch at once.
    if (!from || !document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      set();
      return;
    }
    const { x, y } = clickPoint(from);
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    document.startViewTransition(set).ready.then(() =>
      root.animate(
        { clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 700, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', pseudoElement: '::view-transition-new(root)' },
      ),
    );
  }

  /** Subscribe to the server's event stream, reconnecting if it drops. */
  private listen() {
    const params = new URLSearchParams({ token: this.auth.token() ?? '' });
    const tenantId = this.auth.isSuperAdmin() ? this.auth.actingTenantId() : null;
    if (tenantId !== null) params.set('tenant', String(tenantId));
    const channelId = this.channelId();
    if (channelId !== null) params.set('channel', String(channelId));
    // ponytail: the token rides in the URL because EventSource takes no headers.
    // Swap for a short-lived stream ticket if these URLs ever reach a log.
    const source = new EventSource(`/api/events?${params}`);
    this.source = source;

    source.addEventListener('hello', (event) => {
      this.zone.run(() => {
        // A reconnect: anything that changed while the stream was down was never heard, so pages reload once, and so
        // do the engine's counts and History, or a run that ended meanwhile still read "Sending" (WEB9).
        if (this.refusals > 0 || this.everOpened) {
          this.notify('*');
          this.refreshStats();
          this.historyRevision.update((n) => n + 1);
        }
        this.everOpened = true;
        this.refusals = 0;
        this.streamOnline.set(true);
        const state = JSON.parse((event as MessageEvent).data) as ConnectionState;
        this.connection.set(state);
        // A reload must not claim "Ready." while a session is already live.
        if (state.connected) this.setStatus(`Connected - ${state.name}`, 'primary');
        // A reconnect after an admin force-disconnect must drop the old code, not keep inviting a scan.
        this.qr.set(state.qr ?? null);
      });
    });

    source.onmessage = (event) => {
      const payload = JSON.parse(event.data) as ServerEvent;
      this.zone.run(() => this.handle(payload));
    };

    source.onerror = () => {
      this.zone.run(() => this.streamOnline.set(false));
      // A dropped connection is retried by the browser. A non-200 answer (a 502 from the proxy
      // while the API restarts, a 401) is not: the source is CLOSED for good and every later
      // receipt, stat and status would be missed until a page reload, so reopen it ourselves.
      // Without a token (the 401 interceptor signed us out) a reopen would only fail again.
      if (source.readyState !== EventSource.CLOSED || this.source !== source) return;
      if (!this.auth.token() || this.auth.blocked()) return;
      // EventSource never says why it was refused. A plain request does, through the interceptor: a 401 (the
      // session was revoked) signs out, a 402 (subscription ended) shows the banner and stops this loop.
      this.zone.run(() => this.auth.refresh());
      const wait = Math.min(60_000, 3000 * 2 ** this.refusals);
      this.refusals += 1;
      this.reopen ??= setTimeout(() => {
        this.reopen = null;
        if (this.auth.token() && !this.auth.blocked()) this.listen();
      }, wait);
    };
  }

  /**
   * Live data: call from a component constructor with the topics it shows and a
   * reload function. Fires (debounced) whenever the server reports a matching
   * change - a write by anyone on this number, an inbound WhatsApp message, a
   * send status, or a background job. Topics are the API's first path segment
   * ('contacts', 'tickets', 'school', 'objects', ...), plus 'inbox' and 'history'.
   */
  watch(topics: string[], reload: () => void, delayMs = 400): void {
    const wanted = new Set(topics);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const listener = (topic: string) => {
      if (topic !== '*' && !wanted.has(topic) && !wanted.has('*')) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        reload();
      }, delayMs);
    };
    this.listeners.add(listener);
    inject(DestroyRef).onDestroy(() => {
      this.listeners.delete(listener);
      if (timer) clearTimeout(timer);
    });
  }

  /** Fan a topic out to every `watch` listener. */
  private notify(...topics: string[]) {
    for (const topic of topics) for (const fn of this.listeners) fn(topic);
  }

  /** Route one event: first to page reloaders, then to the signals. */
  private handle(event: ServerEvent) {
    switch (event.type) {
      case 'changed': {
        const topic = String(event['topic'] ?? '');
        // A super admin changed the business (services, plan, limits): the nav and guards read Auth.
        if (topic === 'tenant') this.auth.refresh();
        this.notify(topic);
        break;
      }
      case 'connection':
      case 'connectionLost':
        this.notify('connection', 'channels');
        break;
      case 'safetyEvent':
      case 'quotaReached':
      case 'policyHold':
      case 'policyStop':
      case 'failureStop':
        this.notify('stats', 'config', 'campaigns');
        break;
      case 'inbound_message':
        this.notify('inbox', 'conversations', 'tickets', 'school', 'contacts');
        break;
      case 'object':
        this.notify('objects', 'school');
        break;
      case 'status':
      case 'stats':
      case 'receipt':
        this.notify('history', 'campaign', 'analytics');
        break;
      default:
        // campaignCreated / campaignUpdated / campaignStarted …: the store moved a campaign on its own.
        if (/^campaign[A-Z]/.test(event.type)) this.notify('campaigns');
        break;
    }
    this.handleEvent(event);
  }

  /** Fold an event into the signals the UI reads. */
  private handleEvent(event: ServerEvent) {
    switch (event.type) {
      case 'stats':
        this.takeStats(event['stats'] as CampaignStats);
        break;
      case 'pacing': {
        const seconds = Number(event['seconds']);
        this.pacing.set({
          seconds,
          resting: Boolean(event['resting']),
          until: Date.now() + seconds * 1000,
        });
        break;
      }
      case 'quotaReached':
        this.safety.update((current) =>
          current ? { ...current, ...(event as unknown as SafetyStatus) } : current,
        );
        this.setStatus(String(event['message']), 'warning');
        break;
      case 'connection': {
        const connected = Boolean(event['connected']);
        this.connection.update((current) => ({
          ...current,
          ...(event as Partial<ConnectionState>),
        }));
        if (connected) {
          this.connecting.set(false);
          this.qr.set(null);
          this.setStatus(`Connected - ${event['name'] ?? 'WhatsApp'}`, 'primary');
        } else if (event['code'] === 'WHATSAPP_BANNED' || event['paused']) {
          // A ban or pause is not a plain disconnect: say why instead.
          this.connecting.set(false);
          this.qr.set(null);
          // Short and calm on every page ("on hold", never "banned"): the WhatsApp page says why and what to do.
          this.setStatus('Sending is on hold for now. See the WhatsApp page.', 'danger');
        } else if (event['error']) {
          this.connecting.set(false);
          // The last code ran out: leaving it on screen would invite a scan that can no longer work.
          if (event['code'] === 'QR_EXPIRED') this.qr.set(null);
          this.setStatus(`Connection failed: ${event['error']}`, 'danger');
        } else if (event['qr']) {
          this.qr.set(event['qr'] as string);
          this.setStatus('Scan the QR code to link WhatsApp.', 'primary');
        } else {
          this.connecting.set(false);
          this.setStatus('Disconnected.');
        }
        break;
      }
      case 'connectionLost':
        this.connection.update((current) => ({ ...current, connected: false }));
        // The transport's own words ("Transport is reconnecting") mean nothing to a business owner.
        this.setStatus('Connection lost. Reconnecting…', 'danger');
        break;
      case 'qr':
        this.qr.set((event['image'] as string) ?? null);
        // Each code carries its own expiry; a fresh code also ends an earlier "QR expired".
        this.connection.update((current) => ({
          ...current,
          qrExpiresAt: (event['expiresAt'] as string | null) ?? null,
          code: current.code === 'QR_EXPIRED' ? null : current.code,
          error: current.code === 'QR_EXPIRED' ? null : current.error,
        }));
        this.setStatus('Scan the QR code to link WhatsApp.', 'primary');
        break;
      // The sidebar line is the number's connection, nothing else: a transport's retry chatter and one message's
      // failure (a raw id and error, red for hours) belong on the campaign and the island, which count them.
      case 'transportState':
        break;
      case 'status':
        this.historyRevision.update((n) => n + 1);
        break;
      case 'message':
      case 'receipt':
      case 'historyDirty':
        this.historyRevision.update((n) => n + 1);
        break;
      default:
        break;
    }
  }

  /** Close the stream without resetting the status line. */
  dispose() {
    this.source?.close();
    this.source = null;
    clearTimeout(this.reopen ?? undefined);
    this.reopen = null;
    clearInterval(this.clock ?? undefined);
    this.clock = null;
  }

  /** Fold engine stats in, and turn the seconds the server reports into deadlines the countdowns can run down. */
  private takeStats(stats: CampaignStats) {
    this.stats.set(stats);
    if (stats.safety) {
      this.safety.set(stats.safety);
    }
    const wait = stats.safety?.waitingSeconds ?? 0;
    // A page opened mid-wait never saw the `pacing` event: build the wait from the stats.
    if (!wait) this.pacing.set(null);
    else if (!this.pacing()) {
      this.pacing.set({ seconds: wait, resting: false, until: Date.now() + wait * 1000 });
    }
  }
}

function readStoredTheme(): ThemeMode {
  const stored = localStorage.getItem('wsender.theme');
  return stored === 'light' || stored === 'dark' || stored === 'auto' ? stored : 'auto';
}

/** The landing page (`/`, with any fragment or query), the blog, the public docs, the privacy policy and the sign-in screen: no shell, and always light. */
export function isBare(url: string): boolean {
  const path = url.split(/[?#]/)[0];
  return path === '/' || path === '' || path.startsWith('/login') || path === '/blog' || path.startsWith('/blog/')
    || path.startsWith('/docs/') || path === '/privacy-policy';
}
