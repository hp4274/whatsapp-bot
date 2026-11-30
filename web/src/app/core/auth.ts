/**
 * Who is signed in, and which tenant they act on.
 *
 * The token is the only thing that persists: everything else is re-fetched
 * from `/api/auth/me` on boot, so a revoked session cannot linger in the UI.
 * A super admin has no tenant of their own and picks one to work in; that
 * choice rides on every request as `X-Tenant-Id` (see `authInterceptor`).
 */

import { HttpClient, HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { Injectable, computed, inject, signal } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { Observable, catchError, map, of, retry, tap, throwError, timer } from 'rxjs';

import { ADMIN_SECTIONS, type AdminAction, type AdminSection, type Permissions } from '../admin/admin-sections';

/** Lowest to highest privilege; `ROLE_RANK` is the ladder. */
export type Role = 'agent' | 'admin' | 'owner' | 'super_admin';
/** Position on the ladder is the privilege level, so comparisons use `indexOf`. */
export const ROLE_RANK: Role[] = ['agent', 'admin', 'owner', 'super_admin'];

export interface User {
  id: number;
  tenantId: number | null;
  email: string;
  name: string;
  role: Role;
  disabled: boolean;
  createdAt: string;
  /** Platform staff: their role (Settings > Roles & staff); null or absent for a full super admin. */
  adminRoleId?: number | null;
  /** Platform staff only: what their role may do, per admin page. Absent = everything. */
  access?: Permissions;
}

export interface Tenant {
  id: number;
  name: string;
  slug: string;
  /** 'pending': accepted from a lead, set up by the super admin, not yet activated (no sign-in, no sending). */
  status: 'active' | 'suspended' | 'archived' | 'pending';
  services: string[];
  /** The business's WhatsApp, where Wuzie's own number writes to it ('' for none). Admin list only. */
  contactPhone?: string;
  /** Whether Wuzie messages the business about its account and plan. */
  wuzieUpdates?: boolean;
  /** The business on paper (server tenancy.js PROFILE_FIELDS); a missing key is not given. */
  profile?: Readonly<Record<string, string>>;
  controls: TenantControls;
  /** Anti-ban overrides set by the platform admin; absent keys use the defaults. */
  safety?: Record<string, number | boolean | string>;
  limits?: import('./api').TenantLimits;
  channels?: TenantChannelSummary[];
  health?: TenantHealth;
  createdAt: string;
  users?: number;
  /** Plan the business is on; null = custom / legacy, never gated. On the admin list and on /api/auth/me (the shell reads its state). */
  subscription?: TenantSubscriptionSummary | null;
  /** Admin list only: plan and top-up charges, payments and what is still due. */
  balance?: { readonly charged: number; readonly paid: number; readonly due: number; readonly topupCharged?: number };
  /** Admin list only: limit increase requests waiting for an answer. */
  pendingRequests?: number;
  /** Admin list only: what is wrong right now, worst first (a number down or paused, a campaign stuck...). */
  problems?: readonly TenantProblem[];
}

/** One thing wrong at a business, for its card's error sign. */
export interface TenantProblem {
  readonly level: 'bad' | 'warn';
  readonly text: string;
}

/** Flattened subscription the admin tenant list carries for each business. */
export interface TenantSubscriptionSummary {
  readonly planKey: string;
  readonly planName: string;
  readonly price: number;
  readonly currency: string;
  readonly interval: 'month' | 'year';
  readonly state: 'trialing' | 'active' | 'grace' | 'expired';
  readonly status: string;
  readonly trialEndsAt: string | null;
  readonly currentPeriodEnd: string | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly graceEndsAt: string | null;
  /** The super admin's note of how the business pays; only on the admin list. */
  readonly payment?: 'paid' | 'free' | null;
  /** Only on the admin list: when it started, its end date (null = none) and this month's extra messages. */
  readonly startsAt?: string | null;
  readonly validUntil?: string | null;
  readonly topupMessages?: number;
  readonly customPrice?: number | null;
  readonly billingCycle?: 'month' | 'quarter' | 'year';
  readonly renewsAt?: string;
}

/** Per-tenant kill switches the platform admin can flip. */
export interface TenantControls {
  sendingEnabled: boolean;
  campaignsEnabled: boolean;
  automationsEnabled: boolean;
}

export interface TenantChannelSummary {
  id: number;
  displayName: string;
  provider: string;
  phoneNumber: string;
  status: 'active' | 'disabled';
  capabilities: string[];
  isDefault: boolean;
  health: {
    connected: boolean;
    connecting: boolean;
    running: boolean;
    account: string;
    detail: string;
    error: string | null;
    withinSendingWindow: boolean;
  };
}

/** Rolled-up counts across a tenant's numbers, for the Tenants cards. */
export interface TenantHealth {
  channels: number;
  connected: number;
  running: number;
  disabled: number;
  outsideWindow: number;
  sent: number;
  failed: number;
  queued: number;
}

/** localStorage keys; the token is the only value trusted across reloads. */
const TOKEN_KEY = 'wsender.token';
const TENANT_KEY = 'wsender.tenant';
const CHANNEL_KEY = 'wsender.channel';

/**
 * The Chrome extension's "More features" opens /home#token=…, so the user lands signed in. The hash never reaches
 * the server or its logs; it is taken out of the address bar at once so it is not kept in history or shared.
 */
function takeHandoffToken(): string | null {
  const token = new URLSearchParams(location.hash.slice(1)).get('token');
  if (!token) return null;
  history.replaceState(null, '', location.pathname + location.search);
  // A link anyone can send carries it too: inside the extension's own frame it is the extension's sign-in; in a tab it
  // never replaces a session already here, or one click would swap the user into someone else's business (SEC8).
  const stored = localStorage.getItem(TOKEN_KEY);
  if (window === window.top && stored && stored !== token) return null;
  localStorage.setItem(TOKEN_KEY, token);
  // Another account's picks would not belong to this session.
  localStorage.removeItem(TENANT_KEY);
  localStorage.removeItem(CHANNEL_KEY);
  return token;
}

/** Session state as signals: token, user, tenant and the number requests act on. */
@Injectable({ providedIn: 'root' })
export class Auth {
  private readonly http = inject(HttpClient);

  readonly token = signal<string | null>(takeHandoffToken() ?? localStorage.getItem(TOKEN_KEY));
  readonly user = signal<User | null>(null);
  readonly tenant = signal<Tenant | null>(null);
  /** Super admins only: the tenant they are currently acting as. */
  readonly actingTenantId = signal<number | null>(readNumber(TENANT_KEY));
  /** Which WhatsApp number requests act on; null means the tenant default. */
  readonly channelId = signal<number | null>(readNumber(CHANNEL_KEY));
  /** False until the first `/api/auth/me` settles, so guards do not bounce on reload. */
  readonly ready = signal(false);
  /** The server's 402 text while the business's subscription has ended; the shell shows it once. */
  readonly blocked = signal<string | null>(null);

  readonly isSuperAdmin = computed(() => this.user()?.role === 'super_admin');
  /** A super admin with no staff role: the only one who opens Settings. */
  readonly isFullAdmin = computed(() => this.isSuperAdmin() && !this.user()?.access);

  /** Whether this admin may `action` on `section` ('settings' is the full admin's alone). */
  can(section: AdminSection | 'settings', action: AdminAction = 'view'): boolean {
    if (!this.isSuperAdmin()) return false;
    const access = this.user()?.access;
    return !access || (section !== 'settings' && Boolean(access[section]?.includes(action)));
  }

  /** Where a platform admin starts: the first section their role opens; null for a role that opens nothing. */
  readonly adminHome = computed(
    () => ADMIN_SECTIONS.find((s) => this.can(s.key))?.path ?? (this.can('settings') ? '/admin/settings' : null),
  );
  readonly tenantId = computed(() =>
    this.isSuperAdmin() ? this.actingTenantId() : (this.user()?.tenantId ?? null),
  );

  /** True when the signed-in user is at least `role` on the role ladder. */
  atLeast(role: Role): boolean {
    const current = this.user()?.role;
    return current ? ROLE_RANK.indexOf(current) >= ROLE_RANK.indexOf(role) : false;
  }

  /** Signs in and stores the token; the error carries the server's first message. */
  login(
    email: string,
    password: string,
  ): Observable<{ token: string; user: User; tenant: Tenant | null }> {
    return this.http
      .post<{ token: string; user: User; tenant: Tenant | null }>('/api/auth/login', {
        email,
        password,
      })
      .pipe(
        tap((res) => {
          localStorage.setItem(TOKEN_KEY, res.token);
          this.token.set(res.token);
          this.user.set(res.user);
          this.tenant.set(res.tenant);
          this.ready.set(true);
        }),
        catchError(toMessage),
      );
  }

  /** Restore the session behind a stored token. Never errors: a bad token just signs you out. */
  restore(): Observable<User | null> {
    if (!this.token()) {
      this.ready.set(true);
      return of(null);
    }
    return this.http.get<{ user: User; tenant: Tenant | null }>('/api/auth/me').pipe(
      // A server that is restarting answers 502/503 or not at all. That is not a
      // revoked session, so wait it out instead of signing everyone out on deploy.
      retry({
        count: 20,
        delay: (error: HttpErrorResponse) =>
          error.status === 401 || error.status === 403 ? throwError(() => error) : timer(1500),
      }),
      catchError((error: HttpErrorResponse) => {
        if (error.status === 401 || error.status === 403) this.clear();
        return of({ user: null, tenant: null });
      }),
      map(({ user, tenant }) => {
        this.user.set(user);
        this.tenant.set(tenant);
        this.ready.set(true);
        return user;
      }),
    );
  }

  /**
   * Re-read the user and their business after the server says it changed (a super admin switched a service off,
   * changed the plan or a limit): the nav and every guard read these signals, so they follow without a reload.
   * A 401 here goes through the interceptor and signs out.
   */
  refresh(): void {
    if (!this.token()) return;
    this.http.get<{ user: User; tenant: Tenant | null }>('/api/auth/me').subscribe({
      next: ({ user, tenant }) => {
        this.user.set(user);
        this.tenant.set(tenant);
      },
      error: () => undefined,
    });
  }

  /** Ends the session locally and tells the server on a best-effort basis. */
  logout(): void {
    // Best effort: the local session is gone either way.
    this.http.post('/api/auth/logout', {}).subscribe({ error: () => undefined });
    this.clear();
  }

  /** Super admins only: work inside another tenant. */
  actAs(tenantId: number | null): void {
    this.actingTenantId.set(tenantId);
    if (tenantId === null) localStorage.removeItem(TENANT_KEY);
    else localStorage.setItem(TENANT_KEY, String(tenantId));
    // Another tenant's channel ids mean nothing here.
    this.useChannel(null);
  }

  /** Pick which WhatsApp number later requests act on (null = tenant default). */
  useChannel(channelId: number | null): void {
    this.channelId.set(channelId);
    if (channelId === null) localStorage.removeItem(CHANNEL_KEY);
    else localStorage.setItem(CHANNEL_KEY, String(channelId));
  }

  /** Forget the session and everything tied to it. */
  clear(): void {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TENANT_KEY);
    localStorage.removeItem(CHANNEL_KEY);
    this.token.set(null);
    this.user.set(null);
    this.tenant.set(null);
    this.blocked.set(null);
    this.actingTenantId.set(null);
    this.channelId.set(null);
  }
}

/** Attaches the bearer token and the acting tenant; a 401 ends the session. */
export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const auth = inject(Auth);
  const router = inject(Router);
  const token = auth.token();
  const tenantId = auth.isSuperAdmin() ? auth.actingTenantId() : null;
  // Channel CRUD is tenant-level; addressing it to one channel would be a lie.
  // A request that names its own number (a campaign created on a picked number) keeps it.
  const channelId =
    req.url.startsWith('/api/channels') || req.headers.has('x-channel-id') ? null : auth.channelId();

  const authed = token
    ? req.clone({
        setHeaders: {
          authorization: `Bearer ${token}`,
          ...(tenantId !== null ? { 'x-tenant-id': String(tenantId) } : {}),
          ...(channelId !== null ? { 'x-channel-id': String(channelId) } : {}),
        },
      })
    : req;

  return next(authed).pipe(
    catchError((error: HttpErrorResponse) => {
      if (error.status === 401 && !req.url.includes('/api/auth/login')) {
        auth.clear();
        router.navigate(['/login']);
      }
      // The business's subscription ended: one banner in the shell says so, instead of an error on every card.
      if (error.status === 402) {
        const errors = (error.error as { errors?: string[] } | null)?.errors;
        auth.blocked.set(errors?.[0] ?? 'Your subscription has ended. Contact your provider to renew.');
      }
      return throwError(() => error);
    }),
  );
};

/** Sends anonymous visitors to the login page. */
export const authGuard: CanActivateFn = () => {
  const auth = inject(Auth);
  const router = inject(Router);
  return auth.user() ? true : router.createUrlTree(['/login']);
};

/** Routes that need a minimum role. Super admins must pick a tenant first. */
export const roleGuard =
  (min: Role): CanActivateFn =>
  () => {
    const auth = inject(Auth);
    const router = inject(Router);
    if (!auth.user()) return router.createUrlTree(['/login']);
    return auth.atLeast(min) ? true : router.createUrlTree(['/home']);
  };

/** An admin page a staff role may not open sends them to their first one. */
export const sectionGuard =
  (section: AdminSection | 'settings'): CanActivateFn =>
  () => {
    const auth = inject(Auth);
    const home = auth.adminHome();
    return auth.can(section) || (home ? inject(Router).createUrlTree([home]) : false);
  };

/**
 * Home is a tenant's overview. A super admin on the platform view has no
 * tenant to summarise, so they land on their first admin page instead (Tenants, for a full admin).
 */
export const homeGuard: CanActivateFn = () => {
  const auth = inject(Auth);
  const router = inject(Router);
  if (!auth.user()) return router.createUrlTree(['/login']);
  if (!auth.isSuperAdmin() || auth.actingTenantId() !== null) return true;
  const home = auth.adminHome();
  return home ? router.createUrlTree([home]) : false;
};

function readNumber(key: string): number | null {
  const raw = localStorage.getItem(key);
  return raw === null || Number.isNaN(Number(raw)) ? null : Number(raw);
}

/** `signup`: sign-in found no account for the email, so the page offers to request one. */
export type AuthError = Error & { signup?: boolean };

/** The API answers `{ errors: [...] }`; surface the first line, not a status code. */
function toMessage(error: HttpErrorResponse) {
  const body = error.error as { errors?: string[]; signup?: boolean } | null;
  const err: AuthError = new Error(body?.errors?.[0] ?? error.message ?? 'Request failed');
  err.signup = body?.signup === true;
  return throwError(() => err);
}
