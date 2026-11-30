/**
 * Campaign records (Phase 13, extended by Bulk Campaigns v2).
 *
 * A campaign is one message to many people; a workflow is many steps for one
 * person. They are different shapes on purpose and neither is implemented in
 * terms of the other.
 *
 * This store does NOT send. `start()` resolves the audience and hands it to
 * `CampaignManager.enqueueContacts`, which already owns adaptive pacing, the
 * daily cap, opt-out checks and duplicate protection. There is no rate limiter
 * in this file and there must never be one.
 *
 * Collaborators are injected the way `WorkflowEngine` takes its own, so a test
 * can drive a campaign with a fake manager and no transport.
 */

import { fieldsOf, renderMessage, toCsv, withFallbacks } from '../campaign/importer.js';
import { contactZone, contentError, shuffle } from '../campaign/humanize.js';
import { PACING_PRESETS } from '../campaign/safety.js';
import { dayKey, daysBetween, isDateKey, isEarlyContinue, nextDayAt, spreadPlan, todaysBatch } from '../campaign/spread.js';
import { linkClicksByRecipient } from '../links/store.js';
import { ErrorCode, FRIENDLY, normalizeError } from '../messaging/errors.js';
import { InteractiveError, normalizeInteractive, personalizeInteractive, renderFallbackText } from '../messaging/interactive.js';
import { campaignRefusal } from '../policy/campaignOps.js';
import { Status, contactContext, utcNow } from '../protocol.js';

export const CAMPAIGN_STATUSES = Object.freeze([
    'draft', 'scheduled', 'running', 'paused', 'done', 'cancelled',
]);

/** Statuses after which nothing more will be sent. */
const FINAL = Object.freeze(['done', 'cancelled']);

/** The queue depth a campaign still has in flight, by message status. */
const OPEN_STATUSES = Object.freeze(['QUEUED', 'SENDING']);
/** The most rows contacts.find answers in one call (contactStore.js). */
const FIND_PAGE = 5000;

/** Start, resume or retry with no connection: every message would fail at once. */
export const NOT_CONNECTED = 'This WhatsApp number is not connected. Connect it on the WhatsApp page first.';
/** Reached through another number's page: its own number is paused or was removed (app.js campaignChannel). */
const NUMBER_UNAVAILABLE = "This campaign's WhatsApp number is paused or was removed, so it cannot send from there. "
    + 'Send the rest from another number, or stop it.';

/**
 * Why a campaign is held for its number (holdForLink); the number coming back carries it on (relinked). Business
 * owners read these: calm words, never "banned", "blocked" or "restricted" (the super admin's log says what it was).
 */
export const HOLD = Object.freeze({
    unlinked: 'Paused: the WhatsApp number was unlinked. Link it again on the WhatsApp page and sending carries on.',
    // Nothing retries a banned number by itself (the transport stops, the watchdog skips it): it says what to do (TR9).
    banned: 'Paused: sending from this number is on hold for now. When WhatsApp lets it send again, press Connect on the WhatsApp page to carry on.',
    offline: 'Paused: the WhatsApp number is not connected. Sending carries on by itself once it is back online.',
    reconnect: 'Paused: the WhatsApp number is not connected. Open the WhatsApp page and press Connect to carry on.',
    numberPaused: 'Paused: sending from this number is on hold for now. It carries on once the number is available again.',
    newPhone: (phone) => `Paused: a different phone (+${phone}) was linked to this number. Resume to send the rest from it.`,
    gone: 'Paused: its WhatsApp number was deleted. Send the rest from another number, or stop it.',
});

/** How long after the extension marks a row SENDING or SENT its message's echo still counts as its own (sentFromExtension). */
const EXTENSION_ECHO_MS = 10 * 60_000;

/** Funnel buckets, cumulative: a READ row was also delivered and sent. */
const SENT_STATUSES = Object.freeze(['SENT', 'DELIVERED', 'READ', 'SANDBOX']);
const DELIVERED_STATUSES = Object.freeze(['DELIVERED', 'READ']);

export const RETARGET_FILTERS = Object.freeze(['failed', 'unread', 'noreply', 'replied', 'clicked', 'clickedLink']);

/** A/B version keys, in order. */
export const VARIANT_KEYS = Object.freeze(['A', 'B', 'C']);
export const RECURRENCE_EVERY = Object.freeze(['day', 'week', 'month']);

export class CampaignError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

export class CampaignStore {
    /**
     * @param {import('../db.js').Database} database a channel-scoped handle
     * @param {object} deps
     * @param {import('../contactStore.js').ContactStore} deps.contacts
     * @param {object} [deps.templates]  TemplateStore, for `template_id`
     * @param {object} [deps.manager]    the channel's CampaignManager
     * @param {() => Date} [deps.now]
     * @param {() => boolean} [deps.canSend]  false while no transport is connected
     * @param {(id: string) => object|null} [deps.media]  uploaded media by id
     * @param {(campaignKey: string) => ({clicks, byRecipient}|null)} [deps.interactiveStats]
     * @param {() => object} [deps.policy]  the tenant's effective platform policy values
     * @param {() => object} [deps.replies]  InteractiveStore (reply rules), copied onto a repeat run
     */
    constructor(database, {
        contacts, templates = null, manager = null, now = null,
        canSend = null, media = null, interactiveStats = null, policy = null, replies = null,
    } = {}) {
        this.policy = policy;
        this.replies = replies;
        this.db = database.db;
        this.database = database; // the scoped handle, for rows written without a channel (startOnExtension)
        ensureCampaignOptionsColumn(this.db);
        this.tenantId = database.tenantId;
        this.channelId = database.channelId ?? null;
        this.contacts = contacts;
        this.templates = templates;
        this.manager = manager;
        this.canSend = canSend;
        this.mediaLookup = media;
        this.interactiveStats = interactiveStats;
        this.now = now ? () => iso(now()) : utcNow;
        /**
         * Called with the fresh row whenever the store itself moves a campaign on (it finished sending, or a
         * spread day's batch went out): nobody pressed a button, so no route announces it. The runtime pushes
         * it to open pages and the audit log (campaigns/routes.js).
         */
        this.onSettled = null;
    }

    // --------------------------------------------------------------- CRUD --
    create({
        name, status = 'draft', templateId = null, body = '', segmentId = null,
        audience = null, mediaId = null, scheduledAt = null, channelId, options = {},
    } = {}) {
        const clean = String(name ?? '').trim();
        if (!clean) throw new CampaignError('a campaign needs a name');
        const wanted = pickStatus(status, 'draft');
        if (!['draft', 'scheduled'].includes(wanted)) {
            throw new CampaignError('a new campaign is draft or scheduled; start it to run it');
        }
        if (wanted === 'scheduled' && !scheduledAt) throw new CampaignError('a scheduled campaign needs scheduled_at');
        const cleanOptions = normalizeOptions(options);
        if (cleanOptions.spread) cleanOptions.spread.cursor = 0;
        audience = this.#planSpread(cleanOptions, audience).audience;
        this.#checkPolicy({ status: wanted, audience, options: cleanOptions });
        const now = this.now();
        const info = this.db.prepare(
            `INSERT INTO campaigns (tenant_id, channel_id, name, status, template_id, body, segment_id,
                                    audience, media_id, scheduled_at, stats, options, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?)`)
            .run(this.tenantId, channelId === undefined ? this.channelId : nullableInt(channelId),
                clean, wanted, nullableInt(templateId), String(body ?? ''), nullableInt(segmentId),
                JSON.stringify(audience ?? null), mediaId == null ? null : String(mediaId),
                scheduledIso(scheduledAt), JSON.stringify(cleanOptions), now, now);
        return this.get(Number(info.lastInsertRowid));
    }

    /** Content and audience are editable until the campaign has started. */
    /** A new name, in any state: running, paused or finished ones too (only the label changes, nothing that sends). */
    rename(id, name) {
        const campaign = this.require(id);
        const next = String(name ?? '').trim();
        if (!next) throw new CampaignError('a campaign needs a name');
        if (next.length > 120) throw new CampaignError('a campaign name can be up to 120 characters');
        this.db.prepare('UPDATE campaigns SET name = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
            .run(next, this.now(), campaign.id, this.tenantId);
        return this.get(campaign.id);
    }

    update(id, patch = {}) {
        const campaign = this.require(id);
        if (!['draft', 'scheduled'].includes(campaign.status)) {
            throw new CampaignError(`a ${campaign.status} campaign cannot be edited`, 409);
        }
        const next = {
            name: patch.name === undefined ? campaign.name : String(patch.name).trim(),
            templateId: patch.templateId === undefined ? campaign.templateId : nullableInt(patch.templateId),
            body: patch.body === undefined ? campaign.body : String(patch.body),
            segmentId: patch.segmentId === undefined ? campaign.segmentId : nullableInt(patch.segmentId),
            audience: patch.audience === undefined ? campaign.audience : (patch.audience ?? null),
            mediaId: patch.mediaId === undefined ? campaign.mediaId : (patch.mediaId == null ? null : String(patch.mediaId)),
            scheduledAt: patch.scheduledAt === undefined ? campaign.scheduledAt : scheduledIso(patch.scheduledAt),
            status: patch.status === undefined ? campaign.status : pickStatus(patch.status, campaign.status),
            options: patch.options === undefined ? campaign.options : {
                ...normalizeOptions(patch.options),
                ...linkOf(campaign.options),
            },
        };
        if (!next.name) throw new CampaignError('a campaign needs a name');
        // Mid-run the cursor indexes the stored order: the list cannot change under it.
        const cursor = campaign.options?.spread?.cursor ?? 0;
        if (cursor > 0 && patch.audience !== undefined) {
            throw new CampaignError('the list of a spread campaign cannot change once it has started sending', 409);
        }
        if (next.options.spread) next.options.spread.cursor = cursor;
        next.audience = this.#planSpread(next.options, next.audience, { reshuffle: patch.audience !== undefined }).audience;
        // An older version's "waiting its turn" marker and note do not survive an edit.
        if (campaign.options?.waiting) {
            const { waiting: _marker, statusReason: _note, ...rest } = next.options ?? {};
            next.options = rest;
        }
        if (!['draft', 'scheduled'].includes(next.status)) {
            throw new CampaignError('use start/pause/resume/cancel to change a running campaign', 409);
        }
        if (next.status === 'scheduled' && !next.scheduledAt) {
            throw new CampaignError('a scheduled campaign needs scheduled_at');
        }
        // Already scheduled stays allowed: only a new booking counts against the limit.
        const booked = campaign.status === 'scheduled';
        this.#checkPolicy({ ...next, status: booked ? 'draft' : next.status }, { except: campaign.id });
        this.db.prepare(
            `UPDATE campaigns SET name = ?, status = ?, template_id = ?, body = ?, segment_id = ?,
                                  audience = ?, media_id = ?, scheduled_at = ?, options = ?, updated_at = ?
             WHERE id = ? AND tenant_id = ?`)
            .run(next.name, next.status, next.templateId, next.body, next.segmentId,
                JSON.stringify(next.audience ?? null), next.mediaId, next.scheduledAt,
                JSON.stringify(next.options ?? {}), this.now(),
                campaign.id, this.tenantId);
        return this.get(campaign.id);
    }

    get(id) {
        const row = this.db.prepare('SELECT * FROM campaigns WHERE id = ? AND tenant_id = ?')
            .get(Number(id), this.tenantId);
        return row ? toCampaign(row) : null;
    }

    list({ status = null, limit = 200 } = {}) {
        const rows = status
            ? this.db.prepare('SELECT * FROM campaigns WHERE tenant_id = ? AND status = ? ORDER BY id DESC LIMIT ?')
                .all(this.tenantId, status, Number(limit) || 200)
            : this.db.prepare('SELECT * FROM campaigns WHERE tenant_id = ? ORDER BY id DESC LIMIT ?')
                .all(this.tenantId, Number(limit) || 200);
        // The list view never needs 50,000 contacts per row; the detail does.
        return rows.map((row) => ({ ...toCampaign(row), audience: null }));
    }

    /**
     * The campaign's place among this business's campaigns, the oldest being 1 (a shared campaign's copies are part
     * of it, not counted). Deleting one moves the later ones down.
     */
    numberOf(campaign) {
        const id = campaign.options?.parentId ?? campaign.id;
        return this.db.prepare(
            `SELECT COUNT(*) AS n FROM campaigns WHERE tenant_id = ? AND id <= ?
               AND NOT (json_valid(options) AND json_extract(options, '$.parentId') IS NOT NULL)`)
            .get(this.tenantId, Number(id)).n;
    }

    remove(id) {
        const campaign = this.#own(this.require(id));
        if (campaign.status === 'running') throw new CampaignError('cancel the campaign before deleting it', 409);
        // A paused run still owns QUEUED rows (and maybe the manager's paused queue), which would sit in front of
        // every later send on this number: close it properly first.
        if (campaign.status === 'paused') this.cancel(campaign.id);
        this.db.prepare('DELETE FROM campaigns WHERE id = ? AND tenant_id = ?').run(campaign.id, this.tenantId);
        return true;
    }

    require(id) {
        const campaign = this.get(id);
        if (!campaign) throw new CampaignError('campaign not found', 404);
        return campaign;
    }

    // ----------------------------------------------------------- audience --
    /**
     * Who this campaign goes to, resolved now rather than when it was saved -
     * a segment is a stored filter, so the audience is whoever matches today.
     *
     * Anyone not `messageable` (opted out, or not an active contact) is
     * dropped here; the manager checks opt-out again at enqueue time, and two
     * checks on a one-way door is the right number.
     */
    resolveAudience(campaign, options = {}) {
        const list = this.#baseAudience(campaign, options);
        const extras = campaign.options?.extraNumbers;
        // A file's typed numbers are already in its explicit list (which spread pages through).
        if (Array.isArray(campaign.audience) || !extras?.length) return list;
        const seen = new Set(list.map((r) => this.#normalized(r.phone)));
        for (const entry of extras) {
            const phone = this.#normalized(entry.phone);
            if (!phone || seen.has(phone)) continue;
            seen.add(phone);
            const known = this.contacts.getByPhone(phone);
            if (known && !known.messageable) continue;
            list.push({ name: entry.name || known?.name || '', phone: known?.phone ?? phone, extra: {} });
        }
        return list;
    }

    /** A phone in the contact book's form, or '' when it isn't a number. */
    #normalized(phone) {
        try {
            return this.contacts.normalize(String(phone ?? '').trim());
        } catch {
            return '';
        }
    }

    /**
     * Everyone, unless `limit`/`offset` ask for a page (a spread campaign's day, a preview). It never stops at a page
     * size: a 20,000-person campaign goes to 20,000 (SND2).
     */
    #baseAudience(campaign, { limit = Infinity, offset = 0 } = {}) {
        const { segmentId, audience } = campaign;
        const isObject = audience && typeof audience === 'object' && !Array.isArray(audience);
        // contacts.find answers at most FIND_PAGE rows: read on until a short page.
        const pages = (filter) => {
            const out = [];
            for (let at = offset; out.length < limit;) {
                const want = Math.min(FIND_PAGE, limit - out.length);
                const page = this.contacts.find(filter, { limit: want, offset: at });
                out.push(...page);
                if (page.length < want) break;
                at += page.length;
            }
            return out;
        };
        if (isObject && audience.retarget) {
            return this.#retargetAudience(audience.retarget).slice(offset, offset + limit);
        }
        if (isObject && audience.importId) {
            // Imports are resolved into an explicit list when the campaign is
            // saved; a raw importId here means it never was.
            throw new CampaignError('that import was never resolved into a contact list; save the campaign again');
        }
        if (segmentId != null) {
            const segment = this.contacts.getSegment(segmentId);
            if (!segment) throw new CampaignError('segment not found', 404);
            return pages(segment.filter).filter((c) => c.messageable).map(toRecipient);
        }
        if (Array.isArray(audience)) {
            // An explicit list. A number we already know and have been asked
            // to stop messaging is dropped; one we have never seen is kept,
            // because there is nothing yet that says not to send.
            return audience.slice(offset, offset + limit).map((entry) => {
                const phone = String(entry?.phone ?? '').trim();
                if (!phone) return null;
                const known = this.contacts.getByPhone(this.contacts.normalize(phone));
                if (known && !known.messageable) return null;
                return { name: entry.name ?? known?.name ?? '', phone: known?.phone ?? phone, extra: entry.extra ?? {} };
            }).filter(Boolean);
        }
        if (isObject) {
            return pages(audience).filter((c) => c.messageable).map(toRecipient);
        }
        return [];
    }

    /**
     * The text the manager personalises per contact: the campaign's own `body`
     * when it has one (the composer's edits and opt-out line), else the
     * template's stored body.
     */
    messageText(campaign) {
        if (campaign.body?.trim()) return campaign.body;
        // A/B: each version carries its own body; A stands for the campaign.
        if (campaign.options?.variants?.[0]?.body) return campaign.options.variants[0].body;
        if (campaign.templateId != null) {
            const template = this.templates?.get(campaign.templateId);
            if (!template) throw new CampaignError(`template ${campaign.templateId} not found`, 404);
            return template.body;
        }
        if (!campaign.body.trim()) throw new CampaignError('a campaign needs a template or a body');
        return campaign.body;
    }

    // ----------------------------------------------------------- controls --
    /**
     * Resolve the audience and hand it to the manager. Everything about *how*
     * fast it goes out stays over there.
     */
    start(id, { media = null, onePerNumber = true } = {}) {
        const campaign = this.require(id);
        // Its own number sends it: another number's manager would send from the wrong phone.
        if (campaign.channelId != null && this.channelId != null && campaign.channelId !== this.channelId) {
            throw new CampaignError(NUMBER_UNAVAILABLE, 409);
        }
        if (campaign.status === 'running') throw new CampaignError('that campaign is already running', 409);
        if (campaign.status === 'paused') throw new CampaignError('that campaign is paused; resume it', 409);
        if (FINAL.includes(campaign.status)) throw new CampaignError(`that campaign is ${campaign.status}`, 409);
        // No transport, no send - for the scheduler too: a scheduled campaign
        // simply stays `scheduled` and the next sweep tries again.
        if (this.canSend && !this.canSend()) throw new CampaignError(NOT_CONNECTED, 409);
        this.#checkPolicy(campaign, { starting: true, except: campaign.id });
        const options = campaign.options ?? {};
        const spread = options.spread && Array.isArray(campaign.audience) ? options.spread : null;
        let text;
        try {
            text = this.messageText(campaign);
            // Platform template review (templates/policy.js reviewBlock).
            // A template deleted since it was picked does not block a campaign that
            // sends its own body (messageText already refused one that needs it).
            const linked = campaign.templateId != null ? this.templates?.get?.(campaign.templateId) : null;
            const blocked = linked ? this.templates?.sendBlock?.(linked) : null;
            if (blocked) throw new CampaignError(blocked, 409);
        } catch (err) {
            throw this.#notStartable(campaign, err);
        }
        const cursor = spread?.cursor ?? 0;
        const now = new Date();
        const zone = this.#zone(options);
        const early = Boolean(spread) && campaign.status === 'scheduled'
            && isEarlyContinue({ cursor, scheduledAt: campaign.scheduledAt, now, zone });
        let batch = spread ? todaysBatch({
            total: campaign.audience.length,
            cursor,
            // Early: tomorrow's share, so the rest is divided over the days after today.
            today: dayKey(early ? new Date(campaign.scheduledAt) : now, zone),
            to: spread.to,
        }) : 0;
        let carried = 0;
        if (early) {
            // Only what today's budget covers goes now: the manager would pause on the
            // rest, and the next regular start re-divides whatever is left anyway.
            const take = Math.min(batch, this.#budgetLeft());
            if (take <= 0) {
                throw new CampaignError(`Today's sending limit is already used. The next batch goes out tomorrow at ${spread.startTime}.`, 409);
            }
            carried = batch - take;
            batch = take;
        }
        const recipients = spread
            ? this.resolveAudience(campaign, { offset: cursor, limit: batch })
            : this.resolveAudience(campaign);
        if (spread && !recipients.length) {
            // Everyone left in today's slice opted out: move on instead of retrying forever.
            this.#spreadAdvance(campaign, cursor + batch);
            return { campaign: this.get(campaign.id), audience: 0, queued: 0, carried };
        }
        if (!recipients.length) throw this.#notStartable(campaign, new CampaignError('that audience is empty'));
        if (!this.manager) throw new CampaignError('no campaign manager is configured', 500);
        const attachment = media ?? this.#media(campaign);
        // Another campaign sending on this number: this one joins it and they take turns, each at about half the pace
        // (a number has one gap between messages). The plan's campaigns.maxRunning still decides how many may run.
        const busy = this.#makeRoom(campaign);
        let result;
        try {
            result = this.manager.enqueueContacts(recipients, text, {
                reset: { keepOneOff: true }, // after its refusals: a refused start leaves the live queue alone
                join: Boolean(busy),
                campaignId: campaignKey(campaign.id),
                // The "skip duplicate numbers" box: off sends every row, even a repeated number.
                onePerNumber: onePerNumber && options.skipDuplicates !== false,
                media: attachment,
                interactive: this.#withCardMedia(options.interactive),
                fallbacks: options.fallbacks ?? {},
                pacing: options.pacing ?? 'balanced',
                variants: options.variants ?? null,
                variations: options.variations ?? null,
                trackLinks: options.trackLinks === true,
            });
        } catch (err) {
            if (err instanceof InteractiveError) throw new CampaignError(err.message, 400);
            throw err;
        }
        this.manager.start();
        // The template's "Sent N" counts campaign messages too, not only workflow sends.
        if (result.queued && campaign.templateId != null && this.templates?.get?.(campaign.templateId)) {
            this.templates.recordUse?.(campaign.templateId, result.queued);
        }
        const startedAt = campaign.startedAt ?? this.now();
        if (!result.queued) {
            // Everyone was skipped: no send will ever settle this run, so it must not sit in `running`
            // (holding a maxRunning slot and blocking delete) waiting for one.
            if (spread) {
                this.#set(campaign.id, { started_at: startedAt });
                this.#spreadAdvance(campaign, cursor + batch);
                return { campaign: this.get(campaign.id), audience: recipients.length, ...result, carried };
            }
            const snapshot = this.#snapshot(campaign);
            this.#set(campaign.id, { status: 'done', started_at: startedAt, finished_at: this.now(), ...snapshot });
            this.#reason(campaign.id, skippedText(result, recipients.length));
            return { campaign: this.#settled(campaign.id, snapshot), audience: recipients.length, ...result, carried };
        }
        // Written now, not at the first poll: a list reading `{}` shows the whole run as already done.
        this.#set(campaign.id, { status: 'running', started_at: startedAt, finished_at: null, ...this.#snapshot(campaign) });
        if (spread) this.#saveSpread(campaign, cursor + batch);
        this.#reason(campaign.id, null);
        const notes = [...(result.policyNotes ?? [])];
        if (busy) notes.unshift(togetherText(busy));
        if (result.overQuota) {
            notes.push(`Today's limit covers ${result.queued - result.overQuota} of these ${result.queued} messages${busy ? ', after what is already queued' : ''}. `
                + `The other ${result.overQuota} go out tomorrow by themselves.`);
        }
        return { campaign: this.get(campaign.id), audience: recipients.length, ...result, policyNotes: notes, together: busy?.name ?? null, carried };
    }

    /**
     * Before a run joins this number's queue: the other bulk run it would share it with, or null. A run paused on
     * its own pauses the whole queue: it is taken out (its rows stay QUEUED for its resume) so the new one can send.
     */
    #makeRoom(campaign) {
        const manager = this.manager;
        if (manager?.queue?.isPaused && !manager.pausedByQuota) {
            for (const key of this.#runs()) {
                const id = /^camp-(\d+)$/.exec(key)?.[1];
                if (key !== campaignKey(campaign.id) && (!id || this.get(id)?.status === 'paused')) manager.dropRun(key);
            }
            if (!this.#runs().size) manager.queue.resume();
        }
        return this.#busyWith(campaign);
    }

    /**
     * A campaign waiting its turn that can never start (its message, template or audience went bad while it waited)
     * would fail every sweep for ever: it goes back to draft with the reason as its note. Returns `err` to rethrow.
     */
    #notStartable(campaign, err) {
        if (campaign.options?.waiting && err instanceof CampaignError) {
            this.#set(campaign.id, { status: 'draft' });
            this.#reason(campaign.id, `Could not start: ${err.message}`);
        }
        return err;
    }

    /** `reason` (a platform admin's pause) is kept on the campaign so its owner sees why. */
    /**
     * Sent by the Chrome extension from the user's own WhatsApp Web (extension/), not by this number: each person
     * gets a QUEUED row now, written as enqueueContacts writes it (own `message` column, else the body or one of its
     * rewordings, then renderMessage), and the extension reports each row back (`extensionReport`). Stats, the done
     * sweep and every page then read it like any campaign. `options.sender` keeps the number's engine away from it:
     * no recovery (`recover`), no offline hold (`onNumber`), no pause, resume or retry through the number.
     * Rows carry no channel, so the number's own anti-ban daily level is not spent by them.
     */
    startOnExtension(id) {
        const campaign = this.require(id);
        if (['running', 'paused'].includes(campaign.status)) throw new CampaignError('that campaign is already sending', 409);
        if (FINAL.includes(campaign.status)) throw new CampaignError(`that campaign is ${campaign.status}`, 409);
        const options = campaign.options ?? {};
        // Buttons, lists and carousels: `native` carries each person's block for the extension to send as WhatsApp's own
        // (extension/page.js); `text` is the same as a typed menu (renderFallbackText: "Reply 1, 2 or 3"), kept as the
        // row's message for history and for a send without the extension's buttons.
        const menuFor = options.interactive
            ? (contact) => personalizeInteractive(options.interactive, withFallbacks(contactContext(contact), options.fallbacks ?? {}))
            : null;
        if (options.spread) throw new CampaignError('A campaign spread over several days needs a linked number.', 409);
        this.#checkPolicy(campaign, { starting: true, except: campaign.id });
        let text;
        try {
            text = this.messageText(campaign);
        } catch (err) {
            throw this.#notStartable(campaign, err);
        }
        // The plan's bulk rules, as a number's start applies them (manager.enqueueContacts, SND3): the user's own
        // WhatsApp sends it, but it is still the business's bulk send.
        const rules = this.manager?.bulkPolicy?.() ?? null;
        if (options.interactive && rules?.allowInteractive === false) throw new CampaignError('Interactive buttons are not on your plan.', 403);
        const refused = [text, ...(options.variations ?? [])].map(contentError).find(Boolean);
        if (refused) throw new CampaignError(refused, 400);
        const optedOut = new Set(this.database.getAllOptOuts());
        const muted = new Set([...(this.database.bulkMutedPhones?.() ?? [])].map(digits));
        const noOptIn = rules?.notOptedIn?.() ?? null;
        const seen = new Set();
        const people = this.resolveAudience(campaign).filter((contact) => {
            const phone = digits(contact.phone);
            if (!phone || optedOut.has(phone) || muted.has(phone) || noOptIn?.has(phone)) return false;
            if (options.skipDuplicates !== false && seen.has(phone)) return false;
            seen.add(phone);
            return true;
        });
        if (rules?.maxRecipients && people.length > rules.maxRecipients) {
            throw new CampaignError(`A send can reach ${rules.maxRecipients} recipients on your plan; this one has ${people.length}.`, 403);
        }
        if (!people.length) throw this.#notStartable(campaign, new CampaignError('that audience is empty'));
        // Sent in a random order (the extension goes down `recipients`), so a list never goes out in the same pattern.
        for (let i = people.length - 1; i > 0; i -= 1) {
            const j = Math.floor(Math.random() * (i + 1));
            [people[i], people[j]] = [people[j], people[i]];
        }
        // The business-wide limits a number's start checks (manager.enqueueContacts), minus the number's own pace.
        const kill = this.manager?.killSwitch?.();
        if (kill) throw new CampaignError('Bulk sending is switched off right now, so a new send cannot start.', 409);
        const cap = this.manager?.bulkPolicy?.()?.capRemaining?.();
        if (cap?.expired) throw new CampaignError('Your subscription has ended, so nothing can be sent. Contact your provider to renew.', 402);
        if (cap && people.length > cap.left) {
            throw new CampaignError(`This send has ${people.length} recipients, but your business has only ${cap.left} `
                + `messages left of its ${cap.period} cap of ${cap.cap}.`, 403);
        }

        // Before anything is written: a deleted attachment refuses here, not after the campaign already reads "Sending"
        // with nobody to send it (EXT9).
        const media = this.#media(campaign);
        const pool = [text, ...(options.variations ?? [])];
        const fields = fieldsOf(people);
        const business = this.database.forChannel(null);
        const recipients = [];
        const ownTransaction = !this.db.isTransaction;
        if (ownTransaction) this.db.exec('BEGIN');
        try {
            for (const contact of people) {
                const own = String(contact.extra?.message ?? contact.extra?.custom_message ?? '').trim();
                const body = own || pool[Math.floor(Math.random() * pool.length)];
                const written = renderMessage(body, contact, options.fallbacks ?? {}, fields);
                const menu = menuFor?.(contact);
                const row = {
                    messageId: crypto.randomUUID(), phone: digits(contact.phone), name: contact.name ?? '',
                    text: menu ? renderFallbackText(written, menu) : written,
                    ...(menu && { native: { text: written, interactive: menu } }),
                };
                business.insert({
                    messageId: row.messageId, messageType: 'campaign', campaignId: campaignKey(campaign.id),
                    recipient: row.phone, name: row.name, message: row.text, status: Status.QUEUED,
                });
                recipients.push(row);
            }
            this.db.prepare('UPDATE campaigns SET options = ? WHERE id = ? AND tenant_id = ?')
                .run(JSON.stringify({ ...options, sender: 'extension', statusReason: null }), campaign.id, this.tenantId);
            this.#set(campaign.id, { status: 'running', started_at: campaign.startedAt ?? this.now(), finished_at: null, ...this.#snapshot(campaign) });
        } catch (err) {
            if (ownTransaction) this.db.exec('ROLLBACK');
            throw err;
        }
        if (ownTransaction) this.db.exec('COMMIT');
        return {
            campaign: this.get(campaign.id),
            recipients,
            media: media && { id: campaign.mediaId, name: media.filename ?? 'attachment', type: media.mimetype ?? '' },
        };
    }

    /**
     * The extension's results for a campaign it sends: SENDING when it opens that person's chat, then SENT or FAILED.
     * Only rows of this campaign still waiting change; a SENT row stopped meanwhile (Stop drops the rest as
     * CANCELLED) is still recorded, because it did reach the person.
     * Returns the campaign after `stats`, which closes it once nothing waits, so the extension sees a Stop.
     */
    extensionReport(id, results) {
        const campaign = this.require(id);
        if (campaign.options?.sender !== 'extension') throw new CampaignError('that campaign is not sent by the extension', 409);
        const update = this.db.prepare(
            `UPDATE messages SET status = ?, error = ?, updated_at = ?, sent_at = CASE WHEN ? = 'SENT' THEN ? ELSE sent_at END
             WHERE tenant_id = ? AND campaign_id = ? AND message_id = ? AND status IN (?, ?, ?)`);
        const FROM = {
            [Status.SENDING]: [Status.QUEUED, Status.QUEUED, Status.QUEUED],
            [Status.SENT]: [Status.QUEUED, Status.SENDING, Status.CANCELLED],
            [Status.FAILED]: [Status.QUEUED, Status.SENDING, Status.SENDING],
        };
        // While it runs, what a number's engine checks before each send applies here too (SND3): the platform's kill
        // switch, the business's switches and its cap stop the campaign; someone who opted out since is skipped.
        if (campaign.status === 'running') {
            const stop = this.manager?.killSwitch?.() || this.manager?.sendBlock?.('campaign') || this.manager?.capBlock?.(true, 'campaign');
            if (stop) this.cancel(campaign.id, typeof stop === 'string' ? stop : 'Bulk sending is switched off right now.');
            const optedOut = new Set(this.database.getAllOptOuts().map(digits));
            const drop = this.db.prepare(`UPDATE messages SET status = ?, error = ?, updated_at = ?
                                          WHERE tenant_id = ? AND message_id = ? AND status = ?`);
            for (const row of this.db.prepare('SELECT message_id, recipient FROM messages WHERE tenant_id = ? AND campaign_id = ? AND status = ?')
                .all(this.tenantId, campaignKey(campaign.id), Status.QUEUED)) {
                if (optedOut.has(digits(row.recipient))) drop.run(Status.CANCELLED, 'Not sent: they opted out', this.now(), this.tenantId, row.message_id, Status.QUEUED);
            }
        }
        let recorded = 0;
        const skipped = [];
        for (const r of results) {
            const now = this.now();
            const changes = update.run(r.status, r.error ?? null, now, r.status, now, this.tenantId, campaignKey(campaign.id), r.messageId, ...FROM[r.status]).changes;
            recorded += changes;
            // A row the extension is about to send that was cancelled here (an opt-out): it must not go.
            if (r.status === Status.SENDING && !changes) skipped.push(r.messageId);
        }
        return { recorded, skipped, ...this.stats(id) };
    }

    /**
     * True while the extension is sending this person a campaign message, or just did (their row went SENDING or SENT
     * in the last 10 minutes). The extension sends from WhatsApp Web on this same number, so the number sees that
     * message as typed elsewhere, which would otherwise read as a person answering and pause the bot for them.
     */
    sentFromExtension(phone, now = this.now(), body = '') {
        const since = iso(Date.parse(now) - EXTENSION_ECHO_MS);
        const rows = this.db.prepare(
            `SELECT m.message FROM messages m JOIN campaigns c ON c.tenant_id = m.tenant_id AND m.campaign_id = 'camp-' || c.id
             WHERE m.tenant_id = ? AND m.recipient = ? AND m.status IN (?, ?) AND m.updated_at >= ?
               AND json_valid(c.options) AND json_extract(c.options, '$.sender') = 'extension'`,
        ).all(this.tenantId, digits(phone), Status.SENDING, Status.SENT, since);
        // The echo is the campaign's own text (a buttons row keeps it in front of its typed menu); anything else the
        // owner typed is a person answering (IN10). An echo with no text (an attachment alone) is the campaign's.
        const said = String(body ?? '').trim().slice(0, 60);
        return rows.some((row) => !said || String(row.message ?? '').trim().startsWith(said));
    }

    /** The number's engine never acts on a campaign the extension sends (see startOnExtension). */
    #notOnExtension(campaign, verb) {
        if (campaign.options?.sender === 'extension') {
            throw new CampaignError(`This campaign sends from WhatsApp Web. ${verb} it from the Wuzie bar on the WhatsApp tab.`, 409);
        }
        return campaign;
    }

    pause(id, reason = null) {
        const campaign = this.#own(this.#notOnExtension(this.require(id), 'Pause'));
        if (campaign.status !== 'running') throw new CampaignError(`a ${campaign.status} campaign cannot be paused`, 409);
        // Only the run the manager holds: pausing the number would halt whichever campaign it is sending now.
        // A run it does not hold (a restart) is restored paused by `recover`.
        if (this.#isLive(campaign)) {
            // Sending together with another campaign: only this one stops; its rows stay QUEUED for its resume.
            if (this.#busyWith(campaign)) this.manager.dropRun(campaignKey(campaign.id));
            else this.manager.pause();
        }
        this.#set(campaign.id, { status: 'paused' });
        return this.#reason(campaign.id, reason);
    }

    resume(id) {
        const campaign = this.#own(this.#notOnExtension(this.require(id), 'Resume'), { sends: true });
        if (campaign.status !== 'paused') throw new CampaignError(`a ${campaign.status} campaign cannot be resumed`, 409);
        // No connection: every message would fail at once. A number that comes back carries a held run on by itself.
        if (this.canSend && !this.canSend()) throw new CampaignError(NOT_CONNECTED, 409);
        // Another paused campaign holding the number's queue paused lets go first, as for a start or a retry: this
        // resume frees this campaign only, and is not stuck behind the other's pause (SND6).
        this.#makeRoom(campaign);
        const live = this.#isLive(campaign);
        if (live) {
            // The manager refuses when today's budget is spent; that is its call.
            if (this.manager.resume() === false) {
                throw new CampaignError(this.manager.resumeRefusal
                    ?? `daily limit of ${this.manager.quota.limit} reached - resume after midnight`, 409);
            }
        }
        this.#set(campaign.id, { status: 'running' });
        const resumed = this.#reason(campaign.id, null);
        // Now rather than at the next sweep (joining any campaign sending meanwhile); waits for a connected number.
        if (!live) this.recover(campaign.id);
        return resumed;
    }

    /** `reason` (an admin or platform stop) is kept on the campaign so its owner sees why. */
    cancel(id, reason = null) {
        const campaign = this.#own(this.require(id));
        if (FINAL.includes(campaign.status)) return campaign;
        // Stopping the manager drops whatever run it holds: only do that when it holds this one.
        let dropped;
        if (this.#isLive(campaign) && this.#busyWith(campaign)) {
            // Sending together with another campaign: only this one's rows go; the other keeps the number.
            this.manager.dropRun(campaignKey(campaign.id));
            dropped = this.#dropRows(campaign, reason ?? 'Stopped by operator', ['QUEUED']);
        } else if (this.#isLive(campaign)) {
            dropped = this.manager.stop(reason ?? undefined) ?? 0;
            reopenWhenIdle(this.manager);
            // Rows the engine was not holding (a held number, a run it never reloaded) close in the table too. Not
            // SENDING: that one may be going out right now.
            dropped += this.#dropRows(campaign, reason ?? 'Stopped by operator', ['QUEUED']);
        } else {
            dropped = this.#dropRows(campaign, reason ?? 'Stopped by operator');
        }
        this.#set(campaign.id, { status: 'cancelled', finished_at: this.now(), ...this.#snapshot(campaign), dropped });
        return this.#reason(campaign.id, reason);
    }

    /** A run the manager does not hold: its waiting rows are closed in the table, where they live. */
    #dropRows(campaign, reason, statuses = ['QUEUED', 'SENDING']) {
        return this.db.prepare(
            `UPDATE messages SET status = 'CANCELLED', error = ?, updated_at = ?
             WHERE tenant_id = ? AND campaign_id = ? AND status IN (${statuses.map(() => '?').join(', ')})`)
            .run(reason, this.now(), this.tenantId, campaignKey(campaign.id), ...statuses).changes;
    }

    /**
     * The manager paused (auto-pause, business cap) or stopped (kill switch)
     * the run for `key`: mirror that on the record, with the reason.
     */
    policyHalt(key, status, reason) {
        const id = Number(String(key ?? '').replace(/^camp-/, ''));
        const campaign = Number.isInteger(id) ? this.get(id) : null;
        if (!campaign || !['running', 'paused'].includes(campaign.status)) return null;
        this.#set(id, status === 'cancelled' ? { status, finished_at: this.now() } : { status });
        return this.#reason(id, reason);
    }

    /**
     * The manager is holding the run for `key` until a daily or monthly limit allows, and lifts that itself: the
     * record stays `running` and only says why (`reason` null once it carries on). Null when nothing changed.
     */
    hold(key, reason) {
        const id = Number(/^camp-(\d+)$/.exec(String(key ?? ''))?.[1]);
        const campaign = id ? this.get(id) : null;
        if (campaign?.status !== 'running' || (campaign.options?.statusReason ?? null) === reason) return null;
        return this.#reason(id, reason);
    }

    /**
     * Its number cannot send (unlinked, offline, banned, paused): the record reads paused and says why, marked
     * `linkHold` so the number coming back carries it on (`relinked`), across a restart too. Null when not running.
     */
    holdForLink(id, reason) {
        if (this.get(id)?.status !== 'running') return null;
        this.#set(id, { status: 'paused' });
        return this.#reason(id, reason, { linkHold: true });
    }

    /** The number is back: a run paused only for it reads running again and carries on. Null when nothing changed. */
    relinked(id) {
        const campaign = this.get(id);
        if (campaign?.status !== 'paused' || !campaign.options?.linkHold) return null;
        this.#set(id, { status: 'running' });
        const back = this.#reason(id, null);
        // Held across a restart, the engine holds nothing for it yet (a live run carries on with the manager's resume).
        if (!this.#isLive(back)) this.recover(back.id);
        return back;
    }

    /** Still held, with a new reason (a different phone was linked): it waits for its owner's Resume instead. */
    keepHeld(id, reason) {
        const campaign = this.get(id);
        if (campaign?.status !== 'paused' || !campaign.options?.linkHold) return null;
        return this.#reason(id, reason);
    }

    /** This number's campaigns in `status`; one saved without a number runs on the main number, as the sweep does. */
    onNumber(status, isDefault) {
        return this.db.prepare(
            `SELECT id FROM campaigns WHERE tenant_id = ? AND status = ? AND (channel_id = ? OR (channel_id IS NULL AND ?))
               AND NOT (json_valid(options) AND json_extract(options, '$.sender') IS 'extension')`) // not this number's to hold
            .all(this.tenantId, status, this.channelId, isDefault ? 1 : 0).map((row) => row.id);
    }

    /** A scheduled campaign the sweep could not start says why, instead of sitting there past its time. */
    note(id, reason) {
        return this.get(id)?.status === 'scheduled' ? this.#reason(id, reason) : null;
    }

    /** A new note also ends an older version's `options.waiting` marker, and a link hold unless it is one. */
    #reason(id, reason, { linkHold = false } = {}) {
        const campaign = this.get(id);
        const same = (campaign.options?.statusReason ?? null) === reason && Boolean(campaign.options?.linkHold) === linkHold;
        if (same && !campaign.options?.waiting) return campaign;
        const { waiting: _was, linkHold: _held, ...rest } = campaign.options ?? {};
        const options = { ...rest, statusReason: reason, ...(linkHold ? { linkHold: true } : {}) };
        this.db.prepare('UPDATE campaigns SET options = ? WHERE id = ? AND tenant_id = ?')
            .run(JSON.stringify(options), campaign.id, this.tenantId);
        return this.get(id);
    }

    /** campaigns.* plan rules (policy/campaignOps.js campaignRefusal). */
    #checkPolicy(campaign, { starting = false, except = null } = {}) {
        if (!this.policy) return;
        // A campaign shared over several numbers is one campaign: its copies (options.parentId) do not count, and a
        // copy is checked as part of its campaign, so the campaign it belongs to does not count against it either.
        const counts = (status) => this.db.prepare(
            `SELECT COUNT(*) AS n FROM campaigns WHERE tenant_id = ? AND status = ? AND id IS NOT ?
               AND NOT (json_valid(options) AND json_extract(options, '$.parentId') IS NOT NULL)`)
            .get(this.tenantId, status, campaign.options?.parentId ?? except).n;
        const refusal = campaignRefusal(this.policy(), campaign, counts, { starting });
        if (refusal) throw new CampaignError(refusal.message, refusal.status);
    }

    /**
     * Delivery counts straight out of `messages`, grouped by status. Nothing
     * is double-counted anywhere: the message rows are the only tally.
     *
     * A running campaign with nothing left QUEUED or SENDING is finished, so
     * this is also where `done` gets written - no timer, no callback.
     */
    stats(id) {
        const campaign = this.require(id);
        const snapshot = this.#snapshot(campaign);
        const { total, pending } = snapshot;

        if (campaign.status === 'running' && total > 0 && pending === 0) {
            const spread = campaign.options?.spread;
            if (spread && spread.cursor < spread.total) {
                // Today's batch is out; the rest waits for tomorrow's start.
                this.#set(campaign.id, { status: 'scheduled', ...snapshot });
                this.#bookNextDay(campaign);
                return { campaign: this.#settled(campaign.id, snapshot), stats: snapshot };
            }
            this.#set(campaign.id, { status: 'done', finished_at: this.now(), ...snapshot });
            return { campaign: this.#settled(campaign.id, snapshot), stats: snapshot };
        }
        // The detail page polls this: write only when a number moved.
        if (JSON.stringify(campaign.stats) === JSON.stringify(snapshot)) return { campaign, stats: snapshot };
        this.#set(campaign.id, snapshot);
        return { campaign: this.get(campaign.id), stats: snapshot };
    }

    /**
     * The campaign's counts by message status. A FAILED row that a retry followed up for the same person is not
     * counted: the newer row is the truth about them (as in `analytics`). Every other row counts, so a number that
     * was deliberately sent twice ("skip duplicates" off) and every open row stay in the tally.
     */
    #snapshot(campaign) {
        const byStatus = Object.fromEntries(this.db.prepare(
            `SELECT status, COUNT(*) AS n FROM messages m
             WHERE m.tenant_id = ? AND m.campaign_id = ?
               AND NOT (m.status = 'FAILED' AND EXISTS (
                   SELECT 1 FROM messages x WHERE x.tenant_id = m.tenant_id AND x.campaign_id = m.campaign_id
                     AND x.recipient = m.recipient AND x.rowid > m.rowid))
             GROUP BY status`).all(this.tenantId, campaignKey(campaign.id)).map((r) => [r.status, r.n]));
        const total = Object.values(byStatus).reduce((n, v) => n + v, 0);
        const pending = OPEN_STATUSES.reduce((n, s) => n + (byStatus[s] ?? 0), 0);
        const failed = byStatus.FAILED ?? 0;
        const notSent = (byStatus.CANCELLED ?? 0) + (byStatus.NOT_ON_WHATSAPP ?? 0);
        return { total, pending, failed, sent: total - pending - failed - notSent, byStatus };
    }

    // ------------------------------------------------------------- v2 ops --
    /**
     * Change the speed preset. Stored on the campaign (a retry reuses it) and,
     * when this campaign is the run the manager is holding, applied live.
     */
    setSpeed(id, preset) {
        const campaign = this.require(id);
        if (!PACING_PRESETS.includes(preset)) {
            throw new CampaignError(`pacing must be one of ${PACING_PRESETS.join(', ')}`);
        }
        const options = { ...(campaign.options ?? {}), pacing: preset };
        this.db.prepare('UPDATE campaigns SET options = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
            .run(JSON.stringify(options), this.now(), campaign.id, this.tenantId);
        const live = this.#isLive(campaign);
        if (live) this.manager?.setPace?.(preset);
        const batch = live ? undefined : (campaign.audienceSize ?? 0);
        const safety = this.manager?.safetyStatus ? this.manager.safetyStatus(batch, preset) : null;
        return { campaign: this.get(campaign.id), safety };
    }

    /**
     * Send again to everyone whose latest message in this campaign FAILED -
     * the stored, already personalised text, the same media (no re-upload) and
     * the campaign's buttons re-personalised for that person. Nobody who got
     * the message gets it twice.
     */
    retryFailed(id) {
        this.#own(this.#notOnExtension(this.require(id), 'Send again'), { queues: true });
        const { campaign, stats } = this.stats(id);
        if (['draft', 'scheduled', 'running'].includes(campaign.status)) {
            throw new CampaignError(`a ${campaign.status} campaign has nothing to retry yet`, 409);
        }
        if (campaign.status === 'paused' && stats.pending > 0) {
            throw new CampaignError('that campaign still has messages waiting; resume or cancel it first', 409);
        }
        if (this.canSend && !this.canSend()) throw new CampaignError(NOT_CONNECTED, 409);
        if (!this.manager) throw new CampaignError('no campaign manager is configured', 500);
        // Another campaign sending: the retry joins it and they take turns, like a start. Else it resets the queue.
        const busy = this.#makeRoom(campaign);
        const optOuts = this.#optOuts();
        const failed = this.latestRows(campaign.id)
            .filter((row) => row.status === 'FAILED' && !optOuts.has(digits(row.recipient)));
        if (!failed.length) throw new CampaignError('nothing failed in that campaign', 409);

        const media = this.#media(campaign);
        const options = campaign.options ?? {};
        const key = campaignKey(campaign.id);
        if (!busy) {
            this.manager.resetStats();
            this.manager.queue.reset({ keepOneOff: true });
            this.manager.pausedByQuota = false;
        }
        this.manager.campaignId = key;
        this.manager.detached?.delete(key);
        let queued = 0;
        for (const row of failed) {
            const contact = this.#contactFor(campaign, row.recipient, row.name);
            const interactive = options.interactive
                ? personalizeInteractive(this.#withCardMedia(options.interactive),
                    withFallbacks(contactContext(contact), options.fallbacks ?? {}))
                : null;
            const messageId = this.manager.enqueueJob({
                recipient: row.recipient,
                text: row.message,
                name: row.name ?? '',
                campaignId: key,
                media,
                messageType: 'campaign',
                interactive,
                variant: row.variant ?? null,
                timezone: contactZone(contact.extra),
                partsSent: row.parts_sent ?? 0, // a carousel that stopped partway sends only the rest
            });
            if (messageId !== null) queued += 1;
        }
        this.manager.setPace?.(options.pacing ?? 'balanced', queued);
        this.manager.start();
        // The fresh snapshot counts the retried rows as waiting, not the failures they replace.
        this.db.prepare(`UPDATE campaigns SET status = 'running', finished_at = NULL, stats = ?, updated_at = ?
                         WHERE id = ? AND tenant_id = ?`)
            .run(JSON.stringify(this.#snapshot(campaign)), this.now(), campaign.id, this.tenantId);
        return { campaign: this.#reason(campaign.id, null), queued };
    }

    /**
     * The latest message row per recipient for this campaign - a retry adds a
     * new row, and the newest one is the truth about that person.
     */
    latestRows(id) {
        return this.db.prepare(
            `SELECT m.* FROM messages m
             WHERE m.tenant_id = ? AND m.campaign_id = ?
               AND m.rowid = (SELECT MAX(rowid) FROM messages x
                              WHERE x.tenant_id = m.tenant_id AND x.campaign_id = m.campaign_id
                                AND x.recipient = m.recipient)
             ORDER BY m.rowid`).all(this.tenantId, campaignKey(id));
    }

    /** Funnel, failure reasons, button clicks and one row per recipient. */
    analytics(id) {
        const { campaign } = this.stats(id);
        const rows = this.latestRows(campaign.id);
        const replied = this.#repliedSet(campaign.startedAt);
        const clickData = this.#clickData(campaignKey(campaign.id));
        const linkClicks = linkClicksByRecipient(this.db, this.tenantId, campaignKey(campaign.id));
        const count = (statuses) => rows.filter((r) => statuses.includes(r.status)).length;

        const failures = new Map();
        const recipients = rows.map((row) => {
            let errorCode = null;
            if (row.status === 'FAILED') {
                const text = String(row.error ?? '').trim();
                errorCode = normalizeError(new Error(text)).code;
                const label = FRIENDLY[errorCode] ?? (text || 'Unknown error');
                const bucket = errorCode === ErrorCode.UNKNOWN ? `${errorCode}:${label}` : errorCode;
                const entry = failures.get(bucket) ?? { code: errorCode, label, count: 0 };
                entry.count += 1;
                failures.set(bucket, entry);
            }
            const picks = clickData?.byRecipient.get(digits(row.recipient)) ?? [];
            return {
                phone: row.recipient,
                name: row.name ?? '',
                status: row.status,
                updatedAt: row.updated_at,
                error: row.error ?? null,
                errorCode,
                clicked: picks.length ? picks.map((p) => p.title || p.id).join(', ') : null,
                replied: replied.has(digits(row.recipient)),
                clickedLink: linkClicks.has(digits(row.recipient)),
                variant: row.variant ?? null,
            };
        });

        // One line per A/B version, the same cumulative buckets as the funnel.
        const versions = campaign.options?.variants;
        const variants = Array.isArray(versions) && versions.length ? versions.map(({ key }) => {
            const mine = rows.filter((r) => r.variant === key);
            const people = recipients.filter((r) => r.variant === key);
            const of = (statuses) => mine.filter((r) => statuses.includes(r.status)).length;
            return {
                key,
                sent: of(SENT_STATUSES),
                delivered: of(DELIVERED_STATUSES),
                read: of(['READ']),
                replied: people.filter((r) => r.replied).length,
                failed: of(['FAILED']),
                clickedLink: people.filter((r) => r.clickedLink).length,
            };
        }) : null;

        const hasButtons = Boolean(campaign.options?.interactive);
        return {
            campaign,
            funnel: {
                audience: campaign.audienceSize ?? rows.length,
                queued: rows.length,
                sent: count(SENT_STATUSES),
                delivered: count(DELIVERED_STATUSES),
                read: count(['READ']),
                replied: recipients.filter((r) => r.replied).length,
                failed: count(['FAILED']),
                // Checked before sending and skipped: not a failure, and never retried.
                notOnWhatsapp: count(['NOT_ON_WHATSAPP']),
                clickedLink: recipients.filter((r) => r.clickedLink).length,
            },
            failures: [...failures.values()].sort((a, b) => b.count - a.count),
            clicks: clickData && (hasButtons || clickData.clicks.length) ? clickData.clicks : null,
            variants,
            recipients,
        };
    }

    /** Per-recipient report as CSV text. */
    exportCsv(id) {
        const { recipients } = this.analytics(id);
        return toCsv([
            ['timestamp', 'phone', 'name', 'status', 'error', 'button_clicked', 'link_clicked', 'variant'],
            ...recipients.map((r) => [r.updatedAt, r.phone, r.name, r.status, r.error ?? '', r.clicked ?? '',
                r.clickedLink ? 'yes' : '', r.variant ?? '']),
        ]);
    }

    /**
     * Scheduled campaigns whose time has come. Nothing here sets a timer: a
     * scheduler job calls this and then `start`, exactly as workflow runs do.
     */
    due(now = this.now()) {
        return this.db.prepare(
            `SELECT * FROM campaigns WHERE tenant_id = ? AND status = 'scheduled' AND scheduled_at <= ?
             ORDER BY scheduled_at`).all(this.tenantId, iso(now)).map(toCampaign);
    }

    // --------------------------------------------------------- recurrence --
    /**
     * Repeating campaigns: once a run with `options.recurrence` is done, book
     * the next one as a fresh scheduled campaign - same message, media, options
     * and audience definition (a segment, filter or retarget re-resolves when
     * it starts, so it is today's list). The parent's `nextId`, or its
     * `recurrenceNote` when the chain stops, makes this happen once.
     * Called from the app sweep; returns the campaigns it booked.
     */
    spawnRecurrences(now = new Date()) {
        const rows = this.db.prepare(`SELECT id, status FROM campaigns WHERE tenant_id = ? AND ${RECURRING_OPEN}`)
            .all(this.tenantId);
        const booked = [];
        for (const row of rows) {
            // `done` is written lazily by stats(): a run that just emptied its queue is noticed here.
            const campaign = row.status === 'running' ? this.stats(row.id).campaign : this.get(row.id);
            if (campaign.status !== 'done') continue;
            const { recurrence } = campaign.options;
            // Stepped from the series' first run: from the last one, a monthly send on the 31st became the 28th after
            // February and stayed there (SND10). "Until" is a date where the campaign is, not in UTC.
            const seriesStart = campaign.options.seriesStart || campaign.scheduledAt || campaign.startedAt;
            const at = nextRun(seriesStart, recurrence.every, now);
            if (!at || (recurrence.until && dayKey(at, this.#zone(campaign.options)) > recurrence.until)) {
                this.#mergeOptions(campaign.id, { recurrenceNote: 'The repeat schedule has ended.' });
                continue;
            }
            // A run's own state stays with that run: who sent it (WhatsApp Web), its hold and its shares are not the
            // next run's, or a repeat sent from WhatsApp Web could never be started, paused or recovered (SND7).
            const {
                statusReason, nextId, recurrenceNote, previousId, spread, sender, linkHold, shares, parentId, ...options
            } = campaign.options;
            try {
                const next = this.create({
                    name: campaign.name, status: 'scheduled', templateId: campaign.templateId, body: campaign.body,
                    segmentId: campaign.segmentId, audience: campaign.audience, mediaId: campaign.mediaId,
                    scheduledAt: at, channelId: campaign.channelId, options: { ...options, previousId: campaign.id, seriesStart },
                });
                const replies = this.replies?.();
                const rules = replies?.rules(campaignKey(campaign.id)) ?? [];
                if (rules.length) replies.setRules(campaignKey(next.id), rules);
                this.#mergeOptions(campaign.id, { nextId: next.id });
                booked.push(next);
            } catch (err) {
                // A plan limit (say, too many scheduled): say so on the parent and stop, not retry every tick.
                if (!(err instanceof CampaignError)) throw err;
                this.#mergeOptions(campaign.id, { recurrenceNote: `The next run could not be booked: ${err.message}` });
            }
        }
        return booked;
    }

    /** Link a campaign to its copies on other numbers ({shares}) or a copy to its campaign ({parentId}). */
    link(id, patch) {
        this.#mergeOptions(id, patch);
        return this.get(id);
    }

    #mergeOptions(id, patch) {
        const campaign = this.get(id);
        this.db.prepare('UPDATE campaigns SET options = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
            .run(JSON.stringify({ ...(campaign.options ?? {}), ...patch }), this.now(), campaign.id, this.tenantId);
    }

    /**
     * Failover (policy/channelOps.js): campaign `id`'s number was paused, so this number takes over everyone it has
     * not sent to yet, in a hidden copy linked as a split links one. A running campaign hands over its waiting rows
     * as they are (text, variant, place in line), so nobody it reached is sent again; a scheduled one hands over its
     * list. The campaign keeps the record of what it sent and closes on its own number, saying why (`note(people)`).
     * Returns `{ root, copy, people }`, or null when nobody is left to send to.
     */
    takeOver(id, note) {
        const campaign = this.require(id);
        const key = campaignKey(campaign.id);
        // Paused too (its owner moves it off a number that cannot send): only who it has not reached yet goes.
        const running = ['running', 'paused'].includes(campaign.status);
        const rows = (where) => this.db.prepare(`SELECT recipient, name FROM messages WHERE tenant_id = ? AND campaign_id = ? AND ${where}`)
            .all(this.tenantId, key).map((r) => this.#contactFor(campaign, r.recipient, r.name ?? ''));
        const audience = running ? rows("status = 'QUEUED' ORDER BY rowid") : this.resolveAudience(campaign);
        if (!audience.length) return null;
        // It keeps only who it already reached, so the campaign's size still adds up over its numbers.
        const kept = running ? rows("status != 'QUEUED' GROUP BY recipient") : [];
        const { statusReason, previousId, ...options } = campaign.options ?? {};
        const root = this.require(campaign.options?.parentId ?? campaign.id);
        const why = note(audience.length);
        let copy;
        this.db.exec('BEGIN');
        try {
            // Closed first, so the plan's limits do not count it and its copy as two campaigns.
            this.#set(campaign.id, { status: 'done', finished_at: this.now() });
            copy = this.create({
                name: campaign.name, status: running ? 'draft' : 'scheduled', templateId: campaign.templateId,
                body: campaign.body, audience, mediaId: campaign.mediaId, scheduledAt: campaign.scheduledAt,
                channelId: this.channelId, options: { ...options, extraNumbers: [] },
            });
            if (running) {
                this.db.prepare(`UPDATE messages SET campaign_id = ?, channel_id = ?, updated_at = ?
                    WHERE tenant_id = ? AND campaign_id = ? AND status = 'QUEUED'`)
                    .run(campaignKey(copy.id), this.channelId, this.now(), this.tenantId, key);
                this.#set(copy.id, { status: 'running', started_at: this.now(), ...this.#snapshot(copy) });
            }
            this.#dropRows(campaign, why); // one caught mid-send may have gone out: closed, never sent again
            this.db.prepare('UPDATE campaigns SET audience = ?, segment_id = NULL WHERE id = ? AND tenant_id = ?')
                .run(JSON.stringify(kept), campaign.id, this.tenantId);
            this.#set(campaign.id, this.#snapshot(campaign));
            this.#reason(root.id, why); // the campaign the business sees, when this was one number's share of it
            const replies = this.replies?.();
            const rules = replies?.rules(key) ?? [];
            if (rules.length) replies.setRules(campaignKey(copy.id), rules);
            this.link(copy.id, { parentId: root.id });
            this.link(root.id, { shares: [...(root.options?.shares ?? []), { channelId: this.channelId, id: copy.id }] });
            this.db.exec('COMMIT');
        } catch (err) {
            this.db.exec('ROLLBACK');
            throw err;
        }
        if (running) this.recover(copy.id); // a busy number picks it up at the sweep's next recovery
        return { root: this.get(root.id), copy: this.get(copy.id), people: audience.length };
    }

    // ------------------------------------------------------------- spread --
    /** Can this many go out between `from` and `to` under today's cap? */
    spreadCheck({ count, from, to, timezone = null } = {}) {
        const quota = this.manager?.quota;
        const safe = this.manager?.config?.safetyEnabled !== false;
        // ponytail: today's level cap and the plan's daily cap only; a monthly cap is enforced at send time.
        // planLimit: a resting QR number plans at level 1's day, not at its 0 ("no cap").
        const limit = Math.min(...[safe ? quota?.planLimit?.() : 0, this.manager?.bulkPolicy?.()?.dailyCap]
            .map(Number).filter((n) => n > 0), Infinity);
        const row = quota?.tier?.() ?? null;
        const levels = safe && quota?.qr;
        return spreadPlan({
            count, from, to, limit: Number.isFinite(limit) ? limit : 0,
            today: dayKey(new Date(), timezone || this.manager?.timezone?.() || null),
            level: levels ? { level: row.level, name: row.name } : null,
            newChats: levels ? quota.allowance().newChatsPerDay : 0,
        });
    }

    /**
     * Validate `options.spread` against the list, shuffle the list (once, so
     * the order is the campaign's, not the sheet's) and fill in the counters.
     * No-op without `options.spread`.
     */
    #planSpread(options, audience, { reshuffle = true } = {}) {
        const spread = options.spread;
        if (!spread) return { audience };
        if (!Array.isArray(audience) || !audience.length) {
            throw new CampaignError('spread sending needs an uploaded list of contacts');
        }
        const list = reshuffle ? shuffle([...audience]) : audience;
        const cursor = spread.cursor ?? 0;
        const plan = this.spreadCheck({ count: list.length - cursor, from: spread.from, to: spread.to, timezone: options.timezone });
        if (!plan.feasible) throw new CampaignError(plan.reason);
        options.spread = { ...spread, cursor, total: list.length, days: plan.days };
        return { audience: list };
    }

    #zone(options) {
        return options?.timezone || this.manager?.timezone?.() || null;
    }

    /**
     * What may still go out today: the level / plan quota and the platform's business cap,
     * whichever is tighter (Infinity when neither applies, like `spreadCheck`).
     */
    #budgetLeft() {
        const left = [this.manager?.quota?.remaining?.(), this.manager?.bulkPolicy?.()?.capRemaining?.()?.left]
            .map(Number).filter(Number.isFinite);
        return Math.min(...left, Infinity);
    }

    #saveSpread(campaign, cursor) {
        const options = { ...campaign.options, spread: { ...campaign.options.spread, cursor } };
        this.db.prepare('UPDATE campaigns SET options = ? WHERE id = ? AND tenant_id = ?')
            .run(JSON.stringify(options), campaign.id, this.tenantId);
    }

    /**
     * Back to `scheduled`, due at the start time of the day after the one this batch was for. Counted from "now", a
     * batch that ran past midnight (a slow day, a late start) skipped a day and doubled the last one (SND9). Long past
     * that (a campaign paused for days): tomorrow's start, as before, never two batches back to back.
     */
    #bookNextDay(campaign) {
        const zone = this.#zone(campaign.options);
        const { startTime } = campaign.options.spread;
        const due = campaign.scheduledAt ? new Date(campaign.scheduledAt) : null;
        let at = due && !Number.isNaN(due.getTime()) ? nextDayAt(due, zone, startTime) : null;
        if (!at || at.getTime() <= Date.now()) at = nextDayAt(new Date(), zone, startTime);
        this.db.prepare('UPDATE campaigns SET scheduled_at = ? WHERE id = ? AND tenant_id = ?')
            .run(iso(at), campaign.id, this.tenantId);
    }

    /** A slice produced nothing to send: skip it, then finish or book the next day. */
    #spreadAdvance(campaign, cursor) {
        this.#saveSpread(campaign, cursor);
        this.#reason(campaign.id, null);
        if (cursor < campaign.options.spread.total) {
            // A draft started by hand is now a booked run too, or the sweeper would never start its next day.
            this.#set(campaign.id, { status: 'scheduled' });
            this.#bookNextDay(campaign);
        } else {
            this.#set(campaign.id, { status: 'done', finished_at: this.now() });
            this.#settled(campaign.id, campaign.stats ?? {});
        }
    }

    /**
     * Sweeper hook for a running spread campaign: finish today's batch (the next
     * day gets booked). A daily-cap pause lifts itself in the manager.
     */
    tick(id) {
        const campaign = this.get(id);
        if (!campaign?.options?.spread || campaign.status !== 'running') return;
        this.stats(id);
    }

    /**
     * A restart empties the manager's in-memory queue while the campaign still
     * reads `running` and its rows are still QUEUED: nothing would ever send
     * them. Rebuild the queue from those rows (same ids, same order) and carry on.
     * Waits for a connected transport, like `start`. True when it re-queued.
     *
     * ponytail: a row caught mid-send (SENDING) goes out again; the window
     * between the transport accepting a message and the db write is milliseconds.
     */
    recover(id) {
        const campaign = this.get(id);
        const manager = this.manager;
        if (!campaign || !manager || !['running', 'paused'].includes(campaign.status)) return false;
        if (!this.owns(campaign)) return false;
        // The extension holds its rows: the number restoring them would send them a second time.
        if (campaign.options?.sender === 'extension') return false;
        if (this.#isLive(campaign)) return false;
        // Held for its number: `relinked` brings it back once the number is, not restored paused before that.
        if (campaign.status === 'paused' && campaign.options?.linkHold) return false;
        // Another campaign sending: this one joins it. A paused one stays out of a queue others use until resumed.
        const join = Boolean(this.#busyWith(campaign));
        if (join && campaign.status === 'paused') return false;
        // Alone, its restore resets the queue: wait for a reply or quick send still in there.
        if (!join && (manager.queue.pending || manager.inFlight)) return false;
        if (this.canSend && !this.canSend()) return false;
        const key = campaignKey(campaign.id);
        const rows = this.db.prepare(
            `SELECT * FROM messages WHERE tenant_id = ? AND campaign_id = ? AND status IN ('QUEUED', 'SENDING')
             ORDER BY rowid`).all(this.tenantId, key);
        if (!rows.length) return false;

        const options = campaign.options ?? {};
        const media = this.#media(campaign);
        const jobs = [];
        const mark = this.db.prepare('UPDATE messages SET status = ?, error = ?, updated_at = ? WHERE message_id = ? AND tenant_id = ?');
        for (const row of rows) {
            const contact = this.#contactFor(campaign, row.recipient, row.name);
            const context = withFallbacks(contactContext(contact), options.fallbacks ?? {});
            if (row.status === Status.SENDING) mark.run(Status.QUEUED, null, this.now(), row.message_id, this.tenantId);
            jobs.push({
                messageId: row.message_id, attempt: row.attempt, recipient: row.recipient, text: row.message,
                name: row.name ?? '', media,
                interactive: options.interactive ? personalizeInteractive(this.#withCardMedia(options.interactive), context) : null,
                variant: row.variant ?? null, timezone: contactZone(contact.extra),
                partsSent: row.parts_sent ?? 0, // a carousel cut off by the restart carries on after what went out
            });
        }
        // As the campaign counts them: a failure a retry already re-sent is not a failure (nor a second person).
        const { byStatus } = this.#snapshot(campaign);
        const open = OPEN_STATUSES.reduce((n, s) => n + (byStatus[s] ?? 0), 0);
        const failed = byStatus.FAILED ?? 0;
        const notOnWhatsapp = byStatus.NOT_ON_WHATSAPP ?? 0;
        manager.restoreRun({
            campaignId: key, jobs, failed, notOnWhatsapp,
            sent: Object.values(byStatus).reduce((n, v) => n + v, 0) - open - failed - notOnWhatsapp,
            paused: campaign.status === 'paused', pacing: options.pacing ?? 'balanced', join,
        });
        return true;
    }

    // ------------------------------------------------------------ helpers --
    /** Tell `onSettled` the store moved a campaign on; a broken listener must not undo the write. */
    #settled(id, stats) {
        const campaign = this.get(id);
        try {
            this.onSettled?.(campaign, stats);
        } catch (err) {
            console.error(`[campaigns] ${id} settle hook failed:`, err.message);
        }
        return campaign;
    }

    /** Whether this store's number is the one `campaign` sends from (a campaign without a number: any). */
    owns(campaign) {
        return campaign.channelId == null || this.channelId == null || campaign.channelId === this.channelId;
    }

    /**
     * Only the campaign's own number may act on its run: through another number's store, a pause would leave it
     * sending and a resume would queue it on this number too, so every message went out twice.
     */
    #own(campaign, { queues = false, sends = false } = {}) {
        // A draft or a closed run touches no engine; only a live run (or a retry, which queues rows here) must.
        if (!queues && !['running', 'paused'].includes(campaign.status)) return campaign;
        if (this.owns(campaign)) return campaign;
        // Its own number may be sending it: through this store a pause would leave that run going.
        const active = this.db.prepare("SELECT 1 FROM whatsapp_channels WHERE id = ? AND tenant_id = ? AND status = 'active'")
            .get(Number(campaign.channelId), this.tenantId);
        if (active) throw new CampaignError('that campaign sends from another number; switch to it first', 409);
        // Its number is paused or gone (app.js then routes here): no engine holds it, so pausing or stopping is the
        // record and its rows alone. Sending from here is not.
        if (queues || sends) throw new CampaignError(NUMBER_UNAVAILABLE, 409);
        return campaign;
    }

    #isLive(campaign) {
        if (!['running', 'paused'].includes(campaign.status) || !this.manager) return false;
        const key = campaignKey(campaign.id);
        // Its rows in memory, or (alone) the run the manager last held, as a paused queue or a run with nothing left.
        return this.#runs().has(key) || (this.manager.campaignId === key && !this.manager.detached?.has(key));
    }

    /** The bulk runs this number's manager holds in memory (none for a manager that cannot tell). */
    #runs() {
        return this.manager?.runKeys?.() ?? new Set();
    }

    /**
     * The other bulk run this number's queue still holds (waiting, sending or paused), or null when it holds none.
     * Quick sends and replies in the queue do not count: a new run keeps them (`keepOneOff`).
     */
    #busyWith(campaign) {
        return this.busyWith(campaignKey(campaign.id));
    }

    /**
     * As #busyWith, by run key; null `key` (a quick bulk send from app.js, which has no saved record) counts any run.
     * A run without a record (an earlier quick send) reads paused or running from the queue.
     */
    busyWith(key = null) {
        const manager = this.manager;
        if (!manager) return null;
        // A stopped campaign whose last message is still in flight is no run to take turns with: joining its closed
        // queue skipped everyone of the next campaign as "already in the queue".
        const other = [...this.#runs()].find((k) => k !== key
            && !FINAL.includes(this.get(/^camp-(\d+)$/.exec(String(k))?.[1] ?? 0)?.status));
        if (!other) return null;
        const id = /^camp-(\d+)$/.exec(String(other))?.[1];
        return (id && this.get(id)) || { name: null, status: manager.queue?.isPaused ? 'paused' : 'running' };
    }

    #media(campaign) {
        if (!campaign.mediaId) return null;
        const media = this.mediaLookup?.(campaign.mediaId) ?? null;
        if (!media) throw new CampaignError('media not found', 404);
        return media;
    }

    /** The interactive block ready to send: a carousel's cards get their image file resolved (kept in memory, rebuilt from options after a restart). */
    #withCardMedia(interactive) {
        if (interactive?.type !== 'carousel') return interactive ?? null;
        const cards = interactive.carousel.cards.map((card) => {
            const media = this.mediaLookup?.(card.mediaId) ?? null;
            if (!media) throw new CampaignError('media not found', 404);
            return { ...card, media };
        });
        return { ...interactive, carousel: { ...interactive.carousel, cards } };
    }

    #optOuts() {
        return new Set(this.db.prepare('SELECT phone FROM opt_outs WHERE tenant_id = ?')
            .all(this.tenantId).map((r) => digits(r.phone)));
    }

    /** Senders (digits only) with an inbound message at or after `since`. */
    #repliedSet(since) {
        if (!since) return new Set();
        return new Set(this.db.prepare(
            'SELECT DISTINCT sender FROM inbound_messages WHERE tenant_id = ? AND received_at >= ?')
            .all(this.tenantId, since).map((r) => digits(r.sender)));
    }

    /**
     * Who tapped what: the channel's interactive-stats hook when there is one,
     * else the `button_clicks` table, else null (the feature is not there).
     * @returns {{ clicks: {id,title,count}[], byRecipient: Map<string, {id,title}[]> } | null}
     */
    #clickData(key) {
        let hooked = null;
        try {
            hooked = this.interactiveStats?.(key) ?? null;
        } catch {
            hooked = null;
        }
        if (hooked && Array.isArray(hooked.clicks)) {
            const byRecipient = new Map();
            const entries = hooked.byRecipient instanceof Map ? [...hooked.byRecipient]
                : Object.entries(hooked.byRecipient ?? {});
            for (const [phone, value] of entries) {
                const list = (Array.isArray(value) ? value : [value]).filter(Boolean).map((v) => (typeof v === 'object'
                    ? { id: String(v.id ?? v.optionId ?? ''), title: String(v.title ?? v.optionTitle ?? '') }
                    : { id: String(v), title: '' }));
                byRecipient.set(digits(phone), list);
            }
            return {
                clicks: hooked.clicks.map((c) => ({ id: c.id, title: c.title ?? '', count: Number(c.count) || 0 })),
                byRecipient,
            };
        }
        let rows;
        try {
            rows = this.db.prepare(
                'SELECT option_id, option_title, recipient FROM button_clicks WHERE tenant_id = ? AND campaign_id = ? ORDER BY rowid')
                .all(this.tenantId, key);
        } catch {
            return null; // the button feature is not installed on this database
        }
        const byOption = new Map();
        const byRecipient = new Map();
        for (const row of rows) {
            const id = row.option_id ?? '';
            const option = byOption.get(id) ?? { id, title: row.option_title ?? '', count: 0 };
            option.count += 1;
            byOption.set(id, option);
            const list = byRecipient.get(digits(row.recipient)) ?? [];
            list.push({ id, title: row.option_title ?? '' });
            byRecipient.set(digits(row.recipient), list);
        }
        return { clicks: [...byOption.values()], byRecipient };
    }

    #known(phone) {
        try {
            return this.contacts?.getByPhone(this.contacts.normalize(phone)) ?? null;
        } catch {
            return null;
        }
    }

    /** The recipient as the campaign knew them: the list entry's extras, or the contact's fields. */
    #contactFor(campaign, phone, name = '') {
        if (Array.isArray(campaign.audience)) {
            const entry = audienceIndex(campaign.audience).get(digits(phone));
            if (entry) return { name: entry.name || name || '', phone, extra: entry.extra ?? {} };
        }
        const known = this.#known(phone);
        return { name: name || known?.name || '', phone, extra: known?.customFields ?? {} };
    }

    /** `{retarget:{campaignId, filter, optionId?}}`, resolved against the source's latest rows. */
    #retargetAudience(spec = {}) {
        const filter = String(spec?.filter ?? '');
        if (!RETARGET_FILTERS.includes(filter)) {
            throw new CampaignError(`retarget filter must be one of ${RETARGET_FILTERS.join(', ')}`);
        }
        const source = this.get(spec.campaignId);
        if (!source) throw new CampaignError('the campaign to retarget was not found', 404);
        // Everyone the campaign reached, on each number it was shared over or moved to, not this number's part (SND5).
        const ids = [source.id, ...(source.options?.shares ?? []).map((share) => share.id)];
        const byPerson = new Map();
        for (const id of ids) for (const row of this.latestRows(id)) byPerson.set(digits(row.recipient), row);
        const rows = [...byPerson.values()];
        const replied = this.#repliedSet(source.startedAt);
        let keep;
        if (filter === 'failed') keep = (r) => r.status === 'FAILED';
        else if (filter === 'unread') keep = (r) => r.status === 'SENT' || r.status === 'DELIVERED';
        else if (filter === 'noreply') {
            keep = (r) => ['SENT', 'DELIVERED', 'READ'].includes(r.status) && !replied.has(digits(r.recipient));
        } else if (filter === 'replied') keep = (r) => replied.has(digits(r.recipient));
        else if (filter === 'clickedLink') {
            const tapped = new Set(ids.flatMap((id) => [...linkClicksByRecipient(this.db, this.tenantId, campaignKey(id)).keys()]));
            keep = (r) => tapped.has(digits(r.recipient));
        } else {
            const clicks = ids.map((id) => this.#clickData(campaignKey(id)));
            const wanted = spec.optionId == null || spec.optionId === '' ? null : String(spec.optionId);
            keep = (r) => clicks.some((c) => (c?.byRecipient.get(digits(r.recipient)) ?? [])
                .some((p) => wanted === null || p.id === wanted));
        }
        const optOuts = this.#optOuts();
        return rows.filter(keep).map((row) => {
            if (optOuts.has(digits(row.recipient))) return null;
            const known = this.#known(row.recipient);
            if (known && !known.messageable) return null;
            const contact = this.#contactFor(source, row.recipient, row.name ?? '');
            return { name: row.name || contact.name || '', phone: row.recipient, extra: contact.extra ?? {} };
        }).filter(Boolean);
    }

    /** Write status/timestamps and merge a stats snapshot in one statement. */
    #set(id, { status = null, started_at = null, finished_at = null, ...stats } = {}) {
        const sets = ['updated_at = ?'];
        const args = [this.now()];
        if (status) { sets.push('status = ?'); args.push(status); }
        if (started_at) { sets.push('started_at = ?'); args.push(started_at); }
        if (finished_at !== null) { sets.push('finished_at = ?'); args.push(finished_at); }
        if (Object.keys(stats).length) { sets.push('stats = ?'); args.push(JSON.stringify(stats)); }
        this.db.prepare(`UPDATE campaigns SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`)
            .run(...args, Number(id), this.tenantId);
        return this.get(id);
    }
}

/**
 * The bridge to `messages.campaign_id`. Deterministic, so stats need no extra
 * column and a restart cannot lose the link between a row and its campaign.
 */
export const campaignKey = (id) => `camp-${Number(id)}`;

/**
 * A stopped queue refuses every new item, so after a cancel each quick send, reply and workflow step would be turned
 * away (as a "duplicate") until something started a run. Reopen it once the message caught mid-send has seen the
 * stop: reopening earlier would let that cancelled message go out.
 */
export function reopenWhenIdle(manager) {
    if (!manager?.queue?.isStopped || manager.shuttingDown) return;
    if (!manager.inFlight) {
        manager.start();
        return;
    }
    setTimeout(() => reopenWhenIdle(manager), 100).unref?.();
}

/**
 * A number was paused (by its business, the platform or the ban guard): its engine closes, so its running campaigns
 * read paused with `reason` and carry on once it is back (`holdForLink`). `database` is the number's scoped handle.
 */
export function holdOnNumber(database, isDefault, reason) {
    const store = new CampaignStore(database);
    return store.onNumber('running', isDefault).map((id) => store.holdForLink(id, reason)).filter(Boolean);
}

/**
 * For the scheduler, which is not a tenant: which campaigns are due anywhere,
 * and whose they are, so it can start each through that tenant's store.
 */
export function dueCampaigns(database, now = new Date()) {
    return database.db.prepare(
        `SELECT id, tenant_id, channel_id FROM campaigns WHERE status = 'scheduled' AND scheduled_at <= ?
         ORDER BY scheduled_at`).all(iso(now))
        .map((row) => ({ id: row.id, tenantId: row.tenant_id, channelId: row.channel_id }));
}

/** For the scheduler: running or paused campaigns that still own QUEUED rows (see `recover`). */
export function openCampaigns(database) {
    return database.db.prepare(
        `SELECT c.id, c.tenant_id, c.channel_id FROM campaigns c WHERE c.status IN ('running', 'paused')
           AND EXISTS (SELECT 1 FROM messages m WHERE m.tenant_id = c.tenant_id
                       AND m.campaign_id = 'camp-' || c.id AND m.status IN ('QUEUED', 'SENDING'))`)
        .all().map((row) => ({ id: row.id, tenantId: row.tenant_id, channelId: row.channel_id }));
}

/**
 * For the scheduler: running campaigns that have messages but none left QUEUED or SENDING. `stats` closes them;
 * without this a run that finished while nobody had its page open would read `running` forever.
 */
export function finishedCampaigns(database) {
    return database.db.prepare(
        `SELECT c.id, c.tenant_id, c.channel_id FROM campaigns c WHERE c.status = 'running'
           AND EXISTS (SELECT 1 FROM messages m WHERE m.tenant_id = c.tenant_id AND m.campaign_id = 'camp-' || c.id)
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.tenant_id = c.tenant_id
                           AND m.campaign_id = 'camp-' || c.id AND m.status IN ('QUEUED', 'SENDING'))`)
        .all().map((row) => ({ id: row.id, tenantId: row.tenant_id, channelId: row.channel_id }));
}

/** For the scheduler: running spread campaigns that need their daily nudge (see `tick`). */
export function runningSpreadCampaigns(database) {
    return database.db.prepare(
        `SELECT id, tenant_id, channel_id FROM campaigns WHERE status = 'running' AND options LIKE '%"spread"%'`)
        .all().map((row) => ({ id: row.id, tenantId: row.tenant_id, channelId: row.channel_id }));
}

/** Repeating campaigns whose next run is not booked yet (and whose chain has not stopped). */
const RECURRING_OPEN = `status IN ('running', 'done') AND options LIKE '%"recurrence"%' AND json_valid(options)
    AND json_extract(options, '$.recurrence.every') IS NOT NULL
    AND json_extract(options, '$.nextId') IS NULL AND json_extract(options, '$.recurrenceNote') IS NULL`;

/** For the scheduler: tenants with a repeating campaign that may need its next run booked. */
export function recurringTenants(database) {
    return database.db.prepare(`SELECT DISTINCT tenant_id FROM campaigns WHERE ${RECURRING_OPEN}`)
        .all().map((row) => row.tenant_id);
}

/**
 * The first `every` step after `base` that is still ahead of `now`. A missed
 * run (the server was off) is skipped, not sent late. A month step keeps the
 * day where it can: the 31st repeats on the 30th, or the 28th in February.
 *
 * ponytail: UTC arithmetic, so a daily send moves by an hour of local time
 * across a DST change.
 */
export function nextRun(base, every, now = new Date()) {
    const start = new Date(base ?? NaN);
    if (Number.isNaN(start.getTime()) || !RECURRENCE_EVERY.includes(every)) return null;
    for (let k = 1; k <= 10_000; k += 1) {
        const at = new Date(start);
        if (every === 'month') {
            at.setUTCDate(1);
            at.setUTCMonth(start.getUTCMonth() + k);
            const last = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate();
            at.setUTCDate(Math.min(start.getUTCDate(), last));
        } else {
            at.setTime(start.getTime() + k * (every === 'week' ? 7 : 1) * 86_400_000);
        }
        if (at > now) return at;
    }
    return null;
}

/** Same shape as `utcNow()`, so timestamps compare as strings across tables. */
export const iso = (value) => (typeof value === 'string' ? value
    : new Date(value).toISOString().replace(/\.\d{3}Z$/, '+00:00'));

/** A client's scheduled_at in any offset, stored as UTC so `due` can compare it as text. */
function scheduledIso(value) {
    if (!value) return null;
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) throw new CampaignError('scheduled_at must be a date and time, like 2026-11-01T09:30:00+05:30');
    return iso(at);
}

/**
 * Add `campaigns.options` to a database created before it existed. Checked
 * once per database handle; idempotent either way.
 */
const migrated = new WeakSet();
export function ensureCampaignOptionsColumn(db) {
    if (migrated.has(db)) return;
    const columns = db.prepare('PRAGMA table_info(campaigns)').all();
    if (!columns.length) return; // table not created yet: check again next time
    if (!columns.some((c) => c.name === 'options')) {
        db.exec("ALTER TABLE campaigns ADD COLUMN options TEXT NOT NULL DEFAULT '{}'");
    }
    migrated.add(db);
}

/**
 * Clean a campaign's v2 options: { interactive, fallbacks, pacing, timezone,
 * dedupeDays, variables, mediaMeta, trackLinks, recurrence, variants }. The
 * server writes statusReason, nextId / previousId and recurrenceNote itself.
 * Unknown keys pass through untouched
 * (other features may keep their own there); known ones are validated.
 */
/** The share links normalizeOptions drops, kept across an edit. */
const linkOf = (options = {}) => Object.fromEntries(
    ['shares', 'parentId'].filter((key) => options?.[key] !== undefined).map((key) => [key, options[key]]));

export function normalizeOptions(input) {
    const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const out = { ...src };
    try {
        out.interactive = normalizeInteractive(src.interactive, { carousel: true });
    } catch (err) {
        if (err instanceof InteractiveError) throw new CampaignError(err.message, 400);
        throw err;
    }
    const fallbacks = {};
    const given = src.fallbacks && typeof src.fallbacks === 'object' ? src.fallbacks : {};
    for (const [key, value] of Object.entries(given)) {
        if (/^\w+$/.test(key) && value != null && String(value).trim()) fallbacks[key] = String(value).slice(0, 500);
    }
    out.fallbacks = fallbacks;
    if (src.pacing !== undefined && src.pacing !== null && !PACING_PRESETS.includes(src.pacing)) {
        throw new CampaignError(`pacing must be one of ${PACING_PRESETS.join(', ')}`);
    }
    out.pacing = src.pacing ?? 'balanced';
    if (src.dedupeDays !== undefined) out.dedupeDays = Math.max(0, Math.floor(Number(src.dedupeDays) || 0));
    if (src.timezone !== undefined) out.timezone = src.timezone ? String(src.timezone).slice(0, 64) : null;
    if (src.spread !== undefined) out.spread = normalizeSpread(src.spread);
    if (src.variables !== undefined) {
        out.variables = (Array.isArray(src.variables) ? src.variables : []).map(String).slice(0, 100);
    }
    // Only spawnRecurrences writes these: a duplicated campaign must still repeat.
    delete out.nextId;
    delete out.recurrenceNote;
    // Only link() writes these (a campaign shared over several numbers): a duplicate or an edit cannot forge them.
    delete out.shares;
    delete out.parentId;
    // Only the server ever wrote this (an older version's "waiting its turn"): a client cannot set it.
    delete out.waiting;
    if (src.trackLinks !== undefined) out.trackLinks = src.trackLinks === true;
    if (src.recurrence !== undefined) out.recurrence = normalizeRecurrence(src.recurrence);
    if (out.recurrence && out.spread) {
        throw new CampaignError('a repeating campaign cannot also be spread over several days');
    }
    if (src.extraNumbers !== undefined) out.extraNumbers = normalizeExtraNumbers(src.extraNumbers);
    if (src.variants !== undefined) out.variants = normalizeVariants(src.variants);
    if (src.variations !== undefined) out.variations = normalizeVariations(src.variations);
    return out;
}

/** `{every: 'day'|'week'|'month', until?: 'YYYY-MM-DD'}`, or null for a one-off. */
function normalizeRecurrence(input) {
    if (!input) return null;
    if (!RECURRENCE_EVERY.includes(input.every)) {
        throw new CampaignError(`recurrence.every must be one of ${RECURRENCE_EVERY.join(', ')}`);
    }
    const until = input.until ? String(input.until) : null;
    if (until && !isDateKey(until)) throw new CampaignError('recurrence.until must be a date (YYYY-MM-DD)');
    return until ? { every: input.every, until } : { every: input.every };
}

/** Typed numbers added to a contacts / past-campaign audience: `[{phone, name}]`, at most 500. */
function normalizeExtraNumbers(input) {
    if (input == null || (Array.isArray(input) && !input.length)) return null;
    if (!Array.isArray(input)) throw new CampaignError('extraNumbers must be a list of numbers');
    if (input.length > 500) throw new CampaignError('add at most 500 numbers by hand - upload a file for more');
    return input
        .map((e) => ({ phone: String(e?.phone ?? '').trim().slice(0, 20), name: String(e?.name ?? '').trim().slice(0, 100) }))
        .filter((e) => e.phone);
}

/** 2 or 3 versions `[{key: 'A', body}, {key: 'B', body}]`, or null without A/B testing. */
function normalizeVariants(input) {
    if (input == null || (Array.isArray(input) && !input.length)) return null;
    if (!Array.isArray(input) || input.length < 2 || input.length > VARIANT_KEYS.length) {
        throw new CampaignError(`an A/B test needs 2 to ${VARIANT_KEYS.length} versions`);
    }
    return input.map((entry, i) => {
        const key = entry?.key ?? VARIANT_KEYS[i];
        if (key !== VARIANT_KEYS[i]) throw new CampaignError(`A/B versions must be keyed ${VARIANT_KEYS.slice(0, input.length).join(', ')} in order`);
        const body = String(entry?.body ?? '');
        if (!body.trim()) throw new CampaignError(`version ${key} needs a message`);
        if (body.length > 4096) throw new CampaignError(`version ${key} is longer than 4096 characters`);
        return { key, body };
    });
}

/** Other wordings of the main message ("Make variations"): each person gets the message or one of these at random. */
const MAX_VARIATIONS = 50;
function normalizeVariations(input) {
    if (input == null) return null;
    if (!Array.isArray(input)) throw new CampaignError('variations must be a list of messages');
    const list = input.map((v) => String(v ?? '').trim()).filter(Boolean);
    if (list.length > MAX_VARIATIONS) throw new CampaignError(`a campaign can have up to ${MAX_VARIATIONS} variations`);
    if (list.some((v) => v.length > 4096)) throw new CampaignError('a variation is longer than 4096 characters');
    return list.length ? list : null;
}

/** `{from, to, startTime}` for spread sending; the counters are the server's, not the client's. */
function normalizeSpread(input) {
    if (!input) return null;
    const { from, to } = input;
    if (!isDateKey(from) || !isDateKey(to)) throw new CampaignError('spread needs a start and an end date (YYYY-MM-DD)');
    if (daysBetween(from, to) < 0) throw new CampaignError('the end date must not be before the start date');
    const startTime = input.startTime ?? '09:00';
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) throw new CampaignError('spread start time must be HH:MM');
    return { from, to, startTime, cursor: Math.max(0, Math.floor(Number(input.cursor) || 0)) };
}

const digits = (phone) => String(phone ?? '').replace(/\D/g, '');

/** An audience list by digits, first entry wins (as `find` did); built once per list, not once per row. */
const audienceIndexes = new WeakMap();
function audienceIndex(audience) {
    let index = audienceIndexes.get(audience);
    if (!index) {
        index = new Map();
        for (const entry of audience) {
            const key = digits(entry?.phone);
            if (!index.has(key)) index.set(key, entry);
        }
        audienceIndexes.set(audience, index);
    }
    return index;
}
/** Why a number already holding `other`'s run cannot take another now; `what` is the refused action. */
export function busyText(other, what = 'start') {
    const name = other.name ? `«${other.name}»` : 'another bulk send';
    const after = {
        start: 'or schedule this one for later', resume: 'then resume this one', retry: 'then retry this one',
        send: 'then send this one',
    }[what];
    if (other.status === 'paused') {
        return `${name} is paused on this number with messages still waiting. Resume or cancel it first, ${after}.`;
    }
    return `This number is still sending ${name}. Wait for it to finish, ${after}.`;
}

/** A started campaign joined `other`'s run on the same number. */
function togetherText(other) {
    const name = other.name ? `«${other.name}»` : 'another bulk send';
    return `Sending together with ${name}: they take turns on this number, so each goes at about half its pace until one finishes.`;
}

/** Why a run closed without sending anything, from enqueueContacts' skip counts. */
function skippedText(result, audience) {
    const parts = [
        [result.skippedOptOut, 'opted out'],
        [result.skippedNoOptIn, 'not opted in'],
        [result.skippedMuted, 'muted by a reply rule'],
        [result.skippedFrequency, 'messaged too often in the last 24 hours'],
        [result.skippedNotOnWhatsapp, 'not on WhatsApp'],
    ].filter(([n]) => n > 0);
    const repeats = (result.skipped ?? 0) - parts.reduce((n, [k]) => n + k, 0);
    if (repeats > 0) parts.push([repeats, 'already in the queue']);
    const why = parts.length ? ` (${parts.map(([n, text]) => `${n} ${text}`).join(', ')})` : '';
    return `Nothing was sent: all ${audience} recipient${audience === 1 ? ' was' : 's were'} skipped${why}.`;
}

const pickStatus = (value, fallback) => (CAMPAIGN_STATUSES.includes(value) ? value : fallback);
const nullableInt = (value) => (value == null || value === '' ? null : Number(value));
const toRecipient = (contact) => ({ name: contact.name, phone: contact.phone, extra: contact.customFields ?? {} });

function toCampaign(row) {
    const audience = parse(row.audience, null);
    return {
        id: row.id,
        tenantId: row.tenant_id,
        channelId: row.channel_id,
        name: row.name,
        status: row.status,
        templateId: row.template_id,
        body: row.body ?? '',
        segmentId: row.segment_id,
        audience,
        // A segment campaign is saved with `audience: []`, so its size is the
        // queued count once it has started (null before: counted at start).
        audienceSize: row.segment_id == null && Array.isArray(audience) ? audience.length
            : (Array.isArray(audience?.ids) ? audience.ids.length : (parse(row.stats, {}).total || null)),
        mediaId: row.media_id,
        scheduledAt: row.scheduled_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        stats: parse(row.stats, {}),
        options: parse(row.options, {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

function parse(value, fallback) {
    if (!value) return fallback;
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}
