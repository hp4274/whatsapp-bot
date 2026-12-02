/** Typed client for the Express API. One place that knows the wire format. */

import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, of, throwError } from 'rxjs';
import { catchError } from 'rxjs/operators';

import type { ReplyRule } from '../campaign/interactive/interactive.model';
import { Role, Tenant, TenantControls, User } from './auth';

export type MessageStatus =
  | 'QUEUED'
  | 'SENDING'
  | 'SENT'
  | 'DELIVERED'
  | 'READ'
  | 'FAILED'
  | 'CANCELLED'
  | 'SANDBOX'
  /** Checked before sending: the number has no WhatsApp account, so nothing went out. */
  | 'NOT_ON_WHATSAPP';

export interface AppConfig {
  transport: 'baileys';
  rateLimitPerSecond: number;
  rateLimitBurst: number;
  maxRetries: number;
  retryDelay: number;
  retryBackoff: number;
  retryMaxDelay: number;
  retryJitter: number;
  requestTimeout: number;
  chromePath: string;
  qrTimeout: number;
  defaultCountryCode: string;
  logLevel: string;
  safetyEnabled: boolean;
  dailyLimit: number;
  pacingMode: 'adaptive' | 'fixed';
  minDelaySeconds: number;
  maxDelaySeconds: number;
  restEvery: number;
  restMinMinutes: number;
  restMaxMinutes: number;
}

/** What a visitor sends to ask for an account. `website` is the hidden box only bots fill. */
export interface AccessRequest {
  name: string;
  business: string;
  email: string;
  phone: string;
  message: string;
  source: 'landing' | 'login';
  website: string;
  /** The marketer's code from a referral link (core/referral.ts); '' for none. */
  ref?: string;
}

/** `POST /api/media/upload`; the optional fields come from Storage (see `ImportPreview`). */
export interface UploadedMedia {
  mediaId: string;
  filename: string;
  mimetype: string;
  size: number;
  url: string;
  storageId?: number;
  duplicate?: boolean;
  firstUploadedAt?: string;
}

export interface ConnectionState {
  connected: boolean;
  connecting?: boolean;
  transport: string;
  name: string | null;
  account: string;
  detail: string;
  error?: string | null;
  code?: string | null;
  /** Set while sending is stopped: by the ban guard (business may resume) or the platform admin. */
  paused?: { reason: string; by: 'ban_guard' | 'admin'; at: string } | null;
  realDelivery: boolean;
  supportsReceipts: boolean;
  qr: string | null;
  /** When the current QR code stops working (server clock); null without a code. */
  qrExpiresAt?: string | null;
}

export interface Contact {
  name: string;
  phone: string;
  extra?: Record<string, string>;
}

export interface ImportResult {
  contacts: Contact[];
  errors: string[];
  duplicates: number;
}

export interface PaymentReminder {
  rowNumber: number;
  name: string;
  phone: string;
  remaining: string;
  remainingValue: number;
  dueDate: string;
  invoiceId: string;
  message: string;
  finalMessage: string;
}

export interface PaymentReminderImportResult {
  reminders: PaymentReminder[];
  errors: string[];
  duplicates: number;
  /** Rows kept as dues (server/src/paymentDues.js): new, updated, or left alone because already paid. */
  saved: { created: number; updated: number; skipped: number };
}

export interface SafetyStatus {
  enabled: boolean;
  limit: number;
  used: number;
  remaining: number | null;
  resetsAt: string;
  pacingMode: string;
  minSeconds: number;
  maxSeconds: number;
  restEvery: number;
  restMinMinutes: number;
  restMaxMinutes: number;
  /**
   * `days` / `finishesOn`
   * (the channel's local YYYY-MM-DD) assume today's level for every day; null with no daily cap.
   */
  estimateSeconds: {
    min: number;
    max: number;
    typical: number;
    days?: number | null;
    finishesOn?: string | null;
  };
  waitingSeconds: number;
  pausedByQuota: boolean;
  /** QR numbers only: the sending level, today's budgets, the brakes on and the content rules. */
  level?: SendingLevel;
  budgets?: SendingBudgets;
  brakes?: readonly SendingBrake[];
  content?: ContentRules;
  /** QR numbers only: the most the daily limit grows to. */
  ceiling?: number;
  /** QR numbers only: false while the number's 2 questions are unanswered (bulk is held); null when nothing is asked. */
  asked?: boolean | null;
}

/** What a level asks for: active days, delivered messages, delivered bulk, all since the anchor. */
export interface LevelNeed {
  readonly days: number;
  readonly delivered: number;
  readonly bulk: number;
}

/** A QR number's sending level (server campaign/humanize.js LEVELS); the web keeps no copy of the table. */
export interface SendingLevel {
  /** Today's level, after the rest and the idle brake. */
  readonly level: number;
  readonly name: string;
  /** The top level. */
  readonly of: number;
  /** What the history alone gives. */
  readonly earned: number;
  readonly steps: readonly {
    readonly level: number;
    readonly name: string;
    readonly perDay: number;
    readonly newChats: number;
    readonly need: LevelNeed | null;
  }[];
  /** The rest after linking or a ban: bulk waits until `endsAt`, replies still go. */
  readonly resting: { readonly active: boolean; readonly endsAt: string | null };
  readonly have: { readonly activeDays: number; readonly delivered: number; readonly bulk: number };
  /** The next level up from `earned`; null at the top. */
  readonly next: { readonly level: number; readonly name: string; readonly need: LevelNeed } | null;
  /** How the number started: its answers, or `{ skipped: true }`; null until answered. */
  readonly start?: { readonly level: number; readonly answers: { readonly skipped?: boolean } | null } | null;
}

/** Today's budgets on a QR number. A limit of 0 means none, not "no cap". */
export interface SendingBudgets {
  readonly bulk: Budget & { readonly resetsAt: string };
  /** People who never chatted with this number; `opensAt` is null while some are left. */
  readonly newChats: NewChatsBudget;
  /** Bulk in any 60 minutes. */
  readonly hour: Budget;
}

export interface Budget {
  readonly limit: number;
  readonly used: number;
  readonly left: number;
}

export interface NewChatsBudget extends Budget {
  readonly opensAt: string | null;
}


/** Something slowing a QR number down; `text` is the server's own explanation, `until` null for a rate. */
export interface SendingBrake {
  readonly code: string;
  readonly until: string | null;
  readonly text: string;
}

/** A QR number's bulk-text rules. */
export interface ContentRules {
  /** Identical text above this many recipients is refused. */
  readonly varyAbove: number;
  /** Appended to every message without a STOP. */
  readonly optOutLine: string;
}

export interface SafetyEvent {
  id: number;
  kind: 'block' | 'report';
  phone: string;
  name: string | null;
  campaignId: string;
  detail: string;
  at: string;
}

export interface SafetyHealth {
  sent7d: number;
  blocks: number;
  reports: number;
  blockRatePercent: number;
  reportRatePercent: number;
  /** Blocks + reports share of the week's sends at which a campaign pauses itself. */
  pauseAtPercent: number;
  events: SafetyEvent[];
}

export interface SafetyHealthView {
  health: SafetyHealth;
  safety: SafetyStatus;
  causes?: SafetyCause[];
}

/** One thing that can get a number banned, and how close this number is to it. */
export interface SafetyCause {
  key: string;
  label: string;
  value: string;
  level: 'ok' | 'warn' | 'bad';
  hint: string;
}

export interface CampaignStats {
  total: number;
  successful: number;
  failed: number;
  processed: number;
  pending: number;
  duplicates: number;
  state: 'RUNNING' | 'PAUSED' | 'STOPPED';
  safety?: SafetyStatus;
}

export interface MessageRecord {
  messageId: string;
  recipient: string;
  message: string;
  status: MessageStatus;
  attempt: number;
  providerId: string | null;
  error: string | null;
  name: string;
  campaignId: string;
  createdAt: string;
  updatedAt: string;
}

/** One row of the "up next" list: `later` = waits for the recipient's morning. */
export interface QueuedNext {
  readonly messageId: string;
  readonly name: string;
  readonly recipient: string;
  readonly message: string;
  readonly sending: boolean;
  readonly later: boolean;
  /** The saved campaign it belongs to; null for one sent outside a campaign. */
  readonly campaign?: number | null;
}

export interface HistoryPage {
  records: MessageRecord[];
  counts: Record<string, number>;
  signature: string;
}

export type AutoReplyMatchType = 'EXACT' | 'CONTAINS' | 'REGEX' | 'FALLBACK';

export interface AutoReplyRule {
  id: number;
  keyword: string;
  matchType: AutoReplyMatchType;
  replyBody: string;
  isActive: boolean;
  cooldownSec: number;
  createdAt: string;
  updatedAt: string;
}

export type AutoReplyRulePayload = Omit<AutoReplyRule, 'id' | 'createdAt' | 'updatedAt'> & {
  id?: number;
};

/** Messaging endpoints for the active WhatsApp number: connection, sending, history, config and media. */
@Injectable({ providedIn: 'root' })
export class Api {
  private readonly http = inject(HttpClient);

  /** Public: "Request access" from the landing page or the sign-in dialog (server leads.js). */
  requestAccess(lead: AccessRequest): Observable<{ ok: true }> {
    return this.http.post<{ ok: true }>('/api/leads', lead).pipe(catchError(toMessage));
  }

  getConfig(): Observable<{
    config: AppConfig;
    transports: string[];
    warnings: Record<string, string>;
  }> {
    return this.http
      .get<{ config: AppConfig; transports: string[]; warnings: Record<string, string> }>(
        '/api/config',
      )
      .pipe(catchError(toMessage));
  }

  saveConfig(update: Partial<AppConfig>): Observable<{ config: AppConfig }> {
    return this.http.put<{ config: AppConfig }>('/api/config', update).pipe(catchError(toMessage));
  }

  connection(): Observable<ConnectionState> {
    return this.http.get<ConnectionState>('/api/connection').pipe(catchError(toMessage));
  }

  connect(): Observable<ConnectionState> {
    return this.http
      .post<ConnectionState>('/api/connection/connect', {})
      .pipe(catchError(toMessage));
  }

  /** `channelId`: the number to sign out; omitted, the selected (or main) number. */
  disconnect(channelId?: number): Observable<ConnectionState> {
    const headers = channelId ? { 'x-channel-id': String(channelId) } : undefined;
    return this.http
      .post<ConnectionState>('/api/connection/disconnect', {}, { headers })
      .pipe(catchError(toMessage));
  }

  /** The link popup closed: the server calls off a link only while its code waits unscanned (a scan is kept). */
  cancelLink(channelId: number): Observable<ConnectionState> {
    return this.http
      .post<ConnectionState>('/api/connection/cancel', {}, { headers: { 'x-channel-id': String(channelId) } })
      .pipe(catchError(toMessage));
  }

  resumeConnection(): Observable<ConnectionState> {
    return this.http
      .post<ConnectionState>('/api/connection/resume', {})
      .pipe(catchError(toMessage));
  }

  logout(): Observable<ConnectionState> {
    return this.http
      .post<ConnectionState>('/api/connection/logout', {})
      .pipe(catchError(toMessage));
  }

  sendMessage(
    recipient: string,
    message: string,
    name = '',
    extras: { mediaId?: string | null; interactive?: unknown } = {},
  ): Observable<{ messageId: string; recipient: string; message: string }> {
    return this.http
      .post<{ messageId: string; recipient: string; message: string }>('/api/messages', {
        recipient,
        message,
        name,
        ...extras,
      })
      .pipe(catchError(toMessage));
  }

  uploadMedia(file: File): Observable<UploadedMedia> {
    const form = new FormData();
    form.append('file', file);
    return this.http.post<UploadedMedia>('/api/media/upload', form).pipe(catchError(toMessage));
  }

  importContacts(file: File): Observable<ImportResult> {
    const form = new FormData();
    form.append('file', file);
    return this.http.post<ImportResult>('/api/contacts/import', form).pipe(catchError(toMessage));
  }

  importPaymentReminders(file: File): Observable<PaymentReminderImportResult> {
    const form = new FormData();
    form.append('file', file);
    return this.http
      .post<PaymentReminderImportResult>('/api/payment-reminders/import', form)
      .pipe(catchError(toMessage));
  }

  sendPaymentReminders(
    reminders: PaymentReminder[],
  ): Observable<{
    queued: number;
    skipped: number;
    campaignId: string;
    overQuota: number;
    safety: SafetyStatus;
  }> {
    return this.http
      .post<{
        queued: number;
        skipped: number;
        campaignId: string;
        overQuota: number;
        safety: SafetyStatus;
      }>('/api/payment-reminders/send', { reminders })
      .pipe(catchError(toMessage));
  }

  startCampaign(
    contacts: Contact[],
    template: string,
    onePerNumber: boolean,
    mediaId: string | null = null,
  ): Observable<{
    queued: number;
    skipped: number;
    campaignId: string;
    overQuota: number;
    safety: SafetyStatus;
  }> {
    return this.http
      .post<{
        queued: number;
        skipped: number;
        campaignId: string;
        overQuota: number;
        safety: SafetyStatus;
      }>('/api/campaign/start', {
        contacts,
        template,
        onePerNumber,
        ...(mediaId ? { mediaId } : {}),
      })
      .pipe(catchError(toMessage));
  }

  /**
   * The next bulk messages in the order the server will send them. `channelId`: that number's queue; omitted, the
   * selected one. `campaign`: that campaign's only. `waitingSeconds`: until the number sends again.
   */
  queueNext(
    limit = 5,
    channelId?: number | null,
    campaign?: number,
  ): Observable<{ next: QueuedNext[]; pending: number; waitingSeconds?: number }> {
    const headers = channelId ? { 'x-channel-id': String(channelId) } : undefined;
    const params: Record<string, number> = campaign ? { limit, campaign } : { limit };
    return this.http
      .get<{ next: QueuedNext[]; pending: number; waitingSeconds?: number }>('/api/campaign/queue', { params, headers })
      .pipe(catchError(toMessage));
  }

  campaignAction(action: 'pause' | 'resume' | 'stop'): Observable<{ stats: CampaignStats }> {
    return this.http
      .post<{ stats: CampaignStats }>(`/api/campaign/${action}`, {})
      .pipe(catchError(toMessage));
  }

  safetyHealth(): Observable<SafetyHealthView> {
    return this.http
      .get<SafetyHealthView>('/api/safety/health')
      .pipe(catchError(toMessage));
  }

  safety(contacts = 0): Observable<{ safety: SafetyStatus }> {
    return this.http
      .get<{ safety: SafetyStatus }>('/api/safety', {
        params: new HttpParams().set('contacts', contacts),
      })
      .pipe(catchError(toMessage));
  }

  customSafety(): Observable<CustomSafetyView> {
    return this.http.get<CustomSafetyView>('/api/safety/custom').pipe(catchError(toMessage));
  }

  acceptSafetyRisk(body: {
    accept: boolean;
    version: string;
    confirmation: string;
  }): Observable<CustomSafetyView> {
    return this.http
      .post<CustomSafetyView>('/api/safety/custom/consent', body)
      .pipe(catchError(toMessage));
  }

  setCustomSafety(patch: Partial<SafetyPolicy>): Observable<CustomSafetyView> {
    return this.http.put<CustomSafetyView>('/api/safety/custom', patch).pipe(catchError(toMessage));
  }

  /** Leave sending safety for every number; the warning is accepted again each time. */
  exitSafety(body: {
    accept: boolean;
    version: string;
    confirmation: string;
  }): Observable<CustomSafetyView> {
    return this.http
      .post<CustomSafetyView>('/api/safety/custom/exit', body)
      .pipe(catchError(toMessage));
  }

  rejoinSafety(): Observable<CustomSafetyView> {
    return this.http.delete<CustomSafetyView>('/api/safety/custom/exit').pipe(catchError(toMessage));
  }

  resetCustomSafety(): Observable<CustomSafetyView> {
    return this.http.delete<CustomSafetyView>('/api/safety/custom').pipe(catchError(toMessage));
  }

  stats(): Observable<{ stats: CampaignStats }> {
    return this.http
      .get<{ stats: CampaignStats }>('/api/campaign/stats')
      .pipe(catchError(toMessage));
  }

  autoReplies(): Observable<{ rules: AutoReplyRule[] }> {
    return this.http
      .get<{ rules: AutoReplyRule[] }>('/api/auto-replies')
      .pipe(catchError(toMessage));
  }

  createAutoReply(rule: AutoReplyRulePayload): Observable<{ rule: AutoReplyRule }> {
    return this.http
      .post<{ rule: AutoReplyRule }>('/api/auto-replies', rule)
      .pipe(catchError(toMessage));
  }

  updateAutoReply(
    id: number,
    rule: Partial<AutoReplyRulePayload>,
  ): Observable<{ rule: AutoReplyRule }> {
    return this.http
      .put<{ rule: AutoReplyRule }>(`/api/auto-replies/${id}`, rule)
      .pipe(catchError(toMessage));
  }

  deleteAutoReply(id: number): Observable<{ deleted: number }> {
    return this.http
      .delete<{ deleted: number }>(`/api/auto-replies/${id}`)
      .pipe(catchError(toMessage));
  }

  previewAutoReply(
    template: string,
    sender: string,
    senderName: string,
  ): Observable<{ preview: string }> {
    return this.http
      .post<{ preview: string }>('/api/auto-replies/preview', { template, sender, senderName })
      .pipe(catchError(toMessage));
  }

  /**
   * History, with the signature the browser already holds: the server answers
   * 204 when nothing changed, so unchanged rows never travel.
   */
  history(options: { status?: string; recipient?: string; signature?: string; limit?: number }) {
    let params = new HttpParams();
    if (options.status && options.status !== 'ALL') params = params.set('status', options.status);
    if (options.recipient) params = params.set('recipient', options.recipient);
    if (options.signature) params = params.set('signature', options.signature);
    if (options.limit) params = params.set('limit', options.limit);
    return this.http
      .get<HistoryPage>('/api/history', { params, observe: 'response' })
      .pipe(catchError(toMessage));
  }
}

/** No words from the server (offline, a proxy page): say what happened instead of Angular's "Http failure response for …". */
function plainHttpError(error: HttpErrorResponse): string {
  if (error.status === 0) return "Can't reach the server. Check your internet connection and try again.";
  return `Something went wrong on our side (error ${error.status}). Please try again.`;
}

/** Surface the server's own words, not "Http failure response for ...". */
function toMessage(error: HttpErrorResponse) {
  const errors = error.error?.errors;
  const message =
    Array.isArray(errors) && errors.length
      ? errors.map((e: string) => String(e).charAt(0).toUpperCase() + String(e).slice(1)).join('\n')
      : error.error?.message || plainHttpError(error);
  // Some server reasons start in lower case ("that audience is empty"): every screen shows a sentence.
  return throwError(() => new Error(message));
}

/* Tenancy ------------------------------------------------------------- */

export interface AuditLog {
  id: number;
  tenantId: number | null;
  userId: number | null;
  action: string;
  target: string;
  detail: string;
  createdAt: string;
}

export interface SchoolCatalog {
  recipes: { key: string; name: string; description: string }[];
  templates: { name: string; body: string }[];
  studentColumns: string[];
}

export interface SchoolProvisionResult {
  templates: string[];
  workflows: { id: number; name: string }[];
  skipped: string[];
}

/** Anti-ban limits, owned by the platform admin. */
export interface SafetyPolicy {
  safetyEnabled: boolean;
  pacingMode: 'adaptive' | 'fixed';
  dailyLimit: number;
  minDelaySeconds: number;
  maxDelaySeconds: number;
  restEvery: number;
  restMinMinutes: number;
  restMaxMinutes: number;
  rateLimitPerSecond: number;
  rateLimitBurst: number;
  maxRetries: number;
  retryDelay: number;
  retryBackoff: number;
  retryMaxDelay: number;
  retryJitter: number;
  failureStopPercent: number;
  recipientDailyCap: number;
  requireVariationAbove: number;
}

/** Plan limits the platform admin sets per tenant. 0 means no limit. */
/** Numeric limits: null = no limit, 0 = none allowed (server tenancy.js DEFAULT_LIMITS). */
export interface TenantLimits {
  maxChannels: number | null;
  maxUsers: number | null;
  maxTemplates: number | null;
  maxContactsPerCampaign: number | null;
  maxMediaMb: number | null;
  allowWhatsappWeb: boolean;
  blockedWords: string;
  /** The business may change its own sending limits after accepting the risk. */
  allowCustomSafety: boolean;
  /** Its own monthly message quota: absent = the plan's, null = no limit, a number (0 = none). */
  messagesPerMonth?: number | null;
  /** True: its own messages a day per number (safety.dailyLimit, 0 = no limit) replaces the plan's day. */
  ownDailyLimit?: boolean;
  /** Its own sending speed, messages a day per number: how fast, never how many. Absent, null or 0 = automatic. */
  sendSpeed?: number | null;
}

/** A recorded acceptance of the sending-risk terms. Immutable on the server. */
export interface SafetyConsent {
  id: number;
  userId: number;
  email: string;
  fullName: string;
  acceptedAt: string;
  version: string;
  textHash: string;
}

/** The tenant's own layer over the platform's anti-ban policy. */
export interface CustomSafetyState {
  allowed: boolean;
  /** Allowed + consented to the current version + at least one override. */
  active: boolean;
  overrides: Partial<SafetyPolicy>;
  consent: SafetyConsent | null;
  consentVersion: string;
  /** Set while the business has left sending safety. */
  exited: { at: string; by: string; fullName: string } | null;
}

export interface CustomSafetyView extends CustomSafetyState {
  consentText: string[];
  exitText: string[];
  exitVersion: string;
  policy: SafetyPolicy;
  platform: SafetyPolicy;
  ranges: Record<string, [number, number] | string[] | 'bool'>;
}

export interface BillingPlan {
  key: string;
  name: string;
  tier: number;
  limits: Record<string, number | null>;
  features: Record<string, boolean>;
}

export interface BillingUsage {
  period: string;
  counters?: Record<string, number>;
  limits?: Record<string, number | null>;
  [key: string]: unknown;
}

/** One limit against its use this month; `limit` null = unlimited, 0 = none allowed. */
export interface PlanUsageMetric {
  readonly metric: string;
  readonly used: number;
  readonly limit: number | null;
  readonly remaining: number | null;
}

/**
 * The business's own quota (server billing/routes.js `/plan-usage`): the plan's
 * metrics plus templates and team seats. Open to every plan, unlike /billing/*.
 */
export interface PlanUsage {
  /** The server's UTC month, `YYYY-MM`. */
  readonly period: string;
  readonly planKey: string | null;
  readonly metrics: readonly PlanUsageMetric[];
}

/** The part of the server's subscription (billing/store.js `subscription()`) the quota panel reads. */
export interface TenantSubscriptionState {
  readonly planKey: string;
  readonly plan: { readonly name: string };
  readonly state: 'trialing' | 'active' | 'grace' | 'expired';
}

export interface HealthStatus {
  ok?: boolean;
  status?: string;
  [key: string]: unknown;
}

/** What Tenant settings > Edit changes; fields left out stay as they are. */
export interface TenantDetails {
  name?: string;
  slug?: string;
  contactPhone?: string;
  wuzieUpdates?: boolean;
  ownerName?: string;
  ownerEmail?: string;
  /** Business details (legal name, GSTIN, address...): keys sent replace those; '' clears one. */
  profile?: Record<string, string>;
  /** Who brought it: a marketer's name or code ('' = nobody); a new name adds the marketer. */
  referrer?: string;
}

/** Tenant, user and platform-admin endpoints. Super-admin calls carry the acting tenant via `authInterceptor`. */
/** The spacing a business's numbers run at (server campaign/safety.js speedRow). */
export interface SendingSpeed {
  /** The business's own speed, messages a day per number; null = automatic, fitted to `perDay`. */
  readonly speed: number | null;
  /** Its messages per day (the limit); null = no limit. */
  readonly perDay: number | null;
  /** What one number can really send in a day at this spacing. */
  readonly reachable: number;
  readonly perHour: number;
  /** A message every this many seconds on average, typing included (server campaign/rhythm.js). */
  readonly perMessage: number;
  /** The shortest and longest wait between two messages. */
  readonly gapSeconds: readonly [number, number];
  readonly restEvery: number;
  /** The shortest and longest break, and how many messages a sitting before one runs. */
  readonly restMinutes: readonly [number, number];
  readonly sitting: readonly [number, number];
  /** Hours a day bulk may go out: 24, or the length of the business's own sending window. */
  readonly hours: number;
  /** That sending window (the bulk rules), when the business has one. */
  readonly window: { readonly start: string; readonly end: string } | null;
}

@Injectable({ providedIn: 'root' })
export class TenancyApi {
  private readonly http = inject(HttpClient);

  tenants(): Observable<{ tenants: Tenant[]; services: string[] }> {
    return this.http
      .get<{ tenants: Tenant[]; services: string[] }>('/api/admin/tenants')
      .pipe(catchError(toMessage));
  }

  /**
   * Add a business. `status: 'pending'` (Add tenant) puts it on the first plan with a password nobody knows; it is set
   * up and activated from Tenant settings, like an accepted lead.
   */
  createTenant(body: {
    name: string;
    slug?: string;
    status?: 'pending';
    contactPhone?: string;
    /** Who brought it: a marketer's name or code; a new name adds the marketer (server referrals.js). */
    referrer?: string;
    services?: string[];
    controls?: TenantControls;
    owner: { email: string; name?: string; password?: string };
    /** Subscribes the business; the plan's services win over `services`. */
    planKey?: string;
    trialDays?: number;
  }): Observable<{ tenant: Tenant; owner: User }> {
    return this.http
      .post<{ tenant: Tenant; owner: User }>('/api/admin/tenants', body)
      .pipe(catchError(toMessage));
  }

  updateTenant(
    id: number,
    patch: Partial<{
      status: Tenant['status'];
      services: string[];
      /** One service on or off against what is saved now (ADM8), instead of a whole list. */
      addServices: string[];
      removeServices: string[];
      controls: Partial<TenantControls>;
    }>,
  ): Observable<{ tenant: Tenant }> {
    return this.http
      .patch<{ tenant: Tenant }>(`/api/admin/tenants/${id}`, patch)
      .pipe(catchError(toMessage));
  }

  setTenantStatus(id: number, status: Tenant['status']): Observable<{ tenant: Tenant }> {
    return this.updateTenant(id, { status });
  }

  /** Tenant settings > Edit: the business's name, ID, contact WhatsApp, Wuzie updates and its owner. */
  updateDetails(id: number, body: TenantDetails): Observable<{ tenant: Tenant; owner: User | null }> {
    return this.http
      .put<{ tenant: Tenant; owner: User | null }>(`/api/admin/tenants/${id}/details`, body)
      .pipe(catchError(toMessage));
  }

  safety(id: number): Observable<{ safety: SafetyPolicy; custom: CustomSafetyState }> {
    return this.http
      .get<{ safety: SafetyPolicy; custom: CustomSafetyState }>(`/api/admin/tenants/${id}/safety`)
      .pipe(catchError(toMessage));
  }

  /** Drop a tenant's own limits and take the permission back. */
  revokeCustomSafety(id: number): Observable<{ safety: SafetyPolicy; custom: CustomSafetyState }> {
    return this.http
      .delete<{ safety: SafetyPolicy; custom: CustomSafetyState }>(
        `/api/admin/tenants/${id}/custom-safety`,
      )
      .pipe(catchError(toMessage));
  }

  /** End every session of a tenant's users. Returns how many ended. */
  revokeSessions(id: number): Observable<{ count: number }> {
    return this.http
      .post<{ count: number }>(`/api/admin/tenants/${id}/sessions/revoke`, {})
      .pipe(catchError(toMessage));
  }

  /** Revoke every public API key of a tenant. Returns how many were revoked. */
  revokeKeys(id: number): Observable<{ count: number }> {
    return this.http
      .post<{ count: number }>(`/api/admin/tenants/${id}/api-keys/revoke`, {})
      .pipe(catchError(toMessage));
  }

  /** What a speed (0 = automatic, fitted to `perDay`, 0 = no limit) means for the engine; the server's own sum. */
  speed(id: number, perDay: number, speed: number): Observable<SendingSpeed> {
    return this.http
      .get<SendingSpeed>(`/api/admin/tenants/${id}/speed`, { params: { perDay, speed } })
      .pipe(catchError(toMessage));
  }

  setSafety(id: number, patch: Partial<SafetyPolicy>): Observable<{ safety: SafetyPolicy }> {
    return this.http
      .put<{ safety: SafetyPolicy }>(`/api/admin/tenants/${id}/safety`, patch)
      .pipe(catchError(toMessage));
  }

  /** `messagesPerMonth: 'plan'` goes back to the plan's monthly quota. */
  setLimits(
    id: number,
    patch: Partial<Omit<TenantLimits, 'messagesPerMonth'>> & { messagesPerMonth?: number | null | 'plan' },
  ): Observable<{ limits: TenantLimits }> {
    return this.http
      .put<{ limits: TenantLimits }>(`/api/admin/tenants/${id}/limits`, patch)
      .pipe(catchError(toMessage));
  }

  deleteTenant(id: number): Observable<{ tenant: Tenant; deleted: number }> {
    return this.http
      .delete<{ tenant: Tenant; deleted: number }>(`/api/admin/tenants/${id}`)
      .pipe(catchError(toMessage));
  }

  schoolCatalog(): Observable<SchoolCatalog> {
    return this.http.get<SchoolCatalog>('/api/admin/school/catalog').pipe(catchError(toMessage));
  }

  provisionSchool(
    id: number,
    body: { recipes?: string[]; templates?: boolean; status?: 'draft' | 'active' },
  ): Observable<SchoolProvisionResult> {
    return this.http
      .post<SchoolProvisionResult>(`/api/admin/tenants/${id}/school/provision`, body)
      .pipe(catchError(toMessage));
  }

  /** Fill a tenant with demo content for its enabled services. Idempotent; never sends. */
  seedTenant(id: number): Observable<{ created: Record<string, number>; skipped: string[] }> {
    return this.http
      .post<{ created: Record<string, number>; skipped: string[] }>(
        `/api/admin/tenants/${id}/seed`,
        {},
      )
      .pipe(catchError(toMessage));
  }

  auditLogs(tenantId?: number | null): Observable<{ logs: AuditLog[] }> {
    const params = tenantId ? new HttpParams().set('tenant', tenantId) : undefined;
    return this.http
      .get<{ logs: AuditLog[] }>('/api/admin/audit-logs', { params })
      .pipe(catchError(toMessage));
  }

  plans(): Observable<{ plans: BillingPlan[] }> {
    return this.http
      .get<{ plans: BillingPlan[] }>('/api/billing/plans')
      .pipe(catchError(toMessage));
  }

  usage(period?: string): Observable<{ usage: BillingUsage }> {
    const params = period ? new HttpParams().set('period', period) : undefined;
    return this.http
      .get<{ usage: BillingUsage }>('/api/billing/usage', { params })
      .pipe(catchError(toMessage));
  }

  planUsage(): Observable<{ usage: PlanUsage; subscription: TenantSubscriptionState | null }> {
    return this.http
      .get<{ usage: PlanUsage; subscription: TenantSubscriptionState | null }>('/api/plan-usage')
      .pipe(catchError(toMessage));
  }

  usageHistory(months = 6): Observable<{ history: BillingUsage[] }> {
    return this.http
      .get<{ history: BillingUsage[] }>('/api/billing/usage/history', {
        params: new HttpParams().set('months', months),
      })
      .pipe(catchError(toMessage));
  }

  health(): Observable<HealthStatus> {
    return this.http.get<HealthStatus>('/api/health').pipe(catchError(toMessage));
  }

  users(): Observable<{ users: User[]; roles: Role[] }> {
    return this.http
      .get<{ users: User[]; roles: Role[] }>('/api/users')
      .pipe(catchError(toMessage));
  }

  createUser(body: {
    email: string;
    name?: string;
    password: string;
    role: Role;
  }): Observable<{ user: User }> {
    return this.http.post<{ user: User }>('/api/users', body).pipe(catchError(toMessage));
  }

  setUserDisabled(id: number, disabled: boolean): Observable<{ user: User }> {
    return this.http
      .patch<{ user: User }>(`/api/users/${id}`, { disabled })
      .pipe(catchError(toMessage));
  }

  /** A member below you: new email and/or password. Empty fields are left as they are. */
  setUserCredentials(id: number, body: { email?: string; password?: string }): Observable<{ user: User }> {
    return this.http
      .put<{ user: User }>(`/api/users/${id}/credentials`, body)
      .pipe(catchError(toMessage));
  }

  /** Removes a member for good: signed out, off the team, email free again. */
  removeUser(id: number): Observable<{ ok: true }> {
    return this.http.delete<{ ok: true }>(`/api/users/${id}`).pipe(catchError(toMessage));
  }

  /** Your own sign-in; the current password is required. Agents may only send `password`. */
  updateAccount(body: { currentPassword: string; email?: string; password?: string }): Observable<{ user: User }> {
    return this.http.put<{ user: User }>('/api/account', body).pipe(catchError(toMessage));
  }
}

/* Channels ------------------------------------------------------------ */

export interface BusinessHours {
  start: string;
  end: string;
  days?: string[];
}

export interface ChannelHealth {
  connected: boolean;
  connecting: boolean;
  running: boolean;
  account: string;
  /** Which app the linked phone runs, reported by WhatsApp at pairing; null until known. */
  accountType?: 'business' | 'personal' | null;
  detail: string;
  error: string | null;
  withinSendingWindow: boolean;
  /** The channel's provider, e.g. 'baileys'. */
  transport?: string;
  usage?: ChannelUsage;
  quality?: ChannelQuality;
}

/** Today's sending allowance for one number (server channelUsage.js). */
export interface ChannelUsage {
  /** null = no daily cap; 0 = no bulk today (QR numbers only). */
  todayLimit: number | null;
  sentToday: number;
  /** QR numbers: the most the daily limit grows to. null when there is no cap. */
  planLimit: number | null;
  /** The daily limit is still below `planLimit` and rises as people reply. */
  growing: boolean;
  /** The number's trust score from its answers; absent until it answers. */
  trust?: NumberTrust;
  /** QR numbers with safety on only: false while the 2 questions are unanswered (bulk is held). */
  asked?: boolean;
  /** The questions were skipped; they can still be answered from Home. */
  skipped?: boolean;
  /** Plain-text reason bulk is paused, when it is. */
  blocked?: string;
}

/** `GET /api/channels/:id/start`: the 2 questions a newly linked QR number answers. */
export interface NumberStart {
  asked: boolean;
  /** The questions were skipped: they can still be answered (Home). */
  skipped?: boolean;
  todayLimit: number | null;
  planLimit: number | null;
  skipWarning: { version: string; text: string[] };
  /** Answers pre-selected from the one-to-one chats the number already has; null when too few or not synced. */
  suggested: { age: number; usage: number; chats: number } | null;
  trust?: NumberTrust | null;
}

/**
 * A number's trust score (20-100) from its answers. `full`: the whole day set for the business, which a score of
 * 100 gives; null when the number is on its plan's day (its limit is then its level's).
 */
export interface NumberTrust {
  score: number;
  full: number | null;
}

/**
 * `POST /api/channels/:id/start`: answers (age, usage and audience 0-3, banned 0-2) or an accepted skip.
 * `recheck`: answering again a number that already answered ("Check daily limit").
 */
export type NumberStartBody =
  | { age: number; usage: number; audience: number; banned: number; recheck?: boolean }
  | { skip: true; accept: true };

/** The limits after a start; `already` when the questions were answered elsewhere first (409). */
export interface NumberStartResult {
  todayLimit: number | null;
  planLimit: number | null;
  already?: boolean;
  trust?: NumberTrust | null;
}

export type QualityLevel = 'ok' | 'info' | 'warn' | 'bad';

export interface ChannelQuality {
  level: QualityLevel;
  /** 0-100, higher = safer to send on: failures, opt-outs and a used-up cap pull it down. */
  score: number;
  sent24h: number;
  failed24h: number;
  failureRate24h: number;
  sent7d: number;
  failed7d: number;
  failureRate7d: number;
  optOuts7d: number;
  hints: { level: QualityLevel; code: string; message: string }[];
}

export interface ChannelList {
  channels: Channel[];
  capabilities: string[];
  transports: string[];
  warnings?: Record<string, string>;
}

export interface Channel {
  id: number;
  tenantId: number;
  provider: AppConfig['transport'];
  phoneNumber: string;
  providerAccountId: string;
  providerPhoneNumberId: string;
  status: 'active' | 'disabled';
  displayName: string;
  settings: AppConfig;
  capabilities: string[];
  timezone: string;
  /** No zone chosen yet (reads as UTC): the shell fills in the browser's. */
  timezoneAuto?: boolean;
  businessHours: BusinessHours | null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  health?: ChannelHealth;
}

export type ChannelPatch = Partial<{
  displayName: string;
  phoneNumber: string;
  status: Channel['status'];
  capabilities: string[];
  timezone: string;
  businessHours: BusinessHours | null;
  settings: Partial<AppConfig>;
  isDefault: boolean;
}>;

/** CRUD and health for a tenant's WhatsApp numbers. These routes are tenant-level, never channel-scoped. */
@Injectable({ providedIn: 'root' })
export class ChannelsApi {
  private readonly http = inject(HttpClient);

  list(): Observable<ChannelList> {
    return this.http.get<ChannelList>('/api/channels').pipe(catchError(toMessage));
  }

  create(body: ChannelPatch): Observable<{ channel: Channel }> {
    return this.http.post<{ channel: Channel }>('/api/channels', body).pipe(catchError(toMessage));
  }

  update(id: number, patch: ChannelPatch): Observable<{ channel: Channel }> {
    return this.http
      .patch<{ channel: Channel }>(`/api/channels/${id}`, patch)
      .pipe(catchError(toMessage));
  }

  makeDefault(id: number): Observable<{ channel: Channel }> {
    return this.http
      .post<{ channel: Channel }>(`/api/channels/${id}/default`, {})
      .pipe(catchError(toMessage));
  }

  remove(id: number): Observable<{ deleted: number }> {
    return this.http.delete<{ deleted: number }>(`/api/channels/${id}`).pipe(catchError(toMessage));
  }

  /** A QR number's 2 start questions: whether they are answered, and the skip warning. */
  startInfo(id: number): Observable<NumberStart> {
    return this.http.get<NumberStart>(`/api/channels/${id}/start`).pipe(catchError(toMessage));
  }

  /** Answers or an accepted skip. A 409 (answered already) comes back as `{ already: true }`. */
  start(id: number, body: NumberStartBody): Observable<NumberStartResult> {
    return this.http.post<NumberStartResult>(`/api/channels/${id}/start`, body).pipe(
      catchError((err: HttpErrorResponse) =>
        err.status === 409
          ? of<NumberStartResult>({ todayLimit: null, planLimit: null, already: true })
          : toMessage(err),
      ),
    );
  }
}

/* Contacts, tags, custom fields and segments ---------------------------- */

export interface Contact2 {
  id: number;
  tenantId: number;
  phone: string;
  name: string;
  email: string;
  status: 'active' | 'archived';
  optInStatus: 'unknown' | 'opted_in' | 'opted_out';
  customFields: Record<string, string>;
  tags: string[];
  source: string;
  /** The WhatsApp number it first came in through (a chat, a group import); null = uploaded or added by hand. */
  channelId?: number | null;
  optedOut: boolean;
  messageable: boolean;
  /** Why and when the number opted out, when it has. */
  optOutReason?: string | null;
  optedOutAt?: string | null;
  /** The latest proof of opt-in (server opt_ins): how, in what words, when. */
  optIn?: OptInProof | null;
  createdAt: string;
  updatedAt: string;
}

export interface OptInProof {
  /** manual | import | api | keyword | merge | workflow */
  source: string;
  text: string;
  at: string;
}

export interface TimelineEntry {
  at: string;
  direction: 'inbound' | 'outbound';
  /** campaign | transactional | ... for outbound; message | media | button_click inbound. */
  kind: string;
  messageId: string;
  body: string;
  status: string | null;
  error?: string;
}

export type ContactSort = 'name' | 'phone' | 'email' | 'createdAt' | 'updatedAt' | 'optInStatus';
export type BulkAction = 'addTags' | 'removeTags' | 'optOut' | 'optIn' | 'delete';

export interface BulkResult {
  action: BulkAction;
  affected: number;
  missing: number[];
}

export interface WhatsappGroup {
  id: string;
  name: string;
  size: number;
  isCommunity: boolean;
  /** Parent community jid, or null. */
  community: string | null;
  /** Members whose number WhatsApp keeps hidden. */
  hidden: number;
  /** Members with a readable number. */
  members: number;
}

export interface DuplicateGroup {
  key: string;
  contacts: Contact2[];
  suggestedKeepId: number;
}

/** One target per column: phone | name | email | tags | custom:<key> | ignore. */
export type ImportTarget = string;

export interface ImportPreview {
  filename: string;
  headers: string[];
  rows: string[][];
  rowCount: number;
  mapping: ImportTarget[];
  fieldKeys: string[];
  /** A phone check per column (server contacts.js phoneQuality); null for columns that don't hold phones. */
  quality?: (PhoneQuality | null)[];
}

export interface PhoneQuality {
  readonly checked: number;
  readonly invalid: number;
  readonly duplicates: number;
  readonly landline: number;
  readonly foreign: number;
  readonly examples: Readonly<Record<'invalid' | 'duplicates' | 'landline' | 'foreign', readonly string[]>>;
}

export interface ImportResult {
  errors: string[];
  duplicates: number;
  saved?: {
    created: number;
    updated: number;
    failed: { row: number; phone: string; error: string }[];
  };
}

export interface ContactFilter {
  tags?: string[];
  anyTags?: string[];
  notTags?: string[];
  status?: string;
  optInStatus?: string;
  optedOut?: boolean;
  /** The last send to the number found no WhatsApp account (and nothing has been delivered since). */
  notOnWhatsapp?: boolean;
  source?: string;
  /** The WhatsApp number contacts came in through; 'none' = uploaded or added by hand. */
  channel?: number | 'none';
  search?: string;
  custom?: Record<string, string>;
  /** Hand-picked contacts; combines with the other keys, and an empty list matches nobody. */
  ids?: number[];
}

export interface Segment {
  id: number;
  name: string;
  filter: ContactFilter;
  count?: number;
  createdAt: string;
  updatedAt: string;
}

/** POST /api/contacts/paste: counts, a sample, and `saved` once imported. */
export interface PasteResult {
  valid: number;
  invalid: number;
  duplicates: number;
  existing: number;
  new: number;
  sample?: string[];
  invalidSample?: string[];
  saved?: { created: number; updated: number; failed: number };
}

/** Birthday greetings (server contactGreetings.js). */
export interface GreetingSettings {
  enabled: boolean;
  /** The custom field that holds the date. */
  field: string;
  message: string;
}

export interface ContactList {
  contacts: Contact2[];
  total: number;
  tags: { tag: string; count: number }[];
  /** Contacts per WhatsApp number they came in through; channelId null = uploaded or added by hand. */
  channels?: { channelId: number | null; count: number }[];
  fieldKeys: string[];
}

/** Contacts, tags, custom fields and imports. */
@Injectable({ providedIn: 'root' })
export class ContactsApi {
  private readonly http = inject(HttpClient);

  list(
    filter: ContactFilter = {},
    limit = 200,
    page: { offset?: number; sort?: ContactSort | ''; dir?: 'asc' | 'desc' } = {},
  ): Observable<ContactList> {
    let params = new HttpParams().set('limit', limit);
    if (Object.keys(filter).length) params = params.set('filter', JSON.stringify(filter));
    if (page.offset) params = params.set('offset', page.offset);
    if (page.sort) params = params.set('sort', page.sort).set('dir', page.dir ?? 'asc');
    return this.http.get<ContactList>('/api/contacts', { params }).pipe(catchError(toMessage));
  }

  /** One action over many contacts: explicit ids, or every match of `filter`. */
  bulk(body: {
    ids?: number[];
    filter?: ContactFilter;
    action: BulkAction;
    tags?: string[];
    reason?: string;
  }): Observable<BulkResult> {
    return this.http.post<BulkResult>('/api/contacts/bulk', body).pipe(catchError(toMessage));
  }

  /** Opt out (with a reason) or back in; keeps opt_outs and opt-in status in step. */
  consent(id: number, optedOut: boolean, reason = ''): Observable<{ contact: Contact2 }> {
    return this.http
      .post<{ contact: Contact2 }>(`/api/contacts/${id}/consent`, { optedOut, reason })
      .pipe(catchError(toMessage));
  }

  get(id: number): Observable<{ contact: Contact2 }> {
    return this.http.get<{ contact: Contact2 }>(`/api/contacts/${id}`).pipe(catchError(toMessage));
  }

  /** CSV of the given ids, or of everything matching the filter. */
  exportCsv(target: {
    ids?: number[];
    filter?: ContactFilter;
    sort?: ContactSort | '';
    dir?: 'asc' | 'desc';
  }): Observable<Blob> {
    // Hand-picked rows go in the body: a few thousand ids do not fit in an address (431, FEAT13).
    if (target.ids?.length) {
      return this.http
        .post('/api/contacts/export', { ids: target.ids }, { responseType: 'blob' })
        .pipe(catchError(toMessage));
    }
    let params = new HttpParams();
    if (target.filter && Object.keys(target.filter).length)
      params = params.set('filter', JSON.stringify(target.filter));
    if (target.sort) params = params.set('sort', target.sort).set('dir', target.dir ?? 'asc');
    return this.http
      .get('/api/contacts/export', { params, responseType: 'blob' })
      .pipe(catchError(toMessage));
  }

  duplicates(): Observable<{ total: number; groups: DuplicateGroup[] }> {
    return this.http
      .get<{ total: number; groups: DuplicateGroup[] }>('/api/contacts/duplicates')
      .pipe(catchError(toMessage));
  }

  /** Groups and communities the linked QR number belongs to (409 when none is linked). */
  whatsappGroups(): Observable<{ groups: WhatsappGroup[] }> {
    return this.http
      .get<{ groups: WhatsappGroup[] }>('/api/contacts/whatsapp-groups')
      .pipe(catchError(toMessage));
  }

  /** CSV (phone,name,group,community,admin) of the chosen groups, or of all of them. */
  exportGroups(ids: string[] | 'all'): Observable<Blob> {
    const params = new HttpParams().set('ids', ids === 'all' ? 'all' : ids.join(','));
    return this.http
      .get('/api/contacts/whatsapp-groups/export', { params, responseType: 'blob' })
      .pipe(catchError(toMessage));
  }

  /** Save the members of the chosen groups as contacts, tagged with the group name. */
  importGroups(
    ids: string[] | 'all',
  ): Observable<{ created: number; updated: number; failed: number }> {
    return this.http
      .post<{
        created: number;
        updated: number;
        failed: number;
      }>('/api/contacts/whatsapp-groups/import', ids === 'all' ? { all: true } : { ids })
      .pipe(catchError(toMessage));
  }

  merge(keepId: number, mergeIds: number[]): Observable<{ contact: Contact2; removed: number[] }> {
    return this.http
      .post<{ contact: Contact2; removed: number[] }>('/api/contacts/merge', { keepId, mergeIds })
      .pipe(catchError(toMessage));
  }

  importPreview(file: File): Observable<ImportPreview> {
    const form = new FormData();
    form.append('file', file);
    return this.http
      .post<ImportPreview>('/api/contacts/import/preview', form)
      .pipe(catchError(toMessage));
  }

  /** Commit an import with an explicit column mapping (one target per header). */
  importMapped(file: File, mapping: ImportTarget[], tags: string[] = []): Observable<ImportResult> {
    const form = new FormData();
    form.append('mapping', JSON.stringify(mapping));
    form.append('file', file);
    let params = new HttpParams().set('save', 'true');
    if (tags.length) params = params.set('tags', tags.join(','));
    return this.http
      .post<ImportResult>('/api/contacts/import', form, { params })
      .pipe(catchError(toMessage));
  }

  save(body: Partial<Contact2>): Observable<{ contact: Contact2 }> {
    return this.http.post<{ contact: Contact2 }>('/api/contacts', body).pipe(catchError(toMessage));
  }

  update(id: number, body: Partial<Contact2>): Observable<{ contact: Contact2 }> {
    return this.http
      .put<{ contact: Contact2 }>(`/api/contacts/${id}`, body)
      .pipe(catchError(toMessage));
  }

  remove(id: number): Observable<{ deleted: number }> {
    return this.http.delete<{ deleted: number }>(`/api/contacts/${id}`).pipe(catchError(toMessage));
  }

  tag(id: number, add: string[] = [], remove: string[] = []): Observable<{ contact: Contact2 }> {
    return this.http
      .post<{ contact: Contact2 }>(`/api/contacts/${id}/tags`, { add, remove })
      .pipe(catchError(toMessage));
  }

  timeline(id: number): Observable<{ timeline: TimelineEntry[] }> {
    return this.http
      .get<{ timeline: TimelineEntry[] }>(`/api/contacts/${id}/timeline`)
      .pipe(catchError(toMessage));
  }

  segments(): Observable<{ segments: Segment[] }> {
    return this.http.get<{ segments: Segment[] }>('/api/segments').pipe(catchError(toMessage));
  }

  saveSegment(body: {
    name: string;
    filter: ContactFilter;
  }): Observable<{ segment: Segment; count: number }> {
    return this.http
      .post<{ segment: Segment; count: number }>('/api/segments', body)
      .pipe(catchError(toMessage));
  }

  deleteSegment(id: number): Observable<{ deleted: number }> {
    return this.http.delete<{ deleted: number }>(`/api/segments/${id}`).pipe(catchError(toMessage));
  }

  /** Numbers found in pasted text: a preview, or with `save` the import itself. */
  paste(text: string, tags: string[] = [], save = false): Observable<PasteResult> {
    return this.http
      .post<PasteResult>('/api/contacts/paste', { text, tags, save })
      .pipe(catchError(toMessage));
  }

  greetings(): Observable<{ settings: GreetingSettings; allowed: boolean }> {
    return this.http
      .get<{ settings: GreetingSettings; allowed: boolean }>('/api/contacts/greetings')
      .pipe(catchError(toMessage));
  }

  saveGreetings(patch: Partial<GreetingSettings>): Observable<{ settings: GreetingSettings }> {
    return this.http
      .put<{ settings: GreetingSettings }>('/api/contacts/greetings', patch)
      .pipe(catchError(toMessage));
  }

  importFile(
    file: File,
    tags: string[] = [],
  ): Observable<{ saved?: { created: number; updated: number; failed: unknown[] } }> {
    const form = new FormData();
    form.append('file', file);
    let params = new HttpParams().set('save', 'true');
    if (tags.length) params = params.set('tags', tags.join(','));
    return this.http
      .post<{ saved?: { created: number; updated: number; failed: unknown[] } }>(
        '/api/contacts/import',
        form,
        { params },
      )
      .pipe(catchError(toMessage));
  }
}

/* Campaigns v2: import wizard, persistent campaigns, analytics ------------ */

export type ImportIssueReason =
  | 'empty'
  | 'letters'
  | 'too_short'
  | 'too_long'
  | 'bad_country_code'
  | 'invalid'
  | 'duplicate'
  | 'opted_out'
  | 'recent';

export interface ImportPreview {
  importId: string;
  filename: string;
  headers: string[];
  columns: { header: string; slug: string }[];
  rows: string[][];
  total: number;
  truncated: boolean;
  guess: { phone: string | null; name: string | null };
  /** Storage copy of the file (`GET /api/storage`); absent on servers without Storage. */
  storageId?: number;
  /** True when identical bytes were already stored, so no second copy was saved. */
  duplicate?: boolean;
  /** ISO time of the first upload of those bytes. */
  firstUploadedAt?: string;
}

export interface ImportMapping {
  phone: string;
  name?: string | null;
}

export interface ImportAuditOptions {
  importId: string;
  mapping: ImportMapping;
  countryCode?: string;
  dedupeDays?: number;
  autoClean?: boolean;
  /** Drop repeated numbers in the file (default true). */
  skipDuplicates?: boolean;
  /** Also put the valid numbers in the contact book; sent once the campaign is saved, never per preview. */
  save?: boolean;
}

export interface ImportIssue {
  row: number;
  raw: string;
  phone: string | null;
  name: string;
  reason: ImportIssueReason;
  detail: string;
}

export interface ImportAudit {
  counts: {
    total: number;
    valid: number;
    invalid: number;
    duplicate: number;
    optedOut: number;
    recent: number;
  };
  issues: ImportIssue[];
  /** Row index + normalised phone for every row that passed. */
  valid: { row: number; phone: string; name: string }[];
}

export type PacingPreset = 'safe' | 'balanced' | 'fast';
export type RetargetFilter =
  | 'failed'
  | 'unread'
  | 'noreply'
  | 'replied'
  | 'clicked'
  | 'clickedLink';

/** Resolved at send time from a past campaign's message rows (+ inbound replies, button clicks). */
export interface RetargetAudience {
  retarget: { campaignId: number; filter: RetargetFilter; optionId?: string };
}

/** What `POST /api/campaigns` accepts as `audience`. */
export type CampaignAudienceInput =
  Contact[] | ImportAuditOptions | RetargetAudience | ContactFilter;

/** POST /campaigns/:id/extension/start: what the Chrome extension sends (core/sender-extension.ts hands it over). */
export interface ExtensionCampaign {
  readonly campaign: Campaign;
  readonly recipients: readonly {
    readonly messageId: string; readonly phone: string; readonly name: string; readonly text: string;
    /** With buttons, a list or a carousel: the message and its block, sent as WhatsApp's own (extension/page.js). */
    readonly native?: { readonly text: string; readonly interactive: unknown };
  }[];
  readonly media: { readonly id: string; readonly name: string; readonly type: string } | null;
  /** The super admin's WhatsApp Web speed (admin Campaigns page), handed on to the extension. */
  readonly pace?: ExtensionPace;
}

/** Seconds between messages, and a break of about `breakMinutes` every `breakEvery` messages. */
export interface ExtensionPace {
  readonly gapMin: number;
  readonly gapMax: number;
  readonly breakEvery: number;
  readonly breakMinutes: number;
}

export interface CampaignOptions {
  interactive?: unknown | null;
  fallbacks?: Record<string, string>;
  pacing?: PacingPreset;
  timezone?: string;
  dedupeDays?: number;
  /** Message each number once (default true). */
  skipDuplicates?: boolean;
  variables?: string[];
  mediaMeta?: { filename: string; mimetype: string; size: number } | null;
  /**
   * Spread the (shuffled) file audience into equal daily batches from `from` to
   * `to`, each starting at `startTime` in `timezone`. The server adds the
   * progress fields on the stored campaign.
   */
  spread?: CampaignSpread;
  /**
   * The composer appended its opt-out line to `body`. Stored so a duplicate or
   * edit shows the toggle on instead of the line inside the editable text.
   */
  optOutLine?: boolean;
  /** Rewrite links so taps are counted; the server ignores it without a public base URL */
  trackLinks?: boolean;
  /** Set by the server when the Chrome extension sends it from WhatsApp Web; the number's engine never touches it. */
  sender?: 'extension';
  /** Run again every day, week or month once a run finishes; not combinable with `spread`. */
  recurrence?: CampaignRecurrence | null;
  /** Typed numbers added on top of a contacts or past-campaign audience at send time. */
  extraNumbers?: { phone: string; name: string }[] | null;
  /** 2-3 versions of the message, split evenly between recipients. */
  variants?: CampaignVariant[] | null;
  /** Other wordings of the main message: each person gets it or one of these at random. */
  variations?: string[] | null;
  /** Server-set on a finished recurring run: the next run's campaign id. */
  readonly nextId?: number;
  /** Server-set on a spawned run: the run it repeats. */
  readonly previousId?: number;
  /** Server-set: why the repeat ended or could not be booked. */
  readonly recurrenceNote?: string;
  /** Server-set: why it is paused, held or closed early ("Today's limit reached…"). */
  readonly statusReason?: string | null;
  /** Server-set: paused only because its number cannot send; the number coming back carries it on. */
  readonly linkHold?: boolean;
}

export interface CampaignRecurrence {
  every: 'day' | 'week' | 'month';
  /** Last day a run may start, `YYYY-MM-DD`. */
  until?: string;
}

export interface CampaignVariant {
  key: 'A' | 'B' | 'C';
  body: string;
}

export interface CampaignSpread {
  readonly from: string;
  readonly to: string;
  readonly startTime: string;
  /** Server-set: recipients already queued. */
  readonly cursor?: number;
  /** Server-set: recipients in the whole spread. */
  readonly total?: number;
  /** Server-set: days in the range. */
  readonly days?: number;
}

/** `POST /api/campaigns/spread-check`: can `count` people fit between two dates? */
export interface SpreadPlan {
  readonly days: number;
  readonly perDay: number;
  /** Per-day batch sizes (at most 62 entries, differing by at most one). */
  readonly sizes: readonly number[];
  /** The number's daily send limit; 0 = no limit. */
  readonly dailyLimit: number;
  /** People who never chatted with this number go at most this many a day. */
  readonly newChatsPerDay: number | null;
  /** Days the list takes if everyone on it is new to this number. */
  readonly worstDays: number | null;
  /** Fewest days that keeps every batch under `dailyLimit`. */
  readonly minDays: number;
  readonly feasible: boolean;
  readonly reason: string | null;
  readonly startsOn: string;
  readonly endsOn: string;
}

export type CampaignStatus = 'draft' | 'scheduled' | 'running' | 'paused' | 'done' | 'cancelled';

export interface Campaign {
  id: number;
  /** Its place among the business's campaigns, oldest = 1 (list and detail only). */
  number?: number;
  /** The number it sends from. */
  channelId: number | null;
  /** Shared over several numbers: each number's share (its own campaign id), status and why it waits, this one first. */
  numbers?: { id: number; channelId: number; status: CampaignStatus; statusReason: string | null }[];
  name: string;
  status: CampaignStatus;
  templateId: number | null;
  body: string;
  segmentId: number | null;
  audience: unknown;
  audienceSize: number | null;
  mediaId: string | null;
  options: CampaignOptions;
  scheduledAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  stats: {
    total?: number;
    pending?: number;
    failed?: number;
    sent?: number;
    byStatus?: Record<string, number>;
  };
  createdAt: string;
  updatedAt: string;
}

export interface CampaignCreate {
  name: string;
  body: string;
  mediaId?: string | null;
  audience: CampaignAudienceInput;
  options?: CampaignOptions;
  status?: 'draft' | 'scheduled';
  scheduledAt?: string | null;
  templateId?: number | null;
  /** A saved segment, resolved at send time; takes precedence over `audience`. */
  segmentId?: number | null;
}

/**
 * `POST /api/campaigns/:id/start`. Pause, resume and cancel answer with only
 * `campaign` and `stats`. The skip counters come from the manager
 * (`campaign/manager.js` enqueueContacts) and add up to `skipped`, together
 * with numbers the queue already held.
 */
export interface CampaignStartResult {
  campaign: Campaign;
  stats?: CampaignStats | null;
  /** One entry per number the campaign sends from, this one first; each starts on its own. */
  numbers?: { channelId: number; queued: number; safety: SafetyStatus | null; error: string | null }[];
  /** Started while the number sends that campaign: they take turns (policyNotes says so). */
  together?: string | null;
  /** Recipients the audience resolved to before any skip. */
  audience?: number;
  queued?: number;
  skipped?: number;
  skippedOptOut?: number;
  /** Muted by a reply rule ("ask me again in 30 days"). */
  skippedMuted?: number;
  /** Already got the per-recipient daily maximum of bulk messages. */
  skippedFrequency?: number;
  /** Message history says the number has no WhatsApp account (last 30 days). */
  skippedNotOnWhatsapp?: number;
  /** The plan requires opt-in and these contacts have not given it. */
  skippedNoOptIn?: number;
  /** The plan's speed ceiling lowered the chosen preset. */
  pacingClamped?: { requested: PacingPreset; applied: PacingPreset } | null;
  /** Plain-language notes on plan rules applied at send time. */
  policyNotes?: string[];
  overQuota?: number;
  /** Spread campaigns only: left for tomorrow because today's sending limit was short. */
  carried?: number;
  safety?: SafetyStatus;
}

/** `POST /api/campaigns/:id/preview`: the message rendered for the first few recipients. */
export interface CampaignPreview {
  previews: { phone: string; name: string; preview: string; missing: string[] }[];
  /** Everyone the audience resolves to right now. */
  audience: number;
  /** Every variable left empty for at least one previewed recipient. */
  missing: string[];
}

/** `/api/campaigns/:id/reply-rules`; `campaignId` is the manager's key ('camp-7'). */
export interface CampaignReplyRules {
  campaignId: string;
  rules: ReplyRule[];
}

export interface CampaignAnalytics {
  campaign: Campaign;
  funnel: {
    audience: number;
    queued: number;
    sent: number;
    delivered: number;
    read: number;
    replied: number;
    failed: number;
    /** Skipped because the number has no WhatsApp account; not counted in `failed`. */
    notOnWhatsapp?: number;
    /** Recipients who tapped a tracked link at least once. */
    clickedLink?: number;
  };
  /** Per-version results; null when the campaign was not an A/B test. */
  variants?: CampaignVariantStats[] | null;
  failures: { code: string; label: string; count: number }[];
  /** Null when the interactive module has not recorded anything for this campaign. */
  clicks: { id: string; title: string; count: number }[] | null;
  recipients: {
    phone: string;
    name: string;
    status: MessageStatus;
    updatedAt: string;
    error: string | null;
    errorCode: string | null;
    clicked: string | null;
    replied: boolean;
    clickedLink?: boolean;
    variant?: 'A' | 'B' | 'C' | null;
    /** A campaign shared over several numbers: the number that sends to this person. */
    channelId?: number;
  }[];
}

export interface CampaignVariantStats {
  key: 'A' | 'B' | 'C';
  sent: number;
  delivered: number;
  read: number;
  replied: number;
  failed: number;
  clickedLink: number;
}

/** Campaign creation, audiences and per-campaign results. */
@Injectable({ providedIn: 'root' })
export class CampaignsApi {
  private readonly http = inject(HttpClient);

  importPreview(file: File, countryCode = ''): Observable<ImportPreview> {
    const form = new FormData();
    form.append('file', file);
    if (countryCode) form.append('countryCode', countryCode);
    return this.http
      .post<ImportPreview>('/api/campaign/import/preview', form)
      .pipe(catchError(toMessage));
  }

  importAudit(body: ImportAuditOptions): Observable<ImportAudit> {
    return this.http
      .post<ImportAudit>('/api/campaign/import/audit', body)
      .pipe(catchError(toMessage));
  }

  list(): Observable<{ campaigns: Campaign[] }> {
    return this.http.get<{ campaigns: Campaign[] }>('/api/campaigns').pipe(catchError(toMessage));
  }

  get(id: number): Observable<{ campaign: Campaign }> {
    return this.http
      .get<{ campaign: Campaign }>(`/api/campaigns/${id}`)
      .pipe(catchError(toMessage));
  }

  /** A new name, in any state (running and finished campaigns too). */
  rename(id: number, name: string): Observable<{ campaign: Campaign }> {
    return this.http
      .put<{ campaign: Campaign }>(`/api/campaigns/${id}/name`, { name })
      .pipe(catchError(toMessage));
  }

  /** The campaign with its counts read fresh from its messages (the list holds the last saved ones). */
  stats(id: number): Observable<{ campaign: Campaign }> {
    return this.http
      .get<{ campaign: Campaign }>(`/api/campaigns/${id}/stats`)
      .pipe(catchError(toMessage));
  }

  /** `channelId`: the number it sends from; omitted, the selected (or main) number. */
  create(body: CampaignCreate, channelId?: number | null): Observable<{ campaign: Campaign }> {
    const headers = channelId ? { 'x-channel-id': String(channelId) } : undefined;
    return this.http
      .post<{ campaign: Campaign }>('/api/campaigns', body, { headers })
      .pipe(catchError(toMessage));
  }

  /** Only a draft or scheduled campaign can be edited (409 otherwise); omitted fields are kept. */
  update(id: number, body: Partial<CampaignCreate>): Observable<{ campaign: Campaign }> {
    return this.http
      .put<{ campaign: Campaign }>(`/api/campaigns/${id}`, body)
      .pipe(catchError(toMessage));
  }

  /** Render the saved campaign for its first `limit` recipients (the server caps it at 25). */
  preview(id: number, limit = 3): Observable<CampaignPreview> {
    return this.http
      .post<CampaignPreview>(`/api/campaigns/${id}/preview`, { limit })
      .pipe(catchError(toMessage));
  }

  remove(id: number): Observable<{ deleted: boolean }> {
    return this.http
      .delete<{ deleted: boolean }>(`/api/campaigns/${id}`)
      .pipe(catchError(toMessage));
  }

  action(
    id: number,
    action: 'start' | 'pause' | 'resume' | 'cancel',
  ): Observable<CampaignStartResult> {
    return this.http
      .post<CampaignStartResult>(`/api/campaigns/${id}/${action}`, {})
      .pipe(catchError(toMessage));
  }

  /** Start it on the Chrome extension: everyone to send to, each with their message already written. */
  extensionStart(id: number): Observable<ExtensionCampaign> {
    return this.http
      .post<ExtensionCampaign>(`/api/campaigns/${id}/extension/start`, {})
      .pipe(catchError(toMessage));
  }

  /** Share a saved campaign's people over more numbers: this one first, then one copy per other number. */
  split(id: number, channelIds: number[]): Observable<{ campaigns: Campaign[] }> {
    return this.http
      .post<{ campaigns: Campaign[] }>(`/api/campaigns/${id}/split`, { channelIds })
      .pipe(catchError(toMessage));
  }

  /** Its number cannot send: the people it has not reached go from `channelId` instead, as one campaign. */
  move(id: number, channelId: number): Observable<{ campaign: Campaign; people: number }> {
    return this.http
      .post<{ campaign: Campaign; people: number }>(`/api/campaigns/${id}/move`, { channelId })
      .pipe(catchError(toMessage));
  }

  replyRules(id: number): Observable<CampaignReplyRules> {
    return this.http
      .get<CampaignReplyRules>(`/api/campaigns/${id}/reply-rules`)
      .pipe(catchError(toMessage));
  }

  /** Replaces the whole list; the server drops rules without actions and answers with what it kept. */
  saveReplyRules(id: number, rules: readonly ReplyRule[]): Observable<CampaignReplyRules> {
    return this.http
      .put<CampaignReplyRules>(`/api/campaigns/${id}/reply-rules`, { rules })
      .pipe(catchError(toMessage));
  }

  speed(
    id: number,
    pacing: PacingPreset,
  ): Observable<{ campaign: Campaign; safety: SafetyStatus }> {
    return this.http
      .post<{ campaign: Campaign; safety: SafetyStatus }>(`/api/campaigns/${id}/speed`, { pacing })
      .pipe(catchError(toMessage));
  }

  retryFailed(id: number): Observable<{ campaign: Campaign; queued: number }> {
    return this.http
      .post<{ campaign: Campaign; queued: number }>(`/api/campaigns/${id}/retry-failed`, {})
      .pipe(catchError(toMessage));
  }

  analytics(id: number): Observable<CampaignAnalytics> {
    return this.http
      .get<CampaignAnalytics>(`/api/campaigns/${id}/analytics`)
      .pipe(catchError(toMessage));
  }

  /** The CSV export URL; opened with the bearer token by `download()`. */
  exportCsv(id: number): Observable<Blob> {
    return this.http
      .get(`/api/campaigns/${id}/export.csv`, { responseType: 'blob' })
      .pipe(catchError(toMessage));
  }

  /** Safety preview for a batch under a pacing preset. */
  /** `channelId`: the number to estimate for; omitted, the selected (or main) number. */
  safetyFor(
    contacts: number,
    pacing: PacingPreset = 'balanced',
    channelId?: number | null,
  ): Observable<{ safety: SafetyStatus }> {
    return this.http
      .get<{ safety: SafetyStatus }>('/api/safety', {
        params: new HttpParams().set('contacts', contacts).set('pacing', pacing),
        headers: channelId ? { 'x-channel-id': String(channelId) } : undefined,
      })
      .pipe(catchError(toMessage));
  }

  /** Up to 10 AI rewordings of `text`; the server drops any that change a placeholder, link, number or emoji. */
  makeVariations(text: string): Observable<{ variations: string[] }> {
    return this.http
      .post<{ variations: string[] }>('/api/campaigns/variations', { text })
      .pipe(catchError(toMessage));
  }

  /** Feasibility of spreading `count` recipients over a date range (inclusive). */
  spreadCheck(body: {
    count: number;
    from: string;
    to: string;
    timezone?: string;
  }): Observable<{ plan: SpreadPlan }> {
    return this.http
      .post<{ plan: SpreadPlan }>('/api/campaigns/spread-check', body)
      .pipe(catchError(toMessage));
  }

  /**
   * Per number (by channel id), how many of `phones` it already chats with: sent to or heard from. The server
   * checks at most 5,000 phones; `checked` is how many it did. A disabled number is left out of `warm`.
   */
  warmCheck(
    phones: readonly string[],
    channelIds: readonly number[],
  ): Observable<{ readonly checked: number; readonly warm: Readonly<Record<number, number>> }> {
    return this.http
      .post<{ checked: number; warm: Record<number, number> }>('/api/campaigns/warm-check', {
        phones,
        channelIds,
      })
      .pipe(catchError(toMessage));
  }

  /** Adjust the live engine's speed (legacy single-run controls). */
  liveSpeed(pacing: PacingPreset): Observable<{ stats: CampaignStats }> {
    return this.http
      .post<{ stats: CampaignStats }>('/api/campaign/speed', { pacing })
      .pipe(catchError(toMessage));
  }
}
