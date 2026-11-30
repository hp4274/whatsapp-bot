import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  output,
  signal,
  untracked,
} from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { DatePipe, DecimalPipe } from '@angular/common';
import { Observable, catchError, concat, debounceTime, defer, forkJoin, last, map, of, switchMap } from 'rxjs';

import { CustomSafetyState, SafetyPolicy, TenancyApi, TenantLimits } from '../core/api';
import { Auth, Tenant, TenantControls, TenantSubscriptionSummary } from '../core/auth';
import { SAFETY_GROUPS } from '../core/safety-fields';
import {
  BILLINGS,
  BILLING_CYCLES,
  Balance,
  BillingCycle,
  PAYMENTS,
  Payment,
  Plan,
  PlanLogEntry,
  PlansApi,
  Subscription,
  PLAN_LIMIT_FIELDS,
  TenantLimitKey,
  UsageRow,
  billingOf,
  cycleAmount,
  planStatus,
  formatPrice,
  limitText,
  money,
  paidPrice,
  stateTone,
  subscriptionWhen,
} from './plans-api';
import { POLICY_SERVICES, PolicyApi, PolicyField } from './policy-api';
import { PolicyEditor } from './policy-editor';
import { TenantAccounts } from './tenant-accounts';
import { TenantLimitRequests } from './tenant-limit-requests';
import { TenantLogs } from './tenant-logs';
import { TenantPayments } from './tenant-payments';
import { AdminFeed } from './admin-feed';
import { LeadsApi } from './leads-api';
import { Activation, TenantSummary } from './tenant-summary';
import { serviceMeta } from './service-meta';
import { sentenceCase } from './text';

/** Which tab of the drawer is showing. */
export type SettingsTab = 'general' | 'plan' | 'payments' | 'limits' | 'safety' | 'rules' | 'accounts';

/** The Security card's two irreversible actions. */
type AccessAction = 'sessions' | 'keys';

/** Working copy of one tenant's settings; nothing is sent until Save. */
type SettingsDraft = {
  tenant: Tenant;
  controls: TenantControls;
  safety: SafetyPolicy | null;
  /** The policy as loaded: Save sends only the fields that differ from it. */
  safetyBase: SafetyPolicy | null;
  custom: CustomSafetyState | null;
  limits: TenantLimits;
};

/** New tenants start with everything on; the platform admin narrows from there. */
const DEFAULT_CONTROLS: TenantControls = {
  sendingEnabled: true,
  campaignsEnabled: true,
  automationsEnabled: true,
};

/** null = no limit for every numeric limit; 0 allows none. */
const DEFAULT_LIMITS: TenantLimits = {
  maxChannels: null,
  maxUsers: null,
  maxTemplates: null,
  maxContactsPerCampaign: null,
  maxMediaMb: null,
  allowWhatsappWeb: true,
  blockedWords: '',
  allowCustomSafety: false,
};

/** An ISO time as the local calendar day (YYYY-MM-DD) a date box shows; '' for none. */
function localDay(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Plan first: it is what an admin opening a business usually came for. */
/** One thing the search can find: what it is called, and where it lives. */
interface SettingHit {
  readonly label: string;
  readonly tab: SettingsTab;
  /** Rules tab only: the service whose rules hold it. */
  readonly service?: string;
  /** "Plan", "Rules › Auto replies": shown beside the label. */
  readonly where: string;
}

/** The headings and boxes drawn by the template, per tab (only the open tab is in the page, so the search needs this list). */
const STATIC_SETTINGS: readonly [SettingsTab, readonly string[]][] = [
  ['general', ['Sending limits', 'Let this business change its own sending limits', 'Blocked words']],
  ['plan', ['Plan', 'Services', 'Limits', 'Messages per month', 'Messages per day', 'Billing', 'Dates', 'Start date',
    'End date', 'Top up', 'Extra days', 'Extra messages this month', 'Plan history']],
  ['payments', ['Payments']],
  ['limits', ['Usage this month']],
  ['safety', ['Sending safety', 'Pacing mode', 'Security']],
  ['accounts', ['Accounts']],
];

const TABS: readonly { id: SettingsTab; label: string; icon: string }[] = [
  { id: 'plan', label: 'Plan', icon: 'crown' },
  { id: 'payments', label: 'Payments', icon: 'cash' },
  { id: 'general', label: 'General', icon: 'adjustments-horizontal' },
  { id: 'limits', label: 'Limits', icon: 'chart-donut' },
  { id: 'safety', label: 'Anti-ban', icon: 'shield' },
  { id: 'rules', label: 'Rules', icon: 'list-check' },
  { id: 'accounts', label: 'Accounts', icon: 'users' },
];

const ACCESS_ACTIONS: readonly {
  id: AccessAction;
  label: string;
  hint: string;
  confirm: string;
  icon: string;
}[] = [
  {
    id: 'sessions',
    label: 'Sign everyone out',
    hint: 'Ends every session of this business. People sign in again.',
    confirm: 'Sign out all',
    icon: 'logout',
  },
  {
    id: 'keys',
    label: 'Revoke all API keys',
    hint: 'Every integration using a key stops until the business makes a new one.',
    confirm: 'Revoke keys',
    icon: 'key-off',
  },
];

/**
 * The platform admin's settings drawer for one tenant: operational switches,
 * plan limits, the anti-ban policy and per-business platform rules.
 *
 * Edits live on a local copy and are saved together in one request group, so a
 * half-edited drawer never changes what the tenant may do. It is its own
 * component, not part of the tenant list, to keep each stylesheet small.
 * The Rules tab saves on its own (the policy editor has its own save bar), so
 * the drawer's Save button is hidden there.
 */
@Component({
  selector: 'app-tenant-settings',
  imports: [DatePipe, DecimalPipe, PolicyEditor, TenantAccounts, TenantLimitRequests, TenantLogs, TenantPayments, TenantSummary],
  templateUrl: './tenant-settings.html',
  styleUrl: './tenant-settings.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TenantSettings {
  private readonly api = inject(TenancyApi);
  private readonly plansApi = inject(PlansApi);
  private readonly leadsApi = inject(LeadsApi);
  private readonly policyApi = inject(PolicyApi);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  // ---- search ----
  protected readonly query = signal('');
  /** The platform rules a business can override (from the policy list), for the search. */
  private readonly ruleFields = signal<readonly PolicyField[]>([]);
  /** Everything the search can find, across every tab. */
  private readonly searchIndex = computed<readonly SettingHit[]>(() => {
    const tabLabel = (id: SettingsTab) => TABS.find((t) => t.id === id)?.label ?? id;
    const out: SettingHit[] = [];
    for (const [tab, labels] of STATIC_SETTINGS) for (const label of labels) out.push({ label, tab, where: tabLabel(tab) });
    for (const f of PLAN_LIMIT_FIELDS) out.push({ label: f.label, tab: 'plan', where: 'Plan › Limits' });
    for (const g of SAFETY_GROUPS) for (const f of g.fields) out.push({ label: f.label, tab: 'safety', where: `Anti-ban › ${g.title}` });
    for (const a of ACCESS_ACTIONS) out.push({ label: a.label, tab: 'safety', where: 'Anti-ban › Security' });
    for (const f of this.ruleFields()) {
      if (f.scopes && !f.scopes.includes('tenant')) continue;
      out.push({ label: f.label, tab: 'rules', service: f.service, where: `Rules › ${serviceMeta(f.service).label}` });
    }
    return out;
  });
  /** Matches for what is typed: every word must appear in the name or where it lives. */
  protected readonly searchHits = computed(() => {
    const words = this.query().trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const tabs = new Set(this.tabs().map((t) => t.id));
    return this.searchIndex()
      .filter((h) => tabs.has(h.tab))
      .filter((h) => words.every((w) => `${h.label} ${h.where}`.toLowerCase().includes(w)))
      .slice(0, 8);
  });

  /** Open the setting's tab (and its rules service), then bring it into view and flash it. */
  protected goTo(hit: SettingHit): void {
    this.query.set('');
    this.tab.set(hit.tab);
    if (hit.service) this.rulesService.set(hit.service);
    // The tab draws on the next pass and the Rules editor loads its own data: look for a little while.
    const target = hit.label.toLowerCase();
    let tries = 0;
    const find = () => {
      const body = this.host.querySelector('.settings-body');
      const el = [...(body?.querySelectorAll('h4, legend, label, .opt span, strong, dt') ?? [])]
        .find((node) => node.textContent?.trim().toLowerCase().startsWith(target));
      if (el) {
        const box = el.closest('.field, .opt, fieldset, section, li') ?? el;
        box.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        box.classList.add('s-found');
        setTimeout(() => box.classList.remove('s-found'), 1800);
        const input = box.querySelector<HTMLElement>('input, select, textarea, button[role="switch"]');
        input?.focus({ preventScroll: true });
      } else if ((tries += 1) < 20) {
        setTimeout(find, 100);
      }
    };
    setTimeout(find);
  }

  /** Enter jumps to the first match; Escape clears. */
  protected searchKey(event: KeyboardEvent): void {
    if (event.key === 'Enter' && this.searchHits().length) {
      event.preventDefault();
      this.goTo(this.searchHits()[0]);
    } else if (event.key === 'Escape') {
      this.query.set('');
    }
  }
  /** A staff role without Tenants > Change sees the settings but cannot touch them (the server refuses too). */
  private readonly auth = inject(Auth);
  protected readonly readOnly = computed(() => !this.auth.can('tenants', 'edit'));

  readonly tenant = input.required<Tenant>();
  readonly initialTab = input<SettingsTab>('plan');
  /** The services drawer is open beside this one: slide left to make room for it on the right. */
  readonly pushed = input(false);
  /** The business's place in the tenant list (1, 2, 3...), shown in the header instead of its database id. */
  readonly number = input<number | null>(null);
  /** How many services the platform offers, for the "n of m enabled" summary. */
  readonly serviceCount = input(0);
  readonly closed = output<void>();
  /** Saved: the parent should reload its list. */
  readonly saved = output<void>();
  /** The drawer for choosing services lives in the parent. */
  readonly chooseServices = output<Tenant>();

  /** Pill labels are sentence case: "past_due" reads "Past due". */
  protected readonly sentence = sentenceCase;
  protected readonly settings = signal<SettingsDraft | null>(null);
  protected readonly tab = linkedSignal<SettingsTab>(() => this.initialTab());
  protected readonly saving = signal(false);
  protected readonly error = signal('');
  /** Revoking takes two clicks instead of a window.confirm. */
  protected readonly revokeConfirm = signal(false);
  /** Security card: the action waiting on its confirm step, one in flight, and the last result. */
  protected readonly accessAsk = signal<AccessAction | null>(null);
  protected readonly accessBusy = signal<AccessAction | null>(null);
  protected readonly accessNotice = signal<{ readonly tone: 'ok' | 'bad'; readonly text: string } | null>(null);

  /** A pending business has no one signing in yet, so no Accounts tab until it is activated. */
  protected readonly tabs = computed(() =>
    this.settings()?.tenant.status === 'pending' ? TABS.filter((t) => t.id !== 'accounts') : TABS,
  );
  protected readonly accessActions = ACCESS_ACTIONS;
  protected readonly limitFields = PLAN_LIMIT_FIELDS;
  protected readonly limitText = limitText;
  /**
   * With its own day (limits.ownDailyLimit) the Plan tab owns "Messages per day": here, 0 or an emptied box meant
   * "no daily limit at all" while the hint said "use your plan's limit" (ADM5).
   */
  protected readonly safetyGroups = computed(() => (this.tenant().limits?.ownDailyLimit
    ? SAFETY_GROUPS.filter((g) => g.title !== 'Daily limit') : SAFETY_GROUPS));
  protected readonly ruleServices = POLICY_SERVICES.map((key) => ({ key, label: serviceMeta(key).label }));
  /** Plan tab: shown subscription, replaced by what the server returns after each action. */
  protected readonly sub = linkedSignal<TenantSubscriptionSummary | Subscription | null>(
    () => this.tenant().subscription ?? null,
  );
  protected readonly plans = signal<Plan[]>([]);
  protected readonly currentPlan = computed(() =>
    this.plans().find((p) => p.key === this.sub()?.planKey),
  );
  protected readonly cancelAsk = signal(false);
  protected readonly planNotice = signal('');
  protected readonly formatPrice = formatPrice;
  protected readonly paidPrice = paidPrice;
  protected readonly stateTone = stateTone;
  protected readonly payments = PAYMENTS;
  /** Billing: the price typed for a plan with no list price, starting from the saved one. */
  protected readonly agreedAmount = linkedSignal<number | null>(() => this.sub()?.customPrice ?? null);
  /** Charged, paid and due: from the list, then from each plan action and the Payments tab. */
  protected readonly balance = linkedSignal<Balance | NonNullable<Tenant['balance']> | null>(
    () => this.tenant().balance ?? null,
  );
  protected readonly when = subscriptionWhen;
  /** Which service's rules the Rules tab is showing. */
  protected readonly rulesService = signal(POLICY_SERVICES[0]);
  /** A pending business just switched on: its sign-in, shown once in the left column. */
  protected readonly activation = signal<Activation | null>(null);
  /** Limits tab: what the business has used against each limit (null while loading or if it failed). */
  protected readonly usage = signal<UsageRow[] | null>(null);
  /** WhatsApp numbers the business has linked, beside the box that caps them; null until the usage loads. */
  protected readonly numbersLinked = computed(() => this.usage()?.find((r) => r.key === 'numbers')?.used ?? null);
  protected readonly uploadMb = signal(10);
  /** Plan tab: its history, newest first. */
  protected readonly history = signal<PlanLogEntry[]>([]);
  /** Plan tab: the end date picked (YYYY-MM-DD), starting from the saved one. */
  protected readonly endDate = linkedSignal(() => localDay(this.sub()?.validUntil));
  /** The saved end date as the same local day, to tell whether the box was changed. */
  protected readonly savedEndDay = computed(() => localDay(this.sub()?.validUntil));
  /** Dates: the start date picked, starting from the saved one; the next renewal counts from it. */
  protected readonly startDate = linkedSignal(() => localDay(this.sub()?.startsAt));
  protected readonly savedStartDay = computed(() => localDay(this.sub()?.startsAt));
  protected readonly datesChanged = computed(
    () =>
      (!!this.startDate() && this.startDate() !== this.savedStartDay()) ||
      (!!this.endDate() && this.endDate() !== this.savedEndDay()),
  );
  protected readonly cycles = BILLING_CYCLES;
  /** "₹2,997 every quarter.": what one billing cycle charges, while the business pays. */
  protected readonly cycleCharge = computed(() => {
    const cur = this.sub();
    const plan = this.currentPlan();
    if (!cur || !plan || this.free()) return '';
    const price = plan.price || cur.customPrice || 0;
    if (!price) return '';
    const cycle = BILLING_CYCLES.find((c) => c.key === (cur.billingCycle ?? 'month')) ?? BILLING_CYCLES[0];
    return `${money(cycleAmount(price, plan.interval, cycle.key), plan.currency)} every ${cycle.every}.`;
  });
  /** Quick amounts beside the top-up boxes. */
  protected readonly topupDayChips = [7, 30, 90];
  protected readonly topupMessageChips = [1000, 5000, 10000];
  protected readonly topupDays = signal<number | null>(null);
  protected readonly topupMessages = signal<number | null>(null);
  /** What the top-up costs; charged (unpaid until paid) when it is applied. Empty = no charge. */
  protected readonly topupPrice = signal<number | null>(null);
  /** A business marked free is not charged for its plan. */
  protected readonly free = computed(() => this.sub()?.payment === 'free');
  /** Free, with top-ups that were charged: shown as Hybrid. */
  protected readonly hybrid = computed(() => this.free() && (this.balance()?.topupCharged ?? 0) > 0);
  /** Pending / Active / Ends <date> / Plan ended: the one word the Plan section, left column and list all use. */
  protected readonly status = computed(() => planStatus(this.settings()?.tenant.status ?? '', this.sub()));
  /** On a plan made for this business (Create plan): the sections below it are its own. */
  protected readonly ownPlan = computed(() => {
    const plan = this.currentPlan();
    return !!plan && plan.tenantId === this.settings()?.tenant.id;
  });

  /** "Business · Free": the plan, and how it is paid when that is recorded. */
  protected readonly planLabel = computed(() => {
    const cur = this.sub();
    if (!cur) return '';
    const billing = billingOf(cur.payment, this.balance()?.topupCharged ?? 0);
    return billing ? `${this.planName(cur.planKey)} · ${BILLINGS[billing].label}` : this.planName(cur.planKey);
  });

  constructor() {
    this.loadPlans();
    // The platform rules, for the search. A nicety: the settings still work if it fails.
    this.policyApi.overview().subscribe({ next: (ov) => this.ruleFields.set(ov.fields), error: () => {} });
    // A plan, rule or this business changed (in another tab, by another admin, or saved here): the plan cards, usage
    // against limits and history show it at once. The working copy being edited on the right is left alone.
    inject(AdminFeed).watch(['tenants', 'policy', 'billing'], () => {
      const id = this.settings()?.tenant.id;
      this.loadPlans();
      if (id != null) {
        this.loadUsage(id);
        this.loadHistory(id);
      }
    });
    effect(() => {
      const tenant = this.tenant();
      untracked(() => {
        this.activation.set(null);
        this.usage.set(null);
        this.history.set([]);
        this.load(tenant);
        this.loadUsage(tenant.id);
        this.loadHistory(tenant.id);
      });
    });
  }

  private load(tenant: Tenant) {
    this.revokeConfirm.set(false);
    this.accessAsk.set(null);
    this.accessNotice.set(null);
    this.error.set('');
    this.settings.set({
      tenant,
      controls: { ...DEFAULT_CONTROLS, ...(tenant.controls ?? {}) },
      safety: null,
      safetyBase: null,
      custom: null,
      limits: { ...DEFAULT_LIMITS, ...(tenant.limits ?? {}) },
    });
    this.api.safety(tenant.id).subscribe({
      next: ({ safety, custom }) =>
        this.settings.update((cur) =>
          cur?.tenant.id === tenant.id ? { ...cur, safety, safetyBase: safety, custom } : cur,
        ),
      error: (err: Error) => this.error.set(err.message),
    });
  }

  private safetyPatch(cur: SettingsDraft): Partial<SafetyPolicy> {
    const { safety, safetyBase: base } = cur;
    if (!safety) return {};
    const changed = (Object.keys(safety) as (keyof SafetyPolicy)[]).filter((key) => safety[key] !== base?.[key]);
    return Object.fromEntries(changed.map((key) => [key, safety[key]])) as Partial<SafetyPolicy>;
  }

  protected close() {
    if (!this.saving()) this.closed.emit();
  }

  /** Drop the tenant's own limits and take the permission back. Two clicks, no window.confirm. */
  protected revokeCustomSafety() {
    const cur = this.settings();
    if (!cur) return;
    if (!this.revokeConfirm()) {
      this.revokeConfirm.set(true);
      return;
    }
    this.revokeConfirm.set(false);
    this.saving.set(true);
    this.api.revokeCustomSafety(cur.tenant.id).subscribe({
      next: ({ custom }) => {
        this.saving.set(false);
        this.settings.update((s) =>
          s?.tenant.id === cur.tenant.id
            ? { ...s, custom, limits: { ...s.limits, allowCustomSafety: false } }
            : s,
        );
        this.saved.emit();
      },
      error: (err: Error) => {
        this.saving.set(false);
        this.error.set(err.message);
      },
    });
  }

  /**
   * Sign everyone out, or revoke every API key. Both take effect at once and
   * cannot be undone, so they run only from the confirm step, never the first click.
   */
  protected revokeAccess(action: AccessAction) {
    const cur = this.settings();
    if (!cur || this.accessBusy()) return;
    this.accessAsk.set(null);
    this.accessBusy.set(action);
    this.accessNotice.set(null);
    const request =
      action === 'sessions' ? this.api.revokeSessions(cur.tenant.id) : this.api.revokeKeys(cur.tenant.id);
    // The result shows in the Security card itself: the drawer's top banner is off-screen down here.
    request.subscribe({
      next: ({ count }) => {
        this.accessBusy.set(null);
        const s = count === 1 ? '' : 's';
        this.accessNotice.set({
          tone: 'ok',
          text: action === 'sessions' ? `Ended ${count} session${s}.` : `Revoked ${count} API key${s}.`,
        });
      },
      error: (err: Error) => {
        this.accessBusy.set(null);
        this.accessNotice.set({ tone: 'bad', text: err.message });
      },
    });
  }

  /**
   * A box left changed: save the part it belongs to. General and Anti-ban save together (what changed of them);
   * on Plan, the limits, the price or the dates. Other parts (top-up, payments, rules, logs) keep their own buttons.
   */
  protected changed(event: Event) {
    const el = event.target as HTMLElement;
    if (el.closest('app-tenant-logs, app-tenant-limit-requests, app-tenant-payments, app-policy-editor, app-tenant-accounts')) return;
    const tab = this.tab();
    if (tab === 'general' || tab === 'safety') return this.autoSave();
    if (tab !== 'plan') return;
    if (el.id === 'pl-agreed') {
      if (this.agreedAmount() !== null && this.agreedAmount() !== (this.sub()?.customPrice ?? null)) this.saveAgreed();
      return;
    }
    if (el.id === 'pl-start' || el.id === 'pl-end') {
      if (this.datesChanged()) this.saveDates();
      return;
    }
    if (el.closest('.plan-limits')) this.savePlanLimits();
  }

  /** Another change while one save runs is saved right after it, so nothing typed is lost. */
  private saveAgain = false;

  /** General and Anti-ban as they are now, saved quietly; the drawer stays open. */
  protected autoSave() {
    const cur = this.settings();
    if (!cur) return;
    if (this.saving()) {
      this.saveAgain = true;
      return;
    }
    this.saving.set(true);
    this.error.set('');
    forkJoin(this.saveRequests(cur)).subscribe({
      next: () => {
        this.saving.set(false);
        // What was saved is the new baseline, so the next save sends only what changes after it.
        this.settings.update((s) => (s?.safety ? { ...s, safetyBase: s.safety } : s));
        this.planNotice.set('Saved.');
        this.saved.emit();
        if (this.saveAgain) {
          this.saveAgain = false;
          this.autoSave();
        }
      },
      error: (err: Error) => {
        this.saving.set(false);
        this.saveAgain = false;
        this.error.set(err.message);
      },
    });
  }

  /** General, Limits and Anti-ban in one go. Only what the admin changed: an untouched field saved back would pin
   * today's shown value for good. */
  private saveRequests(cur: SettingsDraft) {
    const safetyPatch = this.safetyPatch(cur);
    return [
      this.api.updateTenant(cur.tenant.id, { controls: cur.controls }),
      this.api.setLimits(cur.tenant.id, cur.limits),
      ...(Object.keys(safetyPatch).length ? [this.api.setSafety(cur.tenant.id, safetyPatch)] : []),
    ];
  }

  /**
   * Switch a pending business on from the left column. The right side's unsaved edits are saved first, so what the
   * admin set up is what the owner signs in to; then the owner's password is set and (if ticked) emailed.
   */
  protected activate(choice: { password: string; sendWelcome: boolean }) {
    const cur = this.settings();
    if (!cur || this.saving()) return;
    this.saving.set(true);
    this.error.set('');
    forkJoin(this.saveRequests(cur))
      .pipe(switchMap(() => this.leadsApi.activate(cur.tenant.id, choice)))
      .subscribe({
        next: ({ tenant, owner, email }) => {
          this.saving.set(false);
          this.activation.set({ email: owner.email, password: choice.password, mail: choice.sendWelcome ? email : null });
          this.load({ ...cur.tenant, ...tenant });
          this.saved.emit();
        },
        error: (err: Error) => {
          this.saving.set(false);
          this.error.set(err.message);
        },
      });
  }

  /**
   * One plan action on the server, then the same follow-up for all of them: the subscription shown is the one the
   * server returned (and the business, when it sends it back), the usage and history are read again, the list
   * behind the drawer is told, and `notice` says what happened.
   */
  private planAction(
    request: Observable<{ subscription?: Subscription; tenant?: Tenant }>,
    notice: string,
    reloadTenant = false,
  ) {
    const cur = this.settings();
    if (!cur) return;
    this.saving.set(true);
    this.error.set('');
    this.planNotice.set('');
    this.onOwnPlan(request).subscribe({
      next: ({ subscription, tenant }) => {
        this.saving.set(false);
        if (reloadTenant && tenant) this.load({ ...cur.tenant, ...tenant });
        if (tenant?.balance) this.balance.set(tenant.balance);
        if (subscription) this.sub.set(subscription);
        this.planNotice.set(notice);
        this.loadUsage(cur.tenant.id);
        this.loadHistory(cur.tenant.id);
        this.saved.emit();
      },
      error: (err: Error) => {
        this.saving.set(false);
        this.error.set(err.message);
      },
    });
  }

  /** Create plan: the business's own plan, from what it has now; the plans list learns it before the sections show. */
  /**
   * Under "Create plan" the business has no plan of its own yet: the first thing saved makes it (from what the
   * business has now, same price, same period), then the save goes to it. The plans list learns it at once.
   */
  private onOwnPlan<T>(request: Observable<T>): Observable<T> {
    const cur = this.settings();
    // No plan at all: its limits are set by hand on the business, and a save must not invent a subscription for it.
    if (!cur || this.ownPlan() || !this.sub()) return request;
    return this.plansApi.createOwnPlan(cur.tenant.id).pipe(
      map((made) => {
        this.plans.update((plans) => [...plans.filter((p) => p.key !== made.plan.key), made.plan]);
        // Saves that answer without a subscription (limits) still leave the tab on the new plan.
        this.sub.set(made.subscription);
        if (made.tenant.balance) this.balance.set(made.tenant.balance);
      }),
      switchMap(() => request),
    );
  }

  /** Renew the plan it is on: a new period, charged at once when the business pays. */
  protected subscribe(planKey: string) {
    const cur = this.settings();
    if (!cur || !planKey) return;
    // Deferred: a business still on a shared plan gets its own first, and that is the plan renewed.
    this.planAction(
      defer(() => this.plansApi.subscribe(cur.tenant.id, this.ownPlan() ? (this.sub()?.planKey ?? planKey) : planKey)),
      'Plan renewed: a new period started.',
      true,
    );
  }

  /**
   * Edit details saved: the header and summary show the new name and number at once, the list behind follows, and
   * the unsaved edits on the right are kept.
   */
  protected detailsSaved(tenant: Tenant) {
    this.settings.update((s) => (s ? { ...s, tenant: { ...s.tenant, ...tenant } } : s));
    this.saved.emit();
  }

  /** Paid or free, saved at once: the plan and its period stay, and nothing already charged changes. */
  protected setPayment(payment: Payment) {
    const cur = this.settings();
    if (!cur || (this.sub()?.payment ?? 'paid') === payment) return;
    this.planAction(
      this.plansApi.setPayment(cur.tenant.id, payment),
      payment === 'free' ? 'Marked free: plans and top-ups are not charged from now on.' : 'Marked paid.',
    );
  }

  protected setAgreed(raw: string) {
    const n = Math.round(Number(raw));
    this.agreedAmount.set(raw.trim() === '' || !Number.isFinite(n) || n < 0 ? null : n);
  }

  /** The price this business pays for a plan with no list price; it is charged when the plan is put on or renewed. */
  protected saveAgreed() {
    const cur = this.settings();
    if (!cur) return;
    this.planAction(
      this.plansApi.setCustomPrice(cur.tenant.id, this.agreedAmount()),
      'Plan price saved. It is charged when the plan is put on or renewed.',
    );
  }

  /** "₹2,497 unpaid". */
  protected remainingText(due: number): string {
    return `${money(due, this.currentPlan()?.currency ?? 'INR')} unpaid`;
  }

  protected cancelPlan(immediate: boolean) {
    const cur = this.settings();
    if (!cur) return;
    this.cancelAsk.set(false);
    this.planAction(
      this.plansApi.cancel(cur.tenant.id, immediate),
      immediate ? 'Plan ended. The business is listed under Plan ended.' : 'The plan ends at the end of this period.',
    );
  }

  /**
   * A limit request approved under General: the business's limits changed on the server, so the working copy is
   * read again (unsaved edits on General give way to what was just granted).
   */
  protected limitsAnswered(tenant: Tenant) {
    const cur = this.settings();
    if (cur) this.load({ ...cur.tenant, ...tenant });
    this.loadUsage(tenant.id);
    this.saved.emit();
  }

  /** Billed monthly, quarterly or annually: the next charge is one such cycle. */
  protected setCycle(cycle: BillingCycle) {
    const cur = this.settings();
    if (!cur || (this.sub()?.billingCycle ?? 'month') === cycle) return;
    const label = BILLING_CYCLES.find((c) => c.key === cycle)?.label.toLowerCase() ?? cycle;
    this.planAction(this.plansApi.setCycle(cur.tenant.id, cycle), `Billed ${label === 'annual' ? 'annually' : label} from now on.`);
  }

  /** The start and end dates changed in the boxes, saved together. */
  protected saveDates() {
    const cur = this.settings();
    if (!cur || !this.datesChanged()) return;
    const id = cur.tenant.id;
    const requests: Observable<{ subscription: Subscription; tenant: Tenant }>[] = [];
    // Midnight / the end of the day where the admin is, so the day picked is the day every screen shows.
    if (this.startDate() && this.startDate() !== this.savedStartDay()) {
      requests.push(this.plansApi.setStart(id, new Date(`${this.startDate()}T00:00:00`).toISOString()));
    }
    if (this.endDate() && this.endDate() !== this.savedEndDay()) {
      requests.push(this.plansApi.setValidity(id, new Date(`${this.endDate()}T23:59:59.999`).toISOString()));
    }
    // One after the other, so the last answer holds both changes.
    this.planAction(concat(...requests).pipe(last()), 'Dates saved.', true);
  }

  /** Save the end date picked, or remove it (null). */
  protected saveValidity(clear = false) {
    const cur = this.settings();
    if (!cur) return;
    const day = clear ? null : this.endDate() || null;
    // The end of that day where the admin is, so the date picked is the date every screen shows.
    const date = day ? new Date(`${day}T23:59:59.999`).toISOString() : null;
    this.planAction(
      this.plansApi.setValidity(cur.tenant.id, date),
      date ? 'End date saved.' : 'End date removed: the plan renews monthly.',
      true,
    );
  }

  /** Add the days and messages typed (either may be empty). */
  protected applyTopUp() {
    const cur = this.settings();
    if (!cur) return;
    const days = this.topupDays() ?? 0;
    const messages = this.topupMessages() ?? 0;
    if (!days && !messages) {
      this.error.set('Enter days, messages or both to top up.');
      return;
    }
    const parts = [days ? `${days} day${days === 1 ? '' : 's'}` : '', messages ? `${messages.toLocaleString()} messages` : '']
      .filter(Boolean)
      .join(' and ');
    // Charged on a free plan too: that is what makes it Hybrid.
    const amount = this.topupPrice() ?? 0;
    this.planAction(
      this.plansApi.topUp(cur.tenant.id, { days, messages, ...(amount ? { amount } : {}) }),
      `Topped up ${parts}${amount ? `; ${money(amount, this.currentPlan()?.currency ?? 'INR')} charged under Payments` : ''}.`,
      true,
    );
    this.topupDays.set(null);
    this.topupMessages.set(null);
    this.topupPrice.set(null);
  }

  /** The limits from the Plan tab: only those keys, so the rest of the business's limits stay as saved. */
  protected savePlanLimits() {
    const cur = this.settings();
    if (!cur) return;
    const { messagesPerMonth, ownDailyLimit } = cur.limits;
    const requests: Observable<unknown>[] = [];
    const limits = this.api.setLimits(cur.tenant.id, {
      ...Object.fromEntries(PLAN_LIMIT_FIELDS.map((f) => [f.key, cur.limits[f.key]])),
      // Absent in the working copy = follow the plan, which the server is told as 'plan'.
      messagesPerMonth: messagesPerMonth === undefined ? 'plan' : messagesPerMonth,
      ownDailyLimit: ownDailyLimit === true,
      sendSpeed: cur.limits.sendSpeed || null,
    });
    // The per-number day is the anti-ban daily limit, sent as a reset (null) when 0: the plan's day, or with
    // ownDailyLimit no limit at all.
    const day = cur.safety?.dailyLimit ?? null;
    if (day !== null && day !== cur.safetyBase?.dailyLimit) {
      requests.push(this.api.setSafety(cur.tenant.id, { dailyLimit: day || null } as unknown as Partial<SafetyPolicy>));
    }
    // The day first, then the limits: a refused day must not leave ownDailyLimit on with no day behind it.
    requests.push(limits);
    this.planAction(
      concat(...requests).pipe(
        last(),
        map(() => {
          // Saved: the day becomes the baseline, so Anti-ban's Save does not send it again.
          this.settings.update((s) => (s?.safety && s.safetyBase ? { ...s, safetyBase: { ...s.safetyBase, dailyLimit: s.safety.dailyLimit } } : s));
          return {};
        }),
      ),
      'Limits saved.',
    );
  }

  /** Messages a month: following the plan (no own quota), or this business's own. */
  protected readonly followMonth = computed(() => this.settings()?.limits.messagesPerMonth === undefined);
  /**
   * Messages a day per number: the plan's day, unless the business has its own (which replaces it; an empty box is
   * no limit). A day saved before ownDailyLimit existed still shows as its own.
   */
  protected readonly followDay = computed(() => !this.settings()?.limits.ownDailyLimit && !this.settings()?.safety?.dailyLimit);

  /** Quick sending speeds, messages a day per number. A speed is apart from Messages per day: how fast, never how many. */
  protected readonly speedPresets: readonly number[] = [250, 1000, 2500, 5000];
  /** The business's own speed; 0 = automatic. */
  protected readonly ownSpeed = computed(() => this.settings()?.limits.sendSpeed || 0);
  /** Custom was clicked: its box is open, also while still blank. */
  private readonly customOpen = signal(false);
  /** Custom is the choice: clicked, or a saved speed that is none of the presets. */
  protected readonly customSpeed = computed(
    () => this.customOpen() || (this.ownSpeed() > 0 && !this.speedPresets.includes(this.ownSpeed())),
  );

  /**
   * The speed and the day as they stand (0 = automatic / no limit); null while both are automatic on the plan's day,
   * where each number is spaced by its warm-up level.
   */
  private readonly speedAsk = computed(() => {
    const s = this.settings();
    if (!s?.safety || (this.followDay() && !this.ownSpeed())) return null;
    const perDay = this.followDay() ? (this.currentPlan()?.dailyCap ?? 0) : s.safety.dailyLimit || 0;
    return { id: s.tenant.id, perDay, speed: this.ownSpeed() };
  });
  /** What that means for the engine, asked of the server as the boxes change; null while there is nothing to show. */
  protected readonly speed = toSignal(
    toObservable(this.speedAsk).pipe(
      debounceTime(250),
      switchMap((ask) => (ask ? this.api.speed(ask.id, ask.perDay, ask.speed).pipe(catchError(() => of(null))) : of(null))),
    ),
    { initialValue: null },
  );
  /** Hours a number needs to send its whole day at the shown speed, when that is under the hours it may send. */
  protected readonly dayHours = computed(() => {
    const sp = this.speed();
    if (!sp?.speed || !sp.perDay || sp.perDay > sp.reachable) return null;
    return Math.max(1, Math.round((sp.perDay / sp.reachable) * sp.hours));
  });

  /** A preset (0 = automatic) is saved at once: a button never gets a box's click-away save. Messages per day stays. */
  protected pickSpeed(perDay: number) {
    this.customOpen.set(false);
    this.setLimit('sendSpeed', perDay || null);
    this.savePlanLimits();
  }

  /** Custom opens a blank box under the choices; the speed already saved stays until one is typed. */
  protected openCustomSpeed() {
    this.customOpen.set(true);
  }

  /** The custom box, saved on click-away or Enter. Blank = automatic. */
  protected setCustomSpeed(raw: string) {
    const n = Math.floor(Number(raw));
    this.customOpen.set(false);
    this.setLimit('sendSpeed', raw.trim() === '' || !(n > 0) ? null : Math.min(250000, n));
    this.savePlanLimits();
  }

  protected setMonthFollow(follow: boolean) {
    this.settings.update((cur) => {
      if (!cur) return cur;
      const rest = { ...cur.limits };
      delete rest.messagesPerMonth;
      // Leaving the plan's quota starts from it, so the box is never empty by surprise (empty = no limit).
      return { ...cur, limits: follow ? rest : { ...rest, messagesPerMonth: this.currentPlan()?.limits.messagesPerMonth ?? null } };
    });
  }

  /** An empty box is no limit; 0 allows none. */
  protected setMonth(raw: string) {
    this.setLimit('messagesPerMonth', raw.trim() === '' ? null : Math.max(0, Math.floor(Number(raw) || 0)));
  }

  /** Leaving the plan's day starts from it, so the box is never empty by surprise (empty = no limit). */
  protected setDayFollow(follow: boolean) {
    this.setLimit('ownDailyLimit', !follow);
    this.setSafetyValue('dailyLimit', (follow ? 0 : this.currentPlan()?.dailyCap || 250) as never);
  }

  /** At least 1 a day: to send nothing, switch off Outbound sending under General. An empty box is no limit. */
  protected setDay(raw: string) {
    this.setLimit('ownDailyLimit', true);
    this.setSafetyValue('dailyLimit', (raw.trim() === '' ? 0 : Math.max(1, Math.floor(Number(raw) || 1))) as never);
  }

  /** A whole number from a box; an empty box is "no limit" (null). */
  protected setCap(key: TenantLimitKey, raw: string) {
    this.setLimit(key, raw.trim() === '' ? null : Math.max(0, Math.floor(Number(raw) || 0)));
  }

  /** A top-up box: empty or 0 adds nothing. */
  protected topupNumber(raw: string): number | null {
    const n = Math.floor(Number(raw));
    return raw.trim() === '' || !Number.isFinite(n) || n <= 0 ? null : n;
  }

  private loadPlans() {
    this.plansApi.plans().subscribe({
      next: ({ plans }) => this.plans.set(plans),
      error: (err: Error) => this.error.set(err.message),
    });
  }

  private loadUsage(tenantId: number) {
    this.plansApi.usage(tenantId).subscribe({
      next: ({ rows, uploadMb }) => {
        if (this.settings()?.tenant.id !== tenantId) return;
        this.usage.set(rows);
        this.uploadMb.set(uploadMb);
      },
      error: () => this.usage.set(null),
    });
  }

  private loadHistory(tenantId: number) {
    this.plansApi.history(tenantId).subscribe({
      next: ({ logs }) => {
        if (this.settings()?.tenant.id === tenantId) this.history.set(logs);
      },
      error: () => this.history.set([]),
    });
  }

  /** How full a usage row is, for its bar: 0-100, and over a limit of 0 any use is full. */
  protected usagePct(row: UsageRow): number {
    if (row.limit === null) return 0;
    if (row.limit === 0) return row.used > 0 ? 100 : 0;
    return Math.min(100, Math.round((row.used / row.limit) * 100));
  }

  protected usageTone(row: UsageRow): string {
    const pct = this.usagePct(row);
    return row.limit === null ? 'free' : pct >= 100 ? 'bad' : pct >= 80 ? 'warn' : 'ok';
  }

  protected actorName(entry: PlanLogEntry): string {
    return entry.actor === 'System' ? 'System' : entry.actor.name || entry.actor.email;
  }

  protected planName(key: string): string {
    return this.plans().find((p) => p.key === key)?.name ?? key;
  }

  protected overrideCount(custom: CustomSafetyState): number {
    return Object.keys(custom.overrides ?? {}).length;
  }

  protected setSafetyValue<K extends keyof SafetyPolicy>(key: K, value: SafetyPolicy[K]) {
    this.settings.update((cur) =>
      cur?.safety ? { ...cur, safety: { ...cur.safety, [key]: value } } : cur,
    );
  }

  protected setLimit<K extends keyof TenantLimits>(key: K, value: TenantLimits[K]) {
    this.settings.update((cur) =>
      cur ? { ...cur, limits: { ...cur.limits, [key]: value } } : cur,
    );
  }

  protected setSafetyNumber(key: keyof SafetyPolicy, raw: string) {
    this.setSafetyValue(key, Number(raw) as never);
  }
}
