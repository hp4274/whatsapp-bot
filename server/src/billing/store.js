/**
 * Plans, subscriptions and usage, scoped to one tenant.
 *
 * Three rules carry this module, and they are commercial rules rather than
 * technical ones:
 *
 *   1. **An upgrade applies immediately, a downgrade at period end.**  The
 *      tenant paid for this period's ceiling, so taking it away mid-month
 *      breaks a campaign they already started; raising it mid-month is what
 *      they just asked and paid for.  So `changePlan` writes the plan key for
 *      an upgrade and `pending_plan_key` for a downgrade.
 *   2. **Grace, not a cutoff.**  A lapsed subscription keeps its entitlements
 *      for `GRACE_DAYS`.  Cutting a business's WhatsApp off the instant a
 *      renewal fails is how you lose the customer instead of collecting the
 *      debt.  Past grace, writes stop - reads never did, because nothing in
 *      the read path calls `check` or `entitled`.
 *   3. **No subscription row means no gate.**  Every tenant that existed
 *      before billing did keeps working untouched, so the guards can be wired
 *      in without a migration.  Metering a tenant is opt-in by subscribing
 *      them.
 *
 * Plan entitlements are the tier *above* channel capabilities, and they
 * compose one way only: **the narrower of the two wins, always.**  A plan that
 * entitles `campaigns` does not switch the capability on for a channel whose
 * operator turned it off, and a channel with the capability cannot outrun a
 * plan that does not sell the feature.  Neither is a fallback for the other;
 * both must say yes.
 *
 * `record()`/`set()` keep counters, and a counter only ever drifts.  So the
 * meter never reads a messages counter: `used()` counts the `messages` table
 * with `tenantSentSince`, the query the plan quota enforces
 * (policy/campaignOps.js), and `recount()` only resyncs the stored counter.
 * The per-channel daily cap (`campaign/safety.js`) is a separate ceiling.  The two ceilings are deliberately
 * different questions: the daily cap is per channel per calendar day and
 * exists to keep a *number* from being banned; the plan limit is per tenant
 * per billing period and exists to sell a tier.  Whichever bites first wins,
 * and neither needs to know about the other.
 */

import { billingLimit } from '../policy/billing.js';
import { tenantSentSince } from '../policy/campaignOps.js';
import { utcNow } from '../protocol.js';
import { PAYMENTS } from './schema.js';
import {
    DEFAULT_PLANS,
    FEATURES,
    METRICS,
    METRIC_LIMITS,
    RECOUNTABLE_METRICS,
    STOCK_METRICS,
    normalizePlan,
    planProblem,
} from './plans.js';

/** How long a lapsed or cancelled subscription keeps working. */
export const GRACE_DAYS = 7;

export const SUBSCRIPTION_STATUSES = Object.freeze(['trialing', 'active', 'cancelled']);

export class BillingError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

/** The `YYYY-MM` bucket a date falls in. */
export const periodOf = (at = new Date()) => new Date(at).toISOString().slice(0, 7);

/** Midnight UTC on the first of `period` (`YYYY-MM`). */
export const periodStart = (period) => `${period}-01T00:00:00.000Z`;

/** Midnight UTC on the first of the month after `period`. */
export function periodEnd(period) {
    const [year, month] = period.split('-').map(Number);
    return new Date(Date.UTC(month === 12 ? year + 1 : year, month === 12 ? 0 : month, 1)).toISOString();
}

const days = (n) => n * 24 * 3600 * 1000;

/** How often a business can be billed, and the months in each. */
export const BILLING_CYCLES = Object.freeze({ month: 1, quarter: 3, year: 12 });

/**
 * What one billing cycle costs, from a price quoted per `interval` ('month' | 'year'): a quarter of a monthly
 * plan is three months, a quarter of a yearly plan is a quarter of the year. Whole units, rounded.
 */
export function cycleAmount(price, interval, cycle) {
    const perMonth = Number(price || 0) / (interval === 'year' ? 12 : 1);
    return Math.round(perMonth * (BILLING_CYCLES[cycle] ?? 1));
}

/** `iso` plus `months` calendar months (the 31st of a short month lands on its last day). */
function addMonths(iso, months) {
    const d = new Date(iso);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + months);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
    return d.toISOString();
}
const iso = (value) => (value ? new Date(value).toISOString() : null);

export class BillingStore {
    /** @param {import('../db.js').Database} database a tenant-scoped handle */
    /**
     * @param {object} [options]
     * @param {() => object} [options.overrides] the tenant's resolved platform policy values;
     *   a `billing.*` value there replaces the plan's limit (policy/billing.js)
     */
    /**
     * @param {() => object} [options.ownLimits] the tenant's own limits (tenancy.js); its `messagesPerMonth`, when
     *   set, replaces the plan's monthly message quota (null = no limit).
     */
    constructor(database, { now = () => new Date(), overrides = null, ownLimits = null } = {}) {
        this.db = database.db;
        this.tenantId = database.tenantId;
        this.now = now;
        this.overrides = overrides;
        this.ownLimits = ownLimits;
    }

    // ---------------------------------------------------------------- plans --
    /**
     * The catalogue: the constants, with any stored row replacing the one that
     * shares its key, plus operator-only plans that have no constant.
     */
    plans() {
        const merged = new Map(Object.entries(DEFAULT_PLANS).map(([key, plan]) => [key, normalizePlan(plan)]));
        for (const row of this.db.prepare('SELECT * FROM plans').all()) merged.set(row.key, toPlan(row));
        return [...merged.values()].sort((a, b) => a.tier - b.tier || a.key.localeCompare(b.key));
    }

    getPlan(key) {
        const clean = String(key ?? '').trim();
        if (!clean) return null;
        const row = this.db.prepare('SELECT * FROM plans WHERE key = ?').get(clean);
        if (row) return toPlan(row);
        return DEFAULT_PLANS[clean] ? normalizePlan(DEFAULT_PLANS[clean]) : null;
    }

    /** Operator override. Upsert, because "edit the starter plan" is a create. */
    savePlan(input) {
        const plan = normalizePlan(input);
        if (!/^[a-z0-9_-]+$/.test(plan.key)) throw new BillingError('plan key must be lowercase letters, digits, - or _');
        if (!plan.name) throw new BillingError('plan name is required');
        const problem = planProblem(input);
        if (problem) throw new BillingError(problem);
        const { description, price, currency, interval, trialDays, services, tenantLimits, active, tenantId } = plan;
        const details = { description, price, currency, interval, trialDays, services, tenantLimits, active, tenantId };
        const now = utcNow();
        this.db.prepare(
            `INSERT INTO plans (key, name, tier, limits, features, details, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (key) DO UPDATE SET
                name = excluded.name, tier = excluded.tier, limits = excluded.limits,
                features = excluded.features, details = excluded.details, updated_at = excluded.updated_at`)
            .run(plan.key, plan.name, plan.tier, JSON.stringify(plan.limits), JSON.stringify(plan.features),
                JSON.stringify(details), now, now);
        return this.getPlan(plan.key);
    }

    /** Drops the override. A catalogue key reverts to its constant, not to nothing. */
    removePlan(key) {
        const clean = String(key ?? '').trim();
        const info = this.db.prepare('DELETE FROM plans WHERE key = ?').run(clean);
        if (!info.changes && !DEFAULT_PLANS[clean]) throw new BillingError('plan not found', 404);
        return this.getPlan(clean);
    }

    // --------------------------------------------------------- subscription --
    /**
     * Put a tenant on a plan. `tenantId` is explicit because an operator calls
     * this for someone else - but only through `db.forTenant(id)`, so a
     * mismatch is a bug rather than a privilege.
     */
    /** No trials since 2026-11-20 (the user's call): a plan runs to its end date (valid_until), nothing before it. */
    subscribe(tenantId = this.tenantId, planKey, { startsAt = null } = {}) {
        if (Number(tenantId) !== Number(this.tenantId)) {
            throw new BillingError('subscription belongs to another tenant', 403);
        }
        const plan = this.getPlan(planKey);
        if (!plan) throw new BillingError('unknown plan', 404);

        const start = iso(startsAt) ?? this.now().toISOString();
        const now = utcNow();
        this.db.prepare(
            `INSERT INTO subscriptions (tenant_id, plan_key, status, starts_at, trial_ends_at,
                                        current_period_end, pending_plan_key, cancel_at_period_end,
                                        cancelled_at, created_at, updated_at)
             VALUES (?, ?, 'active', ?, NULL, ?, NULL, 0, NULL, ?, ?)
             ON CONFLICT (tenant_id) DO UPDATE SET
                plan_key = excluded.plan_key, status = excluded.status, starts_at = excluded.starts_at,
                trial_ends_at = excluded.trial_ends_at, current_period_end = excluded.current_period_end,
                pending_plan_key = NULL, cancel_at_period_end = 0, cancelled_at = NULL,
                updated_at = excluded.updated_at`)
            .run(Number(tenantId), plan.key, start, periodEnd(periodOf(start)), now, now);
        return this.subscription();
    }

    /**
     * The live subscription, with the effective plan and state worked out.
     *
     * Reading is also when a rolled-over period is applied: a scheduled
     * downgrade or a period-end cancellation lands here rather than in a cron
     * job, because a job that does not run leaves a tenant on a plan they
     * stopped paying for and nobody notices for a month.
     */
    subscription() {
        let row = this.row();
        if (!row) return null;
        row = this.rollover(row);

        const plan = this.getPlan(row.plan_key) ?? normalizePlan({ key: row.plan_key, name: row.plan_key });
        const grace = this.graceEndsAt(row);
        const nowIso = this.now().toISOString();
        let state = row.status;
        if (row.status === 'cancelled' || (row.status === 'trialing' && row.trial_ends_at && row.trial_ends_at <= nowIso)) {
            state = grace && nowIso < grace ? 'grace' : 'expired';
        } else if (row.valid_until && row.valid_until <= nowIso) {
            // Past its end date: the same grace as a cancellation, then expired, until topped up or extended.
            state = grace && nowIso < grace ? 'grace' : 'expired';
        }
        const period = periodOf(this.now());
        return {
            tenantId: row.tenant_id,
            planKey: row.plan_key,
            plan,
            status: row.status,
            state,
            startsAt: row.starts_at,
            trialEndsAt: row.trial_ends_at,
            period: periodOf(this.now()),
            currentPeriodEnd: row.current_period_end,
            pendingPlanKey: row.pending_plan_key,
            cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
            cancelledAt: row.cancelled_at,
            graceEndsAt: grace,
            payment: row.payment ?? null,
            validUntil: row.valid_until ?? null,
            // Only this period's top-up counts; last month's extra messages are spent.
            topupMessages: row.topup_period === period ? Number(row.topup_messages) || 0 : 0,
            // Only on a plan with no list price; a priced plan's own price is what is paid.
            customPrice: plan.price ? null : (row.custom_price ?? null),
            // Monthly, quarterly or annually; the plan's own interval until one is chosen.
            billingCycle: row.billing_cycle ?? (plan.interval === 'year' ? 'year' : 'month'),
            /** When the next cycle starts: the start date plus one cycle. */
            renewsAt: addMonths(row.starts_at, BILLING_CYCLES[row.billing_cycle ?? (plan.interval === 'year' ? 'year' : 'month')]),
        };
    }

    /**
     * Upgrade now, downgrade at period end - the whole point of the phase.
     * A lateral move (same tier) applies now: there is nothing to protect.
     */
    changePlan(key) {
        const row = this.rollover(this.require());
        const next = this.getPlan(key);
        if (!next) throw new BillingError('unknown plan', 404);
        const current = this.getPlan(row.plan_key);

        if (next.key === row.plan_key) {
            // Re-selecting the current plan cancels a scheduled downgrade,
            // which is exactly what a customer who changed their mind means.
            this.patch({ pending_plan_key: null });
            return this.subscription();
        }
        if (next.tier >= (current?.tier ?? 0)) {
            this.patch({ plan_key: next.key, pending_plan_key: null, status: 'active' });
        } else {
            this.patch({ pending_plan_key: next.key });
        }
        return this.subscription();
    }

    /** Record how the business pays (PAYMENTS). A plan change keeps it: `subscribe` leaves the column alone. */
    setPayment(payment) {
        if (!PAYMENTS.includes(payment)) throw new BillingError(`payment must be one of ${PAYMENTS.join(', ')}`);
        this.require();
        this.patch({ payment });
        return this.subscription();
    }

    /**
     * The amount this business pays on a plan with no list price (Enterprise, a custom plan), in the plan's currency
     * and interval; null removes it. Refused on a priced plan, whose price is the plan's.
     */
    setCustomPrice(amount) {
        const row = this.require();
        const plan = this.getPlan(row.plan_key);
        if (plan?.price) throw new BillingError(`${plan.name} has a list price; an agreed amount is only for plans without one.`);
        let value = null;
        if (amount !== null && amount !== undefined && amount !== '') {
            value = Number(amount);
            if (!Number.isFinite(value) || value < 0 || value > 1e9) throw new BillingError('amount must be 0 or more');
            value = Math.round(value);
        }
        this.patch({ custom_price: value });
        return this.subscription();
    }

    /** How often this business is billed ('month' | 'quarter' | 'year'). */
    setCycle(cycle) {
        if (!(cycle in BILLING_CYCLES)) throw new BillingError('Choose monthly, quarterly or annual billing.');
        this.require();
        this.patch({ billing_cycle: cycle });
        return this.subscription();
    }

    /** When the plan started (a date, or a time); the next renewal counts from it. */
    setStart(startsAt) {
        this.require();
        const text = String(startsAt ?? '');
        const at = new Date(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T00:00:00.000Z` : text);
        if (!text || Number.isNaN(at.getTime())) throw new BillingError('the start must be a date');
        this.patch({ starts_at: at.toISOString() });
        return this.subscription();
    }

    /** The plan's end date, or null for none (it renews monthly). */
    setValidity(validUntil) {
        this.require();
        let value = null;
        if (validUntil !== null && validUntil !== undefined && validUntil !== '') {
            // A bare date means the end of that day (UTC).
            const text = String(validUntil);
            const at = new Date(/^\d{4}-\d{2}-\d{2}$/.test(text) ? `${text}T23:59:59.999Z` : text);
            if (Number.isNaN(at.getTime())) throw new BillingError('validUntil must be a date');
            value = at.toISOString();
        }
        this.patch({ valid_until: value });
        return this.subscription();
    }

    /**
     * A top-up: `days` more validity (from the end date, or from today when it has none or has passed) and
     * `messages` more this month on top of the plan's quota. Either may be 0, not both.
     */
    topUp({ days: addDays = 0, messages: addMessages = 0 } = {}) {
        const row = this.require();
        const d = Number(addDays);
        const m = Number(addMessages);
        if (!Number.isInteger(d) || d < 0 || d > 3650) throw new BillingError('days must be a whole number from 0 to 3650');
        if (!Number.isInteger(m) || m < 0 || m > 100000000) throw new BillingError('messages must be a whole number from 0');
        if (!d && !m) throw new BillingError('Add days, messages or both.');
        const now = this.now();
        const fields = {};
        if (d) {
            const from = row.valid_until && new Date(row.valid_until) > now ? new Date(row.valid_until) : now;
            fields.valid_until = new Date(from.getTime() + days(d)).toISOString();
        }
        if (m) {
            // The business's own month (its main number's time zone): at 01:00 in India on the 1st the UTC month is
            // still the last one, and a top-up stamped with it was gone at 05:30 (BIL11). Until the UTC month catches
            // up (those few hours) it counts from the new month on.
            const period = this.#localPeriod(now);
            const carried = row.topup_period === period || row.topup_period === periodOf(now);
            fields.topup_messages = (carried ? Number(row.topup_messages) || 0 : 0) + m;
            fields.topup_period = period;
        }
        this.patch(fields);
        return this.subscription();
    }

    /**
     * A renewal of the same plan: an end date set on it moves one billing cycle on, from the old end or from today
     * when that has passed, so the cycle just charged is the time it buys (BIL1). No end date: nothing to move.
     */
    renewEnd() {
        const row = this.require();
        if (!row.valid_until) return this.subscription();
        const now = this.now();
        const from = new Date(row.valid_until) > now ? row.valid_until : now.toISOString();
        const cycle = row.billing_cycle ?? (this.getPlan(row.plan_key)?.interval === 'year' ? 'year' : 'month');
        this.patch({ valid_until: addMonths(from, BILLING_CYCLES[cycle] ?? 1) });
        return this.subscription();
    }

    /** This business's month, YYYY-MM, in its main number's time zone (UTC when it has none). */
    #localPeriod(at) {
        const zone = this.db.prepare(
            'SELECT timezone FROM whatsapp_channels WHERE tenant_id = ? ORDER BY is_default DESC, id LIMIT 1').get(this.tenantId)?.timezone;
        try {
            const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone || 'UTC', year: 'numeric', month: '2-digit' }).formatToParts(at);
            return `${parts.find((p) => p.type === 'year').value}-${parts.find((p) => p.type === 'month').value}`;
        } catch {
            return periodOf(at); // an unknown zone name
        }
    }

    /** Default is at period end: they paid for the rest of the month. */
    cancel({ atPeriodEnd = true } = {}) {
        this.rollover(this.require());
        if (atPeriodEnd) this.patch({ cancel_at_period_end: 1 });
        else this.patch({ status: 'cancelled', cancelled_at: this.now().toISOString(), cancel_at_period_end: 0 });
        return this.subscription();
    }

    /**
     * When the grace window closes, or null while nothing has lapsed.
     * Counted from whichever end actually happened - the cancellation, or the
     * trial running out.
     */
    graceEndsAt(row = this.row()) {
        if (!row) return null;
        // Cancelled by the admin (end now, or at the period's end): ended then, no grace. Grace is for a plan that
        // ran out (its trial or end date), not one that was stopped.
        if (row.status === 'cancelled') return row.cancelled_at ?? row.current_period_end;
        const from = row.status === 'cancelled'
            ? (row.cancelled_at ?? row.current_period_end)
            : (row.status === 'trialing' ? row.trial_ends_at : (row.valid_until ?? null));
        return from ? new Date(new Date(from).getTime() + days(GRACE_DAYS)).toISOString() : null;
    }

    // ---------------------------------------------------------------- usage --
    /** Accumulate a flow metric. Rejects a stock metric, which needs `set`. */
    record(metric, n = 1) {
        const clean = this.metric(metric);
        if (STOCK_METRICS.includes(clean)) {
            throw new BillingError(`${clean} is a stock metric; use set()`);
        }
        return this.write(clean, n, { add: true });
    }

    /**
     * Overwrite a stock metric with the count that exists right now.  Stocks
     * go down as well as up, so the caller that just counted them is the only
     * honest source.
     */
    set(metric, value) {
        return this.write(this.metric(metric), Math.max(0, Number(value) || 0), { add: false });
    }

    usage({ period = periodOf(this.now()) } = {}) {
        const counters = this.counters(period);
        return {
            period,
            planKey: this.subscription()?.planKey ?? null,
            metrics: METRICS.map((metric) => {
                const used = this.used(metric, period, counters);
                const limit = this.limitFor(metric);
                return { metric, used, limit, remaining: limit === null ? null : Math.max(0, limit - used) };
            }),
        };
    }

    /**
     * How much of `metric` the tenant used in `period`.  Nothing records
     * `messages` as it happens, so it is counted from the messages table with
     * the very query the quota enforces (policy/campaignOps.js tenantSentSince):
     * the meter and the limit cannot disagree.  A stock is what exists now, so
     * the current period counts it live; an older period keeps whatever a
     * counter recorded then.
     */
    used(metric, period = periodOf(this.now()), counters = this.counters(period)) {
        if (metric === 'messages') return this.messagesIn(period);
        if (period === periodOf(this.now())) {
            const live = {
                storage_mb: () => this.storageMb(),
                channels: () => this.count('SELECT COUNT(*) AS n FROM whatsapp_channels WHERE tenant_id = ?'),
                contacts: () => this.count('SELECT COUNT(*) AS n FROM contacts WHERE tenant_id = ?'),
                // A disabled user holds no seat (app.js team routes), so is not counted.
                agents: () => this.count('SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND disabled = 0'),
            }[metric];
            if (live) return live();
        }
        return counters[metric] ?? 0;
    }

    /** Real sends in `period`, as the quota counts them (sandbox, failed and queued rows are not sends). */
    messagesIn(period) {
        const since = (iso) => tenantSentSince(this.db, this.tenantId, iso);
        return Math.max(0, since(periodStart(period)) - since(periodEnd(period)));
    }

    count(sql) {
        return this.db.prepare(sql).get(this.tenantId).n;
    }

    /**
     * storage_mb is a stock, but counters are per period and only written on
     * upload/delete, so the current month reads what is stored right now
     * (whole MB, rounded up as storage/routes.js meters it).
     */
    storageMb() {
        const { n } = this.db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM stored_files WHERE tenant_id = ?').get(this.tenantId);
        return Math.ceil(n / (1024 * 1024));
    }

    /** Newest period first, so the UI does not have to reverse it. */
    history({ months = 6 } = {}) {
        const periods = [];
        const at = new Date(this.now());
        for (let i = 0; i < Math.max(1, Math.min(60, Number(months) || 6)); i += 1) {
            periods.push(periodOf(at));
            at.setUTCMonth(at.getUTCMonth() - 1, 1);
        }
        // Messages as the quota counts them, like usage(); a month with none is 0, not missing.
        return periods.map((period) => ({ period, metrics: { ...this.counters(period), messages: this.messagesIn(period) } }));
    }

    // ------------------------------------------------------------ decisions --
    /**
     * The cap on `metric` under the effective plan and any admin override; null = unlimited.
     * Past grace it is 0 for everything: an ended subscription sends nothing (the
     * message quota is what the send path reads, policy/campaignOps.js).
     */
    limitFor(metric) {
        const subscription = this.subscription();
        if (!subscription) return null; // billing not in use for this tenant
        if (!METRIC_LIMITS[String(metric)]) return null;
        if (subscription.state === 'expired') return 0;
        const own = metric === 'messages' ? this.ownLimits?.()?.messagesPerMonth : undefined;
        // The business's own monthly quota, set under Plan > Limits, wins over the plan's and any policy override.
        const base = own !== undefined
            ? (own === null ? null : Number(own))
            : billingLimit(String(metric), subscription.plan.limits, this.overrides?.() ?? {});
        // A top-up raises a capped monthly message quota for this period; an uncapped one needs none.
        return metric === 'messages' && base !== null ? base + subscription.topupMessages : base;
    }

    /**
     * May this tenant do `n` more of `metric`?  The one call a guard makes.
     * `reason` is null when allowed, so a caller can forward it straight into
     * an error message.
     */
    check(metric, n = 1) {
        const clean = this.metric(metric);
        const subscription = this.subscription();
        const used = this.used(clean);
        if (!subscription) return { allowed: true, limit: null, used, remaining: null, reason: null };
        if (subscription.state === 'expired') {
            return { allowed: false, limit: 0, used, remaining: 0, reason: 'subscription_expired' };
        }
        const limit = this.limitFor(clean);
        if (limit === null) return { allowed: true, limit: null, used, remaining: null, reason: null };
        const remaining = Math.max(0, limit - used);
        return {
            allowed: used + Math.max(0, Number(n) || 0) <= limit,
            limit,
            used,
            remaining,
            reason: used + Math.max(0, Number(n) || 0) <= limit ? null : 'limit_reached',
        };
    }

    /**
     * Does the plan sell this feature?  Still true during grace - grace is the
     * point.  Compose with the channel capability by requiring both; the
     * narrower of the two wins.
     */
    entitled(feature) {
        if (!FEATURES.includes(String(feature))) return false;
        const subscription = this.subscription();
        if (!subscription) return true; // no plan on file, no gate
        if (subscription.state === 'expired') return false;
        return Boolean(subscription.plan.features[feature]);
    }

    /**
     * Rebuild the message counter from the `messages` table.  An increment-only
     * counter drifts - a crash between the send and the `record`, a backfill, a
     * direct DELETE - and a drifted counter either sells a tenant short or
     * gives the product away.  Messages are the one metric the database can
     * re-derive, so they are authoritative-by-recount and everything else is
     * trusted as a counter.
     */
    recount({ period = periodOf(this.now()) } = {}) {
        const before = this.counters(period);
        const repaired = {};
        for (const metric of RECOUNTABLE_METRICS) {
            // The whole tenant: `this.data` may be one number's handle, and the plan is per tenant.
            const value = this.messagesIn(period);
            this.write(metric, value, { add: false, period });
            repaired[metric] = { was: before[metric] ?? 0, now: value };
        }
        return { period, repaired };
    }

    // ----------------------------------------------------------- internals --
    row() {
        return this.db.prepare('SELECT * FROM subscriptions WHERE tenant_id = ?').get(this.tenantId) ?? null;
    }

    require() {
        const row = this.row();
        if (!row) throw new BillingError('this tenant has no subscription', 404);
        return row;
    }

    /** Apply anything the end of a period was waiting for, then re-read. */
    rollover(row) {
        if (!row || row.status === 'cancelled') return row;
        if (this.now().toISOString() < row.current_period_end) return row;

        const patch = { current_period_end: periodEnd(periodOf(this.now())) };
        if (row.pending_plan_key) {
            patch.plan_key = row.pending_plan_key;
            patch.pending_plan_key = null;
        }
        if (row.cancel_at_period_end) {
            patch.status = 'cancelled';
            patch.cancelled_at = row.current_period_end;
        }
        this.patch(patch);
        return this.row();
    }

    patch(fields) {
        const keys = Object.keys(fields);
        this.db.prepare(
            `UPDATE subscriptions SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ?
             WHERE tenant_id = ?`).run(...keys.map((k) => fields[k]), utcNow(), this.tenantId);
    }

    metric(metric) {
        const clean = String(metric ?? '').trim();
        if (!METRICS.includes(clean)) throw new BillingError(`unknown metric ${clean || '(empty)'}`);
        return clean;
    }

    write(metric, value, { add, period = periodOf(this.now()) }) {
        this.db.prepare(
            `INSERT INTO usage_counters (tenant_id, period, metric, value, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (tenant_id, period, metric) DO UPDATE SET
                value = ${add ? 'MAX(0, usage_counters.value + excluded.value)' : 'excluded.value'},
                updated_at = excluded.updated_at`)
            .run(this.tenantId, period, metric, Math.trunc(Number(value) || 0), utcNow());
        return this.counters(period)[metric] ?? 0;
    }

    counters(period) {
        const out = {};
        for (const r of this.db.prepare('SELECT metric, value FROM usage_counters WHERE tenant_id = ? AND period = ?')
            .all(this.tenantId, period)) out[r.metric] = r.value;
        return out;
    }
}

/**
 * A row saved before `details` existed has `{}` there; spreading the constant
 * underneath means an old override of `starter` keeps starter's price and
 * services instead of falling to the generic defaults.
 */
function toPlan(row) {
    return normalizePlan({
        ...DEFAULT_PLANS[row.key],
        ...parse(row.details),
        key: row.key,
        name: row.name,
        tier: row.tier,
        limits: parse(row.limits),
        features: parse(row.features),
    });
}

const parse = (value) => {
    try {
        return JSON.parse(value) ?? {};
    } catch {
        return {};
    }
};

export { METRICS, FEATURES };
