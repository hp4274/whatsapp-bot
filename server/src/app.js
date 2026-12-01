/**
 * The Express application: REST for commands, Server-Sent Events for the live
 * feed the browser needs (status changes, QR codes, campaign stats).
 *
 * Multi-tenant: every request is authenticated, resolved to a tenant, and
 * handed to that tenant's own runtime (config, transport, campaign engine,
 * auto-replies, SSE clients, scoped database).  Nothing is shared between
 * tenants except the SQLite connection, and that is reached only through
 * `db.forTenant(id)`.
 */

import { addUploaded, readEntries, saveFetched } from './numberCollections.js';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import express from 'express';
import multer from 'multer';

import { AutoReplyEngine } from './autoreply/engine.js';
import { AutoReplyStore } from './autoreply/store.js';
import { processOptOut } from './autoreply/optout.js';
import { COMPLAINT_WORDS } from './campaign/humanize.js';
import { CampaignManager, NOT_ON_WHATSAPP_TEXT } from './campaign/manager.js';
import { readAiSettings } from './campaign/variations.js';
import { auditRows, cleanCountryCode, guessMapping, parseSheet } from './campaign/importer.js';
import { channelInputProblems, channelUsage } from './channelUsage.js';
import {
    APP_DIR,
    SESSION_DIR,
    TRANSPORTS,
    TRANSPORT_SANDBOX,
    TRANSPORT_BAILEYS,
    QR_TRANSPORTS,
    DEFAULTS,
    loadConfig,
    mergeConfig,
    publicConfig,
    saveConfig,
    validateConfig,
    withCountryCode,
    ADMIN_CHANNEL_KEYS,
    POLICY_KEYS,
    POLICY_SPEC,
} from './config.js';
import { DEFAULT_TENANT_ID, Database } from './db.js';
import {
    importPaymentReminders,
    remindersToContacts,
} from './paymentReminders.js';
import { createPaymentDuesRouter, DueStore, duesUsage, handlePaymentReply, monthCapError, recordDues } from './paymentDues.js';
import {
    PREVIEW_ROWS, columnQuality, contactsToCsv, csvCell, importContacts, mappedRowsToContacts, parseTable, pastedNumbers, resolveMapping,
    suggestMapping,
} from './contacts.js';
import { PhoneError, contactContext, normalizePhone, personalize, utcNow } from './protocol.js';
import {
    CAPABILITIES,
    ChannelError,
    Channels,
    publicChannel,
    withinSendingWindow,
} from './channels.js';
import { BULK_ACTIONS, ContactError, ContactStore, MAX_BULK } from './contactStore.js';
import { createInboxRouter } from './inbox/routes.js';
import { createAnalyticsRouter } from './analytics/routes.js';
import { ConversationStore } from './inbox/store.js';
import { createKnowledgeRouter } from './knowledge/routes.js';
import { createAutoReplyRouter } from './autoreply/routes.js';
import { KnowledgeStore } from './knowledge/store.js';
import { followUpMiss } from './knowledge/miss.js';
import { createObjectRouter } from './objects/routes.js';
import { ObjectStore } from './objects/store.js';
import { OBJECT_TYPES } from './objects/types.js';
import { createTicketRouter } from './tickets/routes.js';
import { CLOSED_STATUSES, TicketStore, slaTable } from './tickets/store.js';
import { ticketAfterInbound, ticketFromHandoff, ticketInbound } from './tickets/whatsapp.js';
import { JobStore } from './scheduler/store.js';
import { SchedulerWorker } from './scheduler/worker.js';
import { TemplateError, TemplateStore, usedIn as usedInTemplate, validate as validateTemplate } from './templates/store.js';
import { MAX_UPLOAD_MB, needsReview, reviewBlock, spamScore, stricterCap, templateRuleProblem } from './templates/policy.js';
import { getLibraryEntry, listLibrary } from './templates/library.js';
import { registerTemplateAdmin } from './templates/admin.js';
import { WorkflowEngine } from './workflows/engine.js';
import { WorkflowError } from './workflows/definition.js';
import { WorkflowStore, dueRuns } from './workflows/store.js';
import { MessageJobError, messageJob, uniqueKey } from './messaging/job.js';
import { friendlyError } from './messaging/errors.js';
import { MessageService } from './messaging/service.js';
import { InteractiveError, normalizeInteractive, personalizeInteractive } from './messaging/interactive.js';
import { InteractiveStore, createInteractiveRouter, handleInteractiveReply, normalizeReplyRules } from './messaging/replies.js';
import { MediaStore, mediaMetadata } from './mediaStore.js';
import { createStorageRouter } from './storage/routes.js';
import { StorageError, safeName, sha256Of, uploadInfo } from './storage/store.js';
import { createBillingRouter } from './billing/routes.js';
import { createCampaignRouter } from './campaigns/routes.js';
import {
    CampaignError, HOLD, NOT_CONNECTED, busyText, dueCampaigns, finishedCampaigns, holdOnNumber, openCampaigns, recurringTenants,
    runningSpreadCampaigns,
} from './campaigns/store.js';
import { LinkStore, followLink } from './links/store.js';
import { DEFAULT_PLANS } from './billing/plans.js';
import { PAYMENTS } from './billing/schema.js';
import { BillingError, BillingStore, cycleAmount } from './billing/store.js';
import { Ledger, amountOr400, totals } from './billing/ledger.js';
import { PlatformMessages, createNotifier, renderText } from './platform/notify.js';
import { EmailError, PlatformEmails, cleanMessage, isEmail } from './platform/email.js';
import { DURATIONS, LimitRequestError, LimitRequests, REQUESTABLE } from './limits/requests.js';
import { LeadError, Leads } from './leads.js';
import { ReferralError, Referrals } from './referrals.js';
import { AdminRoleError, AdminRoles, SECTION_ACTIONS, isRead, staffMayOpen } from './adminRoles.js';
import { AUTOMATIC_EMAILS, accountEmail, customEmail, withInlineLogo, leadAlertEmail, leadReceivedEmail, staffWelcomeEmail, welcomeEmail } from './mail/emails.js';
import { noMailer } from './mail/mailer.js';
import { POLICY_FIELDS, PolicyError, PolicyStore, allowedAt, fillTables } from './policy/index.js';
import { attachCampaignPolicy, bulkKillReason, capRefusedText, createCampaignOpsRouter, retentionSweep } from './policy/campaignOps.js';
import { bindContext, logger, requestContext } from './observability/logger.js';
import { createAdminFeed } from './observability/adminFeed.js';
import { createOpsAlerts } from './observability/alerts.js';
import { registerQueue, snapshot, unregisterQueue } from './observability/metrics.js';
import { ApiKeyStore } from './publicapi/keys.js';
import { createPublicApiRouter } from './publicapi/routes.js';
import { WEBHOOK_JOB_KIND, createWebhookDeliveryHandler } from './publicapi/webhooks.js';
import { RECIPES, getRecipe, installRecipe } from './recipes/index.js';
import { seedTenant } from './seed/index.js';
import { SCHOOL_TEMPLATES, STUDENT_CSV_COLUMNS } from './school/templates.js';
import { handleSchoolCommand } from './school/commands.js';
import { helpText, isHelp } from './help.js';
import { createSchoolRouter, schoolSweep } from './school/routes.js';
import { MODULE_SWEEPS, ownerAlert } from './moduleSweeps.js';
import { unseenKinds, unseenText } from './messaging/unseen.js';
import { getGreetings, saveGreetings } from './contactGreetings.js';
import { ruleCap } from './policy/modules.js';
import { handleShopCommand } from './shop/bot.js';
import { createCatalogRouter, handleCatalogOrder } from './catalog/routes.js';
import { captureLead } from './objects/leads.js';
import { createShopRouter } from './shop/routes.js';
import { createOtpRouter } from './otp/routes.js';
import { OtpStore } from './otp/store.js';
import { ipAllowed } from './security/ip.js';
import { rateLimit } from './security/signature.js';
import { checkImport, fileTypeError } from './security/filetype.js';
import { securityHeaders } from './security/headers.js';
import {
    CONSENT_TEXT, CONSENT_VERSION, NUMBER_SKIP_TEXT, NUMBER_SKIP_VERSION, SAFETY_EXIT_TEXT, SAFETY_EXIT_VERSION, ROLES, Tenancy, TenancyError, openServices,
    blockedWordIn, capOf, roleRank, tighterCap,
} from './tenancy.js';
import { sendingTables, skipStartLevel, startLevelFor, suggestStart } from './policy/levels.js';
import { PACING_PRESETS, bulkWindowOpen, sendingHours, speedRow } from './campaign/safety.js';
import { rhythmSpans } from './campaign/rhythm.js';
import { PROBLEM_ACTIONS, auditCsv, createAdminOps } from './adminOps.js';
import { lastBackup, runBackupIfDue } from './backup.js';
import { diskFree, pruneOldRows } from './housekeeping.js';
import { encryptionStatus } from './security/keyGate.js';
import { capMessage, createChannelOps, newNumberSafety, numberCap, overCap, providerBlocked, quotaLeft } from './policy/channelOps.js';
import { TransportError } from './transports/base.js';
import { SandboxTransport } from './transports/sandbox.js';
import { BaileysTransport, TOS_WARNING } from './transports/baileys.js';

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 12 * 1024 * 1024 },
});
/** Opt-outs per 100 sent in a week that count as a danger sign (the health panel's line). */
const OPT_OUT_WARN_PERCENT = 2;
/** How long a number may be offline before its campaigns read paused: a short drop reconnects by itself. */
const OFFLINE_GRACE_MS = 30_000;
const mediaUpload = multer({
    storage: multer.memoryStorage(),
    // The platform's own cap (below WhatsApp's 16/64 MB): multer stops there, before a bigger file is held in memory.
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
});

/** Media: the bytes must be the type the browser claimed (jpeg/png/pdf/doc/docx/mp4/3gp). */
const mediaContentError = (file) => fileTypeError(file.buffer, { mimetype: file.mimetype, filename: file.originalname });

// In the data folder: backed up (backup.js), and kept when the checkout is re-cloned. index.js moves the old
// server/uploads here once.
export const UPLOAD_DIR = path.join(APP_DIR, 'uploads');
const ALLOWED_MEDIA_TYPES = new Set([
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/jpeg',
    'image/png',
    'video/mp4',
    'video/3gpp',
]);

export function createTransport(config, deps = {}) {
    switch (config.transport) {
        case TRANSPORT_SANDBOX:
            return new SandboxTransport(config);
        case TRANSPORT_BAILEYS:
            return new BaileysTransport(config, deps);
        default:
            throw new Error(`Unknown transport: ${config.transport}`);
    }
}

/**
 * Routers contributed by feature modules, mounted into every channel runtime.
 * Each entry is `({ db, state }) => express.Router`.
 */
const FEATURE_ROUTERS = [
    createInboxRouter,
    createTicketRouter,
    createKnowledgeRouter,
    createAutoReplyRouter,
    createObjectRouter,
    createBillingRouter,
    createAnalyticsRouter,
    createPublicApiRouter,
    createCampaignRouter,
    createStorageRouter,
    createInteractiveRouter,
    // After createObjectRouter: it reads `state.objects`.
    createSchoolRouter,
    createShopRouter,
    createPaymentDuesRouter,
    // After createPublicApiRouter: it reads `state.apiKeys`.
    createOtpRouter,
];

/** Which capability each sending route needs. Everything else is read or admin. */
const SEND_ROUTES = Object.freeze({
    '/messages': 'transactional_messages',
    '/campaign/start': 'campaigns',
    '/payment-reminders/send': 'transactional_messages',
    '/otp/test': 'transactional_messages',
    // The public API's one send: picked onto a connected number like the dashboard's.
    '/v1/otp/send': 'transactional_messages',
});

/**
 * Sending routes that carry an id, so an exact-path lookup can never match
 * them. `/campaigns/7/start` is a send and must pass the same gate as
 * `/campaign/start`; keying only on the literal path silently exempted it.
 */
const SEND_ROUTE_PATTERNS = Object.freeze([
    [/^\/campaigns\/[^/]+\/start$/, 'campaigns'],
]);

const SERVICE_ROUTE_PREFIXES = Object.freeze([
    ['/channels', 'whatsapp_channels'],
    ['/contacts', 'contacts'],
    ['/segments', 'contacts'],
    ['/templates', 'templates'],
    ['/auto-replies', 'auto_replies'],
    // Ordering and booking on WhatsApp (shop/): part of the Orders and Appointments features, not Auto replies.
    ['/shop/order', 'orders'],
    ['/shop/booking', 'appointments'],
    ['/otp', 'otp'],
    ['/campaign', 'campaigns'],
    ['/campaigns', 'campaigns'],
    ['/payment-reminders', 'payment_reminders'],
    ['/workflows', 'workflows'],
    ['/tickets', 'tickets'],
    ['/knowledge', 'faq'],
    ['/faq', 'faq'],
    // The objects router takes the singular type name: /objects/order/:id.
    ['/objects/appointment', 'appointments'],
    ['/objects/order', 'orders'],
    ['/objects/lead', 'leads'],
    ['/objects/payment', 'payment_reminders'],
    ['/objects/subscription', 'subscriptions'],
    ['/objects/event', 'events'],
    ['/objects/student', 'school_whatsapp_bot'],
    ['/school', 'school_whatsapp_bot'],
    ['/objects', 'workflows'],
    ['/workflow-runs', 'workflows'],
    ['/recipes', 'workflows'],
    ['/api-keys', 'api'],
    ['/webhook-endpoints', 'api'],
    ['/billing', 'analytics'],
    ['/analytics', 'analytics'],
]);

/** "N made this month · M open" for a record type: open is anything not in the type's closed statuses. */
function recordUsage(type, noun) {
    return (scoped) => {
        const objects = new ObjectStore(scoped);
        const now = new Date();
        const month = objects.count({ type, createdSince: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) });
        const closed = OBJECT_TYPES[type].closed.reduce((n, status) => n + objects.count({ type, status }), 0);
        return `${month} ${noun} this month · ${objects.count({ type }) - closed} open`;
    };
}

/** The per-business usage line on a module's super-admin page (/api/admin/services/:service/usage). */
const USAGE_LINES = Object.freeze({
    orders: recordUsage('order', 'orders'),
    appointments: recordUsage('appointment', 'bookings'),
    leads: recordUsage('lead', 'leads'),
    payment_reminders: duesUsage,
    faq: (scoped) => {
        const s = new KnowledgeStore(scoped).stats();
        return `${s.items} answers · ${Math.round(s.coverage * 100)}% of questions answered`;
    },
    tickets: (scoped) => {
        const s = new TicketStore(scoped).stats();
        const open = Object.entries(s.byStatus).filter(([status]) => !CLOSED_STATUSES.includes(status)).reduce((n, [, v]) => n + v, 0);
        return `${open} open · ${s.overdue} overdue`;
    },
    catalog: (scoped) => {
        const one = (sql) => { try { return scoped.db.prepare(sql).get(scoped.tenantId).n; } catch { return 0; } };
        const imported = one("SELECT COUNT(*) AS n FROM shop_items WHERE tenant_id = ? AND catalog_id != ''");
        const carts = one(`SELECT COUNT(*) AS n FROM business_objects WHERE tenant_id = ? AND type = 'order'
            AND json_extract(metadata, '$.catalogOrderId') IS NOT NULL AND created_at >= '${new Date().toISOString().slice(0, 7)}-01'`);
        return `${imported} products imported · ${carts} cart orders this month`;
    },
    otp: (scoped) => {
        const s = new OtpStore(scoped).stats();
        return `${s.sentMonth} sent this month · ${s.sentMonth ? Math.round(s.verifiedMonth / s.sentMonth * 100) : 0}% verified`;
    },
    templates: (scoped) => {
        const list = new TemplateStore(scoped).list();
        return `${list.length} templates · ${list.filter((t) => t.reviewStatus === 'pending').length} pending review`;
    },
    contacts: (scoped) => {
        const book = new ContactStore(scoped);
        return `${book.count()} contacts · ${book.count({ optedOut: true })} opted out`;
    },
});

/** Express matches routes case-insensitively and ignores a trailing slash; the gates must too. */
const routeKey = (path) => path.toLowerCase().replace(/\/+$/, '') || '/';

/** The capability a write needs, by path. Null when the route does not send. */
function capabilityForPath(path) {
    path = routeKey(path);
    if (SEND_ROUTES[path]) return SEND_ROUTES[path];
    for (const [pattern, capability] of SEND_ROUTE_PATTERNS) {
        if (pattern.test(path)) return capability;
    }
    return null;
}

function serviceForPath(path) {
    path = routeKey(path);
    if (path === '/messages') return 'campaigns';
    return SERVICE_ROUTE_PREFIXES.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`))?.[1] ?? null;
}

function tenantAccessError(tenant, req) {
    const p = routeKey(req.path);
    const service = serviceForPath(p);
    if (service && !tenant.services.includes(service)) return `${service.replaceAll('_', ' ')} is disabled for this tenant`;
    const controls = tenant.controls ?? {};
    const sendCapability = capabilityForPath(p);
    if (sendCapability && controls.sendingEnabled === false) return 'sending is disabled for this tenant';
    if (sendCapability === 'campaigns' && controls.campaignsEnabled === false) {
        return 'campaign sending is disabled for this tenant';
    }
    if (['/auto-replies', '/workflows'].some((prefix) => p === prefix || p.startsWith(`${prefix}/`))
        && controls.automationsEnabled === false) {
        return 'automations are disabled for this tenant';
    }
    // Object creates/updates and /events dispatch workflows, as /api/v1 gates them.
    const write = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH';
    if (write && (p === '/events' || p.startsWith('/objects/')) && controls.automationsEnabled === false) {
        return 'automations are disabled for this tenant';
    }
    return null;
}

/**
 * One channel's engine and routes: its transport, campaign manager, auto-reply
 * engine and SSE subscribers.  The router is mounted under /api by the tenant
 * dispatcher, so paths here carry no /api prefix.  `app` is a Router.
 *
 * `config` is the channel's `settings`; `save` persists an edited copy back to
 * the channel row.  Nothing here knows about other channels.
 */
function createChannelRuntime({ db, channel, config, save, linked = () => channel, sessionDir, deps }) {
    config = withCountryCode(config);
    const app = express.Router();
    deps = { ...deps, sessionDir, messageStore: db }; // messageStore: Baileys answers retry requests from sent_protos

    const state = {
        db,
        config,
        channel,
        save,
        transport: null,
        info: null,
        qr: null,
        connecting: false,
        manager: null,
        clients: new Set(), // SSE subscribers
        media: new MediaStore(UPLOAD_DIR, db.tenantId ?? null),
        imports: new Map(), // importId -> { sheet, createdAt } for the campaign import wizard
        tenancy: deps.tenancy ?? null,
    };
    // Feature routers push to the browser through this rather than importing
    // `broadcast` and the client set.
    state.broadcast = (event) => broadcast(state, event);
    state.adminFeed = deps.adminFeed ?? null; // the super admin's cross-tenant stream (observability/adminFeed.js)
    state.siblings = () => deps.siblings?.(state) ?? [];
    state.channelState = (id) => deps.channelState?.(id) ?? null; // another of the tenant's numbers, loaded if cold
    state.paused = () => deps.channelPaused?.(state.channel?.id) ?? null; // channel_ops row, written by pause()
    state.announce = () => broadcast(state, { type: 'connection', ...connectionState(state) });

    // Live UI: after any successful write, tell every open browser on this number
    // what changed, so pages reload that data without anyone pressing refresh.
    app.use((req, res, next) => {
        if (req.method === 'GET' || req.method === 'HEAD' || DRY_RUN.test(req.path)) return next();
        res.on('finish', () => {
            if (res.statusCode >= 400) return;
            const topic = req.path.split('/').filter(Boolean)[0] ?? '';
            broadcast(state, { type: 'changed', topic, path: req.path });
        });
        return next();
    });

    // Plan limits set by the platform admin. Read per call so a change applies at once.
    const limits = () => deps.limits?.() ?? {};
    state.limits = limits; // campaigns/routes.js enforces maxContactsPerCampaign on saved lists
    // Tenant limits and channels.* policy both apply; stricter wins (policy/channelOps.js).
    const transportBlocked = (cfg) => providerBlocked(cfg.transport, limits(), deps.platformPolicy?.() ?? {});
    const bannedIn = (text) => {
        const word = blockedWordIn(limits(), text);
        return word ? `Your message uses "${word}", which is not allowed on this platform.` : null;
    };

    /**
     * Rule 2 enforcement.  A send is refused unless this channel is active, is
     * enabled for that kind of traffic, and is inside its sending window.  The
     * channel is already resolved by the time we are here, so this is the last
     * gate rather than a lookup.
     */
    app.use((req, res, next) => {
        const capability = capabilityForPath(req.path);
        if (!capability || req.method === 'GET' || req.method === 'HEAD') return next();
        const channel = state.channel;
        // /v1 callers get the public API's error shape.
        const refuse = (message) => res.status(409).json(req.path.startsWith('/v1/') ? { error: 'channel_unavailable', message } : { errors: [message] });
        if (channel.status !== 'active') return refuse(`channel ${channel.id} is disabled`);
        if (!channel.capabilities.includes(capability)) return refuse(`channel ${channel.id} is not enabled for ${capability}`);
        if (!withinSendingWindow(channel)) return refuse(`channel ${channel.id} is outside its sending window (${channel.timezone})`);
        return next();
    });

    const manager = new CampaignManager(db, new NullTransport(), config);
    // Wuzie's own number: its account messages skip the bulk warm-up and go within seconds (manager PLATFORM_LANE).
    manager.platformLane = db.tenantId != null && deps.tenancy?.systemTenant()?.id === db.tenantId;
    // Replies, OTPs and reminders that were waiting when the server stopped (or this number was released) go back in
    // line; they go out once the number connects (TR1).
    manager.restoreLoose();
    // Ops alerts (observability/alerts.js), tagged with this number. Never throws into the caller.
    const opsAlert = (alert) => {
        void Promise.resolve(deps.opsAlert?.({
            tenantId: state.channel?.tenantId ?? db.tenantId ?? null, channelId: state.channel?.id ?? null,
            number: state.channel?.providerAccountId || state.info?.account || null, ...alert,
        })).catch((err) => logger.warn('ops alert failed', { error: err.message }));
    };
    manager.opsAlert = opsAlert;
    /** The owner hears it from Wuzie's number (platform/notify.js): theirs is the one in trouble, or it is news to them. */
    state.notifyOwner = (kind, vars, key) => deps.notifyOwner?.(kind, vars, key);
    /** This number stopped sending on its own (not its owner's Disconnect): at most once an hour. */
    const notifyDown = (reason) => state.notifyOwner('number_down', {
        number: state.channel?.displayName || state.channel?.phoneNumber || 'Your WhatsApp number',
        reason: reason.replace(/^Paused: (.)/, (_, first) => first.toUpperCase()),
    }, `number_down:${state.channel?.id}:${new Date().toISOString().slice(0, 13)}`);
    // Bulk waits out the sending window instead of failing.
    manager.bulkWindowOpen = () => bulkWindowOpen(state.channel);
    manager.timezone = () => state.channel?.timezone;
    // Tracked links need an address the recipient's phone can reach; without one, text goes as written.
    if (deps.publicBaseUrl) manager.links = new LinkStore(db, deps.publicBaseUrl);
    const autoReply = new AutoReplyEngine(db, new NullTransport());
    // Phase 3: one way out. Everything that sends goes through the service,
    // which reads the live channel row so a capability switched off mid-flight
    // takes effect on the next job rather than the next restart.
    const messages = new MessageService(db, manager, () => state.channel, {
        isBotPaused: (phone, channelId) => conversations.isBotPaused(phone, channelId),
        // The admin's tenant controls and the plan's message quota refuse every new send (attachCampaignPolicy sets both).
        guard: (job) => manager.sendBlock?.(job.messageType) ?? manager.capBlock?.(false, job.messageType) ?? null,
    });
    // Contacts belong to the tenant, not to one number, but the store needs the
    // channel's country code to normalise what people type.
    const contacts = new ContactStore(db, config.defaultCountryCode);
    const templates = new TemplateStore(db);
    const conversations = new ConversationStore(db);
    const tickets = new TicketStore(db, { sla: () => slaTable(deps.platformPolicy?.()?.['tickets.sla']) });
    const knowledge = new KnowledgeStore(db);
    const billing = new BillingStore(db, { overrides: () => deps.platformPolicy?.() ?? {}, ownLimits: limits });
    const workflows = new WorkflowStore(db);
    const jobs = new JobStore(db);
    // The engine takes its collaborators injected, which is what keeps it
    // testable and keeps templates/workflows from importing each other.
    const engine = new WorkflowEngine({
        store: workflows,
        messages,
        contacts,
        tickets,
        channels: new Channels(db),
        renderTemplate: ({ template, variables, context }) => {
            const found = Number.isInteger(Number(template))
                ? templates.get(template) : templates.getByName(template);
            if (!found) throw new Error(`template not found: ${template}`);
            const blocked = templates.sendBlock(found);
            if (blocked) throw new Error(blocked);
            // `personalize` reads flat keys, but a run context is nested
            // ({ event, contact, vars }). Flatten it, or every {name} in a
            // template survives into the message as literal text.
            const contact = context?.contact ?? {};
            const rendered = templates.render(found.id, {
                ...contactContext(contact),
                ...(contact.customFields ?? {}),
                ...(context?.event?.data ?? {}),
                ...(variables ?? {}),
            });
            templates.recordUse(found.id);
            return { text: rendered.body, templateId: found.id };
        },
    });
    autoReply.setService(messages);
    autoReply.attach({
        contacts,
        conversations,
        channel: () => state.channel,
        media: (mediaId) => state.media?.get(mediaId) ?? null,
        businessName: () => state.tenancy?.getTenant(db.tenantId)?.name ?? '',
        platformPolicy: () => deps.platformPolicy?.() ?? {},
        onEscalate: (msg) => ticketFromHandoff(state, msg),
    });
    state.platformPolicy = () => deps.platformPolicy?.() ?? {};
    state.manager = manager;
    attachCampaignPolicy(state, deps); // bulk.* caps, opt-in, speed, window, kill switch
    // Interactive sends are remembered so a later "1" / button tap can be
    // matched back to the menu (messaging/replies.js).
    state.interactions = new InteractiveStore(db);
    manager.onSent = (item) => {
        // Auto-reply menus answer themselves (autoreply/engine.js handlePre).
        if (!item.interactive || item.messageType === 'auto_reply') return;
        state.interactions.recordSend({
            channelId: state.channel.id, recipient: item.recipient, campaignId: item.campaignId,
            messageId: item.messageId, interactive: item.interactive,
        });
    };
    state.autoReply = autoReply;
    state.messages = messages;
    state.contacts = contacts;
    state.templates = templates;
    templates.sendGate = (template) => reviewBlock(template, state.platformPolicy(), state.channel);
    templates.onUse = () => broadcast(state, { type: 'changed', topic: 'templates' }); // "Sent N" updates live
    state.conversations = conversations;
    state.tickets = tickets;
    state.knowledge = knowledge;
    state.billing = billing;
    state.workflows = workflows;
    state.engine = engine;
    state.jobs = jobs;
    manager.on('event', (event) => broadcast(state, event));
    manager.start();

    // ------------------------------------------------------------ config --
    app.get('/config', (req, res) => {
        res.json({
            config: publicConfig(state.config),
            transports: TRANSPORTS,
            warnings: { [TRANSPORT_BAILEYS]: TOS_WARNING },
        });
    });

    app.put('/config', async (req, res) => {
        // Anti-ban limits belong to the platform admin (PUT /api/admin/tenants/:id/safety).
        const body = { ...req.body };
        // Nor the server-set keys (ADMIN_CHANNEL_KEYS): linkedAt, humanTiming, requestTimeout.
        for (const key of [...POLICY_KEYS, ...ADMIN_CHANNEL_KEYS]) delete body[key];
        const merged = mergeConfig(state.config, body);
        const problems = validateConfig(merged);
        if (problems.length) return res.status(400).json({ errors: problems });
        const blocked = transportBlocked(merged);
        if (blocked) return res.status(403).json({ errors: [blocked] });
        if (merged.transport !== state.config.transport && state.transport) {
            // The sending rules follow config.transport: a live socket must not outlive a transport change.
            try {
                await state.transport.disconnect();
            } catch {
                // a failed teardown must not block the save
            }
            state.transport = null;
            state.info = null;
            state.qr = null;
            // Queued messages would fail one after another on no transport: they wait for the next Connect instead.
            holdForLink(HOLD.reconnect);
            manager.setTransport(new NullTransport());
            autoReply.setTransport(new NullTransport());
            broadcast(state, { type: 'connection', connected: false });
        }
        // Persist only the number's own keys. state.config also holds the admin's enforced anti-ban values
        // (enforcePolicy): saved, they became the number's own and outlived the admin's change, because a reset
        // falls back to the stored value. The save merges, so the stored anti-ban values stay as they were.
        state.save(Object.fromEntries(Object.entries(merged)
            .filter(([key]) => !POLICY_KEYS.includes(key) && !ADMIN_CHANNEL_KEYS.includes(key))));
        state.config = withCountryCode(merged);
        manager.applyConfig(state.config);
        contacts.defaultCountryCode = state.config.defaultCountryCode;
        return res.json({ config: publicConfig(state.config) });
    });

    // --------------------------------------------------------- connection --
    /**
     * WhatsApp never says why it stops a number; this is the app's own evidence from the last 7 days. The business
     * reads it (its WhatsApp page, the sidebar): calm words, never "banned" (the state code and the log say it).
     */
    const banText = () => {
        const at = (ms) => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, '+00:00');
        const { reports, blocks } = manager.healthRates();
        const q = db.channelQuality(at(7 * 86_400_000), at(86_400_000));
        const done = q.sent7 + q.failed7;
        const parts = [`${reports} spam report${reports === 1 ? '' : 's'}`,
            `${blocks} ${blocks === 1 ? 'person' : 'people'} who may not want your messages`];
        if (done) parts.push(`${Math.round((q.failed7 / done) * 100)}% failed`);
        if (q.optOuts7) parts.push(`${q.optOuts7} opt-out${q.optOuts7 === 1 ? '' : 's'}`);
        return `Sending from this number is on hold for now. In the last 7 days: ${parts.join(', ')}.`;
    };

    app.get('/connection', (req, res) => res.json(connectionState(state)));

    /**
     * Open the transport. A route and the boot/watchdog reconnect both call this,
     * so a restart brings back every connection a user had up.
     * Single-flight: a watchdog tick and a Connect click used to overlap across the
     * disconnect await, each opening a socket on the same login; the two kicked each
     * other off (440) forever. Overlapping callers now share one attempt.
     * @returns {Promise<{ status: number, body: object }>}
     */
    const connectChannel = () => (state.connectRun ??= openChannel().finally(() => { state.connectRun = null; }));
    const openChannel = async () => {
        if (state.connecting) {
            return { status: 200, body: connectionState(state) };
        }
        if (state.transport?.isConnected?.()) {
            return { status: 200, body: connectionState(state) };
        }
        const problems = validateConfig(state.config);
        if (problems.length) return { status: 400, body: { errors: problems } };
        const blocked = transportBlocked(state.config)
            ?? overCap(db, state.channel, limits(), deps.platformPolicy?.() ?? {});
        if (blocked) return { status: 403, body: { errors: [blocked] } };

        if (state.transport) {
            try {
                await state.transport.disconnect();
            } catch {
                // Ignore disconnect errors
            }
            state.transport = null;
        }

        let transport;
        try {
            transport = createTransport(state.config, deps);
        } catch (err) {
            return { status: 400, body: { errors: [err.message] } };
        }
        // The WhatsApp Web transport talks back while it connects: QR codes,
        // loading progress, and the ACKs that become DELIVERED / READ.
        transport.events?.on('qr', async (qr) => {
            state.scanned = true; // the next 'ready' is a fresh link: the number rests before bulk
            state.qr = await toQrDataUrl(qr);
            // expiresAt: when this code stops working (the countdown); after QR_MAX_CODES unscanned, 'qr_expired'.
            broadcast(state, { type: 'qr', qr, image: state.qr, expiresAt: transport.qrExpiresAt ?? null });
        });
        transport.events?.on('state', (payload) => {
            if (['disconnected', 'error', 'reconnecting', 'reconnect_failed', 'auth_failure', 'banned', 'qr_expired'].includes(payload.state)) {
                state.info = {
                    connected: false,
                    account: state.info?.account ?? '',
                    detail: payload.detail ?? '',
                    error: payload.state === 'banned' ? banText()
                        : ['error', 'reconnect_failed', 'auth_failure', 'qr_expired'].includes(payload.state)
                            ? payload.detail ?? ''
                            : null,
                    code: payload.state === 'auth_failure' ? 'WHATSAPP_WEB_AUTH_FAILURE'
                        : (payload.state === 'banned' ? 'WHATSAPP_BANNED' : (payload.state === 'qr_expired' ? 'QR_EXPIRED' : null)),
                    realDelivery: Boolean(transport.realDelivery),
                };
                state.connecting = payload.state === 'reconnecting';
                state.qr = null;
                if (payload.state === 'banned') {
                    // A ban restarts the number's sending level (campaign/humanize.js levelFor). Keyed by the day:
                    // the 403 a restart or reconnect repeats is the same ban.
                    const phone = digitsOf(state.channel?.providerAccountId || state.info.account) || `channel-${state.channel?.id}`;
                    // What the number looked like just before (the history restarts with the ban), to see later which
                    // thresholds to tighten. Its own kind, so nothing that reads 'ban' rows changes.
                    if (manager.quota.qr) {
                        const al = manager.quota.allowance();
                        db.addSafetyEvent({
                            kind: 'ban_snapshot', phone, messageId: utcNow().slice(0, 10),
                            detail: JSON.stringify({
                                level: al.level.level, brakes: al.brakes.map((b) => b.code), budgets: al.budgets,
                                replies48h: al.replies, delivery: al.delivery, health: al.level.health, lastSentAt: al.lastSentAt,
                            }),
                        });
                    }
                    const fresh = db.addSafetyEvent({ kind: 'ban', phone, messageId: utcNow().slice(0, 10), detail: payload.detail ?? '' });
                    const hold = fresh ? db.tenantBanHold?.() : null;
                    if (hold) {
                        opsAlert({
                            kind: 'tenant_bans', text: 'A 2nd number of this business was banned within 30 days. Its numbers cannot level up for 14 days.',
                            detail: hold,
                        });
                    }
                    manager.quota.invalidate();
                    opsAlert({ kind: 'ban', text: 'WhatsApp banned this number.', detail: payload.detail ?? '' });
                }
                if (payload.state === 'auth_failure' || payload.state === 'banned') {
                    // Hold the rest QUEUED instead of failing each row on the NullTransport; relinking resumes it.
                    const reason = payload.state === 'banned' ? HOLD.banned : HOLD.unlinked;
                    holdForLink(reason);
                    if (!transport.loggingOut) {
                        // Removed from the phone, or a login WhatsApp will never take again: either way a QR scan.
                        if (payload.state === 'auth_failure') {
                            opsAlert({ kind: 'logout', text: 'The number was logged out unexpectedly.', detail: payload.detail ?? '' });
                        }
                        notifyDown(reason); // the owner's own Disconnect is no news to them
                        state.downReported = true; // the ban / logout alert is this outage's; no second "offline" one
                    }
                    manager.setTransport(new NullTransport());
                    autoReply.setTransport(new NullTransport());
                }
                broadcast(state, { type: 'connection', ...connectionState(state) });
            }
            broadcast(state, { type: 'transportState', ...payload });
        });
        transport.events?.on('ready', (info) => {
            let newPhone = false;
            // Remember which number scanned in, so linking a different one resets the sending level and inbox.
            if (info?.account) {
                const before = state.channel?.numberSince;
                const previous = state.channel?.providerAccountId || state.channel?.phoneNumber;
                state.channel = linked(info.account);
                newPhone = state.channel.numberSince !== before;
                // A phone that answered on this channel before gets its answers back instead of the questions again.
                if (newPhone) deps.switchChannelPhone?.(state.channel.id, previous, info.account);
                if (state.scanned || newPhone) {
                    // A fresh QR link: bulk rests first (unless the number's history says it is an old one).
                    state.scanned = false;
                    const { linkedAt } = state.save({ linkedAt: utcNow() });
                    state.config = { ...state.config, linkedAt };
                    manager.applyConfig(state.config);
                    broadcast(state, { type: 'changed', topic: 'config' });
                }
            }
            state.info = info;
            state.qr = null;
            state.connecting = false;
            manager.setTransport(transport);
            autoReply.setTransport(transport);
            manager.start();
            if (newPhone) {
                // Mid-campaign, people would suddenly hear from a number they never saw: the held runs leave the queue
                // (their rows stay QUEUED for each one's Resume) and wait for their owner; replies and OTPs carry on.
                for (const key of manager.runKeys()) manager.dropRun(key);
                if (manager.heldForLink) manager.resume();
                manager.emit('event', { type: 'linkChanged', reason: HOLD.newPhone(digitsOf(info.account)) });
            } else {
                resumeHeld();
            }
            broadcast(state, { type: 'connection', ...connectionState(state) });
        });
        transport.events?.on('receipt', ({ providerId, status, error }) => {
            manager.handleReceipt(providerId, status, error);
        });
        // WhatsApp capped messages to strangers (463 / 475, or a reach-out timelock): new chats and lookups
        // wait until `until` (the restricted brake). The end is the event's message_id.
        // shortcut: kept in memory only; the questions are asked right after a link, so a restart before then loses the hint.
        transport.events?.on('history', ({ chats } = {}) => {
            state.historyChats = chats;
        });
        transport.events?.on('restricted', ({ code, until } = {}) => {
            const end = new Date(until);
            db.addSafetyEvent({
                kind: 'restrict', phone: digitsOf(state.channel?.providerAccountId || state.info?.account) || `channel-${state.channel?.id}`,
                messageId: (Number.isNaN(end.getTime()) ? new Date(Date.now() + 86_400_000) : end).toISOString(), detail: String(code ?? ''),
            });
            manager.quota.invalidate();
            manager.restrictedCache = null; // the next send sees the restriction at once
            broadcast(state, { type: 'safetyEvent', kind: 'restrict' });
        });
        // Over 8 socket drops in an hour (this process): the 8h `unstable` pause (shadow-logged until enforced;
        // recordBrake raises the ops alert).
        transport.events?.on('unstable', ({ reconnects } = {}) => {
            manager.recordBrake('unstable', `The connection dropped ${reconnects} times in the last hour. Bulk and new chats wait 8 hours.`);
        });
        transport.events?.on('inbound', (message) => {
            void handleInbound(state, message);
        });
        // A person answered from the phone: the bot steps back from that chat for a while. Not for the Wuzie Sender
        // extension's campaign messages: it sends from WhatsApp Web on this same number, so they arrive here as typed
        // elsewhere too, and pausing for them left every person it sent to without auto replies.
        transport.events?.on('manual_reply', ({ recipient, body } = {}) => {
            try {
                if (state.campaigns?.sentFromExtension?.(recipient, undefined, body)) return;
                state.autoReply?.humanReplied?.(recipient);
            } catch (err) {
                console.error('[auto-replies] could not pause the bot for a manual reply:', err.message);
            }
        });
        // Only people in the contact list get a read receipt, not every stranger who writes in.
        transport.shouldRead = (phone) => Boolean(contacts.getByPhone(contacts.normalize(phone)));

        state.connecting = true;
        state.transport = transport;
        try {
            state.info = await transport.connect();
        } catch (err) {
            state.connecting = false;
            state.transport = transport;
            const banned = transport.banned; // the 'banned' state event fired first; keep its evidence text
            state.info = {
                connected: false,
                account: '',
                detail: err.message,
                error: banned ? banText() : err.message,
                code: banned ? 'WHATSAPP_BANNED' : (err.code ?? null),
                realDelivery: Boolean(transport.realDelivery),
            };
            state.qr = null;
            const status = err.code === 'WHATSAPP_WEB_PROFILE_LOCKED'
                ? 409
                : (err instanceof TransportError ? 502 : 500);
            broadcast(state, { type: 'connection', ...connectionState(state) });
            return { status: status, body: { errors: [err.message] } };
        }

        if (state.info?.connected) {
            state.connecting = false;
            state.qr = null;
            manager.setTransport(transport);
            autoReply.setTransport(transport);
            manager.start();
            resumeHeld();
        } else if (state.info?.qr) {
            state.qr = await toQrDataUrl(state.info.qr);
        }

        broadcast(state, { type: 'connection', ...connectionState(state) });
        return { status: 200, body: connectionState(state) };
    };
    state.connect = connectChannel;
    /**
     * Linked again: campaigns held for the number carry on (records first, so a daily-limit hold the resume hits lands
     * on them). Only the queue a hold or a daily limit paused resumes; an operator's pause (it clears both) stays.
     */
    const resumeHeld = () => {
        manager.emit('event', { type: 'linkBack' });
        if (manager.heldForLink || manager.pausedByQuota) manager.resume();
    };
    /** The number cannot send: hold its queue, and its campaigns (in memory or only in the table) read paused with `reason`. */
    const holdForLink = (reason) => {
        if (!manager.queue.isPaused && !manager.queue.isStopped) {
            manager.pause();
            manager.heldForLink = true;
        }
        manager.emit('event', { type: 'linkLost', reason });
    };
    // Offline for longer than a drop (lost signal, a failed reconnect, another session took it, not back after a
    // restart): once per outage, its campaigns (in memory or only in the table) are held the same way, the platform's
    // log gets an `offline` problem and the owner hears it. A number switched off on purpose, with nothing waiting
    // on it, is no problem. Back online, the log says so too. The next 'ready' carries the campaigns on.
    let offlineSince = null;
    state.offlineWatch = setInterval(() => {
        if (state.transport?.isConnected?.()) {
            if (state.downReported) {
                const minutes = Math.max(1, Math.round((Date.now() - (offlineSince ?? Date.now())) / 60_000));
                state.tenancy?.audit({
                    tenantId: db.tenantId ?? null, userId: null, requestId: null, action: 'channel.back_online',
                    target: `channel-${state.channel?.id}`, detail: offlineSince ? `${minutes} min offline` : '',
                });
            }
            offlineSince = null;
            state.downReported = false;
            return;
        }
        // Linking is no outage: a code up for its scan, or a Connect still opening. An abandoned link gets its own grace.
        if (state.qr || state.connectRun) {
            if (!state.downReported) offlineSince = null;
            return;
        }
        offlineSince ??= Date.now();
        if (state.downReported || Date.now() - offlineSince < OFFLINE_GRACE_MS) return;
        const held = manager.runKeys().size || state.campaigns?.onNumber('running', state.channel?.isDefault).length || 0;
        if (!held && !state.config.autoConnect) return;
        const t = state.transport;
        // Only a press of Connect brings these back; a plain drop reconnects by itself.
        const reason = t?.replaced || t?.qrExpired || !state.config.autoConnect ? HOLD.reconnect : HOLD.offline;
        if (held) holdForLink(reason);
        const why = t?.replaced ? 'Another session took over this WhatsApp login. Press Connect to take it back.'
            : t?.qrExpired ? 'The QR code ran out before anyone scanned it.'
                : `Not connected for over ${OFFLINE_GRACE_MS / 1000} s${state.info?.detail ? ` (${state.info.detail})` : ''}.`;
        opsAlert({ kind: 'offline', text: `${why}${held ? ` ${held} campaign${held === 1 ? '' : 's'} wait for it.` : ''}` });
        notifyDown(reason);
        state.downReported = true;
    }, 5000);
    state.offlineWatch.unref?.();

    app.post('/connection/connect', async (req, res) => {
        const result = await connectChannel();
        // Remember that this number should stay up: restarts and the watchdog honour it.
        if (result.status < 400) setWanted(true);
        return res.status(result.status).json(result.body);
    });

    /** The user's intent, stored with the channel so it survives a restart. */
    const setWanted = (wanted) => {
        if (Boolean(state.config.autoConnect) === wanted) return;
        // Only this key: saving all of state.config froze the admin's enforced anti-ban values (see PUT /config).
        state.save({ autoConnect: wanted });
        state.config.autoConnect = wanted;
    };

    /**
     * A manual disconnect logs the number out: the linked device is removed and
     * the saved QR session deleted, so the next Connect shows a fresh QR code.
     * The session is deleted even when no transport is running (after a restart),
     * or Connect would quietly log back in with the old one.
     */
    const logout = async (req, res) => {
        setWanted(false);
        state.connecting = false;
        try {
            if (state.transport?.logout) await state.transport.logout();
            else await state.transport?.disconnect?.();
        } catch {
            // a failed teardown must not block the UI
        }
        if (deps.sessionDir) fs.rmSync(path.join(deps.sessionDir, 'baileys'), { recursive: true, force: true });
        state.transport = null;
        state.info = null;
        state.qr = null;
        holdForLink(HOLD.unlinked);
        manager.setTransport(new NullTransport());
        autoReply.setTransport(new NullTransport());
        // The owner did this: no "number stopped sending" notice or offline alert 30 s later (TR11).
        state.downReported = true;
        // The whole state, so another open tab drops a stale "Banned" or "QR expired" (TR12).
        broadcast(state, { type: 'connection', ...connectionState(state) });
        res.json(connectionState(state));
    };
    /**
     * Over the business's number limit now (a downgrade, a lowered limit, a temporary raise that ran out): this number
     * stops sending and its campaigns wait with the reason; its login stays, so raising the limit brings it back.
     * Before, only a fresh connect checked the limit, so extra numbers sent on until the next restart (BIL6).
     */
    state.releaseOverCap = async () => {
        if (!state.transport?.isConnected?.()) return false;
        const over = overCap(db, state.channel, limits(), deps.platformPolicy?.() ?? {});
        if (!over) return false;
        holdForLink(over);
        try {
            await state.transport.disconnect();
        } catch {
            // already gone
        }
        state.transport = null;
        manager.setTransport(new NullTransport());
        autoReply.setTransport(new NullTransport());
        state.downReported = true;
        broadcast(state, { type: 'connection', ...connectionState(state) });
        return true;
    };
    app.post('/connection/disconnect', logout);
    app.post('/connection/logout', logout);
    // The link popup closed: a link nobody scanned is called off, so the number reads "Not linked" again, not
    // "Connecting" for minutes with its code shown to no one. Only while a code still waits once a Connect in flight
    // settles: a scan clears it (the 515 restart) and a saved login shows none, so closing then keeps the link.
    app.post('/connection/cancel', async (req, res) => {
        await state.connectRun?.catch(() => undefined);
        if (!state.qr || state.transport?.isConnected?.()) return res.json(connectionState(state));
        return logout(req, res);
    });

    // ----------------------------------------------------------- messages --
    app.post('/messages', async (req, res) => {
        const { recipient, message, name = '', mediaId = null } = req.body ?? {};
        if (!message) return res.status(400).json({ errors: ['message is required'] });
        let normalized;
        try {
            normalized = normalizePhone(recipient, state.config.defaultCountryCode);
        } catch (err) {
            if (!(err instanceof PhoneError)) throw err;
            return res.status(400).json({ errors: [err.message] });
        }
        if (!state.transport?.isConnected?.()) {
            return res.status(409).json({ errors: ['Connect a transport first.'] });
        }
        const levels = manager.quota.qr && state.config.safetyEnabled && state.transport?.realDelivery;
        if (levels) {
            // A QR number: only a message to someone it never talked to waits on a budget (new chats);
            // the queue would hold it anyway, so say so now. Its lookup is the queue's too (budgeted there).
            const { newChats } = manager.quota.allowance().budgets;
            if (newChats.left <= 0 && db.isCold(normalized)) {
                const when = new Intl.DateTimeFormat('en-GB', {
                    ...(state.channel?.timezone ? { timeZone: state.channel.timezone } : {}), dateStyle: 'medium', timeStyle: 'short',
                }).format(new Date(newChats.opensAt));
                return res.status(429).json({
                    errors: [`This number has no new chats left today, and ${normalized} has never chatted with it. `
                        + `Messages to new people open again on ${when}. People who wrote to you still get your messages.`],
                    reason: 'new_chats',
                    opensAt: newChats.opensAt,
                    safety: manager.safetyStatus(),
                });
            }
        } else if (state.config.safetyEnabled && state.transport?.realDelivery
            && manager.quota.exhausted()) {
            return res.status(429).json({
                errors: [`Daily limit of ${manager.quota.limit} messages reached.`
                    + ' It resets at midnight.'],
                safety: manager.safetyStatus(),
            });
        }
        const body = personalize(message, { name, phone: normalized });
        const media = mediaId ? state.media.get(mediaId) : null;
        if (mediaId && !media) return res.status(404).json({ errors: ['media not found'] });
        let interactive;
        try {
            interactive = personalizeInteractive(normalizeInteractive(req.body?.interactive), { name, phone: normalized });
        } catch (err) {
            if (err instanceof InteractiveError) return res.status(400).json({ errors: [err.message] });
            throw err;
        }
        // Said up front, not as a failed row later; an unknown answer sends as before. A QR number answers
        // only from an earlier lookup: a fresh one here would skip the gap and the new-chat budget (manager #notOnWhatsapp).
        const registered = levels ? manager.knownRegistered(normalized) : (await manager.checkRegistered([normalized])).get(normalized);
        if (registered === false) {
            return res.status(422).json({ errors: [NOT_ON_WHATSAPP_TEXT], reason: 'not_on_whatsapp' });
        }

        let outcome;
        try {
            outcome = messages.send({
                messageType: 'transactional',
                recipient: normalized,
                text: body,
                name,
                media,
                interactive,
                // A caller retrying a timed-out POST sends the same key and
                // gets the original message id back, not a second message.
                // Without one, every send is its own: the content-derived key
                // would refuse the same text to the same number forever.
                idempotencyKey: req.get('idempotency-key') || uniqueKey('single'),
            });
        } catch (err) {
            if (err instanceof MessageJobError) return res.status(err.status).json({ errors: [err.message] });
            throw err;
        }
        if (!outcome.accepted) {
            const reason = outcome.reason === 'opted_out'
                ? 'That number has opted out.'
                : 'That exact message is already queued for this number.';
            return res.status(409).json({ errors: [reason], messageId: outcome.messageId, reason: outcome.reason });
        }
        manager.start();
        return res.json({ messageId: outcome.messageId, recipient: normalized, message: body });
    });

    // ----------------------------------------------------------- contacts --
    // Platform contact rules (policy/contacts.js). contacts.maxContacts counts only numbers not in the book yet,
    // so re-importing a sheet that updates people is never refused.
    const contactRoomError = (phones) => {
        const cap = ruleCap(state.platformPolicy(), 'contacts.maxContacts');
        if (cap === null) return null;
        const fresh = new Set(phones.filter((phone) => phone && !contacts.getByPhone(phone))).size;
        const have = contacts.count();
        return fresh && have + fresh > cap
            ? `Your plan allows ${cap} contacts. You have ${have}, and this would add ${fresh} more.` : null;
    };
    const CONTACT_SWITCHES = {
        'contacts.allowGroupImport': 'Reading WhatsApp group members is turned off on this platform: collecting them is the most common reason numbers get banned.',
        'contacts.allowExport': 'Downloading contacts is turned off on this platform.',
    };
    /** True once a 403 is sent for a rule the super admin turned off. */
    const contactRuleOff = (res, key) => {
        if (state.platformPolicy()[key] !== false) return false;
        res.status(403).json({ errors: [CONTACT_SWITCHES[key]] });
        return true;
    };

    // Paste numbers: preview without `save`, then import with it (the same text is sent again).
    app.post('/contacts/paste', (req, res) => {
        const text = String(req.body?.text ?? '');
        if (text.length > 500_000) return res.status(400).json({ errors: ['That is too much text to paste at once. Split it up.'] });
        const { valid, invalid, duplicates } = pastedNumbers(text, state.config.defaultCountryCode);
        const existing = valid.filter((phone) => contacts.getByPhone(phone)).length;
        const counts = {
            valid: valid.length, invalid: invalid.length, duplicates, existing, new: valid.length - existing,
            sample: valid.slice(0, 20), invalidSample: invalid.slice(0, 50),
        };
        if (req.body?.save !== true) return res.json(counts);
        if (!valid.length) return res.status(400).json({ errors: ['No phone numbers found in that text.'] });
        const room = contactRoomError(valid);
        if (room) return res.status(403).json({ errors: [room] });
        const tags = (Array.isArray(req.body.tags) ? req.body.tags : []).map((t) => String(t).trim()).filter(Boolean);
        const saved = contacts.importMany(valid.map((phone) => ({ phone })), { source: 'paste', tags, normalized: true });
        // Uploaded numbers join the business's number collection too (the super admin's Number collections).
        addUploaded(db.db, db.tenantId, valid.map((phone) => ({ phone })));
        broadcast(state, { type: 'changed', topic: 'contacts' });
        return res.json({ ...counts, saved: { created: saved.created, updated: saved.updated, failed: saved.failed.length } });
    });

    // Birthday greetings (contactGreetings.js): the business's switch, date field and message.
    app.get('/contacts/greetings', (req, res) => res.json({
        settings: getGreetings(db.db, db.tenantId),
        allowed: state.platformPolicy()['contacts.allowDateGreetings'] !== false,
    }));
    app.put('/contacts/greetings', (req, res) => {
        const { settings, error } = saveGreetings(db.db, db.tenantId, req.body ?? {});
        return error ? res.status(400).json({ errors: [error] }) : res.json({ settings });
    });

    app.post('/contacts/import', upload.single('file'), checkImport, async (req, res) => {
        if (!req.file) return res.status(400).json({ errors: ['no file uploaded'] });
        try {
            // An explicit column mapping comes from the contacts import wizard;
            // without one, the header-guessing importer runs exactly as before.
            const mapping = req.body?.mapping ?? req.query.mapping;
            let result;
            if (mapping !== undefined && mapping !== '') {
                const table = await parseTable(req.file.originalname, req.file.buffer);
                let targets;
                try {
                    targets = resolveMapping(table.headers, mapping);
                } catch (err) {
                    return res.status(400).json({ errors: [err.message] });
                }
                result = mappedRowsToContacts(table.rows, targets, state.config.defaultCountryCode);
            } else {
                result = await importContacts(
                    req.file.originalname, req.file.buffer, state.config.defaultCountryCode);
            }
            // Campaign preview just wants the parsed rows, so saving is opt-in
            // and the existing contract is unchanged.
            if (req.query.save === 'true' || req.body?.save === 'true') {
                const tags = String(req.query.tags ?? req.body?.tags ?? '').split(',').map((t) => t.trim()).filter(Boolean);
                // importContacts already normalised every number.
                const room = contactRoomError(result.contacts.map((c) => c.phone));
                if (room) return res.status(403).json({ errors: [room] });
                result.saved = contacts.importMany(result.contacts, { source: 'import', tags, normalized: true });
                addUploaded(db.db, db.tenantId, result.contacts);
                broadcast(state, { type: 'changed', topic: 'contacts' });
            }
            return res.json(result);
        } catch (err) {
            return res.status(400).json({ errors: [`Import failed: ${err.message}`] });
        }
    });

    // Contacts import wizard, step 1: what is in the file and how we would map it.
    // Stateless: the wizard sends the file again with its mapping to commit.
    app.post('/contacts/import/preview', upload.single('file'), checkImport, async (req, res) => {
        if (!req.file) return res.status(400).json({ errors: ['no file uploaded'] });
        let table;
        try {
            table = await parseTable(req.file.originalname, req.file.buffer);
        } catch (err) {
            return res.status(400).json({ errors: [`Import failed: ${err.message}`] });
        }
        if (!table.headers.length) return res.status(400).json({ errors: ['the file has no header row'] });
        return res.json({
            filename: req.file.originalname,
            headers: table.headers,
            rows: table.rows.slice(0, PREVIEW_ROWS),
            rowCount: table.rows.length,
            mapping: suggestMapping(table.headers),
            fieldKeys: contacts.fieldKeys(),
            quality: columnQuality(table.headers, table.rows, state.config.defaultCountryCode),
        });
    });

    // ------------------------------------------------ campaign import wizard --
    const BAD_CC = 'default country code must be 1-4 digits';
    const ccProblem = (value) => value !== undefined && value !== null && String(value).trim() !== ''
        && !cleanCountryCode(value);

    /** Opens an import session for a parsed sheet and returns what the wizard shows. */
    const sheetPreview = (sheet, filename) => {
        const importId = `imp_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        state.imports.set(importId, { sheet, createdAt: Date.now() });
        // Map keeps insertion order, so the first key is the oldest session.
        while (state.imports.size > 8) state.imports.delete(state.imports.keys().next().value);
        return {
            importId,
            filename,
            headers: sheet.headers,
            columns: sheet.columns,
            rows: sheet.rows,
            total: sheet.total,
            truncated: sheet.truncated,
            guess: guessMapping(sheet.columns, sheet.rows),
        };
    };
    state.sheetPreview = sheetPreview; // storage/routes.js re-opens a stored sheet the same way

    app.post('/campaign/import/preview', upload.single('file'), checkImport, async (req, res) => {
        if (!req.file) return res.status(400).json({ errors: ['no file uploaded'] });
        if (ccProblem(req.body?.countryCode)) return res.status(400).json({ errors: [BAD_CC] });
        let sheet;
        try {
            sheet = await parseSheet(req.file.originalname, req.file.buffer);
        } catch (err) {
            return res.status(400).json({ errors: [`Import failed: ${err.message}`] });
        }
        if (!sheet.headers.length || !sheet.rows.length) {
            return res.status(400).json({ errors: ['the file has no header row or no data rows'] });
        }
        // After validation, so a rejected file is never stored. A repeat is parsed
        // again: the wizard needs a fresh importId, not a second copy on disk.
        let saved;
        try {
            saved = state.storage.saveSheet(req.file, sheet.total);
        } catch (err) {
            if (err instanceof StorageError) return res.status(err.status).json({ errors: [err.message] });
            throw err;
        }
        const { row, duplicate } = saved;
        return res.json({
            ...sheetPreview(sheet, req.file.originalname),
            ...uploadInfo(row, duplicate),
        });
    });

    app.post('/campaign/import/audit', (req, res) => {
        const { importId, mapping, countryCode, autoClean } = req.body ?? {};
        const session = state.imports.get(importId);
        if (!session) return res.status(404).json({ errors: ['import not found - upload the file again'] });
        if (ccProblem(countryCode)) return res.status(400).json({ errors: [BAD_CC] });
        const dedupeDays = Math.max(0, Number(req.body?.dedupeDays) || 0);
        const since = new Date(Date.now() - dedupeDays * 86_400_000).toISOString().replace(/\.\d{3}Z$/, '+00:00');
        const recent = dedupeDays > 0 ? new Set(db.bulkCountsSince(since).keys()) : new Set();
        try {
            const { contacts: valid, issues, counts } = auditRows(session.sheet.rows, session.sheet.columns, mapping, {
                countryCode: countryCode ?? '',
                autoClean: Boolean(autoClean),
                optOuts: new Set(db.getAllOptOuts()),
                recent,
                skipDuplicates: req.body?.skipDuplicates !== false,
            });
            // Every valid number in the sheet goes into the contact book (upsert: re-uploading
            // the same file updates, never duplicates) - but only when asked (`save: true`, sent
            // once the campaign is saved). The composer audits again for every country code or
            // column it tries, and those guesses must not land in the book.
            const saved = req.body?.save === true
                ? contacts.importMany(valid, { source: 'import', normalized: true })
                : null;
            if (saved) addUploaded(db.db, db.tenantId, valid);
            // The route's own topic is `campaign`: open Contacts pages need telling too.
            if (saved && (saved.created || saved.updated)) broadcast(state, { type: 'changed', topic: 'contacts' });
            return res.json({ counts, issues, ...(saved && { saved: { created: saved.created, updated: saved.updated } }),
                valid: valid.map(({ row, phone, name }) => ({ row, phone, name })) });
        } catch (err) {
            if (err instanceof RangeError) return res.status(400).json({ errors: [err.message] });
            throw err;
        }
    });

    // ---------------------------------------------------- Chrome extension --
    // The extension (extension/) sends a dashboard campaign through the user's own WhatsApp Web tab and reports each
    // row to /campaigns/:id/extension/report; this tells its panel how much of the business's cap is left.
    const extensionQuota = () => {
        const kill = state.manager.killSwitch?.();
        if (kill) return { left: 0, reason: kill };
        const cap = state.manager.bulkPolicy?.()?.capRemaining?.() ?? null;
        const quota = state.manager.capBlock?.(true, 'campaign');
        if (quota) return { left: 0, reason: quota };
        if (!cap) return { left: null, reason: null };
        const left = cap.expired ? 0 : cap.left;
        return { left, reason: left <= 0 ? capRefusedText(cap) : `${left} messages left of your ${cap.period} cap of ${cap.cap}.` };
    };

    app.get('/campaign/extension/quota', (req, res) => res.json(extensionQuota()));

    // ------------------------------------------------------- contact book --
    const contactFail = (res, err) => {
        if (err instanceof ContactError) return res.status(err.status).json({ errors: [err.message] });
        throw err;
    };

    /** A filter can arrive as query params or, for anything structured, as JSON. */
    const filterFromQuery = (query) => {
        const filter = {};
        if (query.tags) filter.tags = String(query.tags).split(',').filter(Boolean);
        if (query.anyTags) filter.anyTags = String(query.anyTags).split(',').filter(Boolean);
        if (query.notTags) filter.notTags = String(query.notTags).split(',').filter(Boolean);
        if (query.status) filter.status = query.status;
        if (query.optInStatus) filter.optInStatus = query.optInStatus;
        if (query.source) filter.source = query.source;
        if (query.channel) filter.channel = query.channel;
        if (query.search) filter.search = query.search;
        if (query.optedOut !== undefined) filter.optedOut = query.optedOut === 'true';
        if (query.filter) {
            try {
                Object.assign(filter, JSON.parse(query.filter));
            } catch {
                // A malformed filter narrows nothing rather than failing the read.
            }
        }
        return filter;
    };

    app.get('/contacts', (req, res) => {
        const filter = filterFromQuery(req.query);
        res.json({
            contacts: contacts.find(filter, {
                limit: req.query.limit, offset: req.query.offset, sort: req.query.sort, dir: req.query.dir,
            }),
            total: contacts.count(filter),
            tags: contacts.tags(),
            channels: contacts.channelCounts(),
            fieldKeys: contacts.fieldKeys(),
        });
    });

    // Static paths below must stay above `/contacts/:id`, or ':id' swallows them.
    /** CSV of the given ids, or of everything matching the filter. */
    // GET with `?ids=` for a few; POST { ids } for many, which no longer fit in an address (FEAT13).
    app.post('/contacts/export', (req, res) => exportContacts(req, res, Array.isArray(req.body?.ids) ? req.body.ids.join(',') : ''));
    app.get('/contacts/export', (req, res) => exportContacts(req, res, req.query.ids));
    const exportContacts = (req, res, rawIds) => {
        if (contactRuleOff(res, 'contacts.allowExport')) return undefined;
        const ids = String(rawIds ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
        // `ids` present means "exactly these", even when none of them parse.
        let list = [];
        if (rawIds !== undefined) {
            list = ids.slice(0, MAX_BULK).map((id) => contacts.get(id)).filter(Boolean);
        } else {
            // `find` hands back at most 5000 rows a call: page through, so a big book is not silently cut short.
            const filter = filterFromQuery(req.query);
            for (let offset = 0; offset < 500_000; offset += 5000) {
                const page = contacts.find(filter, { limit: 5000, offset, sort: req.query.sort, dir: req.query.dir });
                list.push(...page);
                if (page.length < 5000) break;
            }
        }
        const stamp = new Date().toISOString().slice(0, 10);
        res.set('content-type', 'text/csv; charset=utf-8');
        res.set('content-disposition', `attachment; filename="contacts-${stamp}.csv"`);
        res.set('cache-control', 'no-store');
        return res.send(contactsToCsv(list));
    };

    // ------------------------------------------------- WhatsApp groups --
    // The members of the groups and communities the linked QR number is in.
    // Only Baileys can read them; the sandbox has no groups.
    const GROUPS_TTL_MS = 60_000;
    /** The groups, fetched at most once a minute per connection: listing then exporting is one call to WhatsApp. */
    const whatsappGroups = async () => {
        const transport = state.transport;
        if (!transport?.isConnected?.() || !transport.supportsGroups) return null;
        const cached = state.groupsCache;
        if (cached?.transport === transport && Date.now() - cached.at < GROUPS_TTL_MS) return cached.groups;
        const groups = await transport.listGroups();
        state.groupsCache = { transport, at: Date.now(), groups };
        return groups;
    };
    const notLinked = (res) => res.status(409).json({ errors: ['Connect a WhatsApp QR number first.'] });
    /** The groups, or null once the reply is sent: 409 with no QR number linked, 502 when WhatsApp would not answer. */
    const groupsOrReply = async (res) => {
        try {
            const groups = await whatsappGroups();
            if (groups) return groups;
            notLinked(res);
        } catch (err) {
            logger.warn('could not read WhatsApp groups', { error: err.message });
            res.status(502).json({ errors: ['WhatsApp did not answer the groups request. Try again in a minute.'] });
        }
        return null;
    };
    /** `all`, or ids picked from the listing; [] when nothing was picked. */
    const pickGroups = (groups, ids, all) => {
        if (all || ids === 'all') return groups;
        const wanted = new Set((Array.isArray(ids) ? ids : String(ids ?? '').split(',')).map((id) => String(id).trim()).filter(Boolean));
        return groups.filter((g) => wanted.has(g.id));
    };
    const communityName = (groups, g) => (g.community ? groups.find((c) => c.id === g.community)?.name ?? '' : '');

    app.get('/contacts/whatsapp-groups', async (req, res) => {
        if (contactRuleOff(res, 'contacts.allowGroupImport')) return undefined;
        const groups = await groupsOrReply(res);
        if (!groups) return undefined;
        // Counts only: the numbers themselves leave through export/import.
        return res.json({
            groups: groups.map((g) => ({
                id: g.id, name: g.name, size: g.size, isCommunity: g.isCommunity,
                community: g.community, communityName: communityName(groups, g),
                members: g.members.length, hidden: g.hidden,
            })),
        });
    });

    app.get('/contacts/whatsapp-groups/export', async (req, res) => {
        if (contactRuleOff(res, 'contacts.allowGroupImport') || contactRuleOff(res, 'contacts.allowExport')) return undefined;
        const groups = await groupsOrReply(res);
        if (!groups) return undefined;
        const picked = pickGroups(groups, req.query.ids);
        if (!picked.length) return res.status(400).json({ errors: ['Pick at least one group.'] });
        const lines = [['phone', 'name', 'group', 'community', 'admin'].map(csvCell).join(',')];
        // WhatsApp gives no member names; a number already in contacts brings its own.
        const nameOf = (phone) => {
            try {
                return contacts.getByPhone(contacts.normalize(phone, true))?.name ?? '';
            } catch {
                return '';
            }
        };
        for (const g of picked) {
            const community = communityName(groups, g);
            for (const m of g.members) {
                lines.push([m.phone, nameOf(m.phone), g.name, community, m.admin ? 'yes' : 'no'].map(csvCell).join(','));
            }
        }
        const stamp = new Date().toISOString().slice(0, 10);
        res.set('content-type', 'text/csv; charset=utf-8');
        res.set('content-disposition', `attachment; filename="whatsapp-groups-${stamp}.csv"`);
        res.set('cache-control', 'no-store');
        // BOM so Excel opens UTF-8 names correctly, as contactsToCsv does.
        return res.send(`﻿${lines.join('\r\n')}\r\n`);
    });

    app.post('/contacts/whatsapp-groups/import', async (req, res) => {
        if (contactRuleOff(res, 'contacts.allowGroupImport')) return undefined;
        const groups = await groupsOrReply(res);
        if (!groups) return undefined;
        const picked = pickGroups(groups, req.body?.ids, req.body?.all === true);
        if (!picked.length) return res.status(400).json({ errors: ['Pick at least one group.'] });
        // One row per number, tagged with every picked group it is in.
        const rows = new Map();
        for (const g of picked) {
            for (const m of g.members) {
                const row = rows.get(m.phone) ?? { phone: m.phone, tags: [] };
                if (g.name && !row.tags.includes(g.name)) row.tags.push(g.name);
                rows.set(m.phone, row);
            }
        }
        // WhatsApp numbers are already international digits.
        const room = contactRoomError([...rows.keys()]);
        if (room) return res.status(403).json({ errors: [room] });
        const saved = contacts.importMany([...rows.values()], { source: 'whatsapp_group', normalized: true, channelId: state.channel?.id });
        return res.json({
            created: saved.created, updated: saved.updated, failed: saved.failed.length,
            hidden: picked.reduce((n, g) => n + g.hidden, 0),
        });
    });

    app.get('/contacts/duplicates', (req, res) => res.json(contacts.duplicates({ limit: req.query.limit })));

    app.post('/contacts/merge', (req, res) => {
        try {
            const { keepId, mergeIds } = req.body ?? {};
            if (!Number.isInteger(Number(keepId)) || Number(keepId) < 1) {
                return res.status(400).json({ errors: ['keepId must be a contact id'] });
            }
            return res.json(contacts.merge(Number(keepId), mergeIds, req.user?.id));
        } catch (err) {
            return contactFail(res, err);
        }
    });

    /** One action over many contacts: `ids`, or a `filter` meaning every match. */
    app.post('/contacts/bulk', (req, res) => {
        try {
            const { ids, filter, action, tags, reason } = req.body ?? {};
            if (reason !== undefined && typeof reason !== 'string') {
                return res.status(400).json({ errors: ['reason must be text'] });
            }
            if (tags !== undefined && !Array.isArray(tags)) {
                return res.status(400).json({ errors: ['tags must be a list'] });
            }
            let list = ids;
            if (list === undefined && filter && typeof filter === 'object' && !Array.isArray(filter)) {
                // Every match, read before anything changes (an opt-out or delete takes rows out of the filter), then
                // done MAX_BULK at a time: "Opt out all 25,000" opts out 25,000, not the first 10,000 (FEAT4).
                const all = contacts.idsFor(filter, -1);
                if (!all.length && BULK_ACTIONS.includes(action)) return res.json({ action, affected: 0, missing: [] });
                const total = { action, affected: 0, missing: [] };
                for (let at = 0; at < all.length; at += MAX_BULK) {
                    const part = contacts.bulk(all.slice(at, at + MAX_BULK), action, { tags, reason, userId: req.user?.id });
                    total.affected += part.affected;
                    total.missing.push(...part.missing);
                }
                return res.json(total);
            }
            if (!Array.isArray(list)) return res.status(400).json({ errors: ['ids must be a list of contact ids'] });
            return res.json(contacts.bulk(list, action, { tags, reason, userId: req.user?.id }));
        } catch (err) {
            return contactFail(res, err);
        }
    });

    app.post('/contacts', (req, res) => {
        try {
            // Look up by the stored form, not by whatever the caller typed.
            const existed = req.body?.phone ? contacts.getByPhone(contacts.normalize(req.body.phone)) : null;
            const room = existed ? null : contactRoomError([contacts.normalize(req.body?.phone)]);
            if (room) return res.status(403).json({ errors: [room] });
            // An opt-in made here is the operator's: the proof names who, and is never taken from the body.
            const input = { ...req.body, consent: { source: 'manual', userId: req.user?.id } };
            // The Add form sends blank name/email for a number already saved: that must not erase them (PUT edits).
            if (existed) for (const key of ['name', 'email']) if (input[key] === '') delete input[key];
            const contact = contacts.upsert(input);
            return res.status(existed ? 200 : 201).json({ contact });
        } catch (err) {
            return contactFail(res, err);
        }
    });

    app.get('/contacts/:id', (req, res) => {
        const contact = contacts.get(req.params.id);
        if (!contact) return res.status(404).json({ errors: ['contact not found'] });
        return res.json({ contact });
    });

    app.put('/contacts/:id', (req, res) => {
        const existing = contacts.get(req.params.id);
        if (!existing) return res.status(404).json({ errors: ['contact not found'] });
        try {
            // Replace rather than merge: a PUT from an edit form means "this is
            // the contact now", including any tag the user removed.
            return res.json({ contact: contacts.upsert({
                ...req.body, phone: existing.phone, consent: { source: 'manual', userId: req.user?.id },
            }, { merge: false }) });
        } catch (err) {
            return contactFail(res, err);
        }
    });

    app.delete('/contacts/:id', (req, res) => {
        try {
            return res.json({ deleted: contacts.remove(req.params.id).id });
        } catch (err) {
            return contactFail(res, err);
        }
    });

    app.post('/contacts/:id/tags', (req, res) => {
        try {
            const { add = [], remove = [] } = req.body ?? {};
            if (!Array.isArray(add) || !Array.isArray(remove)) {
                return res.status(400).json({ errors: ['add and remove must be lists of tags'] });
            }
            let contact = add.length ? contacts.addTags(req.params.id, add) : contacts.get(req.params.id);
            if (!contact) return res.status(404).json({ errors: ['contact not found'] });
            if (remove.length) contact = contacts.removeTags(req.params.id, remove);
            return res.json({ contact });
        } catch (err) {
            return contactFail(res, err);
        }
    });

    app.get('/contacts/:id/timeline', (req, res) => {
        try {
            return res.json({ timeline: contacts.timeline(req.params.id, { limit: Number(req.query.limit) || 100 }) });
        } catch (err) {
            return contactFail(res, err);
        }
    });

    /** Opt out or back in: writes `opt_outs` and `opt_in_status` together; back in also writes `opt_ins` proof. */
    app.post('/contacts/:id/consent', (req, res) => {
        const { optedOut, reason } = req.body ?? {};
        if (typeof optedOut !== 'boolean') return res.status(400).json({ errors: ['optedOut must be true or false'] });
        if (reason !== undefined && typeof reason !== 'string') return res.status(400).json({ errors: ['reason must be text'] });
        try {
            return res.json({ contact: contacts.setOptOut(req.params.id, optedOut, reason, req.user?.id) });
        } catch (err) {
            return contactFail(res, err);
        }
    });

    // ------------------------------------------------------------ segments --
    app.get('/segments', (req, res) => res.json({ segments: contacts.listSegments() }));

    app.post('/segments', (req, res) => {
        try {
            const segment = contacts.saveSegment(req.body ?? {});
            return res.status(201).json({ segment, count: contacts.count(segment.filter) });
        } catch (err) {
            return contactFail(res, err);
        }
    });

    app.put('/segments/:id', (req, res) => {
        try {
            const segment = contacts.saveSegment({ ...req.body, id: req.params.id });
            return res.json({ segment, count: contacts.count(segment.filter) });
        } catch (err) {
            return contactFail(res, err);
        }
    });

    app.delete('/segments/:id', (req, res) => {
        try {
            contacts.deleteSegment(req.params.id);
            return res.json({ deleted: Number(req.params.id) });
        } catch (err) {
            return contactFail(res, err);
        }
    });

    app.get('/segments/:id/contacts', (req, res) => {
        try {
            return res.json({ contacts: contacts.segmentContacts(req.params.id, { limit: req.query.limit }) });
        } catch (err) {
            return contactFail(res, err);
        }
    });

    // ------------------------------------------------------------ templates --
    const templateFail = (res, err) => {
        if (err instanceof TemplateError) return res.status(err.status).json({ errors: [err.message] });
        throw err;
    };

    app.get('/templates', (req, res) => res.json({
        templates: templates.list({ type: req.query.type, channelId: req.query.channel, category: req.query.category }),
    }));

    // A header media id must name an upload we can actually attach; one that
    // was already on the template is left alone so an unrelated edit still saves.
    const templateMediaMissing = (body, current = null) => {
        const id = body?.headerMediaId;
        return Boolean(id) && id !== current?.headerMediaId && !state.media.get(id);
    };

    // Platform template rules (templates/policy.js). Legacy limits.maxTemplates and
    // templates.maxTemplates both apply: the lower cap wins.
    const templateCapError = () => {
        const cap = tighterCap(limits().maxTemplates, state.platformPolicy()['templates.maxTemplates']);
        return cap !== null && templates.list().length >= cap
            ? `Your plan allows ${cap} templates. Delete one or ask the platform admin to raise it.` : null;
    };
    const templateRuleFail = (res, draft) => {
        const problem = templateRuleProblem(draft, {
            policy: state.platformPolicy(), limits: limits(), media: (id) => state.media.get(id),
        });
        return problem ? res.status(400).json({ errors: [problem.message], rule: problem.rule }) : null;
    };
    // New or reworded templates go (back) to the review queue when the policy asks for one.
    // templates.autoApproveBelowSpam lets a clean-looking one skip the wait.
    const queueForReview = (template) => {
        const policy = state.platformPolicy();
        if (!needsReview(policy, template)) return template;
        const auto = Number(policy['templates.autoApproveBelowSpam']) || 0;
        const { score } = spamScore(template);
        return auto > 0 && score <= auto
            ? templates.setReview(template.id, 'approved', `Approved by itself: spam score ${score}`)
            : templates.setReview(template.id, 'pending');
    };

    app.post('/templates', (req, res) => {
        const capError = templateCapError();
        if (capError) return res.status(403).json({ errors: [capError], rule: 'maxTemplates' });
        if (templateRuleFail(res, req.body ?? {})) return undefined;
        if (templateMediaMissing(req.body)) return res.status(400).json({ errors: ['header media not found - upload it again'] });
        // The store saves half-written drafts on purpose; the API is the gate.
        const problems = validateTemplate(req.body ?? {});
        if (problems.length && req.query.draft !== 'true') return res.status(400).json({ errors: problems });
        try {
            return res.status(201).json({ template: queueForReview(templates.create(req.body ?? {})), warnings: problems });
        } catch (err) {
            return templateFail(res, err);
        }
    });

    /** Live spam score for the editor, with the limit it is judged against. */
    app.post('/templates/spam-score', (req, res) => res.json({
        ...spamScore(req.body ?? {}), limit: state.platformPolicy()['templates.maxSpamScore'] ?? 100,
    }));

    // Starter library (templates/library.js): read-only here, curated by super admins.
    app.get('/templates/library', (req, res) => res.json({ starters: listLibrary(db.db) }));

    app.post('/templates/library/:entryId/copy', (req, res) => {
        try {
            const entry = getLibraryEntry(db.db, req.params.entryId);
            const draft = { name: String(req.body?.name ?? '').trim() || entry.name, body: entry.body, category: entry.category };
            const capError = templateCapError();
            if (capError) return res.status(403).json({ errors: [capError], rule: 'maxTemplates' });
            if (templateRuleFail(res, draft)) return undefined;
            return res.status(201).json({ template: queueForReview(templates.create(draft)) });
        } catch (err) {
            return templateFail(res, err);
        }
    });

    app.get('/templates/:id', (req, res) => {
        const template = templates.get(req.params.id);
        if (!template) return res.status(404).json({ errors: ['template not found'] });
        return res.json({
            template,
            versions: templates.versions(template.id),
            compatibility: templates.compatibility(template, state.channel),
        });
    });

    app.put('/templates/:id', (req, res) => {
        const current = templates.get(req.params.id);
        if (templateRuleFail(res, { ...current, ...req.body })) return undefined;
        if (templateMediaMissing(req.body, current)) return res.status(400).json({ errors: ['header media not found - upload it again'] });
        // Variables follow the body unless the caller sends them: an edit that adds a
        // placeholder must not be checked against the old declared list.
        const problems = validateTemplate({ ...current, ...req.body, variables: req.body?.variables });
        if (problems.length && req.query.draft !== 'true') return res.status(400).json({ errors: problems });
        try {
            const updated = templates.update(req.params.id, req.body ?? {});
            const changed = ['body', 'interactive', 'headerMediaId', 'templateType']
                .some((key) => JSON.stringify(updated[key]) !== JSON.stringify(current?.[key]));
            return res.json({ template: changed ? queueForReview(updated) : updated });
        } catch (err) {
            return templateFail(res, err);
        }
    });

    app.delete('/templates/:id', (req, res) => {
        try {
            templates.remove(req.params.id);
            return res.json({ deleted: Number(req.params.id) });
        } catch (err) {
            return templateFail(res, err);
        }
    });

    app.post('/templates/:id/revert', (req, res) => {
        try {
            return res.json({ template: templates.revert(req.params.id, req.body?.version) });
        } catch (err) {
            return templateFail(res, err);
        }
    });

    /**
     * With `contactId`: the message exactly as that contact gets it (the editor may send its unsaved `body`; id
     * `draft` previews a template not saved yet), its own missing variables, and how many contacts lack each one.
     */
    app.post('/templates/:id/preview', (req, res) => {
        try {
            const contactId = req.body?.contactId;
            if (contactId != null) {
                const contact = contacts.get(contactId);
                if (!contact) return res.status(404).json({ errors: ['contact not found'] });
                const saved = req.params.id === 'draft' ? null : templates.get(req.params.id);
                if (!saved && req.params.id !== 'draft') return res.status(404).json({ errors: ['template not found'] });
                const body = typeof req.body?.body === 'string' ? req.body.body : saved.body;
                const context = contactContext({ ...contact, extra: contact.customFields });
                const keys = usedInTemplate(body).filter((key) => key !== 'phone');
                return res.json({
                    body: personalize(body, context),
                    missing: keys.filter((key) => context[key] === undefined || context[key] === null || context[key] === ''),
                    missingCounts: Object.fromEntries(keys.map((key) => [key, contacts.missingCount(key)])),
                });
            }
            return res.json(templates.preview(req.params.id, req.body?.context ?? {}));
        } catch (err) {
            return templateFail(res, err);
        }
    });

    // ------------------------------------------------------------ workflows --
    const workflowFail = (res, err) => {
        if (err instanceof WorkflowError) return res.status(err.status ?? 400).json({ errors: [err.message] });
        throw err;
    };

    app.get('/workflows', (req, res) => res.json({ workflows: workflows.list({ status: req.query.status }) }));

    app.post('/workflows', (req, res) => {
        try {
            return res.status(201).json({ workflow: workflows.create(req.body ?? {}) });
        } catch (err) {
            return workflowFail(res, err);
        }
    });

    app.get('/workflows/:id', (req, res) => {
        const workflow = workflows.get(req.params.id);
        if (!workflow) return res.status(404).json({ errors: ['workflow not found'] });
        return res.json({ workflow, versions: workflows.versions(workflow.id) });
    });

    app.put('/workflows/:id', (req, res) => {
        try {
            return res.json({ workflow: workflows.update(req.params.id, req.body ?? {}) });
        } catch (err) {
            return workflowFail(res, err);
        }
    });

    app.delete('/workflows/:id', (req, res) => {
        try {
            workflows.remove(req.params.id);
            return res.json({ deleted: Number(req.params.id) });
        } catch (err) {
            return workflowFail(res, err);
        }
    });

    app.get('/workflows/:id/runs', (req, res) => res.json({
        runs: workflows.listRuns({ workflowId: Number(req.params.id), status: req.query.status, limit: 200 }),
    }));

    app.get('/workflow-runs/:runId', (req, res) => {
        const run = workflows.getRun(req.params.runId);
        if (!run) return res.status(404).json({ errors: ['run not found'] });
        return res.json({ run, steps: workflows.runSteps(run.runId ?? req.params.runId) });
    });

    app.post('/workflow-runs/:runId/retry', async (req, res) => {
        try {
            return res.json({ run: await engine.retry(req.params.runId) });
        } catch (err) {
            return workflowFail(res, err);
        }
    });

    app.post('/workflow-runs/:runId/stop', (req, res) => {
        try {
            return res.json({ run: engine.stop(req.params.runId) });
        } catch (err) {
            return workflowFail(res, err);
        }
    });

    /** The external event entry point: this is what starts a workflow. */
    app.post('/events', async (req, res) => {
        try {
            const runs = await engine.dispatch({ ...req.body, tenantId: db.tenantId, channelId: state.channel.id });
            return res.status(202).json({ runs: runs.map((r) => r.runId ?? r.run?.runId ?? null) });
        } catch (err) {
            return workflowFail(res, err);
        }
    });

    // ------------------------------------------------------------- jobs ------
    app.get('/jobs', (req, res) => res.json({
        jobs: jobs.list({ status: req.query.status, kind: req.query.kind, limit: 200 }),
        dead: jobs.listDead({ limit: 50 }),
        stats: jobs.stats(),
    }));

    app.post('/jobs/:id/retry', (req, res) => {
        const job = jobs.retryDead(req.params.id);
        if (!job) return res.status(404).json({ errors: ['job not found'] });
        return res.json({ job });
    });

    app.delete('/jobs/:id', (req, res) => {
        const job = jobs.cancel(req.params.id);
        if (!job) return res.status(404).json({ errors: ['job not found'] });
        return res.json({ cancelled: job.id });
    });

    // Feature routers. Each module owns its own routes and is mounted here, so
    // adding a feature is one import and one line rather than another thousand
    // lines in this file.
    for (const mount of FEATURE_ROUTERS) app.use(mount({ db, state }));

    app.post('/contacts/preview', (req, res) => {
        const { template = '', contact = {} } = req.body ?? {};
        const context = {
            name: contact.name ?? '', phone: contact.phone ?? '', ...(contact.extra ?? {}),
        };
        res.json({
            preview: personalize(template, context),
            previews: Array.from({ length: 3 }, () => personalize(template, context)),
        });
    });

    // --------------------------------------------------- payment reminders --
    app.post('/payment-reminders/import', upload.single('file'), checkImport, async (req, res) => {
        if (!req.file) return res.status(400).json({ errors: ['no file uploaded'] });
        try {
            const result = await importPaymentReminders(
                req.file.originalname, req.file.buffer, state.config.defaultCountryCode);
            // Every row is kept as a due (paymentDues.js), and its message is made in the business's words.
            return res.json({ ...result, saved: await recordDues(state, result.reminders, { render: true }) });
        } catch (err) {
            return res.status(400).json({ errors: [`Payment reminder import failed: ${err.message}`] });
        }
    });

    app.post('/payment-reminders/send', async (req, res) => {
        const { reminders = [] } = req.body ?? {};
        if (!Array.isArray(reminders) || reminders.length === 0) {
            return res.status(400).json({ errors: ['no payment reminders'] });
        }
        // The platform's cap on one send (paymentReminders.maxPerSend, policy/modules.js).
        const perSend = ruleCap(state.platformPolicy(), 'paymentReminders.maxPerSend');
        if (perSend !== null && reminders.length > perSend) {
            return res.status(403).json({ errors: [`Your plan sends up to ${perSend} reminders at a time. Split the sheet and send the rest after.`] });
        }
        if (!state.transport?.isConnected?.()) {
            return res.status(409).json({ errors: ['Connect a transport first.'] });
        }

        const rows = [];
        const errors = [];
        reminders.forEach((input, index) => {
            const row = Number(input?.rowNumber) || index + 1;
            let phone;
            try {
                phone = normalizePhone(input?.phone, state.config.defaultCountryCode);
            } catch (err) {
                if (!(err instanceof PhoneError)) throw err;
                errors.push(`Row ${row}: ${err.message}`);
                return;
            }
            if (input?.remaining === undefined || input?.remaining === null || String(input.remaining).trim() === '') {
                errors.push(`Row ${row}: missing remaining payment amount`);
                return;
            }
            rows.push({
                rowNumber: row,
                name: String(input?.name ?? '').trim(),
                phone,
                remaining: String(input.remaining).trim(),
                dueDate: String(input?.dueDate ?? '').trim(),
                invoiceId: String(input?.invoiceId ?? '').trim(),
                message: String(input?.message ?? '').trim(),
                finalMessage: String(input?.finalMessage ?? '').trim(),
            });
        });
        if (errors.length) return res.status(400).json({ errors });
        if (!rows.length) return res.status(400).json({ errors: ['no valid payment reminders'] });
        const busy = state.campaigns?.busyWith(null);
        if (busy) return res.status(409).json({ errors: [busyText(busy, 'send')] });
        // paymentReminders.maxPerMonth (policy/paymentReminders.js): sends by hand and automatic ones together.
        const dueStore = new DueStore(db);
        const overMonth = monthCapError(state, rows.length, dueStore);
        if (overMonth) return res.status(403).json({ errors: [overMonth] });

        await recordDues(state, rows, { sent: true });
        // A fresh run, but a reply or quick send still waiting is someone's message: it keeps its place.
        const result = manager.enqueueContacts(remindersToContacts(rows), '{final_message}', { onePerNumber: true, reset: { keepOneOff: true } });
        manager.start();
        dueStore.addSent(result.queued ?? rows.length);
        return res.json(result);
    });

    // -------------------------------------------------------------- media --
    app.post('/media/upload', mediaUpload.single('file'), async (req, res) => {
        if (!req.file) return res.status(400).json({ errors: ['no file uploaded'] });
        const badContent = mediaContentError(req.file);
        if (badContent) return res.status(400).json({ errors: [badContent] });
        // Policy templates.maxMediaMb vs the platform's fixed 10 MB (templates/policy.js): the lower wins.
        const maxMb = stricterCap(state.platformPolicy()['templates.maxMediaMb'], MAX_UPLOAD_MB);
        if (maxMb && req.file.size > maxMb * 1024 * 1024) {
            return res.status(413).json({ errors: [`Files can be up to ${maxMb} MB on your plan.`] });
        }
        if (!ALLOWED_MEDIA_TYPES.has(req.file.mimetype)) {
            return res.status(400).json({ errors: [`unsupported media type: ${req.file.mimetype}`] });
        }
        // After validation, so a rejected file is never stored. The same bytes
        // again hand back the earlier upload instead of writing another copy.
        const sha256 = sha256Of(req.file.buffer);
        const reused = state.storage.reuseMedia(sha256);
        if (reused) {
            return res.status(200).json({ ...mediaMetadata(reused.media), ...uploadInfo(reused.row, true) });
        }
        let release;
        try {
            release = state.storage.reserve(req.file.size); // the plan's storage quota, held until the row is in
        } catch (err) {
            if (err instanceof StorageError) return res.status(err.status).json({ errors: [err.message] });
            throw err;
        }
        const mediaId = `med_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const filename = safeName(req.file.originalname);
        const storedName = `${mediaId}_${filename}`;
        const filePath = path.join(UPLOAD_DIR, storedName);
        let stored;
        try {
            await fs.promises.mkdir(UPLOAD_DIR, { recursive: true });
            await fs.promises.writeFile(filePath, req.file.buffer);
            state.media.claim(mediaId);
            stored = state.storage.add({
                kind: 'media', sha256, name: filename, mimetype: req.file.mimetype, size: req.file.size, storedName, mediaId,
            });
        } catch (err) {
            return res.status(500).json({ errors: [`Media upload failed: ${err.message}`] });
        } finally {
            release();
        }
        // An identical upload finished while this one was writing: keep theirs, drop ours.
        const winner = !stored.created && stored.row.kind === 'media' ? state.storage.reuseMedia(sha256) : null;
        if (winner) {
            await fs.promises.rm(filePath, { force: true });
            fs.rmSync(path.join(UPLOAD_DIR, `${mediaId}.tenant`), { force: true });
            return res.status(200).json({ ...mediaMetadata(winner.media), ...uploadInfo(winner.row, true) });
        }
        const media = {
            mediaId,
            filename,
            mimetype: req.file.mimetype,
            size: req.file.size,
            filePath, // no buffer: the registry outlives the request, and the transport sends from the path
            url: `/api/media/${mediaId}`,
        };
        state.media.set(mediaId, media);
        return res.status(201).json({ ...mediaMetadata(media), ...uploadInfo(stored.row, false) });
    });

    app.get('/media/:mediaId', (req, res) => {
        const media = state.media.get(req.params.mediaId);
        if (!media) return res.status(404).json({ errors: ['media not found'] });
        return res.type(media.mimetype).download(media.filePath, media.filename);
    });

    // ----------------------------------------------------------- campaign --
    app.post('/campaign/start', (req, res) => {
        // `audience` is the request's contact list; `contacts` is the store.
        const {
            contacts: audience = [], segmentId = null, template = '',
            onePerNumber = true, mediaId = null,
        } = req.body ?? {};
        const ownText = (c) => String(c?.extra?.message ?? c?.extra?.custom_message ?? '').trim();
        if (!segmentId && !Array.isArray(audience)) return res.status(400).json({ errors: ['contacts must be a list of { name, phone }'] });
        if (!template
            && !(Array.isArray(audience) && audience.length && audience.every(ownText))) {
            return res.status(400).json({ errors: ['message is required'] });
        }

        // A segment is resolved at send time, so the audience is whoever
        // matches now rather than whoever matched when it was saved.
        let list = audience;
        if (segmentId) {
            try {
                list = contacts.segmentContacts(segmentId, { limit: 5000 })
                    .filter((contact) => contact.messageable)
                    .map((contact) => ({ name: contact.name, phone: contact.phone, extra: contact.customFields }));
            } catch (err) {
                return contactFail(res, err);
            }
        }
        if (!list.length) {
            return res.status(400).json({ errors: [segmentId ? 'that segment is empty' : 'no contacts'] });
        }
        const cap = limits().maxContactsPerCampaign;
        if (cap && list.length > cap) {
            return res.status(403).json({ errors: [`A campaign can reach ${cap} contacts on your plan; this one has ${list.length}.`] });
        }
        const banned = bannedIn([template, ...list.map(ownText)].join(' '));
        if (banned) return res.status(400).json({ errors: [banned] });
        let interactive;
        let replyRules;
        try {
            interactive = normalizeInteractive(req.body?.interactive);
            replyRules = normalizeReplyRules(req.body?.replyRules);
        } catch (err) {
            if (err instanceof InteractiveError) return res.status(400).json({ errors: [err.message] });
            throw err;
        }
        if (!state.transport?.isConnected?.()) {
            return res.status(409).json({ errors: ['Connect a transport first.'] });
        }
        const media = mediaId ? state.media.get(mediaId) : null;
        if (mediaId && !media) return res.status(404).json({ errors: ['media not found'] });
        // The reset below would drop another run's waiting rows for good (left QUEUED in history): refuse instead.
        const busy = state.campaigns?.busyWith(null);
        if (busy) return res.status(409).json({ errors: [busyText(busy, 'send')] });
        // `reset` lands after enqueueContacts' own refusals: a refused start keeps whatever is queued. Replies and
        // quick sends still waiting keep their place.
        const result = manager.enqueueContacts(list, template, {
            reset: { keepOneOff: true }, onePerNumber, media, interactive,
            // Bulk Campaigns v2: per-variable fallback text and the speed preset.
            fallbacks: req.body?.fallbacks ?? null, pacing: req.body?.pacing ?? 'balanced',
        });
        // Reply rules are keyed by the id the manager just generated.
        if (replyRules.length) state.interactions.setRules(result.campaignId, replyRules);
        manager.start();
        return res.json({ ...result, segmentId, audience: list.length, replyRules });
    });

    /** Bulk Campaigns v2: change the live run's speed preset (safe / balanced / fast). */
    app.post('/campaign/speed', (req, res) => {
        const pacing = req.body?.pacing;
        if (!PACING_PRESETS.includes(pacing)) {
            return res.status(400).json({ errors: [`pacing must be one of ${PACING_PRESETS.join(', ')}`] });
        }
        manager.setPace(pacing);
        return res.json({ stats: manager.statsSnapshot() });
    });

    app.post('/campaign/:action', (req, res) => {
        const { action } = req.params;
        if (!['pause', 'resume', 'stop'].includes(action)) {
            return res.status(404).json({ errors: [`unknown action: ${action}`] });
        }
        // The run belongs to a saved campaign ('camp-7'): act through its record, so the
        // Campaigns page shows the same paused / running / cancelled state as the engine.
        const id = Number(String(manager.campaignId ?? '').replace(/^camp-/, ''));
        const record = Number.isInteger(id) && id > 0 ? state.campaigns?.get(id) : null;
        // A resume the engine turns down (a business cap, today's limit) is a 409 with its reason, not a 200 that
        // leaves the run paused while the page reads "resumed".
        const refused = () => res.status(409).json({
            errors: [manager.resumeRefusal ?? `Daily limit of ${manager.quota.limit} reached - resume after midnight.`],
            stats: manager.statsSnapshot(),
        });
        // Not connected: every message would fail at once. A number that comes back carries a held run on by itself.
        if (action === 'resume' && !state.transport?.isConnected?.()) {
            return res.status(409).json({ errors: [NOT_CONNECTED], stats: manager.statsSnapshot() });
        }
        if (record && ['running', 'paused'].includes(record.status)) {
            const store = state.campaigns;
            try {
                if (action === 'stop') store.cancel(id);
                else if (action === 'pause' && record.status === 'running') store.pause(id);
                else if (action === 'resume' && record.status === 'paused') store.resume(id);
                // A record still `running` while the engine holds it (a cap hold): the engine has the say.
                else if (manager[action]() === false) return refused();
            } catch (err) {
                if (!err.status) throw err;
                return res.status(err.status).json({ errors: [err.message], stats: manager.statsSnapshot() });
            }
            return res.json({ stats: manager.statsSnapshot() });
        }
        if (manager[action]() === false && action === 'resume') return refused();
        return res.json({ stats: manager.statsSnapshot() });
    });

    /** Today's limit and rest window, and the block / report rate with who and when. */
    app.get('/safety/health', (req, res) => {
        const health = manager.healthStatus();
        const safety = manager.safetyStatus();
        return res.json({ health, safety, causes: banCauses(health, safety) });
    });

    /** What gets numbers banned, each against its line: bad at or above it, warn from half of it. */
    const banCauses = (health, safety) => {
        const p = deps.platformPolicy?.() ?? {};
        const at = (ms) => new Date(Date.now() - ms).toISOString().replace(/\.\d{3}Z$/, '+00:00');
        const q = db.channelQuality(at(7 * 86_400_000), at(86_400_000));
        const level = (value, limit) => (!limit ? 'ok' : value >= limit ? 'bad' : value >= limit / 2 ? 'warn' : 'ok');
        const reportLimit = p['channels.banGuardReports'] ?? 0;
        const sent24 = q.sent24 + q.failed24;
        const failPct = sent24 ? Math.round((q.failed24 / sent24) * 100) : 0;
        const optOutPct = q.sent7 ? Math.round((q.optOuts7 / q.sent7) * 1000) / 10 : 0;
        const optIn = Boolean(manager.bulkPolicy?.().requireOptIn);
        // A QR number's level also watches messages to strangers and the reply rate (campaign/humanize.js levelFor).
        const levels = [];
        if (safety.budgets) {
            const { newChats } = safety.budgets;
            const { reached, replied } = manager.quota.allowance().replies;
            const replyPct = reached ? Math.round((replied / reached) * 1000) / 10 : 0;
            // The reply brake's own lines (policy sending.replyMinReached / replyMinPercent), not the built-in ones.
            const { replyMinReached: minReached, replyMinPercent: minPct } = manager.quota.tables().brakes;
            levels.push(
                { key: 'newchats', label: 'New chats today', level: level(newChats.used, newChats.limit),
                  value: `${newChats.used} of ${newChats.limit}`,
                  hint: 'People who never chatted with this number. WhatsApp watches messages to strangers most closely.' },
                { key: 'replies', label: 'Replies (48h)',
                  level: reached < minReached ? 'ok' : replyPct < minPct ? 'bad' : replyPct < minPct * 2 ? 'warn' : 'ok',
                  value: `${replied} of ${reached} people replied (${replyPct}%)`,
                  hint: `Below ${minPct}% once ${minReached} or more people were reached halves bulk sending. Replies show WhatsApp the messages are wanted.` },
            );
        }
        return [
            { key: 'reports', label: 'Spam reports', level: level(health.reports, reportLimit),
              value: reportLimit ? `${health.reports} of ${reportLimit} this week` : `${health.reports} this week`,
              hint: 'People who replied that your message was spam. Reaching the limit pauses the number.' },
            { key: 'blocks', label: 'Likely blocks', level: level(health.blockRatePercent, health.pauseAtPercent),
              value: `${health.blocks} this week (${health.blockRatePercent}% of sent)`,
              // Judged as manager.scanHealth does: once, at 48 hours (BLOCK_SUSPECT_AFTER_SECONDS).
              hint: 'Messages still on one tick 48 hours after sending, from people who stayed silent while others got theirs. Blocks and reports together pause a running campaign.' },
            { key: 'optouts', label: 'Opt-outs', level: level(optOutPct, OPT_OUT_WARN_PERCENT),
              value: `${q.optOuts7} this week (${optOutPct}% of sent)`,
              hint: 'People who asked to stop. Many opt-outs mean the list is not wanted.' },
            { key: 'failed', label: 'Failed sends (24h)',
              level: sent24 < (p['channels.banGuardMinSample'] ?? 0) ? 'ok' : level(failPct, p['channels.banGuardFailurePct'] ?? 0),
              value: `${q.failed24} of ${sent24} (${failPct}%)`,
              hint: 'Many failures to numbers that are not on WhatsApp look like guessing numbers.' },
            { key: 'volume', label: 'Sent today', level: level(safety.used, safety.limit),
              value: safety.limit ? `${safety.used} of ${safety.limit}` : `${safety.used}`,
              hint: 'Sending more than the daily limit is a common reason for a ban.' },
            { key: 'optin', label: 'Opt-in required', level: optIn ? 'ok' : 'warn', value: optIn ? 'On' : 'Off',
              hint: 'Messaging only people who agreed to hear from you is the best protection.' },
            ...levels,
        ];
    };

    app.get('/campaign/stats', (req, res) => res.json({ stats: manager.statsSnapshot() }));

    /** Who goes out next, in the worker's own order (the progress card's "up next"). */
    app.get('/campaign/queue', (req, res) => res.json({
        // `campaign`: that saved campaign's next ones only, so each island card lists its own however the queue is ordered.
        next: manager.upNext(Math.min(20, Math.max(1, Number(req.query.limit) || 5)), Number(req.query.campaign) || null),
        pending: manager.queue.pending,
        // Seconds until this number sends again: the card's countdown when the page streams another number.
        waitingSeconds: Math.max(0, Math.round(((manager.waitingUntil ?? 0) - Date.now()) / 1000)),
    }));

    /** Phase 3 queue observability: depth, what is in it, and how it is going. */
    app.get('/queue', (req, res) => res.json({ queue: messages.snapshot() }));

    // ------------------------------------------------------------- inbox --
    app.get('/inbox/messages', (req, res) => {
        res.json({ messages: db.getInboundMessages({
            sender: req.query.sender || null,
            limit: Number(req.query.limit) || 100,
        }) });
    });

    app.get('/inbox/conversations', (req, res) => {
        res.json({ conversations: db.getConversations() });
    });

    app.post('/inbox/mark-read', (req, res) => {
        const { sender } = req.body ?? {};
        if (!sender) return res.status(400).json({ errors: ['sender is required'] });
        return res.json({ updated: db.markInboundRead(sender) });
    });

    // Auto-replies: autoreply/routes.js (mounted with FEATURE_ROUTERS).

    // ---------------------------------------------------------- opt-outs --
    app.get('/optouts', (req, res) => {
        res.json({ optouts: db.getOptOuts() });
    });

    app.post('/optouts', (req, res) => {
        const { phone, reason = 'manual' } = req.body ?? {};
        if (!phone) return res.status(400).json({ errors: ['phone is required'] });
        let normalized;
        try {
            normalized = normalizePhone(phone, state.config.defaultCountryCode);
        } catch (err) {
            if (!(err instanceof PhoneError)) throw err;
            return res.status(400).json({ errors: [err.message] });
        }
        return res.status(201).json({ optout: db.addOptOut(normalized, reason) });
    });

    app.delete('/optouts/:phone', (req, res) => {
        let normalized;
        try {
            normalized = normalizePhone(req.params.phone, state.config.defaultCountryCode);
        } catch (err) {
            if (!(err instanceof PhoneError)) throw err;
            return res.status(400).json({ errors: [err.message] });
        }
        return res.json({ deleted: db.removeOptOut(normalized) });
    });

    // ------------------------------------------------------------- safety --
    app.get('/safety', (req, res) => {
        const batch = Number(req.query.contacts) || 0;
        const preset = PACING_PRESETS.includes(req.query.pacing) ? req.query.pacing : undefined;
        res.json({ safety: manager.safetyStatus(batch, preset) });
    });

    // ------------------------------------------------------------ history --
    app.get('/history', (req, res) => {
        const status = req.query.status && req.query.status !== 'ALL' ? req.query.status : null;
        const recipient = req.query.recipient || null;
        const sig = db.historySignature({ status, recipient });
        const signature = `${sig.count}:${sig.last}:${sig.mix}`;
        // The browser sends back the signature it already has: same answer
        // means no rows are shipped at all.
        if (req.query.signature === signature) {
            return res.status(204).end();
        }
        return res.json({
            // Rows written before errors were made readable still hold raw text.
            records: db.history({ limit: Math.min(Number(req.query.limit) || 1000, 5000), status, recipient })
                .map((r) => (r.error ? { ...r, error: friendlyError(r.error) } : r)),
            counts: db.countsByStatus(),
            signature,
        });
    });

    // ---------------------------------------------------------------- SSE --
    app.get('/events', (req, res) => {
        // No idle timeout and TCP keep-alive: the stream is meant to sit quiet for minutes.
        req.socket.setTimeout(0);
        req.socket.setKeepAlive(true, 30000);
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        });
        res.write(`event: hello\ndata: ${JSON.stringify(connectionState(state))}\n\n`);
        // Re-checked while the stream is open (pruneRevokedStreams): disabling a user or signing them out ends it.
        res.sessionToken = req.token;
        state.clients.add(res);

        const cleanup = () => {
            clearInterval(keepAlive);
            state.clients.delete(res);
        };

        res.on('error', cleanup);
        req.on('error', cleanup);
        req.on('close', cleanup);

        // Proxies drop an idle stream; a comment every 25s keeps it open.
        const keepAlive = setInterval(() => {
            if (res.writableEnded || res.destroyed) {
                cleanup();
                return;
            }
            res.write(': ping\n\n', (err) => {
                if (err) cleanup();
            });
        }, 25000);
    });

    // Phase 18: the gauge reads the live queue rather than being pushed to.
    registerQueue(channel.id, () => manager.queue.pending);

    return { router: app, state };
}

/**
 * Move the tenant's root login folder (`root`, shared by the default number before each number had its
 * own) into the default number's folder, once. Returns the folder to use: `own`, or `root` when the move
 * failed, so the number keeps its login rather than asking for a new QR scan.
 */
export function adoptRootSession(root, own) {
    if (!root || root === own || fs.existsSync(own) || !fs.existsSync(root)) return own;
    try {
        fs.mkdirSync(path.dirname(own), { recursive: true });
        fs.renameSync(root, own);
        logger.info('moved the default number login into its own folder', { to: own });
        return own;
    } catch (err) {
        logger.warn('could not move the default number login folder; using the shared one', { error: err.message });
        return root;
    }
}

/**
 * One tenant's channels, and the dispatcher in front of them.
 *
 * This mirrors `createApp`'s tenant dispatch one level down: resolve the
 * channel, then hand the request to that channel's runtime.  Channel runtimes
 * are lazy and cached, so a tenant with six numbers pays only for the ones it
 * actually uses.
 */
function createTenantRuntime({ db, config, tenantDir, sessionDir, deps, audit, policy = () => ({}) }) {
    const app = express.Router();
    const channels = new Channels(db);
    const runtimes = new Map();
    // Each number streams only its own events, but the Numbers page lists them all: a number connecting or dropping
    // tells its siblings' pages too (broadcast()).
    deps = {
        ...deps,
        siblings: (self) => [...runtimes.values()].map((r) => r.state).filter((other) => other !== self),
        // A campaign shared over several numbers (campaigns/routes.js split): null for a disabled or non-campaign one.
        channelState: (id) => {
            try {
                return runtimeFor(channels.route({ channelId: id, capability: 'campaigns' })).state;
            } catch (err) {
                if (err instanceof ChannelError) return null;
                throw err;
            }
        },
    };

    // First run for this tenant: its config file becomes channel #1, so an
    // existing single-number install comes up already configured. A QR number
    // gets the platform's starting values, as POST /channels gives one. The file's dailyLimit is the
    // config default, not a day the tenant asked for, so it does not hold the number under its plan.
    channels.seed(config, undefined, mergeConfig(DEFAULTS, config).transport === TRANSPORT_BAILEYS
        ? newNumberSafety(deps.platformPolicy?.() ?? {}, { ...config, dailyLimit: 0 }) : {});

    const runtimeFor = (channel) => {
        let runtime = runtimes.get(channel.id);
        if (!runtime) {
            // One login folder per number. The default number used to share the tenant's root folder: it is
            // moved into the number's own folder once (adoptRootSession). A number that already has its own
            // keeps it when it becomes the default (a deleted default, the Cloud migration).
            const own = path.join(tenantDir, 'channels', String(channel.id), 'wwebjs_auth');
            runtime = createChannelRuntime({
                db: db.forChannel(channel.id),
                channel,
                // humanTiming is the deployment's switch (config.js): one a tenant saved before it was stripped is ignored.
                config: { ...channel.settings, humanTiming: DEFAULTS.humanTiming },
                save: (settings) => channels.update(channel.id, { settings }).settings,
                linked: (account) => channels.update(channel.id, { providerAccountId: account }),
                sessionDir: channel.isDefault ? adoptRootSession(sessionDir, own) : own,
                deps,
            });
            runtimes.set(channel.id, runtime);
        }
        // The row is the source of truth: a PATCH elsewhere must be visible here.
        runtime.state.channel = channel;
        enforcePolicy(runtime);
        return runtime;
    };

    /** The platform's anti-ban limits win over whatever a channel's own settings say. */
    // `reset`: values to put back for keys the policy no longer names (custom limits removed).
    // A reset key goes back to the number's own stored value (its newNumberSafety start), as a restart would.
    const enforcePolicy = ({ state }, reset = {}) => {
        const stored = Object.keys(reset).length ? channels.get(state.channel.id)?.settings ?? {} : {};
        const back = Object.fromEntries(Object.entries(reset).map(([key, value]) => [key, stored[key] ?? value]));
        const wanted = { ...back, ...policy() };
        if (!POLICY_KEYS.some((key) => key in wanted && state.config[key] !== wanted[key])) return;
        Object.assign(state.config, wanted);
        state.manager.applyConfig(state.config);
    };
    const applyPolicy = (reset) => runtimes.forEach((runtime) => enforcePolicy(runtime, reset));
    // A business's channel settings never carry anti-ban keys; enforcePolicy only overrides the ones the admin set.
    // Nor the server-set ADMIN_CHANNEL_KEYS (linkedAt, humanTiming, ...): see config.js.
    const ownSettings = (settings) => settings && Object.fromEntries(
        Object.entries(settings).filter(([key]) => !POLICY_KEYS.includes(key) && !ADMIN_CHANNEL_KEYS.includes(key)));

    const fail = (res, err) => {
        if (err instanceof ChannelError) return res.status(err.status).json({ errors: [err.message] });
        throw err;
    };

    /** Drop a channel's engine, e.g. after it is disabled or deleted. */
    const release = async (channelId) => {
        const runtime = runtimes.get(channelId);
        if (!runtime) return;
        runtimes.delete(channelId);
        await closeState(runtime.state);
    };

    // --------------------------------------------------------- channels --
    /** Live state plus today's budget and delivery quality. */
    const fullHealth = (channel) => {
        const runtime = runtimes.get(channel.id);
        const enforced = policy();
        // A running runtime already carries the policy; a cold one gets it applied here.
        const config = { ...(runtime?.state.config ?? channel.settings), ...enforced };
        return {
            ...channelHealth(channel, runtime),
            ...channelUsage(channel, {
                db: db.forChannel(channel.id), config, quota: runtime?.state.manager?.quota,
                sending: deps.platformPolicy?.() ?? {}, pin: () => deps.channelPin?.(channel.id),
                start: deps.channelStart && (() => deps.channelStart(channel.id)),
                paused: deps.channelPaused?.(channel.id)?.reason ?? null,
            }),
        };
    };

    app.get('/channels', (req, res) => res.json({
        channels: channels.list().map((channel) => ({
            ...publicChannel(channel),
            health: fullHealth(channel),
        })),
        capabilities: CAPABILITIES,
        transports: TRANSPORTS,
        warnings: { [TRANSPORT_BAILEYS]: TOS_WARNING },
    }));

    app.post('/channels', (req, res) => {
        const platform = deps.platformPolicy?.() ?? {};
        const cap = numberCap(deps.limits?.() ?? {}, platform);
        if (cap !== null && channels.list().length >= cap) return res.status(403).json({ errors: [capMessage(cap)] });
        const body = req.body ?? {};
        const blocked = providerBlocked(mergeConfig(DEFAULTS, body.settings).transport, deps.limits?.() ?? {}, platform);
        if (blocked) return res.status(403).json({ errors: [blocked] });
        try {
            const problems = channelInputProblems(body);
            if (problems.length) return res.status(400).json({ errors: problems });
            // newNumberSafety bounds what was asked for, so a tighter dailyLimit etc. still lands.
            const channel = channels.create({
                ...body, settings: ownSettings(body.settings), safety: newNumberSafety(platform, body.settings ?? {}),
            });
            audit?.(req, 'channel.create', channel.id, channel.displayName);
            return res.status(201).json({ channel: publicChannel(channel) });
        } catch (err) {
            return fail(res, err);
        }
    });

    app.get('/channels/:id', (req, res) => {
        const channel = channels.get(req.params.id);
        if (!channel) return res.status(404).json({ errors: ['channel not found'] });
        return res.json({
            channel: publicChannel(channel),
            health: fullHealth(channel),
        });
    });

    app.patch('/channels/:id', async (req, res) => {
        try {
            const problems = channelInputProblems(req.body ?? {});
            if (problems.length) return res.status(400).json({ errors: problems });
            const swapped = req.body?.settings?.transport;
            const blocked = swapped && providerBlocked(mergeConfig(DEFAULTS, { transport: swapped }).transport, deps.limits?.() ?? {}, deps.platformPolicy?.() ?? {});
            if (blocked) return res.status(403).json({ errors: [blocked] });
            const before = channels.get(req.params.id);
            // A scanned QR number is the one WhatsApp reported (linked()): a typed number must not restart its history
            // (number_since), which would drop its bans and reports and ask its questions again.
            const { phoneNumber, providerAccountId, ...kept } = req.body ?? {};
            const body = before && QR_TRANSPORTS.includes(before.provider) && before.providerAccountId ? kept : req.body;
            const channel = channels.update(req.params.id, { ...body, settings: ownSettings(req.body?.settings) });
            // A disabled channel must stop sending now, not at the next restart.
            // Swapping provider rebuilds the transport for the same reason.
            if (channel.status !== 'active' || before?.provider !== channel.provider) await release(channel.id);
            if (channel.status !== 'active' && before?.status === 'active') {
                // Its engine is closed: its campaigns wait for it, saying so, instead of reading "Running" (holdOnNumber).
                const held = holdOnNumber(db.forChannel(channel.id), channel.isDefault, HOLD.numberPaused);
                if (held.length) for (const { state } of runtimes.values()) state.broadcast?.({ type: 'changed', topic: 'campaigns' });
            }
            audit?.(req, 'channel.update', channel.id, channel.status);
            return res.json({ channel: publicChannel(channel) });
        } catch (err) {
            return fail(res, err);
        }
    });

    app.post('/channels/:id/default', (req, res) => {
        try {
            const channel = channels.setDefault(req.params.id);
            audit?.(req, 'channel.default', channel.id, channel.displayName);
            return res.json({ channel: publicChannel(channel) });
        } catch (err) {
            return fail(res, err);
        }
    });

    // ------------------------------------------------ number questions --
    // A QR number's 2 questions (policy/levels.js startLevelFor) set the day it starts at; bulk waits until they are
    // answered, and again after a ban or a different number (campaign/safety.js allowance). `asked` false = ask them.
    const startView = (channel) => {
        const { usage } = fullHealth(channel);
        // `suggested`: answers pre-selected from the chats the number already has (null when too few or unknown).
        const chats = runtimes.get(channel.id)?.state.historyChats ?? null;
        const suggested = chats == null ? null : suggestStart(chats);
        return {
            asked: usage.asked !== false, skipped: usage.skipped === true, todayLimit: usage.todayLimit, planLimit: usage.planLimit,
            trust: usage.trust ?? null,
            suggested: suggested && { ...suggested, chats },
        };
    };

    app.get('/channels/:id/start', (req, res) => {
        const channel = channels.get(req.params.id);
        if (!channel) return res.status(404).json({ errors: ['channel not found'] });
        return res.json({ ...startView(channel), skipWarning: { version: NUMBER_SKIP_VERSION, text: NUMBER_SKIP_TEXT } });
    });

    /**
     * `{ age, usage, audience?, banned? }` (policy/levels.js startLevelFor), or `{ skip: true, accept: true }` to start
     * at the plan's day, recorded as a consent. `recheck: true` answers again a number that already answered (the
     * WhatsApp page's "Check daily limit"): its use changed, so its start is worked out afresh.
     */
    app.post('/channels/:id/start', (req, res) => {
        const channel = channels.get(req.params.id);
        if (!channel) return res.status(404).json({ errors: ['channel not found'] });
        const { asked, skipped } = fullHealth(channel).usage;
        if (asked === undefined || !deps.setChannelStart) return res.status(400).json({ errors: ['Only QR-login numbers with sending safety on are asked these questions.'] });
        const body = req.body ?? {};
        const skip = body.skip === true;
        // A skipped start may still be answered (from Home), never skipped twice; a recheck answers again on purpose.
        if (asked && !(skipped && !skip) && !(body.recheck === true && !skip)) {
            return res.status(409).json({ errors: ["This number's questions are already answered."] });
        }
        let level;
        let answers;
        if (skip) {
            if (body.accept !== true) return res.status(400).json({ errors: ['Tick "I understand and accept" to skip the questions.'] });
            const tables = sendingTables(deps.platformPolicy?.() ?? {});
            level = skipStartLevel(tables.levels, tables.planDaily);
            answers = { skipped: true };
            // Before the start is saved: no skipped start without its consent row.
            deps.tenancy.recordConsent({
                tenantId: db.tenantId ?? req.tenantId, user: req.user, fullName: req.user?.name ?? '', ip: req.ip,
                userAgent: req.get('user-agent') ?? '', kind: 'number_skip_questions', channelId: channel.id,
            });
        } else {
            answers = Object.fromEntries(['age', 'usage', 'audience', 'banned'].filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
            level = startLevelFor(answers);
            if (level == null) return res.status(400).json({ errors: ['Answer every question about this number.'] });
        }
        deps.setChannelStart(channel.id, level, answers);
        runtimes.get(channel.id)?.state.manager?.quota.invalidate(); // a held run picks up within its 30s recheck
        audit?.(req, skip ? 'channel.start_skip' : 'channel.start', channel.id,
            skip ? `skipped the questions (version ${NUMBER_SKIP_VERSION}), start level ${level}`
                : `${body.recheck === true ? 'checked again: ' : ''}${Object.entries(answers).map(([k, v]) => `${k} ${v}`).join(', ')}, start level ${level}`);
        const { todayLimit, planLimit, trust } = startView(channel);
        return res.json({ todayLimit, planLimit, trust });
    });

    app.delete('/channels/:id', async (req, res) => {
        try {
            // Its campaigns would be left with no number to send from, unable to finish or be stopped.
            const open = db.db.prepare(`SELECT name FROM campaigns WHERE tenant_id = ? AND channel_id = ?
                AND status IN ('running', 'paused', 'scheduled')`).all(db.tenantId, Number(req.params.id));
            if (open.length) {
                const names = open.slice(0, 3).map((c) => `"${c.name}"`).join(', ') + (open.length > 3 ? ` and ${open.length - 3} more` : '');
                return res.status(409).json({ errors: [`Campaigns still send from this number: ${names}. Stop them or send the rest from another number first.`] });
            }
            const channel = channels.remove(req.params.id);
            // A deleted number is unlinked too, or the phone keeps listing this server as a linked device
            // and the saved login stays on disk. (Disabling a number only releases it, so it can resume.)
            try {
                await runtimes.get(channel.id)?.state.transport?.logout?.();
            } catch {
                // the number is going anyway
            }
            await release(channel.id);
            audit?.(req, 'channel.delete', channel.id, channel.displayName);
            return res.json({ deleted: channel.id });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** The business resumes a number the ban guard paused, after confirming; an admin pause stays (403). */
    const resumePaused = async (channel, res) => {
        if (!deps.channelResume?.(channel.id)) return res.status(403).json({ errors: ['This number can only be resumed by your platform admin.'] });
        const result = await runtimeFor(channels.get(channel.id)).state.connect(); // fresh row: it is active again
        return res.status(result.status).json(result.body);
    };

    // A number's WhatsApp Business catalog: the URL names the number, so it is answered here (catalog/routes.js).
    app.use(createCatalogRouter({ channels, runtimes }));

    // -------------------------------------------------- channel routes --
    // A paused number must still show why: these reads (and the ban_guard resume) reach it, nothing else does.
    // The contact book and segments are the business's own data, not the number's: a paused number must not lock them.
    const pausedPages = (req) => (req.method === 'GET'
            && (req.path === '/connection' || req.path === '/events' || req.path === '/safety' || req.path.startsWith('/safety/')))
        || (req.method === 'POST' && req.path === '/connection/resume')
        || /^\/(contacts|segments)(\/|$)/i.test(req.path);
    /**
     * A campaign belongs to the number it was made on, and only that number's engine holds its run. The list shows
     * every number's campaigns, so an action on one must reach its own number whatever number the page has
     * selected: through another number's store, a pause would leave the run sending and a resume would send it twice.
     */
    // The same for a conversation and a ticket: their lists show every number's, and a reply or a status notice
    // from whatever number the page had selected would reach the customer from a number they never wrote to.
    const campaignChannel = (path) => {
        const [, table, id] = /^\/(campaigns|conversations|tickets)\/(\d+)(?:\/|$)/.exec(path) ?? [];
        if (!id) return null;
        const row = db.db.prepare(`SELECT channel_id FROM ${table} WHERE id = ? AND tenant_id = ?`).get(Number(id), db.tenantId);
        // A paused number's engine holds no run: its campaigns (one moved off it by failover) read through the page's.
        return row?.channel_id != null && channels.get(row.channel_id)?.status === 'active' ? row.channel_id : null;
    };
    app.use((req, res, next) => {
        const named = campaignChannel(req.path) ?? req.get('x-channel-id') ?? req.query.channel;
        try {
            // Sender rule (channels.routing) for an unnamed send; reads and other writes keep the default.
            const sending = req.method === 'POST' && SEND_ROUTES[routeKey(req.path)];
            const channel = named == null || named === ''
                ? channels.route(sending ? {
                    rule: deps.platformPolicy?.()['channels.routing'],
                    remaining: (ch) => quotaLeft(db, ch, runtimes.get(ch.id), policy(), deps.platformPolicy?.() ?? {}, () => deps.channelPin?.(ch.id), deps.channelStart && (() => deps.channelStart(ch.id))),
                    // A disconnected, restricted or paused number would only hold the message.
                    ready: (ch) => Boolean(runtimes.get(ch.id)?.state.transport?.isConnected?.()) && !deps.channelPaused?.(ch.id),
                } : { any: pausedPages(req) })
                : channels.route({ channelId: Number(named), any: pausedPages(req) });
            req.channel = channel;
            bindContext({ channelId: channel.id });
            if (req.method === 'POST' && req.path === '/connection/resume') return resumePaused(channel, res);
            return runtimeFor(channel).router(req, res, next);
        } catch (err) {
            return fail(res, err);
        }
    });

    return { router: app, channels, runtimes, runtimeFor, applyPolicy, release };
}

/** What an operator needs at a glance, without opening the channel. */
function channelHealth(channel, runtime) {
    const state = runtime?.state;
    return {
        connected: Boolean(state?.transport?.isConnected?.()),
        connecting: Boolean(state?.connecting),
        running: Boolean(state),
        account: state?.info?.account ?? '',
        accountType: state?.info?.accountType ?? null,
        detail: state?.info?.detail ?? '',
        error: state?.info?.error ?? null,
        // Why it is down, as a code (WHATSAPP_BANNED…): the super admin's card words it exactly, the business's text stays calm.
        code: state?.info?.code ?? null,
        withinSendingWindow: withinSendingWindow(channel),
        transport: channel.provider || channel.settings?.transport || '',
    };
}

const LOGIN_WINDOW_MS = 10 * 60 * 1000;
/** Confirmations Wuzie's number sends for the public request form, in any hour (SEC2). */
const LEAD_SENDS_PER_HOUR = 30;
const LOGIN_MAX_FAILS = 5;
/** How many numbers the watchdog connects at the same time after a restart (reconnectAll). */
const RECONNECT_AT_ONCE = 8;
const LOGIN_MAX_IP_FAILS = 20;
/** Failures on one account from every address together before it is held too (a spread-out guess). */
const LOGIN_MAX_ACCOUNT_FAILS = 50;
// Agents may send and triage, but not change how the account behaves.
// '/media/upload': attaching a file to an inbox reply is agent work.
const AGENT_WRITES = new Set(['/messages', '/inbox/mark-read', '/media/upload']);
/**
 * An agent talks to customers and works the queue, so inbox and ticket writes
 * are theirs. Anything that changes how the account behaves still is not.
 */
// `/school` checks each staff title's areas itself (class teachers mark attendance).
const AGENT_WRITE_PREFIXES = ['/conversations', '/tickets', '/school'];
/**
 * POSTs that only work something out and change nothing (a spam score, a reply's dry run, an FAQ match): reads for the
 * live updates, the audit log and the agent guard. As writes they reloaded every open page at each typing pause,
 * filled the audit log and were refused for agents (FEAT11).
 */
const DRY_RUN = /^\/(templates\/spam-score|templates\/[^/]+\/preview|auto-replies\/(test|preview)|faq\/match|contacts\/export)\/?$/;

/** An http(s) origin (and optional path) without its trailing slash, or null. */
function cleanBaseUrl(value) {
    const text = String(value ?? '').trim().replace(/\/+$/, '');
    if (!text) return null;
    try {
        const url = new URL(text);
        if (url.protocol === 'http:' || url.protocol === 'https:') return text;
    } catch { /* fall through */ }
    console.warn(`[links] PUBLIC_BASE_URL "${text}" is not an http(s) URL; link tracking is off`);
    return null;
}

/** True when the address is a bare IP, so links built on it show the server's address instead of the site's name. */
const isIpBase = (base) => isIP(new URL(base).hostname.replace(/^\[|\]$/g, '')) !== 0;

export function createApp({
    db = new Database(), config = loadConfig(), deps = {}, dataDir = APP_DIR,
    // Off by default: a test that builds an app should not start a timer it
    // never asked for. `index.js` turns it on for the real server.
    scheduler = false, sweepMs = 5000,
    // Where this server is reachable from the internet (PUBLIC_BASE_URL); tracked links need it.
    publicBaseUrl = null,
    // Overrides for createOpsAlerts (url, secret, fetch, now): tests point the webhook at a stub.
    opsAlertOptions = {},
    // Outgoing email (mail/mailer.js). A no-op unless index.js passes one built from SMTP_* settings.
    mailer = noMailer,
    // The wait between two dashboard emails (platform/email.js); tests pass 0.
    emailGapMs = 1000,
} = {}) {
    const app = express();
    app.disable('x-powered-by');
    // Behind a reverse proxy, req.ip (the /v1 IP allow-list, per-address throttles) is the proxy's
    // address unless this names it: a hop count, "true", or proxy addresses as Express takes them.
    const trustProxy = process.env.TRUST_PROXY;
    if (trustProxy) app.set('trust proxy', trustProxy === 'true' ? true : /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);
    else {
        // A proxy in front with TRUST_PROXY unset: every visitor is the proxy's one address, so 20 wrong passwords
        // from anyone lock everybody out for 10 minutes. Said once in the log, where an operator looks (SEC15).
        let warned = false;
        app.use((req, res, next) => {
            if (!warned && req.headers['x-forwarded-for']) {
                warned = true;
                console.warn('[security] requests come through a proxy (X-Forwarded-For) but TRUST_PROXY is not set: every '
                    + 'per-address limit sees one address. Set TRUST_PROXY=1 behind one proxy (docs/OPS.md).');
            }
            next();
        });
    }
    publicBaseUrl = cleanBaseUrl(publicBaseUrl);
    if (publicBaseUrl && isIpBase(publicBaseUrl)) {
        console.warn(`[links] PUBLIC_BASE_URL ${publicBaseUrl} is an IP address, so links show it. Set it to the site's domain.`);
    }
    // Sign-in links an admin's action sends: the admin's own site address wins over a bare-IP PUBLIC_BASE_URL.
    const siteUrl = (req) => (publicBaseUrl && !isIpBase(publicBaseUrl) ? publicBaseUrl : req.get('origin') || publicBaseUrl) ?? null;
    // Before the body parser, so a malformed body is still logged with an id.
    app.use(requestContext());
    app.use(securityHeaders());
    app.use(express.json({ limit: '1mb' }));

    const tenancy = new Tenancy(db);
    const leads = new Leads(db);
    const ledger = new Ledger(db);
    const referrals = new Referrals(db);
    const adminRoles = new AdminRoles(db);
    /** Who brought a business, as the admin typed it (referrals.js setForTenant); audited and broadcast when it changes. */
    const setReferrer = (req, tenantId, typed) => {
        const { referrer, changed, previous, created } = referrals.setForTenant(tenantId, typed);
        if (!changed) return referrer;
        if (created) audit(req, 'referral.create', referrer.code, { name: referrer.name });
        if (referrer) audit(req, 'referral.client', tenantId, { referrer: referrer.code });
        else audit(req, 'referral.unlink', tenantId, { referrer: previous?.code ?? '' });
        adminFeed.publish('referrals', null);
        return referrer;
    };
    const limitRequests = new LimitRequests(db.db);
    /**
     * One limit a business can ask more of, as it stands now: its own limits (null = no limit; messagesPerMonth
     * missing = the plan's, kept as 'plan') or its anti-ban day (0 = the plan's).
     */
    const limitNow = (tenantId, key) => {
        const tenant = tenancy.getTenant(tenantId);
        if (key === 'dailyLimit') return Number(tenant?.safety?.dailyLimit) || 0;
        const value = tenant?.limits?.[key];
        return key === 'messagesPerMonth' && value === undefined ? 'plan' : (value ?? null);
    };
    /**
     * A day approved for a business replaces its plan's day (limits.ownDailyLimit): a number's day is the lower of the
     * two otherwise, so a raise above the plan did nothing (BIL2). Its revert (`previous`, `{ value, own }`) puts both back.
     */
    const setLimitValue = (tenantId, key, value) => {
        if (key === 'dailyLimit') {
            const { value: day, own } = value && typeof value === 'object' ? value : { value, own: true };
            tenancy.setSafety(tenantId, { dailyLimit: day || null });
            tenancy.setLimits(tenantId, { ownDailyLimit: Boolean(own && day) });
        } else tenancy.setLimits(tenantId, { [key]: value });
        runtimes.get(Number(tenantId))?.applyPolicy();
    };
    /** An approved increase whose time is up goes back, unless an admin set the limit to something else since. */
    const revertLimit = (tenantId, item) => {
        if (String(limitNow(tenantId, item.key)) === String(item.value)) setLimitValue(tenantId, item.key, item.previous);
    };
    app.locals.expireLimitRequests = (now) => limitRequests.expire(revertLimit, now);
    const CYCLE_WORD = { month: 'monthly', quarter: 'quarterly', year: 'annual' };
    // Wuzie's own WhatsApp number writing to clients (platform/notify.js); runtimeFor is defined further down.
    const platformMessages = new PlatformMessages(db.db);
    const notifier = createNotifier({ tenancy, runtimeFor: (id) => runtimeFor(id), templates: platformMessages });
    app.locals.notifier = notifier;
    const inr = (amount, currency = 'INR') => {
        try {
            return new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 0 }).format(amount);
        } catch {
            return `${currency} ${Number(amount).toLocaleString('en-IN')}`;
        }
    };
    const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
    /**
     * A platform event about an active business, to its contact WhatsApp (else the number on the request it came
     * from), addressed to its owner. Pending businesses are still being set up, so they hear nothing until activated.
     */
    const notifyTenant = (kind, tenantId, vars, key) => {
        const tenant = tenancy.getTenant(tenantId);
        if (tenant?.status !== 'active') return { sent: false, reason: 'Only active businesses get updates.' };
        const owner = tenancy.ownerOf(tenant.id);
        const all = { name: owner?.name || tenant.name, business: tenant.name, email: owner?.email ?? '', today: day(new Date().toISOString()), ...vars };
        // The owner's copy by email: account mail, so it goes whatever the WhatsApp switches say. Replies reach the team.
        const mail = owner?.email && accountEmail(kind, all, publicBaseUrl);
        if (mail) void mailOnce(`mail:${key}`, { to: owner.email, replyTo: mailer.notifyTo ?? undefined, ...mail }, tenant.name);
        return notifier.event(kind, {
            to: tenant.contactPhone || leads.forTenant(tenant.id)?.phone || '',
            tenantId: tenant.id,
            key,
            vars: all,
        });
    };
    /** An automatic email, kept in the Wuzie Email page's log. `label` is who it is about. */
    let emailAlertAt = 0;
    const sendLogged = async (mail, label) => {
        const result = await mailer.send(mail);
        platformEmails.record(mail, label, result);
        // The mail provider down or refusing the login (an outside service): a problem, once an hour, not per email.
        if (!result.sent && mailer.configured && Date.now() - emailAlertAt > 3_600_000) {
            emailAlertAt = Date.now();
            void opsAlert({ kind: 'email_failed', tenantId: null, text: `${label}: ${result.reason ?? 'the email could not be sent'}` });
        }
        return result;
    };
    /** One email per key, ever: recorded once it is sent, so a failed one is tried again by the next run. */
    const mailOnce = async (key, mail, label) => {
        if (!mailer.configured || db.db.prepare('SELECT 1 FROM sent_mail WHERE key = ?').get(key)) return;
        const result = await sendLogged(mail, label);
        if (result.sent) db.db.prepare('INSERT OR IGNORE INTO sent_mail (key, sent_at) VALUES (?, ?)').run(key, new Date().toISOString());
    };
    /** Plan put on or renewed: what it is, what was charged and when it renews. */
    const notifyPlan = (tenantId, subscription, renewed, charged) => notifyTenant(
        renewed ? 'plan_renewed' : 'plan_started', tenantId, {
            plan: subscription.plan.name,
            amount: charged ? inr(charged, subscription.plan.currency) : '',
            amount_text: charged ? ` (${inr(charged, subscription.plan.currency)})` : '',
            billing: CYCLE_WORD[subscription.billingCycle ?? subscription.plan.interval] ?? '',
            date: day(subscription.validUntil ?? subscription.renewsAt ?? subscription.currentPeriodEnd), // its own renewal, not the UTC month end (BIL12)
        }, `plan:${tenantId}:${subscription.startsAt}`);
    /**
     * "Ends in 3 days" and "ended" for every active business with an end date. Run hourly; the key
     * (business, end date, stage) sends each once, and an unlinked number simply sends it on a later run.
     */
    const notifyPlanEnds = (now = new Date()) => {
        const sent = [];
        for (const tenant of tenancy.listTenants()) {
            if (tenant.status !== 'active') continue;
            try {
                const sub = new BillingStore(db.forTenant(tenant.id)).subscription();
                const end = sub?.validUntil ?? null;
                if (!end) continue;
                const left = Math.ceil((Date.parse(end) - now.getTime()) / 864e5);
                const stage = left <= 0 ? 'plan_expired' : left <= 3 ? 'plan_ending' : null;
                if (!stage) continue;
                const result = notifyTenant(stage, tenant.id, { plan: sub.plan.name, date: day(end), days: Math.max(0, left) },
                    `${stage}:${tenant.id}:${end}`);
                if (result.sent) sent.push({ tenantId: tenant.id, kind: stage });
            } catch (err) {
                logger.warn('plan end notice failed', { tenantId: tenant.id, error: err.message });
            }
        }
        return sent;
    };
    app.locals.notifyPlanEnds = notifyPlanEnds;
    // Admin screens span every tenant: they listen here instead of polling (GET /api/admin/events).
    const adminFeed = createAdminFeed();
    tenancy.onAudit = ({ tenantId }) => adminFeed.publish('audit', tenantId);
    const platformEmails = new PlatformEmails(db.db, { mailer, gapMs: emailGapMs, onChange: () => adminFeed.publish('wuzie_email', null) });
    app.locals.platformEmails = platformEmails;
    // Whatever a restart interrupted.
    platformEmails.drain();
    // One platform-wide ops alert channel (OPS_ALERT_WEBHOOK); its limits span every tenant and number.
    const opsAlerts = createOpsAlerts({ audit: (entry) => tenancy.audit(entry), ...opsAlertOptions });
    const opsAlert = deps.opsAlert ?? opsAlerts.raise;
    // Super-admin rules per plan; every tenant runtime reads its effective values through deps.platformPolicy.
    const policyStore = new PolicyStore(db);
    // A business with its own day (limits.ownDailyLimit): no plan day (planDaily null = no cap) and no warm-up
    // (sending.ownDay, campaign/safety.js), for every reader: the engine, the cards and the admin views.
    // Its own sending speed (limits.sendSpeed) is apart from the day: it only spaces the messages (sending.speed).
    policyStore.adjust = (tenantId) => {
        const limits = tenancy.getTenant(tenantId)?.limits;
        const own = limits?.ownDailyLimit ? { 'channels.dailyCap': null, 'sending.ownDay': true } : null;
        return Number(limits?.sendSpeed) > 0 ? { ...own, 'sending.speed': Number(limits.sendSpeed) } : own;
    };
    // Each tenant's security.* values (policy/security.js), read on every request by the rate
    // limits and the session check, so cached for 5s. An admin policy save clears it.
    const securityCache = new Map();
    const securityFor = (tenantId) => {
        const hit = securityCache.get(tenantId);
        if (hit && Date.now() - hit.at < 5000) return hit.values;
        const { values } = policyStore.resolve(tenantId);
        securityCache.set(tenantId, { at: Date.now(), values });
        return values;
    };
    tenancy.idleMsFor = (tenantId) => securityFor(tenantId)['security.sessionIdleMinutes'] * 60000;
    // The public API's budget is per key, not per tenant: one runaway integration cannot starve another.
    // In the app's database, so every process on the host shares the one budget.
    const v1Limit = rateLimit({
        db: db.db,
        keyFor: (req) => `v1:${req.apiKey.id}`,
        limitsFor: (req) => {
            const sec = securityFor(req.apiKey.tenantId);
            return { ratePerSecond: sec['security.publicApiRatePerSecond'], burst: sec['security.publicApiBurst'] };
        },
    });
    const runtimes = new Map();
    const logins = new Map(); // email -> { fails, until }  ponytail: in-memory, per process

    const runtimeFor = (tenantId) => {
        let runtime = runtimes.get(tenantId);
        if (!runtime) {
            const isDefault = tenantId === DEFAULT_TENANT_ID;
            const tenantDir = isDefault ? dataDir : path.join(dataDir, 'tenants', String(tenantId));
            const scoped = db.forTenant(tenantId);
            scoped.seedAutoReplies();
            runtime = createTenantRuntime({
                db: scoped,
                config: isDefault ? config : loadConfig(path.join(tenantDir, 'config.json')),
                tenantDir,
                sessionDir: isDefault ? SESSION_DIR : path.join(tenantDir, 'wwebjs_auth'),
                // The school module needs the tenant's services and user list.
                deps: {
                    ...deps,
                    tenancy,
                    opsAlert,
                    limits: () => tenancy.getTenant(tenantId)?.limits ?? {},
                    platformPolicy: () => policyStore.resolve(tenantId).values,
                    bulkKill: () => bulkKillReason(policyStore, tenantId, tenancy.getTenant(tenantId)?.controls),
                    controls: () => tenancy.getTenant(tenantId)?.controls ?? {},
                    channelPaused: (channelId) => app.locals.channelOps?.pausedOf(channelId),
                    channelResume: (channelId) => app.locals.channelOps?.resumeBanGuard(channelId),
                    channelPin: (channelId) => app.locals.channelOps?.pinOf(channelId) ?? null,
                    channelStart: (channelId) => app.locals.channelOps?.startOf(channelId) ?? null,
                    setChannelStart: (channelId, level, answers) => app.locals.channelOps?.setStart(channelId, level, answers),
                    switchChannelPhone: (channelId, from, to) => app.locals.channelOps?.switchPhone(channelId, from, to) ?? false,
                    // Wuzie's number tells the owner what their own number cannot (it stopped, a campaign paused or finished).
                    notifyOwner: (kind, vars, key) => notifyTenant(kind, tenantId, vars, key),
                    publicBaseUrl,
                    adminFeed: (event) => adminFeed.fromRuntime(tenantId, event),
                },
                audit,
                policy: () => tenancy.enforcedSafety(tenancy.getTenant(tenantId)),
            });
            runtimes.set(tenantId, runtime);
        }
        return runtime;
    };

    const closeTenantRuntime = async (tenantId) => {
        const runtime = runtimes.get(Number(tenantId));
        if (!runtime) return;
        for (const { state } of runtime.runtimes.values()) await closeState(state);
        runtimes.delete(Number(tenantId));
    };

    /**
     * What is wrong at this business right now, worst first, for the super admin's card (a red sign there instead of
     * a hunt through every business): numbers that should be up and are not, numbers the platform or the ban guard
     * paused, campaigns that stopped by themselves or wait on a number, and how many problems were logged in 24 h.
     */
    const tenantProblems = (tenant, channels) => {
        const out = [];
        for (const ch of channels) {
            const name = ch.displayName || ch.phoneNumber || `Number #${ch.id}`;
            if (ch.status !== 'active') {
                const paused = app.locals.channelOps?.pausedOf(ch.id); // the business's own pause is not a problem
                if (paused) out.push({ level: 'bad', text: `${name} was paused: ${paused.reason}` });
            } else if (ch.health.code === 'WHATSAPP_BANNED') out.push({ level: 'bad', text: `${name} was banned by WhatsApp` });
            else if (ch.health.error) out.push({ level: 'bad', text: `${name}: ${ch.health.error}` });
            else if (ch.autoConnect && !ch.health.connected && !ch.health.connecting) out.push({ level: 'bad', text: `${name} is not connected` });
        }
        let selfPaused = 0;
        let held = 0;
        let notStarted = 0;
        for (const c of db.db.prepare("SELECT status, options FROM campaigns WHERE tenant_id = ? AND status IN ('paused', 'scheduled')").all(tenant.id)) {
            let options = {};
            try { options = JSON.parse(c.options || '{}'); } catch { /* a bad row reads as no reason */ }
            if (c.status === 'paused' && options.linkHold) held += 1;
            else if (c.status === 'paused' && /^Auto-paused/.test(options.statusReason ?? '')) selfPaused += 1;
            else if (c.status === 'scheduled' && /^Not started yet/.test(options.statusReason ?? '')) notStarted += 1;
        }
        const many = (n, one) => `${n} campaign${n === 1 ? '' : 's'} ${one}`;
        if (selfPaused) out.push({ level: 'bad', text: many(selfPaused, 'paused itself (too many failed)') });
        if (held) out.push({ level: 'warn', text: many(held, 'waiting for its number') });
        if (notStarted) out.push({ level: 'warn', text: many(notStarted, 'past its start time, not started') });
        const since = new Date(Date.now() - 86_400_000).toISOString().replace(/\.\d{3}Z$/, '+00:00');
        const logged = db.db.prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE tenant_id = ? AND created_at >= ?
            AND action IN (${PROBLEM_ACTIONS.map(() => '?').join(', ')})`).get(tenant.id, since, ...PROBLEM_ACTIONS).n;
        if (logged) out.push({ level: 'warn', text: `${logged} problem${logged === 1 ? '' : 's'} logged in the last 24 hours` });
        return out.sort((a, b) => (a.level === b.level ? 0 : a.level === 'bad' ? -1 : 1));
    };

    const tenantOverview = (tenant) => {
        const runtime = runtimes.get(tenant.id);
        const scoped = db.forTenant(tenant.id);
        const channels = new Channels(scoped).list().map((channel) => {
            const health = channelHealth(channel, runtime?.runtimes.get(channel.id));
            return {
                id: channel.id,
                displayName: channel.displayName,
                provider: channel.provider,
                phoneNumber: channel.phoneNumber,
                status: channel.status,
                capabilities: channel.capabilities,
                isDefault: channel.isDefault,
                // Meant to be up (its owner connected it): only then is "not connected" a problem.
                autoConnect: Boolean(channel.settings?.autoConnect),
                health,
            };
        });
        const counts = scoped.countsByStatus?.() ?? {};
        const sub = new BillingStore(scoped).subscription();
        return {
            ...tenant,
            problems: tenantProblems(tenant, channels),
            subscription: sub && {
                planKey: sub.planKey,
                planName: sub.plan.name,
                price: sub.plan.price,
                currency: sub.plan.currency,
                interval: sub.plan.interval,
                state: sub.state,
                status: sub.status,
                trialEndsAt: sub.trialEndsAt,
                currentPeriodEnd: sub.currentPeriodEnd,
                cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
                graceEndsAt: sub.graceEndsAt,
                payment: sub.payment,
                startsAt: sub.startsAt,
                validUntil: sub.validUntil,
                topupMessages: sub.topupMessages,
                customPrice: sub.customPrice,
                billingCycle: sub.billingCycle,
                renewsAt: sub.renewsAt,
            },
            // What the business owes: plan and top-up charges less the payments recorded (Tenant settings > Payments).
            balance: totals(ledger.entries(tenant.id)),
            // Limit increase requests waiting for an answer (its card and the sidebar show the count).
            pendingRequests: limitRequests.pendingCount(tenant.id),
            users: tenancy.listUsers(tenant.id).length,
            channels,
            health: {
                channels: channels.length,
                connected: channels.filter((channel) => channel.health.connected).length,
                running: channels.filter((channel) => channel.health.running).length,
                disabled: channels.filter((channel) => channel.status !== 'active').length,
                outsideWindow: channels.filter((channel) => !channel.health.withinSendingWindow).length,
                sent: Number(counts.SENT ?? 0) + Number(counts.DELIVERED ?? 0) + Number(counts.READ ?? 0),
                failed: Number(counts.FAILED ?? 0),
                queued: Number(counts.QUEUED ?? 0) + Number(counts.SENDING ?? 0),
            },
        };
    };

    // `req.audited`: this request already wrote a named row, so the generic "POST /path" row below is not written too.
    const audit = (req, action, target = '', detail = '') => {
        req.audited = true;
        return tenancy.audit({
            tenantId: req.tenantId ?? req.user?.tenantId ?? null, userId: req.user?.id ?? null,
            action, target, detail, ip: req.ip ?? null, requestId: req.id ?? null,
        });
    };
    const fail = (res, err) => {
        if (err instanceof TenancyError || err instanceof BillingError || err instanceof LeadError || err instanceof LimitRequestError
            || err instanceof ReferralError || err instanceof AdminRoleError || err instanceof EmailError) {
            return res.status(err.status).json({ errors: [err.message] });
        }
        throw err;
    };

    // --------------------------------------------------------- public --
    // `startedAt` (ms): when this process started. scripts/deploy.sh checks it is newer than the deploy, so an old
    // process still holding the port (not restarted, or a stray copy) cannot pass for the new code.
    // For an outside uptime check (docs/OPS.md): it reads the database, so a server that answers but cannot work is down.
    app.get('/api/health', (req, res) => {
        const startedAt = Math.round(Date.now() - process.uptime() * 1000);
        try {
            db.db.prepare('SELECT 1').get();
        } catch (err) {
            return res.status(503).json({ ok: false, status: 'database', error: err.message, startedAt });
        }
        return res.json({ ok: true, status: 'ready', startedAt });
    });

    /**
     * A tracked campaign link (links/store.js): count the tap, then send the
     * browser on. Public - the recipient has no session - and it only ever
     * redirects to a URL a campaign stored, so it is no open redirect. The
     * code is all it takes and all it reveals: no tenant, campaign or number.
     * Link-preview fetchers are redirected but not counted as taps.
     */
    // Per address, and roomy: behind a reverse proxy every tap shares one address.
    const linkLimit = rateLimit({ ratePerSecond: 10, burst: 50, keyFor: (req) => `link:${req.ip}` });
    app.get('/l/:code', linkLimit, (req, res) => {
        const preview = /WhatsApp\/|facebookexternalhit|bot\b|crawler|spider|preview/i.test(req.get('user-agent') ?? '');
        const url = followLink(db.db, req.params.code, { count: !preview });
        res.set('Cache-Control', 'no-store');
        if (!url) return res.status(404).type('text/plain').send('This link is not valid or has expired.');
        return res.redirect(302, url);
    });

    /**
     * "Request access" from the landing page and the sign-in dialog. Public, so throttled hard per address,
     * and a filled `website` field (a box people never see) is a bot: it gets the same 201 and nothing is kept.
     */
    const leadSends = [];
    const leadLimit = rateLimit({ ratePerSecond: 1 / 60, burst: 5, keyFor: (req) => `lead:${req.ip}` });
    app.post('/api/leads', leadLimit, (req, res) => {
        try {
            const body = req.body ?? {};
            if (body.website) return res.status(201).json({ ok: true });
            const lead = leads.create({ ...body, ip: req.ip ?? '', referralCode: referrals.byCode(body.ref)?.code ?? '' });
            adminFeed.publish('leads', null);
            // "We got your request" from Wuzie's own number; a resubmitted request is a new message.
            // The form is public: the WhatsApp from Wuzie's number carries no link a stranger typed (dots, slashes and
            // colons go), goes once a day per phone, and at most LEAD_SENDS_PER_HOUR in all.
            const plain = (value) => String(value ?? '').replace(/[^\p{L}\p{N} &'’-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);
            const hour = Date.now() - 3600_000;
            while (leadSends.length && leadSends[0] < hour) leadSends.shift();
            if (leadSends.length < LEAD_SENDS_PER_HOUR) {
                leadSends.push(Date.now());
                notifier.event('lead_received', {
                    to: lead.phone, vars: { name: plain(lead.name), business: plain(lead.business) },
                    key: `lead:${String(lead.phone).replace(/\D/g, '')}:${new Date().toISOString().slice(0, 10)}`,
                });
                // Not awaited: the visitor's answer never waits on a mail server.
                void sendLogged({ to: lead.email, ...leadReceivedEmail({ ...lead, name: plain(lead.name), business: plain(lead.business) }) }, lead.business);
            }
            // The alert's link uses only the configured address, never this request's Origin, which a stranger could set.
            if (mailer.notifyTo) {
                void sendLogged({
                    to: mailer.notifyTo,
                    replyTo: lead.email,
                    ...leadAlertEmail(lead, publicBaseUrl && `${publicBaseUrl}/admin/leads`),
                }, lead.business);
            }
            tenancy.audit({ action: 'lead.create', target: String(lead.id), detail: { source: lead.source } });
            return res.status(201).json({ ok: true });
        } catch (err) {
            return fail(res, err);
        }
    });

    app.post('/api/auth/login', async (req, res) => {
        const { email = '', password = '' } = req.body ?? {};
        const account = String(email).trim().toLowerCase();
        // Three throttles: this account from this address (stops guessing one password), the account from anywhere
        // at a much higher count (a guess spread over many addresses), and the address (spraying many accounts).
        // The first is keyed by address too, so a stranger cannot keep the real owner locked out (SEC6).
        const key = `${account}|${req.ip}`;
        const accountKey = `account:${account}`;
        const ipKey = `ip:${req.ip}`;
        const now = Date.now();
        const locked = (k, max) => (logins.get(k)?.until > now && logins.get(k).fails >= max);
        if (locked(key, LOGIN_MAX_FAILS) || locked(accountKey, LOGIN_MAX_ACCOUNT_FAILS) || locked(ipKey, LOGIN_MAX_IP_FAILS)) {
            return res.status(429).json({ errors: ['Too many failed attempts. Try again in a few minutes.'] });
        }
        const user = await tenancy.authenticate(email, password);
        const tenant = user?.tenantId == null ? null : tenancy.getTenant(user.tenantId);
        if (!user) {
            if (logins.size > 10000) for (const [k, v] of logins) if (v.until <= now) logins.delete(k);
            for (const k of [key, accountKey, ipKey]) {
                const entry = logins.get(k);
                const open = entry?.until > now;
                // The window starts at the first failure and is not pushed on by later ones, so a lock always ends.
                logins.set(k, { fails: (open ? entry.fails : 0) + 1, until: open ? entry.until : now + LOGIN_WINDOW_MS });
            }
            tenancy.audit({ action: 'auth.login_failed', detail: { email: account.slice(0, 120), ip: req.ip } });
            // An email with no account gets the "request access" dialog instead of a retry. This tells a visitor
            // whether an email has an account (asked for by the product); the per-address lockout above caps
            // how fast anyone can probe.
            const known = Boolean(db.db.prepare('SELECT 1 FROM users WHERE email = ?').get(account));
            return res.status(401).json(known
                ? { errors: ['Wrong email or password.'] }
                : { errors: ['There is no account with this email.'], signup: true });
        }
        // The right password on a business the platform suspended: say so, and never count it towards a lockout.
        if (tenant && tenant.status !== 'active') {
            tenancy.audit({ tenantId: user.tenantId, userId: user.id, action: 'auth.login_refused', detail: { status: tenant.status, ip: req.ip } });
            return res.status(403).json({ errors: [tenant.status === 'pending'
                ? 'Your account is still being set up. We will email you when it is ready.'
                : 'This business account is suspended. Contact your provider.'] });
        }
        // Only the account's own counter: clearing the address's too would let anyone with one account reset it
        // between guesses at other people's, so a spray from one address would never slow down.
        logins.delete(key);
        tenancy.audit({ tenantId: user.tenantId, userId: user.id, action: 'auth.login', detail: { ip: req.ip } });
        return res.json({ token: tenancy.createSession(user.id), user, tenant });
    });

    /**
     * The public API authenticates with an API key, so it must sit above the
     * session middleware below - that one 401s anything without a bearer
     * *session*. The key selects the tenant.
     */
    app.all('/api/v1/*splat', (req, res, next) => {
        const header = req.get('authorization') ?? '';
        const presented = header.startsWith('Bearer ') ? header.slice(7) : req.get('x-api-key');
        const key = new ApiKeyStore(db, {
            maxAgeDays: (tenantId) => securityFor(tenantId)['security.apiKeyMaxAgeDays'] ?? 0,
        }).verify(presented);
        if (!key) return res.status(401).json({ error: 'invalid_api_key' });
        const tenant = tenancy.getTenant(key.tenantId);
        if (tenant?.status !== 'active') return res.sendStatus(404);
        if (!ipAllowed(securityFor(key.tenantId)['security.ipAllowList'], req.ip)) {
            return res.status(403).json({ error: 'ip_not_allowed', message: 'This address may not use the API for this account.' });
        }
        // The admin's tenant controls, as tenantAccessError applies them to the session API.
        const p = routeKey(req.path);
        const write = req.method !== 'GET' && req.method !== 'HEAD';
        const under = (prefix) => p === prefix || p.startsWith(`${prefix}/`);
        // Events and object writes start workflows. v1 never sends directly; a
        // workflow send while sending is off waits in the engine instead.
        const startsWorkflow = ['/api/v1/events', '/api/v1/appointments', '/api/v1/orders', '/api/v1/payments'].some(under);
        if (write && startsWorkflow && tenant.controls.automationsEnabled === false) {
            return res.status(403).json({ error: 'tenant_blocked', message: 'Automations are disabled for this account.' });
        }
        // OTP is its own service, not the "api" one: gated on `otp` and kept off the api_requests quota.
        const otp = under('/api/v1/otp');
        if (otp && !tenant.services.includes('otp')) {
            return res.status(403).json({ error: 'otp_not_enabled', message: 'WhatsApp OTP is not enabled for this account.' });
        }
        if (p === '/api/v1/otp/send' && tenant.controls.sendingEnabled === false) {
            return res.status(403).json({ error: 'tenant_blocked', message: 'Sending is disabled for this account.' });
        }
        const billing = new BillingStore(db.forTenant(key.tenantId), {
            overrides: () => policyStore.resolve(key.tenantId).values,
            ownLimits: () => tenancy.getTenant(key.tenantId)?.limits ?? {},
        });
        if (billing.subscription()?.state === 'expired') {
            return res.status(402).json({ error: 'subscription_expired', message: 'The subscription has ended. Contact your provider to renew.' });
        }
        // The plan's api_requests quota (or the admin's billing.apiRequestsPerMonth); a refused call
        // is not counted, and neither is one the per-key rate limit turns away.
        const quota = otp ? { allowed: true } : billing.check('api_requests');
        if (!quota.allowed) {
            const message = quota.limit === 0
                ? "This account's plan does not include API access."
                : `This account has used its ${quota.limit} API requests for this month.`;
            return res.status(429).json({ error: 'quota_exceeded', message });
        }
        req.apiKey = key;
        return v1Limit(req, res, () => {
            if (!otp) billing.record('api_requests');
            bindContext({ tenantId: key.tenantId });
            req.url = req.url.slice('/api'.length);
            return runtimeFor(key.tenantId).router(req, res, next);
        });
    });

    // ----------------------------------------------------------- auth --
    app.use('/api', (req, res, next) => {
        const header = req.get('authorization') ?? '';
        // EventSource cannot set headers, so the stream alone takes ?token=.
        const token = header.startsWith('Bearer ') ? header.slice(7)
            : (req.path === '/events' || req.path === '/admin/events' || req.path === '/admin/wuzie/api/events' ? req.query.token : null);
        const user = tenancy.resolveSession(token);
        if (!user) return res.status(401).json({ errors: ['Sign in to continue.'] });
        // Staff (adminRoles.js) carry what their role may do, per section; a full super admin carries nothing.
        if (user.role === 'super_admin' && user.adminRoleId) user.access = adminRoles.permissionsOf(user.adminRoleId);
        req.user = user;
        req.token = token;
        return next();
    });

    /**
     * A change made outside a number's own router — any super admin write (policy, plans, tenant settings, pins,
     * brakes, kill switch), or the business's top-level safety / numbers / team routes — never went through that
     * router's `changed` broadcast, so open pages kept the old limits and the engine its cached tables. Tell the
     * tenants it touches: their engines drop the cached allowance and their pages reload `config` and `tenant`.
     * An admin write reaches every loaded tenant: working out which one a number or plan id belongs to buys little
     * for a change this rare.
     */
    const touchTenants = (tenantIds = null, topics = ['config', 'tenant', 'channels']) => {
        for (const id of tenantIds ?? [...runtimes.keys()]) {
            const runtime = runtimes.get(Number(id));
            if (!runtime) continue;
            for (const { state } of runtime.runtimes.values()) {
                state.manager?.quota?.refreshTables?.();
                state.manager?.quota?.invalidate?.();
                // The connection card reads the pushed state, not a reload: an admin resume must lift "Paused" now.
                state.announce?.();
                for (const topic of topics) broadcast(state, { type: 'changed', topic });
            }
        }
    };
    app.locals.touchTenants = touchTenants;
    const TENANT_TOP_LEVEL = ['/safety', '/channels', '/users'];
    app.use('/api', (req, res, next) => {
        if (req.method === 'GET' || req.method === 'HEAD') return next();
        const admin = req.path.startsWith('/admin/');
        if (!admin && !TENANT_TOP_LEVEL.some((prefix) => req.path.startsWith(prefix))) return next();
        res.on('finish', () => {
            if (res.statusCode >= 400) return;
            if (admin) touchTenants();
            else if (req.tenantId != null) touchTenants([req.tenantId]);
        });
        return next();
    });

    // After auth so a bucket is per user/tenant rather than per IP, and after
    // login, which has its own throttle.
    // A business's own limits (security.apiRatePerSecond/apiBurst); super admins keep the defaults.
    app.use('/api', rateLimit({
        ratePerSecond: 20, burst: 40,
        limitsFor: (req) => {
            if (req.user.tenantId == null) return null;
            const sec = securityFor(req.user.tenantId);
            return { ratePerSecond: sec['security.apiRatePerSecond'], burst: sec['security.apiBurst'] };
        },
    }));

    const requireRole = (min) => (req, res, next) => (roleRank(req.user.role) >= roleRank(min)
        ? next() : res.status(403).json({ errors: ['You do not have permission to do that.'] }));

    /** Resolve the tenant a request acts on. Super admins pick one with X-Tenant-Id. */
    const withTenant = (req, res, next) => {
        let id = req.user.tenantId;
        if (req.user.role === 'super_admin') {
            // Inside a business's workspace: Tenants view to look, Tenants edit to change anything.
            const need = req.method === 'GET' || req.method === 'HEAD' ? 'view' : 'edit';
            if (req.user.access && !req.user.access.tenants?.includes(need)) {
                return res.status(403).json({ errors: [need === 'view' ? 'Your role does not open businesses.' : 'Your role cannot change businesses.'] });
            }
            id = Number(req.get('x-tenant-id') || req.query.tenant);
            const tenant = Number.isInteger(id) ? tenancy.getTenant(id) : null;
            if (!tenant) return res.status(400).json({ errors: ['Choose a tenant (X-Tenant-Id).'] });
            // Wuzie's own number is reached through /api/admin/wuzie, whose rights split Change from Send (SEC4).
            if (tenant.status === 'system' && req.user.access) {
                return res.status(403).json({ errors: ["Wuzie's own number is managed on the Wuzie page."] });
            }
            if (tenant.status === 'archived' && !isRead(req.method)) return res.status(404).json({ errors: ['tenant not found'] });
        }
        req.tenantId = id;
        bindContext({ tenantId: id });
        return next();
    };

    app.get('/api/metrics', (req, res) => (roleRank(req.user.role) >= roleRank('super_admin')
        ? res.json(snapshot())
        : res.status(403).json({ errors: ['You do not have permission to do that.'] })));

    app.get('/api/auth/me', (req, res) => {
        const tenant = req.user.tenantId == null ? null : tenancy.getTenant(req.user.tenantId);
        // The subscription's state rides along so the shell can say "ended" on load, not only after a refused write.
        const sub = tenant ? new BillingStore(db.forTenant(tenant.id)).subscription() : null;
        // Same shape as the admin list's summary (tenantOverview), so the web has one type for it.
        const subscription = sub && {
            planKey: sub.planKey, planName: sub.plan.name, price: sub.plan.price, currency: sub.plan.currency,
            interval: sub.plan.interval, state: sub.state, status: sub.status, trialEndsAt: sub.trialEndsAt,
            currentPeriodEnd: sub.currentPeriodEnd, cancelAtPeriodEnd: sub.cancelAtPeriodEnd, graceEndsAt: sub.graceEndsAt,
        };
        return res.json({ user: req.user, tenant: tenant && { ...tenant, subscription } });
    });

    app.post('/api/auth/logout', (req, res) => {
        tenancy.deleteSession(req.token);
        tenancy.audit({ tenantId: req.user.tenantId, userId: req.user.id, action: 'auth.logout' });
        res.json({ ok: true });
    });

    /**
     * Your own sign-in, from the account dialog. The current password is asked again, so an unlocked screen is not
     * enough to take the account over. Agents may change only their password; the email is who their admin added.
     * Other sessions end on a new password; this one stays signed in.
     */
    app.put('/api/account', async (req, res) => {
        const { currentPassword = '', email, password } = req.body ?? {};
        if (email && req.user.role === 'agent' && String(email).trim().toLowerCase() !== req.user.email) {
            return res.status(403).json({ errors: ['Ask your admin to change your email.'] });
        }
        if (!(await tenancy.authenticate(req.user.email, currentPassword))) {
            return res.status(403).json({ errors: ['Your current password is not right.'] });
        }
        try {
            const user = await tenancy.setCredentials(req.user.tenantId, req.user.id, { email, password }, req.token);
            tenancy.audit({ tenantId: req.user.tenantId, userId: req.user.id, action: 'user.credentials', target: String(user.id),
                detail: { email: user.email !== req.user.email, password: Boolean(password) } });
            // A staff member keeps their role's rights in the answer, or the page would think them a full admin.
            return res.json({ user: { ...user, access: req.user.access } });
        } catch (err) {
            return fail(res, err);
        }
    });

    // ---------------------------------------------------- super admin --
    const admin = express.Router();
    admin.use(requireRole('super_admin'));
    // Staff do only what their role allows, page by page; Settings (staff, roles) is full super admins' alone.
    admin.use((req, res, next) => (!req.user.access || staffMayOpen(req.user.access, req.method, req.path) ? next()
        : res.status(403).json({ errors: [isRead(req.method) ? 'Your role does not open this page.' : 'Your role cannot do this.'] })));
    // Platform actions on a tenant land in that tenant's audit trail, not under "no tenant".
    admin.param('id', (req, res, next, id) => {
        if (Number.isInteger(Number(id))) req.tenantId = Number(id);
        next();
    });
    app.use('/api/admin', admin);
    admin.get('/events', (req, res) => adminFeed.stream(req, res));
    // Every admin change reaches the other open admin screens at once (and the tenant's, through the topics).
    admin.use((req, res, next) => {
        if (req.method === 'GET' || req.method === 'HEAD') return next();
        res.on('finish', () => {
            if (res.statusCode >= 400) return;
            const segment = req.path.split('/').filter(Boolean)[0] ?? '';
            const topic = { numbers: 'channels', channels: 'channels', bulk: 'campaigns', campaigns: 'campaigns' }[segment] ?? segment;
            adminFeed.publish(topic, req.tenantId ?? null);
            adminFeed.publish('tenants', req.tenantId ?? null);
        });
        return next();
    });
    admin.use(createCampaignOpsRouter({ db, runtimes, runtimeFor, tenancy, policyStore, audit }));
    registerTemplateAdmin(admin, { db, tenancy, policy: policyStore, audit }); // review queue, starter library

    // Auto replies at a glance, per business: rules, replies sent and failures in the last 7 days.
    admin.get('/auto-replies/usage', (req, res) => {
        const since = new Date(Date.now() - 7 * 86_400_000);
        res.json({
            usage: Object.fromEntries(tenancy.listTenants()
                .map((t) => [t.id, new AutoReplyStore(db.forTenant(t.id)).usage(since)])),
        });
    });

    /**
     * One line per business for a module's admin page (Orders, Appointments, Leads, FAQ, Tickets), from the stores'
     * own counters. A business whose numbers cannot be read is left out rather than failing the whole list.
     */
    admin.get('/services/:service/usage', (req, res) => {
        const line = USAGE_LINES[req.params.service];
        if (!line) return res.json({ usage: {} });
        const usage = {};
        for (const t of tenancy.listTenants()) {
            try {
                usage[t.id] = line(db.forTenant(t.id));
            } catch {
                // a tenant whose tables are not there yet has nothing to show
            }
        }
        res.json({ usage });
    });

    // Open to every staff role, for the names beside payments, referrals and services; the whole record (tax ids,
    // address, balance, numbers) only for a role that opens Tenants (SEC10).
    admin.get('/tenants', (req, res) => res.json({
        tenants: !req.user.access || req.user.access.tenants?.includes('view')
            ? tenancy.listTenants().map(tenantOverview)
            : tenancy.listTenants().map(({ id, name, slug, status, services }) => ({ id, name, slug, status, services })),
        services: openServices(),
    }));

    // Plans are platform-wide, so any tenant's handle reads the same catalogue.
    const catalogue = () => new BillingStore(db.forTenant(DEFAULT_TENANT_ID));
    /** Businesses on each plan key, archived ones excluded. */
    const subscriberCounts = () => new Map(db.db.prepare(
        `SELECT s.plan_key AS key, COUNT(*) AS n FROM subscriptions s
         JOIN tenants t ON t.id = s.tenant_id WHERE t.status != 'archived' GROUP BY s.plan_key`)
        .all().map((r) => [r.key, r.n]));
    /** An archived plan stays with whoever has it (renewals work) but is not handed out again. */
    const planOr404 = (key, currentKey = null, tenantId = null) => {
        const plan = catalogue().getPlan(key);
        if (!plan) throw new BillingError('unknown plan', 404);
        // Another business's own plan is not on offer.
        if (plan.tenantId != null && plan.tenantId !== Number(tenantId)) throw new BillingError('unknown plan', 404);
        if (plan.active === false && plan.key !== currentKey) throw new BillingError('that plan is archived', 409);
        return plan;
    };

    /**
     * Put a business on a plan now: subscription first, then the plan's
     * services and tenant limits, so what the business can do follows what it
     * is on.  `setLimits` merges, so the operator's blockedWords and custom
     * safety switch survive a plan change. On a change, a limit moves only
     * while it still equals the old plan's value: an admin override stays.
     * So does a service the admin switched on beyond the old plan (WhatsApp Catalog, Orders: no plan sells them):
     * a renewal or plan change must not quietly switch it off again.
     */
    // No trial (removed 2026-11-20): a plan runs from now to the end date set for it.
    const applyPlan = (tenantId, plan, picked) => {
        const store = new BillingStore(db.forTenant(tenantId));
        const before = store.subscription()?.plan ?? null;
        const old = before?.tenantLimits ?? null;
        const extras = before ? (tenancy.getTenant(tenantId)?.services ?? []).filter((s) => !before.services.includes(s)) : [];
        const services = picked ?? [...plan.services, ...extras];
        const subscription = store.subscribe(tenantId, plan.key);
        // A business's own plan is its own settings: renewing it must not reset what was set for it.
        if (plan.tenantId !== Number(tenantId)) {
            tenancy.updateTenant(tenantId, { services });
            followPlanLimits(tenantId, old, plan.tenantLimits);
        }
        return subscription;
    };
    /** An optional payment note (PAYMENTS), checked before anything is written. */
    const paymentOr400 = (payment) => {
        if (payment == null || payment === '') return null;
        if (!PAYMENTS.includes(payment)) throw new BillingError(`payment must be one of ${PAYMENTS.join(', ')}`);
        return payment;
    };
    /**
     * The plan's price (the list price, or the amount agreed on a plan without one) is owed the moment the plan is
     * active: the business is activated (not pending), out of its trial, and paying (not free). Charged once a period,
     * unpaid until payments cover it. Called wherever one of those can change: a plan put on or renewed, activation,
     * marked paid, a price set.
     */
    const chargeIfActive = (req, tenantId, subscription = new BillingStore(db.forTenant(tenantId)).subscription(), renewed = false) => {
        if (!subscription || subscription.state !== 'active' || subscription.payment === 'free') return 0;
        if (tenancy.getTenant(tenantId)?.status !== 'active') return 0;
        // One billing cycle: monthly, quarterly or annual, from the plan's price per its own interval.
        const amount = cycleAmount(subscription.plan.price || subscription.customPrice, subscription.plan.interval, subscription.billingCycle);
        if (!amount || ledger.planChargedSince(tenantId, subscription.startsAt)) return 0;
        ledger.add(tenantId, {
            kind: 'plan', amount, currency: subscription.plan.currency,
            note: `${subscription.plan.name} plan, ${CYCLE_WORD[subscription.billingCycle] ?? 'monthly'}${renewed ? ', renewed' : ''}`,
            userId: req.user?.id ?? null,
        });
        return amount;
    };
    const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    /** Move a business's limits from `from` to `to`, keeping any an admin changed (no longer equal to `from`). */
    const followPlanLimits = (tenantId, from, to) => {
        const current = tenancy.getTenant(tenantId)?.limits ?? {};
        tenancy.setLimits(tenantId, Object.fromEntries(Object.entries(to ?? {})
            .filter(([key]) => !from || sameJson(current[key], from[key]))));
        runtimes.get(tenantId)?.applyPolicy();
    };

    admin.get('/billing/plans', (req, res) => {
        const counts = subscriberCounts();
        // Each plan's per-number day (the 'channels.dailyCap' rule at the plan's scope, else the platform's), so a
        // plan picker can show messages a day beside messages a month. 0 or null = no daily cap.
        const globalDay = policyStore.values('global')['channels.dailyCap'] ?? null;
        return res.json({
            plans: catalogue().plans().map((plan) => ({
                ...plan,
                subscribers: counts.get(plan.key) ?? 0,
                dailyCap: policyStore.values(`plan:${plan.key}`)['channels.dailyCap'] ?? globalDay,
            })),
            services: openServices(),
        });
    });

    /**
     * Subscribers follow a plan's edited tenant limits (an admin's own per-business change stays,
     * see followPlanLimits), so applyPlan's "still the old plan's value" test reads the live plan.
     */
    const followPlanEdit = (before, plan) => {
        if (!before?.key) return;
        const limits = !sameJson(before.tenantLimits ?? {}, plan.tenantLimits ?? {});
        // A service taken off the plan leaves its businesses, and one added reaches them; an extra an admin gave a
        // business by hand (never in the old plan) stays. Before, a removed one looked like such an extra for ever (BIL9).
        const was = new Set(before.services ?? []);
        const now = new Set(plan.services ?? []);
        const gone = [...was].filter((s) => !now.has(s));
        const added = [...now].filter((s) => !was.has(s));
        if (!limits && !gone.length && !added.length) return;
        db.db.prepare(`SELECT s.tenant_id AS id FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
                       WHERE s.plan_key = ? AND t.status != 'archived'`).all(plan.key)
            .forEach(({ id }) => {
                if (limits) followPlanLimits(id, before.tenantLimits ?? {}, plan.tenantLimits);
                const tenant = tenancy.getTenant(id);
                if (!tenant || plan.tenantId === Number(id) || (!gone.length && !added.length)) return;
                const services = [...new Set([...tenant.services.filter((s) => !gone.includes(s)), ...added])];
                if (!sameJson([...tenant.services].sort(), [...services].sort())) tenancy.updateTenant(id, { services });
            });
    };

    /**
     * Rules saved where they no longer belong (policy/index.js `scopes`) move to the one place each value lives now,
     * then the old rule is deleted: plan quotas onto the plan, a business's numbers, templates, blocked words, day,
     * gaps and retries onto its own limits and anti-ban. Caps keep the tighter value, so nothing loosens. Runs at
     * start; with nothing left to move it is one query.
     */
    const foldMisplacedRules = () => {
        const field = new Map(POLICY_FIELDS.map((f) => [f.key, f]));
        const rows = db.db.prepare('SELECT scope, key, value FROM platform_policy').all()
            .filter((r) => field.has(r.key) && !allowedAt(field.get(r.key), r.scope));
        if (!rows.length) return;
        const plans = () => catalogue().plans();
        const tenantsOn = (planKey) => db.db.prepare(
            "SELECT s.tenant_id AS id FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id WHERE s.plan_key = ? AND t.status != 'archived'")
            .all(planKey).map((r) => r.id);
        const allTenants = () => tenancy.listTenants().map((t) => t.id);
        const quota = { 'billing.messagesPerMonth': 'messagesPerMonth', 'billing.apiRequestsPerMonth': 'apiRequests', 'billing.storageMb': 'storageMb' };
        const own = { 'channels.maxNumbers': 'maxChannels', 'templates.maxTemplates': 'maxTemplates' };
        const tighterLimit = (id, key, cap) => tenancy.setLimits(id, { [key]: tighterCap(tenancy.getTenant(id)?.limits?.[key], cap) });
        for (const { scope, key, value: raw } of rows) {
            const value = JSON.parse(raw);
            const tenantId = scope.startsWith('tenant:') ? Number(scope.slice(7)) : null;
            const planKeys = scope === 'global' ? plans().map((p) => p.key) : scope.startsWith('plan:') ? [scope.slice(5)] : [];
            try {
                if (quota[key] && tenantId == null) {
                    // A plan-level rule wins over the platform's for that plan, as it did when it was read.
                    for (const k of planKeys.filter((k) => scope !== 'global' || !rows.some((r) => r.scope === `plan:${k}` && r.key === key))) {
                        const plan = catalogue().getPlan(k);
                        if (plan) catalogue().savePlan({ ...plan, limits: { ...plan.limits, [quota[key]]: Number(value) === 0 ? null : Number(value) } });
                    }
                } else if (key === 'billing.messagesPerMonth' && tenantId != null) {
                    tenancy.setLimits(tenantId, { messagesPerMonth: Number(value) === 0 ? null : Number(value) });
                } else if (own[key] && Number(value) > 0) {
                    for (const k of planKeys) {
                        const plan = catalogue().getPlan(k);
                        if (plan) catalogue().savePlan({ ...plan, tenantLimits: { ...plan.tenantLimits, [own[key]]: tighterCap(plan.tenantLimits?.[own[key]], value) } });
                    }
                    const ids = tenantId != null ? [tenantId] : scope === 'global' ? allTenants() : planKeys.flatMap(tenantsOn);
                    ids.forEach((id) => tighterLimit(id, own[key], value));
                } else if (key === 'templates.blockedWords' && tenantId != null && Array.isArray(value) && value.length) {
                    const words = String(tenancy.getTenant(tenantId)?.limits?.blockedWords ?? '');
                    tenancy.setLimits(tenantId, { blockedWords: [words, ...value].filter(Boolean).join(', ') });
                } else if (tenantId != null && key.startsWith('channels.')) {
                    const safety = tenancy.getTenant(tenantId)?.safety ?? {};
                    const n = Number(value);
                    const patch = {
                        'channels.dailyCap': { dailyLimit: safety.dailyLimit > 0 ? Math.min(safety.dailyLimit, n) : n },
                        'channels.retryLimit': { maxRetries: safety.maxRetries == null ? n : Math.min(safety.maxRetries, n) },
                    }[key];
                    if (patch) tenancy.setSafety(tenantId, patch);
                }
                db.db.prepare('DELETE FROM platform_policy WHERE scope = ? AND key = ?').run(scope, key);
            } catch (err) {
                // Kept where it was (no longer read there) rather than lost; the next start tries again.
                logger.warn('could not move a rule to its new place', { scope, key, error: err.message });
            }
        }
        logger.info('moved rules to their one place', { count: rows.length });
    };
    foldMisplacedRules();

    admin.put('/billing/plans/:key', (req, res) => {
        try {
            // Merge over what is in force, so a partial PUT (say, active: false, or one limit)
            // does not reset everything else to defaults. The three maps merge key by key: a
            // body with only { limits: { messagesPerMonth } } must keep the plan's other limits,
            // or every subscriber would be pushed to "unlimited" / off for them.
            const before = catalogue().getPlan(req.params.key) ?? {};
            const body = req.body ?? {};
            const merged = { ...before, ...body, key: req.params.key };
            for (const field of ['limits', 'tenantLimits', 'features']) {
                if (body[field] && typeof body[field] === 'object') merged[field] = { ...before[field], ...body[field] };
            }
            const plan = catalogue().savePlan(merged);
            followPlanEdit(before, plan);
            audit(req, 'plan.save', plan.key, plan.name);
            return res.json({ plan });
        } catch (err) {
            return fail(res, err);
        }
    });

    admin.delete('/billing/plans/:key', (req, res) => {
        try {
            const { key } = req.params;
            const custom = !DEFAULT_PLANS[key];
            if (custom && subscriberCounts().get(key)) {
                return res.status(409).json({ errors: ["Move this plan's businesses to another plan first."] });
            }
            const before = catalogue().getPlan(key);
            const plan = catalogue().removePlan(key);
            // "Reset to default" on a built-in plan moves its businesses back with it, as an edit does.
            if (plan) followPlanEdit(before, plan);
            audit(req, 'plan.remove', key);
            return res.json(custom ? { removed: true } : { plan });
        } catch (err) {
            return fail(res, err);
        }
    });

    admin.put('/tenants/:id/subscription', (req, res) => {
        try {
            const tenant = tenancy.getTenant(req.params.id);
            if (!tenant || tenant.status === 'archived') return res.status(404).json({ errors: ['tenant not found'] });
            const before = new BillingStore(db.forTenant(tenant.id)).subscription();
            const plan = planOr404(req.body?.planKey, before?.planKey, tenant.id);
            const payment = paymentOr400(req.body?.payment);
            // What this business pays on a plan with no list price (Enterprise, custom), checked before anything is written.
            const raw = req.body?.amount;
            const agreed = raw === undefined || raw === null || raw === '' ? null : amountOr400(raw);
            if (agreed !== null && plan.price) throw new BillingError(`${plan.name} has a list price; an amount is only for plans without one.`);
            let subscription = applyPlan(tenant.id, plan);
            if (before?.planKey === plan.key) subscription = new BillingStore(db.forTenant(tenant.id)).renewEnd();
            if (payment) subscription = new BillingStore(db.forTenant(tenant.id)).setPayment(payment);
            if (agreed !== null) subscription = new BillingStore(db.forTenant(tenant.id)).setCustomPrice(agreed);
            const charged = chargeIfActive(req, tenant.id, subscription, before?.planKey === plan.key);
            audit(req, 'tenant.subscription', tenant.id, {
                planKey: plan.key, state: subscription.state, payment, charged, currency: plan.currency,
            });
            notifyPlan(tenant.id, subscription, before?.planKey === plan.key, charged);
            return res.json({ subscription, tenant: tenantOverview(tenancy.getTenant(tenant.id)) });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** Paid or free on its own: unlike the PUT above, it does not renew the plan, touch the period or charge. */
    admin.put('/tenants/:id/payment', (req, res) => {
        try {
            const payment = paymentOr400(req.body?.payment);
            if (!payment) return res.status(400).json({ errors: ['Choose paid or free.'] });
            const id = Number(req.params.id);
            const subscription = new BillingStore(db.forTenant(id)).setPayment(payment);
            // Marked paid now: this period's plan price is owed at once, not from the next renewal.
            const charged = payment === 'paid' ? chargeIfActive(req, id, subscription) : 0;
            audit(req, 'tenant.payment', id, { payment, charged, currency: subscription.plan.currency });
            const tenant = tenancy.getTenant(id);
            return res.json({ subscription, ...(tenant ? { tenant: tenantOverview(tenant) } : {}) });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** What a business pays on a plan with no list price (Enterprise, custom): `amount`, or null to remove it. */
    admin.put('/tenants/:id/price', (req, res) => {
        try {
            const tenant = tenancy.getTenant(req.params.id);
            if (!tenant || tenant.status === 'archived') return res.status(404).json({ errors: ['tenant not found'] });
            const subscription = new BillingStore(db.forTenant(tenant.id)).setCustomPrice(req.body?.amount ?? null);
            // A price set on a plan that had none: this period is charged now, once.
            const charged = chargeIfActive(req, tenant.id, subscription);
            audit(req, 'tenant.price', tenant.id, {
                amount: subscription.customPrice, currency: subscription.plan.currency, interval: subscription.plan.interval, charged,
            });
            return res.json({ subscription, tenant: tenantOverview(tenancy.getTenant(tenant.id)) });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** How often the business is billed (`cycle`: month | quarter | year); charged now if nothing was this period. */
    admin.put('/tenants/:id/cycle', (req, res) => {
        try {
            const tenant = tenancy.getTenant(req.params.id);
            if (!tenant || tenant.status === 'archived') return res.status(404).json({ errors: ['tenant not found'] });
            const subscription = new BillingStore(db.forTenant(tenant.id)).setCycle(req.body?.cycle);
            const charged = chargeIfActive(req, tenant.id, subscription);
            audit(req, 'tenant.cycle', tenant.id, { cycle: subscription.billingCycle, charged, currency: subscription.plan.currency });
            return res.json({ subscription, tenant: tenantOverview(tenancy.getTenant(tenant.id)) });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** When the plan started (`startsAt`: a date); the next renewal counts from it. */
    admin.put('/tenants/:id/start', (req, res) => {
        try {
            const tenant = tenancy.getTenant(req.params.id);
            if (!tenant || tenant.status === 'archived') return res.status(404).json({ errors: ['tenant not found'] });
            const subscription = new BillingStore(db.forTenant(tenant.id)).setStart(req.body?.startsAt);
            audit(req, 'tenant.start', tenant.id, { startsAt: subscription.startsAt });
            return res.json({ subscription, tenant: tenantOverview(tenancy.getTenant(tenant.id)) });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** The plan's end date (`validUntil`: a date, or null for none: it renews monthly). */
    admin.put('/tenants/:id/validity', (req, res) => {
        try {
            const tenant = tenancy.getTenant(req.params.id);
            if (!tenant || tenant.status === 'archived') return res.status(404).json({ errors: ['tenant not found'] });
            const subscription = new BillingStore(db.forTenant(tenant.id)).setValidity(req.body?.validUntil ?? null);
            audit(req, 'tenant.validity', tenant.id, { validUntil: subscription.validUntil });
            return res.json({ subscription, tenant: tenantOverview(tenancy.getTenant(tenant.id)) });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** A top-up: more days of validity and/or more messages this month, on the plan the business is on. */
    admin.post('/tenants/:id/topup', (req, res) => {
        try {
            const tenant = tenancy.getTenant(req.params.id);
            if (!tenant || tenant.status === 'archived') return res.status(404).json({ errors: ['tenant not found'] });
            const days = Number(req.body?.days ?? 0);
            const messages = Number(req.body?.messages ?? 0);
            // Its price, optional: charged (unpaid until paid) once the top-up is in.
            const raw = req.body?.amount;
            const amount = raw === undefined || raw === null || raw === '' || Number(raw) === 0 ? 0 : amountOr400(raw);
            const subscription = new BillingStore(db.forTenant(tenant.id)).topUp({ days, messages });
            if (amount) {
                const parts = [days ? `${days} day${days === 1 ? '' : 's'}` : '', messages ? `${messages.toLocaleString('en-IN')} messages` : ''];
                ledger.add(tenant.id, {
                    kind: 'topup', amount, currency: subscription.plan.currency,
                    note: `Top-up: ${parts.filter(Boolean).join(' and ')}`, userId: req.user?.id ?? null,
                });
            }
            audit(req, 'tenant.topup', tenant.id, { days, messages, validUntil: subscription.validUntil, amount, currency: subscription.plan.currency });
            notifyTenant('topup_added', tenant.id, {
                topup: [days ? `${days} day${days === 1 ? '' : 's'}` : '', messages ? `${messages.toLocaleString('en-IN')} messages` : '']
                    .filter(Boolean).join(' and '),
                amount: amount ? inr(amount, subscription.plan.currency) : '',
                amount_text: amount ? ` (${inr(amount, subscription.plan.currency)})` : '',
                date: day(subscription.validUntil ?? subscription.renewsAt ?? subscription.currentPeriodEnd),
            }, `topup:${tenant.id}:${Date.now()}`);
            return res.json({ subscription, tenant: tenantOverview(tenancy.getTenant(tenant.id)) });
        } catch (err) {
            return fail(res, err);
        }
    });

    /**
     * Create plan: the business gets a plan of its own, made from what it has now (its services and limits, the
     * plan's quotas, rules and price, its dates, cycle and payment), and moves onto it without a new period, so
     * nothing is charged twice. From then on its plan is edited in its settings, not the shared catalogue.
     */
    admin.post('/tenants/:id/own-plan', (req, res) => {
        try {
            const tenant = tenancy.getTenant(req.params.id);
            if (!tenant || tenant.status === 'archived') return res.status(404).json({ errors: ['tenant not found'] });
            const store = new BillingStore(db.forTenant(tenant.id));
            const before = store.subscription();
            const key = `own-${tenant.id}`;
            if (before?.planKey === key) return res.status(409).json({ errors: ['This business already has its own plan.'] });
            const from = before?.plan ?? null;
            const plan = catalogue().savePlan({
                key, name: 'Own plan', tier: from?.tier ?? 0, description: `Made for ${tenant.name}`,
                // No list price: what it pays is the amount set for it (Billing).
                price: 0, currency: from?.currency ?? 'INR', interval: from?.interval ?? 'month',
                services: tenant.services, limits: from?.limits ?? {}, features: from?.features ?? {},
                tenantLimits: from?.tenantLimits ?? {}, active: false, tenantId: tenant.id,
            });
            // The shared plan's rules (its day per number, sending speed) come along.
            if (before) {
                const rules = policyStore.values(`plan:${before.planKey}`);
                if (Object.keys(rules).length) policyStore.set(`plan:${key}`, rules);
            }
            const was = store.row();
            let subscription = store.subscribe(tenant.id, key, { startsAt: before?.startsAt ?? null });
            // Its own plan is the same subscription under another key: a cancellation made in Plans & billing (now or
            // at the period end) and a scheduled change stay as they were, or the business keeps sending unbilled (BIL3).
            if (was) {
                store.patch({
                    status: was.status, cancel_at_period_end: was.cancel_at_period_end, cancelled_at: was.cancelled_at,
                    current_period_end: was.current_period_end, pending_plan_key: was.pending_plan_key,
                });
                subscription = store.subscription();
            }
            const price = before ? (before.plan.price || before.customPrice || 0) : 0;
            if (price) subscription = store.setCustomPrice(price);
            const charged = chargeIfActive(req, tenant.id, subscription);
            audit(req, 'tenant.own_plan', tenant.id, { from: before?.planKey ?? null, price, charged, currency: plan.currency });
            return res.status(201).json({ subscription, plan, tenant: tenantOverview(tenancy.getTenant(tenant.id)) });
        } catch (err) {
            return fail(res, err);
        }
    });

    // ---- payments: what a business was charged (plan, top-ups), what it paid, and what is still due ----
    const liveTenant = (id) => {
        const tenant = tenancy.getTenant(id);
        if (!tenant || tenant.status === 'archived') throw new BillingError('tenant not found', 404);
        return tenant;
    };
    /** The price a business's plan bills at: the list price, else the amount agreed; null for none. */
    /** What one billing cycle of the business's plan costs (list price, else the agreed amount); null for none. */
    const billedPrice = (sub) => (sub ? (cycleAmount(sub.plan.price || sub.customPrice, sub.plan.interval, sub.billingCycle) || null) : null);
    /** The cycle as the price is shown: per month, quarter or year. */
    const cycleOf = (sub) => sub?.billingCycle ?? 'month';

    admin.get('/tenants/:id/payments', (req, res) => {
        try {
            const tenant = liveTenant(req.params.id);
            const sub = new BillingStore(db.forTenant(tenant.id)).subscription();
            return res.json({
                ...ledger.statement(tenant.id),
                currency: sub?.plan.currency ?? 'INR',
                interval: cycleOf(sub),
                planPrice: billedPrice(sub),
                payment: sub?.payment ?? null,
            });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** "They paid": `amount`, an optional `note` (how, a reference) and `paidAt` (default now). */
    admin.post('/tenants/:id/payments', (req, res) => {
        try {
            const tenant = liveTenant(req.params.id);
            const sub = new BillingStore(db.forTenant(tenant.id)).subscription();
            const entry = ledger.add(tenant.id, {
                kind: 'payment', amount: req.body?.amount, currency: sub?.plan.currency ?? 'INR',
                note: req.body?.note ?? '', method: req.body?.method, at: req.body?.paidAt || null, userId: req.user?.id ?? null,
            });
            audit(req, 'tenant.paid', tenant.id, { amount: entry.amount, currency: entry.currency, method: entry.method });
            if (referrals.earn(tenant.id, entry)) adminFeed.publish('referrals', null);
            const statement = ledger.statement(tenant.id);
            notifyTenant('payment_received', tenant.id, {
                amount: inr(entry.amount, entry.currency), due: inr(statement.due, entry.currency), today: day(entry.at),
            }, `payment:${entry.id}`);
            return res.status(201).json({ entry, ...statement });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** A charge or payment entered by mistake. */
    admin.delete('/tenants/:id/payments/:entryId', (req, res) => {
        try {
            const tenant = liveTenant(req.params.id);
            const entry = ledger.remove(tenant.id, req.params.entryId);
            if (entry.kind === 'payment' && referrals.reverse(entry.id).length) adminFeed.publish('referrals', null);
            audit(req, 'tenant.ledger.remove', tenant.id, { kind: entry.kind, amount: entry.amount, currency: entry.currency });
            return res.json(ledger.statement(tenant.id));
        } catch (err) {
            return fail(res, err);
        }
    });

    /** Every business's money at a glance (the Payments page): plan price, charged, paid, due, top-ups. */
    admin.get('/payments', (req, res) => {
        const sums = ledger.all();
        const none = totals([]);
        // A deleted business that still owes money stays listed: its balance must not vanish from every total (ADM1).
        const rows = tenancy.listTenants({ includeArchived: true }).filter((t) => t.status !== 'archived' || (sums.get(t.id)?.due ?? 0) > 0).map((tenant) => {
            const sub = new BillingStore(db.forTenant(tenant.id)).subscription();
            return {
                tenantId: tenant.id, name: tenant.name, slug: tenant.slug, status: tenant.status,
                planKey: sub?.planKey ?? null, planName: sub?.plan.name ?? null, planPrice: billedPrice(sub),
                currency: sub?.plan.currency ?? 'INR', interval: cycleOf(sub), payment: sub?.payment ?? null,
                state: sub?.state ?? null, validUntil: sub?.validUntil ?? null,
                ...none, lastPaidAt: null, ...sums.get(tenant.id),
            };
        });
        return res.json({ rows });
    });

    /**
     * What the business has used against each limit, for Tenant settings > Limits (read only: limits change under
     * Plan). Counted the way each limit is enforced, so the numbers here are the ones the business runs into.
     * `limit` null = no limit; 0 = none allowed.
     */
    admin.get('/tenants/:id/usage', (req, res) => {
        const tenant = tenancy.getTenant(req.params.id);
        if (!tenant || tenant.status === 'archived') return res.status(404).json({ errors: ['tenant not found'] });
        const scoped = db.forTenant(tenant.id);
        const policy = policyStore.resolve(tenant.id).values;
        const billing = new BillingStore(scoped, { overrides: () => policy, ownLimits: () => tenant.limits });
        const usage = billing.usage();
        const metric = (key) => usage.metrics.find((m) => m.metric === key) ?? { used: 0, limit: null };
        const templateCount = db.db.prepare('SELECT COUNT(*) AS n FROM templates WHERE tenant_id = ?').get(tenant.id).n;
        const rows = [
            { key: 'numbers', label: 'WhatsApp numbers', used: new Channels(scoped).list().length, limit: numberCap(tenant.limits, policy) },
            { key: 'users', label: 'Team members', used: tenancy.listUsers(tenant.id).filter((u) => !u.disabled).length, limit: capOf(tenant.limits.maxUsers) },
            { key: 'templates', label: 'Templates', used: templateCount, limit: tighterCap(tenant.limits.maxTemplates, policy['templates.maxTemplates']) },
            { key: 'messages', label: 'Messages this month', used: metric('messages').used, limit: metric('messages').limit },
            { key: 'api_requests', label: 'API requests this month', used: metric('api_requests').used, limit: metric('api_requests').limit },
            { key: 'storage_mb', label: 'Storage (MB)', used: metric('storage_mb').used, limit: metric('storage_mb').limit },
        ];
        return res.json({ period: usage.period, rows, uploadMb: MAX_UPLOAD_MB });
    });

    admin.delete('/tenants/:id/subscription', (req, res) => {
        try {
            const immediate = req.query.immediate === 'true';
            const subscription = new BillingStore(db.forTenant(Number(req.params.id))).cancel({ atPeriodEnd: !immediate });
            audit(req, 'tenant.subscription.cancel', Number(req.params.id), { immediate });
            return res.json({ subscription });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** A business and its owner, on a plan when one is named; shared by "New tenant" and converting a lead. */
    /** The cheapest plan still offered: where a pending business starts until the admin picks its plan. */
    const firstPlanKey = () => catalogue().plans().filter((p) => p.active !== false && p.tenantId == null).sort((a, b) => a.tier - b.tier)[0]?.key;

    const createTenant = async (req, input) => {
        // A pending business (Add tenant, or an accepted lead) starts on the first plan, paying, with a password nobody
        // knows: the admin sets it up in Tenant settings and activating it sets the owner's real password.
        const body = input.status === 'pending'
            ? {
                planKey: firstPlanKey(), payment: 'paid', ...input,
                owner: { password: `${crypto.randomUUID()}${crypto.randomUUID()}`, ...input.owner },
            }
            : input;
        // Resolved before the tenant exists, so a bad key creates nothing.
        const plan = body.planKey ? planOr404(body.planKey) : null;
        const payment = paymentOr400(body.payment);
        // The admin may hand-pick services on top of a plan; omitted = the plan's own.
        const services = Array.isArray(body.services) ? body.services : plan?.services;
        const { tenant: created, owner: user } = await tenancy.createTenantWithOwner(
            plan ? { ...body, services } : body);
        if (plan) applyPlan(created.id, plan, services);
        if (plan && payment) new BillingStore(db.forTenant(created.id)).setPayment(payment);
        if (plan) chargeIfActive(req, created.id);
        const tenant = tenancy.getTenant(created.id);
        req.tenantId = tenant.id; // the new business's own trail, not "Platform"
        audit(req, 'tenant.create', tenant.id, plan ? `${tenant.slug} on ${plan.key}` : tenant.slug);
        return { tenant: tenantOverview(tenant), owner: user };
    };

    admin.post('/tenants', async (req, res) => {
        try {
            const created = await createTenant(req, req.body ?? {});
            if (req.body?.referrer) setReferrer(req, created.tenant.id, req.body.referrer);
            return res.status(201).json(created);
        } catch (err) {
            return fail(res, err);
        }
    });

    // ---- Wuzie's own WhatsApp number (platform/notify.js): linked and run like a business's, on a hidden tenant ----
    const systemRuntime = () => {
        const system = tenancy.systemTenant({ create: true });
        return { system, runtime: runtimeFor(system.id) };
    };

    /** The page's data: which number, the messages it sends, and the last 50 it sent. */
    admin.get('/wuzie', (req, res) => {
        const { system, runtime } = systemRuntime();
        const channel = runtime.channels.getDefault();
        const log = db.db.prepare(
            `SELECT message_id, recipient, message, status, error, campaign_id, created_at, sent_at FROM messages
             WHERE tenant_id = ? AND direction = 'outbound' ORDER BY created_at DESC LIMIT 50`).all(system.id);
        return res.json({
            tenantId: system.id,
            channelId: channel?.id ?? null,
            transports: TRANSPORTS,
            messages: platformMessages.list(),
            log: log.map((m) => ({
                id: m.message_id, to: m.recipient, text: m.message, status: m.status, error: m.error ?? null,
                kind: String(m.campaign_id ?? '').replace(/^wuzie:/, '') || 'message', createdAt: m.created_at, sentAt: m.sent_at,
            })),
        });
    });

    /** One message's switch and/or text (an empty text goes back to the default). */
    admin.put('/wuzie/messages/:kind', (req, res) => {
        const saved = platformMessages.save(req.params.kind, req.body ?? {});
        if (!saved) return res.status(404).json({ errors: ['unknown message'] });
        audit(req, 'wuzie.message', saved.kind, { enabled: saved.enabled });
        return res.json({ message: saved });
    });

    /** A test message to any number, to check the link end to end. */
    admin.post('/wuzie/test', (req, res) => {
        const text = String(req.body?.text ?? '').trim() || 'This is a test message from Wuzie.';
        const result = notifier.send({ to: req.body?.to, text, key: `test:${Date.now()}`, kind: 'test' });
        if (!result.sent) return res.status(409).json({ errors: [result.reason] });
        audit(req, 'wuzie.test', result.recipient);
        return res.json(result);
    });

    /**
     * One message from the Wuzie number to many: every business, the ones chosen, and/or typed numbers. Queued as
     * campaign traffic, so it is paced like a bulk send and never holds up a client's update. {name} and {business}
     * are filled per business. "All" leaves out archived businesses and those that switched Wuzie updates off.
     */
    admin.post('/wuzie/broadcast', (req, res) => {
        const body = req.body ?? {};
        const text = String(body.text ?? '').trim();
        if (!text && !body.mediaId) return res.status(400).json({ errors: ['Write the message or add an image.'] });
        if (text.length > 1000) return res.status(400).json({ errors: ['Keep the message under 1000 characters.'] });
        const all = body.tenants === 'all';
        const ids = all ? [] : (Array.isArray(body.tenants) ? body.tenants.map(Number).filter(Number.isInteger) : []);
        const numbers = (Array.isArray(body.numbers) ? body.numbers : String(body.numbers ?? '').split(/[\n,;]+/))
            .map((n) => String(n).trim()).filter(Boolean);
        if (numbers.length > 500) return res.status(400).json({ errors: ['Send to 500 typed numbers at most.'] });
        const tenants = all
            ? tenancy.listTenants().filter((t) => t.status !== 'archived' && t.wuzieUpdates !== false)
            : ids.map((id) => tenancy.getTenant(id)).filter((t) => t && t.status !== 'system');
        // Open account requests only: a lead accepted or dismissed meanwhile is left out.
        const openLeads = (Array.isArray(body.leads) ? body.leads : []).slice(0, 1000)
            .map((id) => leads.get(id)).filter((l) => l && (l.status === 'new' || l.status === 'hold'));
        if (!tenants.length && !openLeads.length && !numbers.length) return res.status(400).json({ errors: ['Choose who gets it.'] });
        const state = notifier.systemState();
        if (!state?.transport?.isConnected?.()) return res.status(409).json({ errors: ['The Wuzie WhatsApp number is not linked.'] });
        // An image uploaded through the number's own API (/wuzie/api/media/upload), so it is the system tenant's.
        const media = body.mediaId ? state.media.get(String(body.mediaId)) : null;
        if (body.mediaId && !media) return res.status(404).json({ errors: ['The image was not found. Add it again.'] });

        const batch = Date.now().toString(36);
        const queued = [];
        const skipped = [];
        const seen = new Set();
        // One message per number, however it was written (a business's number typed again, +91 or not).
        const one = (to, label, vars) => {
            let recipient;
            try { recipient = normalizePhone(to, state.config.defaultCountryCode || '91'); } catch (err) {
                skipped.push({ to: label, reason: err.message });
                return;
            }
            if (seen.has(recipient)) return;
            seen.add(recipient);
            const result = notifier.send({
                to: `+${recipient}`, text: renderText(text, vars), key: `broadcast:${batch}:${recipient}`, kind: 'broadcast', messageType: 'campaign', media,
            });
            if (result.sent) queued.push(label); else skipped.push({ to: label, reason: result.reason });
        };
        for (const tenant of tenants) {
            const owner = tenancy.ownerOf(tenant.id);
            const phone = tenant.contactPhone || leads.forTenant(tenant.id)?.phone || '';
            if (!phone) { skipped.push({ to: tenant.name, reason: 'No WhatsApp number on file.' }); continue; }
            one(phone, tenant.name, { name: owner?.name || tenant.name, business: tenant.name });
        }
        for (const lead of openLeads) {
            const label = lead.business || lead.name;
            if (!lead.phone) { skipped.push({ to: label, reason: 'No WhatsApp number given.' }); continue; }
            one(lead.phone, label, { name: lead.name, business: lead.business });
        }
        for (const number of numbers) one(number, number, {});
        audit(req, 'wuzie.broadcast', String(queued.length), { queued: queued.length, skipped: skipped.length, leads: openLeads.length });
        return res.json({ queued: queued.length, skipped });
    });

    // ---- Wuzie's own email (mail/mailer.js): written and sent from the same page ----
    admin.get('/wuzie/email', (req, res) => res.json({
        configured: mailer.configured,
        from: mailer.from,
        templates: platformEmails.templates(),
        log: platformEmails.recent(),
        automatic: AUTOMATIC_EMAILS.map(({ kind, label, when, to }) => ({ kind, label, when, to })),
    }));

    /** One automatic email, with sample details. */
    admin.get('/wuzie/email/automatic/:kind', (req, res) => {
        const item = AUTOMATIC_EMAILS.find((e) => e.kind === req.params.kind);
        if (!item) return res.status(404).json({ errors: ['unknown email'] });
        const { subject, html } = item.sample(publicBaseUrl);
        return res.json({ subject, html: withInlineLogo(html) });
    });

    /** The email as a client will get it, with sample words. */
    admin.post('/wuzie/email/preview', (req, res) => {
        const vars = { name: 'Priya', business: String(req.body?.business ?? '') || 'Sunrise Traders', email: 'priya@example.com' };
        const subject = renderText(String(req.body?.subject ?? ''), vars);
        return res.json({ html: withInlineLogo(customEmail({ subject, body: renderText(String(req.body?.body ?? ''), vars) }).html) });
    });

    /**
     * One email to many: every business's owner, the ones chosen, open leads and/or typed addresses, each address
     * once. "All" leaves out archived businesses and those that switched Wuzie updates off, as the WhatsApp send does.
     */
    admin.post('/wuzie/email/send', (req, res) => {
        try {
            if (!mailer.configured) throw new EmailError('Email is not set up on this server.', 409);
            const body = req.body ?? {};
            const message = cleanMessage(body);
            const typed = (Array.isArray(body.emails) ? body.emails : String(body.emails ?? '').split(/[\n,;]+/))
                .map((e) => String(e).trim()).filter(Boolean);
            if (typed.length > 500) throw new EmailError('Send to 500 typed addresses at most.');
            const all = body.tenants === 'all';
            const ids = all ? [] : (Array.isArray(body.tenants) ? body.tenants.map(Number).filter(Number.isInteger) : []);
            const tenants = all
                ? tenancy.listTenants().filter((t) => t.status !== 'archived' && t.wuzieUpdates !== false)
                : ids.map((id) => tenancy.getTenant(id)).filter((t) => t && t.status !== 'system');
            const openLeads = (Array.isArray(body.leads) ? body.leads : []).slice(0, 1000)
                .map((id) => leads.get(id)).filter((l) => l && (l.status === 'new' || l.status === 'hold'));
            if (!tenants.length && !openLeads.length && !typed.length) throw new EmailError('Choose who gets it.');

            const items = [];
            const skipped = [];
            const seen = new Set();
            const one = (address, label, vars) => {
                const to = String(address ?? '').trim().toLowerCase();
                if (!isEmail(to)) { skipped.push({ to: label, reason: to ? 'Not a valid email address.' : 'No email address on file.' }); return; }
                if (seen.has(to)) return;
                seen.add(to);
                const filled = { ...vars, email: to };
                items.push({ to, label, subject: renderText(message.subject, filled), body: renderText(message.body, filled) });
            };
            for (const tenant of tenants) {
                const owner = tenancy.ownerOf(tenant.id);
                one(owner?.email, tenant.name, { name: owner?.name || tenant.name, business: tenant.name });
            }
            for (const lead of openLeads) one(lead.email, lead.business || lead.name, { name: lead.name, business: lead.business });
            for (const address of typed) one(address, address, {});
            platformEmails.enqueue(items);
            adminFeed.publish('wuzie_email', null);
            audit(req, 'wuzie.email', String(items.length), { queued: items.length, skipped: skipped.length, subject: message.subject });
            return res.json({ queued: items.length, skipped });
        } catch (err) {
            return fail(res, err);
        }
    });

    const saveEmailTemplate = (req, res, id) => {
        try {
            const template = platformEmails.saveTemplate(id, req.body ?? {});
            audit(req, 'wuzie.email_template', template.name);
            adminFeed.publish('wuzie_email', null);
            return res.json({ template });
        } catch (err) {
            return fail(res, err);
        }
    };
    admin.post('/wuzie/email/templates', (req, res) => saveEmailTemplate(req, res, null));
    admin.put('/wuzie/email/templates/:id', (req, res) => saveEmailTemplate(req, res, Number(req.params.id)));
    admin.delete('/wuzie/email/templates/:id', (req, res) => {
        if (!platformEmails.deleteTemplate(Number(req.params.id))) return res.status(404).json({ errors: ['That template no longer exists.'] });
        audit(req, 'wuzie.email_template', req.params.id, { deleted: true });
        adminFeed.publish('wuzie_email', null);
        return res.json({ ok: true });
    });

    /**
     * Everything else (connection, QR, config, level, safety) is the number's own API, as a business's Connection
     * page uses it, addressed to the system tenant's number whatever tenant or number the browser last had open.
     */
    admin.use('/wuzie/api', (req, res, next) => {
        const { system, runtime } = systemRuntime();
        // Unlinking, reconnecting or reconfiguring the platform's own number is on record (SEC14).
        if (!isRead(req.method)) {
            res.on('finish', () => {
                if (res.statusCode < 400) audit(req, 'wuzie.number', `${req.method} ${req.path}`.slice(0, 120), {});
            });
        }
        req.tenantId = system.id;
        delete req.headers['x-channel-id'];
        bindContext({ tenantId: system.id });
        return runtime.router(req, res, next);
    });

    // ---- leads: account requests from the public site, converted into tenants here ----
    // `:leadId`, not `:id`: admin.param('id') would file the lead's number as a tenant id.
    admin.get('/leads', (req, res) => res.json(leads.list({ status: req.query.status })));

    admin.patch('/leads/:leadId', (req, res) => {
        try {
            const lead = leads.setStatus(req.params.leadId, req.body?.status);
            audit(req, `lead.${lead.status}`, String(lead.id));
            return res.json({ lead });
        } catch (err) {
            return fail(res, err);
        }
    });

    /**
     * Accept a lead: the business and its owner are added as a *pending* tenant on the first active plan (or the one
     * named), with a password nobody knows. The admin sets it up in Tenant settings and activates it there, which sets
     * the owner's password and emails it (POST /tenants/:id/activate). Pending tenants cannot sign in or send.
     */
    admin.post('/leads/:leadId/convert', async (req, res) => {
        try {
            const lead = leads.get(req.params.leadId);
            if (!lead) return res.status(404).json({ errors: ['lead not found'] });
            if (lead.status === 'converted') return res.status(409).json({ errors: ['this lead is already a tenant'] });
            const created = await createTenant(req, {
                name: lead.business,
                slug: tenancy.freeSlug(lead.business),
                status: 'pending',
                contactPhone: lead.phone,
                ...(req.body?.planKey ? { planKey: req.body.planKey } : {}),
                owner: { name: lead.name, email: lead.email },
            });
            const converted = leads.markConverted(lead.id, created.tenant.id);
            const referrer = lead.referralCode && referrals.byCode(lead.referralCode);
            if (referrer) {
                referrals.attach(created.tenant.id, referrer.id);
                audit(req, 'referral.client', created.tenant.id, { referrer: referrer.code });
                adminFeed.publish('referrals', null);
            }
            adminFeed.publish('leads', null);
            return res.status(201).json({ tenant: created.tenant, lead: converted });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** The request a business was accepted from (Tenant settings' left column); null for one added by hand. */
    admin.get('/tenants/:id/lead', (req, res) => res.json({ lead: leads.forTenant(req.params.id) }));

    // ---- referrals (referrals.js): marketers, the businesses they brought, and what they earned ----
    // `:refId`, not `:id`: admin.param('id') would file the marketer's number as a tenant id.
    const referralChanged = (req, action, target, detail) => {
        audit(req, action, target, detail);
        adminFeed.publish('referrals', null);
    };
    const referrerOr404 = (id) => {
        const referrer = referrals.get(id);
        if (!referrer) throw new ReferralError('marketer not found', 404);
        return referrer;
    };

    admin.get('/referrals', (req, res) => res.json({ referrers: referrals.list() }));

    admin.post('/referrals', (req, res) => {
        try {
            const referrer = referrals.create(req.body ?? {});
            referralChanged(req, 'referral.create', referrer.code, { name: referrer.name });
            return res.status(201).json({ referrer });
        } catch (err) {
            return fail(res, err);
        }
    });

    admin.put('/referrals/:refId', (req, res) => {
        try {
            const referrer = referrals.update(req.params.refId, req.body ?? {});
            referralChanged(req, 'referral.update', referrer.code, {
                rate: `${referrer.commissionType} ${referrer.commissionValue}`, status: referrer.status,
            });
            return res.json({ referrer });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** One marketer: the businesses they brought and every commission, newest first. */
    admin.get('/referrals/:refId', (req, res) => {
        try {
            const referrer = referrerOr404(req.params.refId);
            return res.json({ referrer, clients: referrals.clients(referrer.id), commissions: referrals.commissions(referrer.id) });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** Tie a business added by hand to the marketer who brought it. A business already tied to another is a 409. */
    admin.post('/referrals/:refId/clients', (req, res) => {
        try {
            const referrer = referrerOr404(req.params.refId);
            const tenant = liveTenant(req.body?.tenantId);
            if (!referrals.attach(tenant.id, referrer.id)) {
                return res.status(409).json({ errors: [`${tenant.name} was already brought by ${referrals.forTenant(tenant.id)?.name}.`] });
            }
            referralChanged(req, 'referral.client', tenant.id, { referrer: referrer.code });
            return res.status(201).json({ clients: referrals.clients(referrer.id) });
        } catch (err) {
            return fail(res, err);
        }
    });

    admin.delete('/referrals/:refId/clients/:tenantId', (req, res) => {
        try {
            const referrer = referrerOr404(req.params.refId);
            if (referrals.detach(req.params.tenantId, referrer.id)) {
                referralChanged(req, 'referral.unlink', Number(req.params.tenantId), { referrer: referrer.code });
            }
            return res.json({ clients: referrals.clients(referrer.id) });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** "Paid": everything pending for the marketer, with the UPI or bank reference. */
    admin.post('/referrals/:refId/payout', (req, res) => {
        try {
            const { amount, referrer } = referrals.payout(req.params.refId, { reference: req.body?.reference });
            referralChanged(req, 'referral.payout', referrer.code, { amount, reference: String(req.body?.reference ?? '') });
            return res.json({ amount, referrer });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** The marketer who brought a business, for its settings; null for none. */
    admin.get('/tenants/:id/referrer', (req, res) => res.json({ referrer: referrals.forTenant(req.params.id) }));

    /**
     * Switch a pending business on: the owner's password is set to the one the admin chose, the business becomes
     * active, and (unless unticked) the owner is emailed their sign-in. The response says whether the email went.
     */
    // ---- Settings: staff roles (adminRoles.js) and the staff who hold them; full super admins only (the gate above) ----
    // `:roleId` / `:userId`, not `:id`: admin.param('id') would file them as tenant ids. Every answer is the whole page.
    const staffView = () => ({ roles: adminRoles.list(), staff: tenancy.listPlatformUsers(), sections: SECTION_ACTIONS });
    const roleIdOf = (id) => {
        if (!adminRoles.get(id)) throw new AdminRoleError('choose a role');
        return Number(id);
    };
    /** A staff member, never a full super admin: those are not managed here. */
    const staffOr404 = (id) => {
        const user = tenancy.getUser(id);
        if (!user || user.tenantId !== null || !user.adminRoleId || user.email.includes('#deleted-')) {
            throw new AdminRoleError('staff member not found', 404);
        }
        return user;
    };
    const staffRoute = (action, run) => async (req, res) => {
        try {
            const [target, detail, extra] = await run(req);
            audit(req, action, String(target), detail);
            return res.json({ ...staffView(), ...extra });
        } catch (err) {
            return fail(res, err);
        }
    };

    admin.get('/staff', (req, res) => res.json(staffView()));
    admin.post('/roles', staffRoute('admin_role.create', (req) => {
        const role = adminRoles.create(req.body ?? {});
        return [role.name, { pages: Object.keys(role.permissions).join(', ') }];
    }));
    admin.put('/roles/:roleId', staffRoute('admin_role.update', (req) => {
        const role = adminRoles.update(req.params.roleId, req.body ?? {});
        return [role.name, { pages: Object.keys(role.permissions).join(', ') }];
    }));
    admin.delete('/roles/:roleId', staffRoute('admin_role.delete', (req) => [adminRoles.remove(req.params.roleId).name, '']));
    admin.post('/staff', staffRoute('staff.create', async (req) => {
        const { name = '', email, password, roleId } = req.body ?? {};
        const user = await tenancy.createUser({ email, name, password, role: 'super_admin', adminRoleId: roleIdOf(roleId) });
        const roleName = adminRoles.get(user.adminRoleId).name;
        // Their sign-in by email; the page still shows it once, for when the email does not arrive.
        const base = siteUrl(req);
        const mail = await sendLogged({
            to: user.email,
            ...staffWelcomeEmail({ name: user.name, roleName, email: user.email, password, loginUrl: base && `${base}/login` }),
        }, user.name || user.email);
        return [user.email, { role: roleName }, { mail }];
    }));
    admin.put('/staff/:userId', staffRoute('staff.update', async (req) => {
        const target = staffOr404(req.params.userId);
        const { name, email, password, roleId } = req.body ?? {};
        tenancy.setStaff(target.id, { name, adminRoleId: roleIdOf(roleId ?? target.adminRoleId) });
        if ((email && email !== target.email) || password) await tenancy.setCredentials(null, target.id, { email, password });
        return [target.email, { role: adminRoles.get(roleId ?? target.adminRoleId).name, password: Boolean(password) }];
    }));
    admin.delete('/staff/:userId', staffRoute('staff.remove', (req) => {
        const target = staffOr404(req.params.userId);
        tenancy.removeUser(null, target.id);
        return [target.email, ''];
    }));

    admin.post('/tenants/:id/activate', async (req, res) => {
        try {
            const tenant = tenancy.getTenant(req.params.id);
            if (!tenant || tenant.status === 'archived') return res.status(404).json({ errors: ['tenant not found'] });
            if (tenant.status !== 'pending') return res.status(409).json({ errors: ['Only a pending business is activated here.'] });
            const owner = tenancy.listUsers(tenant.id).find((u) => u.role === 'owner');
            if (!owner) return res.status(409).json({ errors: ['This business has no owner to sign in.'] });
            const password = String(req.body?.password ?? '');
            await tenancy.setPassword(tenant.id, owner.id, password);
            const active = tenancy.setTenantStatus(tenant.id, 'active');
            // Its plan starts now, not when it was added; a start date the admin set during setup (still ahead) stays (ADM6).
            const plans = new BillingStore(db.forTenant(tenant.id));
            const sub = plans.subscription();
            const agreed = sub?.startsAt && Date.parse(sub.startsAt) > Date.now() ? new Date(sub.startsAt) : null;
            if (sub) plans.subscribe(tenant.id, sub.planKey, { startsAt: agreed ?? new Date() });
            // The plan is live from now: a paying business owes its price at once.
            const charged = chargeIfActive(req, tenant.id);
            audit(req, 'tenant.activate', tenant.id, { slug: tenant.slug, charged });
            const signIn = siteUrl(req);
            notifyTenant('account_activated', tenant.id, { link: signIn ? `${signIn}/login` : 'the Wuzie sign-in page' },
                `activate:${tenant.id}`);
            const overview = tenantOverview(active);
            let email = { sent: false, reason: 'Not sent.' };
            if (req.body?.sendWelcome !== false) {
                const base = siteUrl(req);
                email = await sendLogged({
                    to: owner.email,
                    ...welcomeEmail({
                        name: owner.name,
                        business: tenant.name,
                        planName: overview.subscription?.planName,
                        email: owner.email,
                        password,
                        loginUrl: base && `${base}/login`,
                    }),
                }, tenant.name);
                audit(req, 'tenant.welcome_email', tenant.id, { sent: email.sent });
            }
            return res.json({ tenant: overview, owner: tenancy.getUser(owner.id), email });
        } catch (err) {
            return fail(res, err);
        }
    });

    admin.patch('/tenants/:id', async (req, res) => {
        try {
            // `addServices` / `removeServices`: one switch against what is saved now. A whole `services` list from a
            // page loaded earlier put back what another admin (or a plan change) had changed since (ADM8).
            const { addServices, removeServices, ...body } = req.body ?? {};
            if (addServices !== undefined || removeServices !== undefined) {
                if (![addServices ?? [], removeServices ?? []].every(Array.isArray)) {
                    return res.status(400).json({ errors: ['addServices and removeServices must be lists'] });
                }
                const now = tenancy.getTenant(req.params.id)?.services ?? [];
                body.services = [...new Set([...now.filter((s) => !(removeServices ?? []).includes(s)), ...(addServices ?? [])])];
            }
            const tenant = tenancy.updateTenant(req.params.id, body);
            if (tenant.status === 'suspended') await closeTenantRuntime(tenant.id);
            audit(req, `tenant.${tenant.status}`, tenant.id, {
                services: tenant.services,
                controls: tenant.controls,
            });
            return res.json({ tenant: tenantOverview(tenant) });
        } catch (err) {
            return fail(res, err);
        }
    });

    /**
     * Tenant settings > Edit: the business's name, ID, contact WhatsApp and Wuzie updates switch, and its owner's
     * name and sign-in email. Each part is checked before the other is written, so a taken email changes nothing.
     */
    admin.put('/tenants/:id/details', async (req, res) => {
        try {
            const before = tenancy.getTenant(req.params.id);
            if (!before || ['archived', 'system'].includes(before.status)) return res.status(404).json({ errors: ['tenant not found'] });
            const body = req.body ?? {};
            const email = body.ownerEmail === undefined ? undefined : String(body.ownerEmail).trim().toLowerCase();
            const taken = email && db.db.prepare('SELECT tenant_id FROM users WHERE email = ?').get(email);
            if (taken && Number(taken.tenant_id) !== before.id) {
                return res.status(409).json({ errors: ['Another account already uses that email.'] });
            }
            const ownerBefore = tenancy.ownerOf(before.id)?.email;
            const tenant = tenancy.updateDetails(before.id, body);
            if (body.referrer !== undefined) setReferrer(req, before.id, body.referrer);
            if (body.ownerName !== undefined || email !== undefined) {
                await tenancy.setOwner(before.id, { name: body.ownerName, email });
            }
            audit(req, 'tenant.details', tenant.id, {
                name: tenant.name, slug: tenant.slug, contactPhone: tenant.contactPhone, wuzieUpdates: tenant.wuzieUpdates,
                profile: tenant.profile,
                // Only a changed sign-in is worth a line in the log.
                ...(email !== undefined && email !== ownerBefore ? { ownerEmail: email } : {}),
            });
            return res.json({ tenant: tenantOverview(tenant), owner: tenancy.ownerOf(tenant.id) });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** A business's limit increase requests, newest first, for Tenant settings > General. */
    admin.get('/tenants/:id/limit-requests', (req, res) => res.json({ requests: limitRequests.list(req.params.id) }));

    /**
     * The bell in the super admin's top-right corner: what is waiting on them. New account requests (leads not yet
     * held, accepted or dismissed) and limit requests not yet answered; each goes away once acted on.
     */
    admin.get('/notifications', (req, res) => {
        const { leads: waiting, counts } = leads.list({ status: 'new' });
        const asks = limitRequests.pending();
        return res.json({
            count: counts.new + asks.length,
            leadCount: counts.new,
            requestCount: asks.length,
            // Up to 200 of each: the page counts what is new since the admin last read from their times.
            leads: waiting.slice(0, 200).map((l) => ({ id: l.id, name: l.name, business: l.business, createdAt: l.createdAt })),
            limitRequests: asks.slice(0, 200).map((r) => ({
                id: r.id, tenantId: r.tenantId, tenantName: r.tenantName, createdAt: r.createdAt,
                items: r.items.map(({ label, value, days }) => ({ label, value, days })),
            })),
        });
    });

    /** Approve: every ask applies now and goes back when its time is up. Decline: nothing changes. `reason` optional. */
    admin.post('/tenants/:id/limit-requests/:reqId/:answer', (req, res) => {
        try {
            const tenant = tenancy.getTenant(req.params.id);
            if (!tenant || tenant.status === 'archived') return res.status(404).json({ errors: ['tenant not found'] });
            const approve = req.params.answer === 'approve';
            if (!approve && req.params.answer !== 'decline') return res.status(404).json({ errors: ['unknown answer'] });
            const request = limitRequests.decide(tenant.id, req.params.reqId, approve, {
                userId: req.user?.id ?? null,
                reason: req.body?.reason ?? '',
                apply: (item) => {
                    const before = item.key === 'dailyLimit'
                        ? { value: limitNow(tenant.id, item.key), own: Boolean(tenancy.getTenant(tenant.id)?.limits?.ownDailyLimit) }
                        : limitNow(tenant.id, item.key);
                    setLimitValue(tenant.id, item.key, item.value);
                    return before;
                },
            });
            audit(req, approve ? 'limits.approve' : 'limits.decline', tenant.id, {
                request: request.id, items: request.items.map(({ key, value, days }) => ({ key, value, days })),
            });
            return res.json({ request, tenant: tenantOverview(tenancy.getTenant(tenant.id)) });
        } catch (err) {
            return fail(res, err);
        }
    });

    // ---- school pack: master catalogue + one-click provisioning per tenant ----
    const schoolRecipes = () => RECIPES.filter((r) => r.industry.includes('school'));

    admin.get('/school/catalog', (req, res) => res.json({
        recipes: schoolRecipes().map(({ key, name, description }) => ({ key, name, description })),
        templates: Object.entries(SCHOOL_TEMPLATES).map(([name, body]) => ({ name, body })),
        studentColumns: STUDENT_CSV_COLUMNS,
    }));

    admin.post('/tenants/:id/school/provision', (req, res) => {
        const tenant = tenancy.getTenant(req.params.id);
        if (!tenant) return res.status(404).json({ errors: ['tenant not found'] });
        if (!tenant.services.includes('school_whatsapp_bot')) {
            return res.status(409).json({ errors: ['tenant does not have the school_whatsapp_bot service enabled'] });
        }
        const body = req.body ?? {};
        const wanted = body.recipes === undefined ? schoolRecipes() : [];
        if (body.recipes !== undefined) {
            if (!Array.isArray(body.recipes)) return res.status(400).json({ errors: ['recipes must be an array of keys'] });
            for (const key of body.recipes) {
                const recipe = getRecipe(key);
                if (!recipe) return res.status(400).json({ errors: [`unknown recipe: ${key}`] });
                wanted.push(recipe);
            }
        }
        const status = body.status === 'active' ? 'active' : 'draft';
        const rt = runtimeFor(tenant.id);
        const channel = rt.channels.getDefault();
        if (!channel) return res.status(409).json({ errors: ['tenant has no channel yet'] });
        const { templates, workflows } = rt.runtimeFor(channel).state;

        const result = { templates: [], workflows: [], skipped: [] };
        if (body.templates !== false) {
            for (const [name, text] of Object.entries(SCHOOL_TEMPLATES)) {
                if (templates.getByName(name)) { result.skipped.push(`template:${name}`); continue; }
                templates.create({ name, body: text, channelId: channel.id });
                result.templates.push(name);
            }
        }
        const existing = new Set(workflows.list().map((w) => w.name));
        for (const recipe of wanted) {
            if (existing.has(recipe.build().name)) { result.skipped.push(recipe.key); continue; }
            const { workflow, templates: made } = installRecipe(recipe, { workflows, templates, channelId: channel.id, status });
            result.templates.push(...made);
            result.workflows.push({ id: workflow.id, name: workflow.name });
        }
        audit(req, 'tenant.school_provision', tenant.id, { templates: result.templates.length, workflows: result.workflows.length });
        return res.status(201).json(result);
    });

    // Demo content for the tenant's enabled services. Idempotent; never sends.
    admin.post('/tenants/:id/seed', async (req, res) => {
        const tenant = tenancy.getTenant(req.params.id);
        if (!tenant) return res.status(404).json({ errors: ['tenant not found'] });
        const rt = runtimeFor(tenant.id);
        const channel = rt.channels.getDefault();
        if (!channel) return res.status(409).json({ errors: ['tenant has no channel yet'] });
        const result = await seedTenant(rt.runtimeFor(channel).state, { services: tenant.services, tenantName: tenant.name });
        audit(req, 'tenant.seed', tenant.id, result.created);
        return res.json(result);
    });

    // Anti-ban policy (pacing, daily cap, rate, retries): effective values = defaults + overrides.
    // `safety` stays the platform's own values; `custom` is what the tenant layered on top.
    const customSafetyView = (tenant) => ({
        allowed: tenant.limits.allowCustomSafety,
        active: tenancy.customSafetyActive(tenant),
        overrides: tenant.customSafety,
        consent: tenancy.currentConsent(tenant.id),
        consentVersion: CONSENT_VERSION,
        exited: tenant.safetyExit,
    });
    const safetyView = (tenant) => ({
        safety: tenancy.platformSafety(tenant),
        custom: customSafetyView(tenant),
    });
    /** Put platform values back on running channels for keys the tenant had overridden. */
    const revertCustomSafety = (before) => {
        const platform = tenancy.platformSafety(before);
        runtimes.get(before.id)?.applyPolicy(Object.fromEntries(Object.keys(before.customSafety)
            .map((key) => [key, platform[key]])));
    };
    /** Keys a safety PUT reset to null, with the value running channels go back to (after the save). */
    const resetValues = (tenant, body) => {
        const platform = tenancy.platformSafety(tenant);
        return Object.fromEntries(Object.keys(POLICY_SPEC).filter((key) => body?.[key] === null)
            .map((key) => [key, platform[key]]));
    };

    // Accounts: a super admin sees a business's sign-ins and can reset a password.
    admin.get('/tenants/:id/users', (req, res) => (tenancy.getTenant(req.params.id)
        ? res.json({ users: tenancy.listUsers(req.params.id) })
        : res.status(404).json({ errors: ['tenant not found'] })));

    /**
     * Every number the linked WhatsApp account knows, from WhatsApp itself: the number's address
     * book plus the members of every group and community it joined. A group member with no saved
     * name has `name: ''`; numbers WhatsApp only shows as a LID are counted in `hidden`, never
     * invented. Several connected numbers are read together and merged. Null when none can answer
     * right now.
     */
    const whatsappAccountNumbers = async (transports) => {
        // One side failing (a group fetch timing out, say) must not throw away the other.
        const read = async (work, fallback) => {
            try {
                return await work();
            } catch {
                return fallback;
            }
        };
        const reads = (await Promise.all(transports.map(async (transport) => [
            transport.supportsGroups ? await read(() => transport.listGroups(), null) : [],
            transport.supportsContacts ? await read(() => transport.listContacts(), null) : { contacts: [], hidden: 0 },
            // Which linked number this read came from, so every row says where it was found.
            String(transport.account ?? '').replace(/\D/g, ''),
        ]))).filter(([groups, book]) => groups || book);
        if (!reads.length) return null;
        const blank = (phone) => ({ phone, name: '', saved: false, groups: [], from: [] });
        const foundOn = (row, account) => {
            if (account && !row.from.includes(account)) row.from.push(account);
        };
        // A group both numbers joined is listed once.
        const byId = new Map();
        for (const g of reads.flatMap(([groups]) => groups ?? [])) if (!byId.has(g.id)) byId.set(g.id, g);
        const groups = [...byId.values()];
        const books = reads.map(([, book]) => book).filter(Boolean);
        // One row per phone (never per name): a person both numbers know is listed once, with both numbers in `from`.
        const numbers = new Map();
        for (const [, book, account] of reads) {
            for (const c of book?.contacts ?? []) {
                const row = numbers.get(c.phone) ?? blank(c.phone);
                row.name ||= c.name ?? '';
                row.saved ||= Boolean(c.saved);
                foundOn(row, account);
                numbers.set(c.phone, row);
            }
        }
        const saved = numbers.size;
        for (const [readGroups, , account] of reads) {
            for (const g of readGroups ?? []) {
                for (const m of g.members ?? []) {
                    const row = numbers.get(m.phone) ?? blank(m.phone);
                    // Not in the address book: fall back to the profile name / username the group shows.
                    if (!row.name && m.name) row.name = m.name;
                    if (g.name && !row.groups.includes(g.name)) row.groups.push(g.name);
                    foundOn(row, account);
                    numbers.set(m.phone, row);
                }
            }
        }
        return {
            accounts: reads.map(([, , account]) => account).filter(Boolean),
            contacts: [...numbers.values()].sort((a, b) => a.phone.localeCompare(b.phone)),
            groups,
            saved,
            hidden: books.reduce((n, book) => n + (book.hidden ?? 0), 0) + groups.reduce((n, g) => n + (g.hidden ?? 0), 0),
        };
    };

    admin.get('/tenants/:id/contacts', async (req, res) => {
        const tenant = tenancy.getTenant(req.params.id);
        if (!tenant || tenant.status === 'archived') {
            return res.status(404).json({ errors: ['tenant not found'] });
        }
        const rt = runtimeFor(tenant.id);
        // Every connected number answers; the tenant's default one first.
        const channels = new Map();
        for (const channel of [rt.channels.getDefault(), ...rt.channels.list()]) {
            if (channel) channels.set(channel.id, channel);
        }
        const connected = [...channels.values()]
            .map((channel) => rt.runtimeFor(channel).state.transport)
            .filter((transport) => transport?.isConnected?.());
        // `code` lets the Accounts tab say "disconnected" plainly instead of showing an error.
        if (!connected.length) {
            return res.status(409).json(channels.size
                ? { errors: ['The WhatsApp number is disconnected. Reconnect it by scanning its QR code, then fetch again.'], code: 'disconnected' }
                : { errors: ['This business has no WhatsApp number yet.'], code: 'no_number' });
        }
        const linked = connected.filter((transport) => transport.supportsContacts || transport.supportsGroups);
        if (!linked.length) {
            return res.status(409).json({ errors: ['This number is not a linked WhatsApp account.'] });
        }
        const transport = linked[0];
        const account = await whatsappAccountNumbers(linked);
        if (!account) return res.status(503).json({ errors: ['WhatsApp did not answer. Try again in a moment.'] });
        const communityName = (g) => (g.community ? account.groups.find((c) => c.id === g.community)?.name ?? '' : '');
        return res.json({
            source: 'whatsapp_account',
            account: transport.account ?? '',
            // Every linked number that answered; each contact's `from` names the ones it was found on.
            accounts: account.accounts,
            total: account.contacts.length,
            saved: account.saved,
            hidden: account.hidden,
            numbers: account.contacts.map((c) => c.phone),
            contacts: account.contacts,
            groups: account.groups.map((g) => ({
                id: g.id,
                name: g.name,
                size: g.size,
                isCommunity: g.isCommunity,
                community: g.community,
                communityName: communityName(g),
                members: (g.members ?? []).length,
                hidden: g.hidden,
            })),
        });
    });

    /** One saved read of a business's WhatsApp numbers; saving again replaces it. */
    const numberCollection = (tenantId, account, contacts, createdAt) => {
        const tenant = tenancy.getTenant(tenantId);
        return {
            tenantId, tenantName: tenant?.name ?? '', account, count: contacts.length,
            numbers: contacts.map((c) => c.phone), contacts, createdAt,
        };
    };
    const NUMBER_COLLECTION_MAX = 50000;

    admin.post('/tenants/:id/number-collections', (req, res) => {
        const tenant = tenancy.getTenant(req.params.id);
        if (!tenant || tenant.status === 'archived') {
            return res.status(404).json({ errors: ['tenant not found'] });
        }
        // `contacts` is [{ phone, name }]; plain `numbers` (digits only) still saves, with no names.
        const entries = Array.isArray(req.body?.contacts) ? req.body.contacts
            : Array.isArray(req.body?.numbers) ? req.body.numbers : [];
        // A fetched entry may only say WhatsApp numbers: 'upload' is the server's own marker for uploaded lists.
        const fetched = entries.map((entry) => (typeof entry === 'string' ? entry
            : { ...entry, from: (Array.isArray(entry?.from) ? entry.from : []).filter((a) => String(a) !== 'upload') }));
        if (!fetched.some((e) => String((typeof e === 'string' ? e : e?.phone) ?? '').replace(/\D/g, '').length >= 7)) {
            return res.status(400).json({ errors: ['There are no numbers to save.'] });
        }
        if (fetched.length > NUMBER_COLLECTION_MAX) {
            return res.status(400).json({ errors: [`Save at most ${NUMBER_COLLECTION_MAX} numbers at a time.`] });
        }
        // Digits only, so a number typed with spaces or a + is stored the same way as the rest.
        const account = String(req.body?.account ?? '').replace(/\D/g, '').slice(0, 15);
        const { entries: numbers, createdAt } = saveFetched(db.db, tenant.id, account, fetched);
        audit(req, 'number_collection.save', tenant.id, { count: numbers.length });
        return res.status(201).json({ collection: numberCollection(tenant.id, account, numbers, createdAt) });
    });

    admin.get('/number-collections', (req, res) => res.json({
        collections: db.db.prepare(`
            SELECT c.tenant_id AS tenantId, c.account, c.numbers, c.created_at AS createdAt, t.name AS tenantName
            FROM number_collections c LEFT JOIN tenants t ON t.id = c.tenant_id
            ORDER BY lower(t.name), c.tenant_id`).all().map((row) => {
            const contacts = readEntries(row.numbers);
            return { ...row, numbers: contacts.map((c) => c.phone), contacts, count: contacts.length };
        }),
    }));

    admin.delete('/number-collections/:tenantId', (req, res) => {
        const { changes } = db.db.prepare('DELETE FROM number_collections WHERE tenant_id = ?').run(Number(req.params.tenantId));
        if (!changes) return res.status(404).json({ errors: ['collection not found'] });
        audit(req, 'number_collection.delete', Number(req.params.tenantId));
        return res.status(204).end();
    });

    // Contact segments/groups: a super admin can view a business's audience segments.
    admin.get('/tenants/:id/segments', (req, res) => {
        try {
            const tenant = tenancy.getTenant(req.params.id);
            if (!tenant || tenant.status === 'archived') {
                return res.status(404).json({ errors: ['tenant not found'] });
            }
            const segments = tenancy.getTenantSegments(req.params.id);
            res.json({ segments });
        } catch (err) {
            if (err instanceof TenancyError || err instanceof BillingError) {
                return res.status(err.status).json({ errors: [err.message] });
            }
            throw err;
        }
    });

    admin.put('/tenants/:id/users/:userId/password', async (req, res) => {
        try {
            const user = await tenancy.setPassword(req.params.id, req.params.userId, req.body?.password);
            audit(req, 'user.password_reset', user.id, user.email);
            return res.json({ user });
        } catch (err) {
            return fail(res, err);
        }
    });

    // What a sending speed means for the engine: the spacing it will run at (speedRow), so the admin sees it before
    // saving. `speed`: the business's own speed, messages a day per number. Without one the spacing is automatic,
    // fitted to `perDay` (its messages per day; blank or 0 = no limit, the fastest spacing).
    admin.get('/tenants/:id/speed', (req, res) => {
        const tenant = tenancy.getTenant(req.params.id);
        if (!tenant) return res.status(404).json({ errors: ['tenant not found'] });
        const whole = (raw) => (Math.floor(Number(raw)) > 0 ? Math.floor(Number(raw)) : null);
        const perDay = whole(req.query.perDay) ?? Infinity;
        const speed = whole(req.query.speed);
        const { levels, bulkWindow } = sendingTables(policyStore.resolve(tenant.id).values);
        const hours = sendingHours(bulkWindow);
        const row = speed ? speedRow(levels.at(-1), speed, hours, true) : speedRow(levels.at(-1), perDay, hours);
        // What the sending rhythm makes of the row (campaign/rhythm.js): a message every `perMessage` seconds on average,
        // each wait in `gapSeconds`, sittings of `sitting` messages with a `restMinutes` break after each.
        const { perMessage, gapSeconds, restMinutes, sitting } = rhythmSpans(row);
        return res.json({
            speed, perDay: Number.isFinite(perDay) ? perDay : null, reachable: row.reachable, perHour: row.perHour,
            perMessage, gapSeconds, restEvery: row.restEvery, restMinutes, sitting,
            hours, window: bulkWindow,
        });
    });

    admin.get('/tenants/:id/safety', (req, res) => {
        const tenant = tenancy.getTenant(req.params.id);
        return tenant ? res.json(safetyView(tenant)) : res.status(404).json({ errors: ['tenant not found'] });
    });

    admin.put('/tenants/:id/safety', (req, res) => {
        try {
            const tenant = tenancy.setSafety(req.params.id, req.body ?? {});
            runtimes.get(tenant.id)?.applyPolicy(resetValues(tenant, req.body)); // null: back to the default
            audit(req, 'tenant.safety', tenant.id, tenant.safety);
            return res.json(safetyView(tenant));
        } catch (err) {
            return fail(res, err);
        }
    });

    admin.put('/tenants/:id/limits', (req, res) => {
        try {
            const tenant = tenancy.setLimits(req.params.id, req.body ?? {});
            runtimes.get(tenant.id)?.applyPolicy(); // allowCustomSafety may have switched custom limits on/off
            touchTenants([tenant.id]); // ownDailyLimit changes the plan day the engine reads: now, not in 5 s
            audit(req, 'tenant.limits', tenant.id, tenant.limits);
            return res.json({ limits: tenant.limits });
        } catch (err) {
            return fail(res, err);
        }
    });

    // Revoke: drop the tenant's own limits and take the permission back.
    admin.delete('/tenants/:id/custom-safety', (req, res) => {
        try {
            const before = tenancy.getTenant(req.params.id);
            if (!before) return res.status(404).json({ errors: ['tenant not found'] });
            tenancy.clearCustomSafety(before.id);
            const tenant = tenancy.setLimits(before.id, { allowCustomSafety: false });
            revertCustomSafety(before);
            audit(req, 'tenant.custom_safety.revoke', tenant.id, before.customSafety);
            return res.json(safetyView(tenant));
        } catch (err) {
            return fail(res, err);
        }
    });

    // Security buttons: end every session of the business, or revoke all its API keys.
    admin.post('/tenants/:id/sessions/revoke', (req, res) => {
        const tenant = tenancy.getTenant(req.params.id);
        if (!tenant) return res.status(404).json({ errors: ['tenant not found'] });
        const count = tenancy.revokeTenantSessions(tenant.id);
        audit(req, 'tenant.sessions.revoke', tenant.id, { count });
        return res.json({ count });
    });

    admin.post('/tenants/:id/api-keys/revoke', (req, res) => {
        const tenant = tenancy.getTenant(req.params.id);
        if (!tenant) return res.status(404).json({ errors: ['tenant not found'] });
        const count = new ApiKeyStore(db.forTenant(tenant.id)).revokeAll();
        audit(req, 'tenant.api_keys.revoke', tenant.id, { count });
        return res.json({ count });
    });

    admin.delete('/tenants/:id', async (req, res) => {
        try {
            const tenant = tenancy.archiveTenant(req.params.id);
            // Its numbers are logged out, as a single number's delete does: closing alone kept each login on disk and
            // left the phones listing this server as a linked device (ADM1). 5 s each at most: it is going anyway.
            for (const { state } of runtimes.get(tenant.id)?.runtimes.values() ?? []) {
                try {
                    await Promise.race([state.transport?.logout?.(), new Promise((resolve) => setTimeout(resolve, 5000).unref?.())]);
                } catch {
                    // the business is going anyway
                }
            }
            await closeTenantRuntime(tenant.id);
            audit(req, 'tenant.delete', tenant.id, tenant.slug);
            return res.json({ tenant: tenantOverview(tenant), deleted: 1 });
        } catch (err) {
            return fail(res, err);
        }
    });

    // Platform policy: per-plan rules for every service (see src/policy). Scope is
    // `global`, `plan:<key>` or `tenant:<id>`; a null value removes an override.
    const policyFail = (res, err) => {
        if (err instanceof PolicyError) return res.status(err.status).json({ errors: [err.message] });
        throw err;
    };
    admin.get('/policy', (req, res) => res.json({
        fields: POLICY_FIELDS,
        global: fillTables(policyStore.values('global')),
        plans: Object.fromEntries(Object.entries(policyStore.planValues()).map(([plan, values]) => [plan, fillTables(values)])),
        planList: new BillingStore(db.forTenant(DEFAULT_TENANT_ID)).plans().map((p) => ({ key: p.key, name: p.name, tier: p.tier, tenantId: p.tenantId ?? null })),
        // Tables saved with an old row count: sending holds numbers at their old top until the admin saves them again.
        stale: policyStore.staleTables(),
    }));
    admin.get('/policy/tenant/:id', (req, res) => {
        const resolved = policyStore.resolve(Number(req.params.id));
        return res.json({
            overrides: fillTables(policyStore.values(`tenant:${Number(req.params.id)}`)),
            ...resolved,
            values: fillTables(resolved.values),
        });
    });
    admin.put('/policy/:scope', (req, res) => {
        try {
            const before = policyStore.values(req.params.scope);
            const values = policyStore.set(req.params.scope, req.body?.values ?? {});
            securityCache.clear();
            // { key: { from, to } }: a set, a reset (to null) and the kill switch on/off read differently in the log.
            const changes = Object.fromEntries(Object.keys(req.body?.values ?? {})
                .map((key) => [key, { from: before[key] ?? null, to: values[key] ?? null }]));
            const scopedTenant = /^tenant:(\d+)$/.exec(req.params.scope)?.[1];
            if (scopedTenant) req.tenantId = Number(scopedTenant); // a business's own rules land in its trail
            audit(req, 'policy.change', req.params.scope, changes);
            return res.json({ values });
        } catch (err) {
            return policyFail(res, err);
        }
    });

    // Ops pages (read only): plans vs usage, message volume, live channel health, audit search.
    const ops = createAdminOps({ db, tenancy, runtimes });
    const channelOps = createChannelOps({
        db, tenancy, runtimes, policy: policyStore, notify: (tenantId, kind, vars, key) => notifyTenant(kind, tenantId, vars, key),
        alert: (a) => void Promise.resolve(opsAlert(a)).catch(() => undefined),
    });
    channelOps.register(admin, audit); // /api/admin/numbers/:channelId/{pause,resume,disconnect,move,level}
    app.locals.channelOps = channelOps;
    admin.get('/plans', (req, res) => res.json(ops.plans()));
    admin.get('/usage-summary', (req, res) => res.json(ops.usage({ days: req.query.days })));
    // `backup`: the last daily backup attempt (backup.js lastBackup), null before the first.
    // `encryption`: key ids and the last re-encryption (security/keyGate.js encryptionStatus), never a key.
    admin.get('/health-detail', (req, res) => res.json({
        ...ops.health(), backup: lastBackup(dataDir), encryption: encryptionStatus(dataDir),
    }));
    admin.get('/shadow-review', (req, res) => res.json(ops.shadowReview({ days: req.query.days })));
    admin.get('/audit-logs', (req, res) => (req.query.format === 'csv'
        ? res.type('text/csv').attachment('audit-logs.csv').send(auditCsv(ops.audit(req.query, { maxLimit: 10000 }).logs))
        : res.json(ops.audit(req.query))));
    // Recent backend log lines (observability/logBuffer.js), redacted when written. ?level=&q=&tenant=&requestId=&before=&limit=
    admin.get('/logs', (req, res) => res.json(ops.logs(req.query)));
    ops.feedLogs(adminFeed); // warn/error lines reach open Backend logs screens as topic `logs`, throttled

    // ---------------------------------------------------------- team --
    const team = express.Router();
    team.use(withTenant, requireRole('admin'));
    app.use('/api/users', team);

    team.get('/', (req, res) => res.json({ users: tenancy.listUsers(req.tenantId), roles: ROLES.filter((r) => r !== 'super_admin') }));

    team.post('/', async (req, res) => {
        const role = req.body?.role ?? 'agent';
        // You can only create people below you; owners come from the platform admin.
        if (roleRank(role) >= roleRank(req.user.role) && req.user.role !== 'super_admin') {
            return res.status(403).json({ errors: ['You can only add users with a lower role than yours.'] });
        }
        const cap = capOf(tenancy.getTenant(req.tenantId)?.limits.maxUsers);
        // A disabled user cannot sign in, so it does not hold a seat: disabling someone frees room for their replacement.
        if (cap !== null && tenancy.listUsers(req.tenantId).filter((u) => !u.disabled).length >= cap) {
            return res.status(403).json({ errors: [`Your plan allows ${cap} team member${cap === 1 ? '' : 's'}.`] });
        }
        try {
            const user = await tenancy.createUser({ ...req.body, role, tenantId: req.tenantId });
            audit(req, 'user.create', user.id, `${user.email} (${user.role})`);
            return res.status(201).json({ user });
        } catch (err) {
            return fail(res, err);
        }
    });

    /** A member below you in this business, or an error response already sent. Your own account is the account dialog's. */
    const memberBelow = (req, res) => {
        const target = tenancy.listUsers(req.tenantId).find((u) => u.id === Number(req.params.id));
        if (!target) return void res.status(404).json({ errors: ['user not found'] });
        if (target.id === req.user.id) return void res.status(400).json({ errors: ['Use your account settings for your own sign-in.'] });
        if (roleRank(target.role) >= roleRank(req.user.role) && req.user.role !== 'super_admin') {
            return void res.status(403).json({ errors: ['You cannot change a user at or above your role.'] });
        }
        return target;
    };

    /** An owner (or admin) resetting a member's email and/or password; the member is signed out on a new password. */
    team.put('/:id/credentials', async (req, res) => {
        const target = memberBelow(req, res);
        if (!target) return undefined;
        try {
            const user = await tenancy.setCredentials(req.tenantId, target.id, { email: req.body?.email, password: req.body?.password });
            audit(req, 'user.credentials', user.id, { email: user.email, password: Boolean(req.body?.password) });
            return res.json({ user });
        } catch (err) {
            return fail(res, err);
        }
    });

    team.delete('/:id', (req, res) => {
        const target = memberBelow(req, res);
        if (!target) return undefined;
        try {
            tenancy.removeUser(req.tenantId, target.id);
            audit(req, 'user.remove', target.id, target.email);
            return res.json({ ok: true });
        } catch (err) {
            return fail(res, err);
        }
    });

    team.patch('/:id', (req, res) => {
        const target = memberBelow(req, res);
        if (!target) return undefined;
        // Turning someone back on takes a seat again (disabled users hold none, see POST above).
        const seats = capOf(tenancy.getTenant(req.tenantId)?.limits.maxUsers);
        const active = tenancy.listUsers(req.tenantId).filter((u) => !u.disabled).length;
        if (!req.body?.disabled && target.disabled && seats !== null && active >= seats) {
            return res.status(403).json({ errors: [`Your plan allows ${seats} team member${seats === 1 ? '' : 's'}. Disable someone first.`] });
        }
        try {
            const user = tenancy.setUserDisabled(req.tenantId, target.id, Boolean(req.body?.disabled));
            audit(req, user.disabled ? 'user.disable' : 'user.enable', user.id, user.email);
            return res.json({ user });
        } catch (err) {
            return fail(res, err);
        }
    });

    // ------------------------------------------- limit increase requests --
    // A business asking for more of a limit for a while; the platform admin answers in Tenant settings > General.
    const asks = express.Router();
    asks.use(withTenant, requireRole('admin'));
    app.use('/api/limit-requests', asks);
    asks.get('/', (req, res) => res.json({
        requests: limitRequests.list(req.tenantId),
        limits: Object.entries(REQUESTABLE).map(([key, label]) => ({ key, label, now: limitNow(req.tenantId, key) })),
        durations: DURATIONS,
    }));
    asks.post('/', (req, res) => {
        try {
            const request = limitRequests.create(req.tenantId, req.user.id, req.body ?? {});
            audit(req, 'limits.request', String(request.id), { items: request.items.map(({ key, value, days }) => ({ key, value, days })) });
            adminFeed.publish('tenants', req.tenantId);
            return res.status(201).json({ request });
        } catch (err) {
            return fail(res, err);
        }
    });

    // ------------------------------------------- tenant-owned safety --
    // A business changing its own anti-ban limits: only when the platform admin
    // allows it, and only after someone accepted the risk (CONSENT_VERSION).
    const custom = express.Router();
    custom.use(withTenant, requireRole('admin'));
    app.use('/api/safety/custom', custom);

    const tenantSafetyView = (tenant) => ({
        ...customSafetyView(tenant),
        consentText: CONSENT_TEXT,
        exitText: SAFETY_EXIT_TEXT,
        exitVersion: SAFETY_EXIT_VERSION,
        policy: tenancy.effectiveSafety(tenant),
        platform: tenancy.platformSafety(tenant),
        ranges: POLICY_SPEC,
    });
    const tenantOr404 = (req, res) => {
        const tenant = tenancy.getTenant(req.tenantId);
        if (!tenant) res.status(404).json({ errors: ['tenant not found'] });
        return tenant;
    };

    custom.get('/', (req, res) => {
        const tenant = tenantOr404(req, res);
        return tenant && res.json(tenantSafetyView(tenant));
    });

    custom.post('/consent', (req, res) => {
        const tenant = tenantOr404(req, res);
        if (!tenant) return undefined;
        if (!tenant.limits.allowCustomSafety) {
            return res.status(403).json({ errors: ['Your platform admin has not enabled custom sending limits.'] });
        }
        const { accept, version, confirmation } = req.body ?? {};
        // Who accepted is the signed-in account (2026-11-19: the form no longer asks for a typed name).
        const fullName = req.user?.name || req.user?.email || '';
        if (accept !== true) return res.status(400).json({ errors: ['Tick the box to accept the risk.'] });
        if (version !== CONSENT_VERSION) {
            return res.status(409).json({ errors: ['The terms changed. Reload and read them again.'] });
        }
        const typed = String(confirmation ?? '').trim().toLowerCase();
        if (typed !== 'i accept' && typed !== tenant.name.trim().toLowerCase()) {
            return res.status(400).json({ errors: ['Type I ACCEPT (or your business name) to confirm.'] });
        }
        const consent = tenancy.recordConsent({
            tenantId: tenant.id, user: req.user, fullName, ip: req.ip, userAgent: req.get('user-agent') ?? '',
        });
        audit(req, 'safety.consent', consent.id, { version: consent.version, fullName: consent.fullName });
        return res.status(201).json(tenantSafetyView(tenancy.getTenant(tenant.id)));
    });

    custom.put('/', (req, res) => {
        const tenant = tenantOr404(req, res);
        if (!tenant) return undefined;
        if (!tenant.limits.allowCustomSafety) {
            return res.status(403).json({ errors: ['Your platform admin has not enabled custom sending limits.'] });
        }
        if (!tenancy.currentConsent(tenant.id)) {
            return res.status(403).json({ errors: ['Accept the sending-risk terms before changing limits.'] });
        }
        try {
            // requestTimeout stays the platform admin's even with custom limits on.
            const body = { ...req.body };
            for (const key of ADMIN_CHANNEL_KEYS) delete body[key];
            const next = tenancy.setCustomSafety(tenant.id, body);
            runtimes.get(tenant.id)?.applyPolicy(resetValues(next, body));
            audit(req, 'safety.custom', tenant.id, next.customSafety);
            return res.json(tenantSafetyView(next));
        } catch (err) {
            return fail(res, err);
        }
    });

    // Leaving sending safety is the business's own call, not gated by allowCustomSafety; the warning is
    // accepted again on every exit. Rejoining needs no consent.
    custom.post('/exit', (req, res) => {
        const tenant = tenantOr404(req, res);
        if (!tenant) return undefined;
        const { accept, version, confirmation } = req.body ?? {};
        // Who accepted is the signed-in account (2026-11-19: the form no longer asks for a typed name).
        const fullName = req.user?.name || req.user?.email || '';
        if (accept !== true) return res.status(400).json({ errors: ['Tick the box to accept the risk.'] });
        if (version !== SAFETY_EXIT_VERSION) {
            return res.status(409).json({ errors: ['The terms changed. Reload and read them again.'] });
        }
        if (String(confirmation ?? '').trim().toLowerCase() !== 'i accept') {
            return res.status(400).json({ errors: ['Type I ACCEPT to confirm.'] });
        }
        const consent = tenancy.recordConsent({
            tenantId: tenant.id, user: req.user, fullName, ip: req.ip, userAgent: req.get('user-agent') ?? '', kind: 'safety_exit',
        });
        const next = tenancy.setSafetyExit(tenant.id, { at: consent.acceptedAt, by: consent.email, fullName: consent.fullName });
        runtimes.get(tenant.id)?.applyPolicy();
        audit(req, 'safety.exit', consent.id, { version: consent.version, fullName: consent.fullName });
        return res.status(201).json(tenantSafetyView(next));
    });

    custom.delete('/exit', (req, res) => {
        const before = tenantOr404(req, res);
        if (!before) return undefined;
        const tenant = tenancy.setSafetyExit(before.id, null);
        runtimes.get(tenant.id)?.applyPolicy({ safetyEnabled: tenancy.platformSafety(tenant).safetyEnabled });
        audit(req, 'safety.rejoin', tenant.id, before.safetyExit);
        return res.json(tenantSafetyView(tenant));
    });

    custom.delete('/', (req, res) => {
        const before = tenantOr404(req, res);
        if (!before) return undefined;
        const tenant = tenancy.clearCustomSafety(before.id);
        revertCustomSafety(before);
        audit(req, 'safety.custom.reset', tenant.id, before.customSafety);
        return res.json(tenantSafetyView(tenant));
    });

    // ------------------------------------------------- tenant routes --
    // What the platform allows this business, so its own screens can show limits before refusing.
    // `linkTracking`: whether the composer can offer "Track link clicks" (PUBLIC_BASE_URL is set).
    // security.* is the admin's business only: an allow-list or rate limit is not shown to the account it binds.
    app.get('/api/policy', withTenant, (req, res) => {
        const { planKey, values, sources } = policyStore.resolve(req.tenantId);
        const visible = (map) => Object.fromEntries(Object.entries(map).filter(([key]) => !key.startsWith('security.')));
        return res.json({
            planKey, values: visible(values), sources: visible(sources), linkTracking: Boolean(publicBaseUrl),
            aiVariations: readAiSettings(db.db).enabled,
        });
    });

    app.use('/api', withTenant, (req, res, next) => {
        const tenant = tenancy.getTenant(req.tenantId);
        const accessError = tenant ? tenantAccessError(tenant, req) : 'tenant not found';
        if (accessError) return res.status(403).json({ errors: [accessError] });
        const write = req.method !== 'GET' && req.method !== 'HEAD' && !DRY_RUN.test(req.path);
        // An ended subscription blocks writes only (docs/bulk.md §16): the business can still read its own data,
        // and nothing sends anyway (billing limits are 0, policy/campaignOps.js). Auth and /me sit above this,
        // so it can still sign in and see why. The super admin is never locked out of a business.
        if (write && req.user.role !== 'super_admin'
            && new BillingStore(db.forTenant(req.tenantId)).subscription()?.state === 'expired') {
            return res.status(402).json({ errors: ['Your subscription has ended. Contact your provider to renew.'] });
        }
        const p = routeKey(req.path);
        const agentMayWrite = AGENT_WRITES.has(p) || AGENT_WRITE_PREFIXES.some((prefix) => p.startsWith(prefix));
        if (write && roleRank(req.user.role) < roleRank('admin') && !agentMayWrite) {
            return res.status(403).json({ errors: ['You do not have permission to do that.'] });
        }
        if (write) {
            const action = `${req.method} ${req.path}`; // the router rewrites req.url later
            res.on('finish', () => {
                // A route that wrote its own named row ("campaign.start") said it better; this one would only repeat it.
                if (res.statusCode < 400 && !req.audited) audit(req, action);
            });
        }
        return runtimeFor(req.tenantId).router(req, res, next);
    });

    /**
     * The bridge between a waiting workflow run and the clock.
     *
     * The engine deliberately holds no timer: hitting a `wait` writes
     * `resume_at` to the run row and returns, so a 24-hour wait survives a
     * restart. Something has to come back for it, and this is that something -
     * one sweep across every tenant, resolving each run's own engine.
     *
     * ponytail: a single in-process sweeper, so no lease is needed on resume.
     * Running two app processes against one database would double-execute a
     * run; the upgrade is a claim (`UPDATE ... WHERE status = 'waiting'`)
     * inside resume before that becomes possible.
     */
    const sweepWarned = new Set(); // `${tenantId}:${campaignId}` already logged as not startable
    const subscriptionStates = new Map(); // tenantId -> last subscription state the sweep saw
    const sweep = async () => {
        await channelOps.guard().catch((err) => console.error('[channels] ban guard failed:', err.message));
        let due = [];
        try {
            due = dueRuns(db, new Date());
        } catch (err) {
            console.error('[workflows] sweep failed:', err.message);
            return;
        }
        // A suspended or deleted business is left alone: rebuilding its runtime here brought its numbers' offline
        // watch back, and with it false "not connected" problems for a business nobody runs (BIL13).
        const live = new Map();
        const sweepable = (tenantId) => {
            if (!live.has(tenantId)) live.set(tenantId, ['active', 'system'].includes(tenancy.getTenant(tenantId)?.status));
            return live.get(tenantId);
        };
        // A campaign runs on the number it was made for; the default only when it names none (or that one is gone).
        const campaignsOn = (tenantId, channelId) => {
            const tenant = runtimeFor(tenantId);
            const channel = (channelId != null && tenant.channels.get(channelId)) || tenant.channels.getDefault();
            return channel ? tenant.runtimeFor(channel).state.campaigns : null;
        };
        // A campaign with `scheduled_at` holds no timer either, for the same
        // reason: the row is the state and must survive a restart.
        try {
            // After a restart the in-memory queue is empty but the campaigns still read running/paused:
            // queue their unsent rows again once the number is back online.
            // First, so a campaign waiting its turn (started on a busy number) does not jump ahead of it.
            for (const { id, tenantId, channelId } of openCampaigns(db)) {
                if (!sweepable(tenantId)) continue;
                try {
                    // Its number was deleted: nothing can send it, so it says so instead of reading "Running" for ever.
                    if (channelId != null && !runtimeFor(tenantId).channels.get(channelId)) {
                        campaignsOn(tenantId, null)?.policyHalt(`camp-${id}`, 'paused', HOLD.gone);
                        continue;
                    }
                    campaignsOn(tenantId, channelId)?.recover(id);
                } catch (err) {
                    const key = `recover:${tenantId}:${id}`;
                    if (!sweepWarned.has(key)) {
                        sweepWarned.add(key);
                        console.error(`[campaigns] ${id} could not resume after restart (will keep retrying):`, err.message);
                        void opsAlert({ kind: 'campaign_stuck', tenantId, channelId, text: `Campaign #${id}: ${err.message}` });
                    }
                }
            }
            for (const { id, tenantId, channelId } of dueCampaigns(db, new Date())) {
                if (!sweepable(tenantId)) continue;
                let store = null;
                let before = null;
                try {
                    store = campaignsOn(tenantId, channelId);
                    // A number already sending another campaign is no reason to wait: this one joins it (store.start).
                    before = store?.get(id)?.options?.statusReason ?? null;
                    const started = store?.start(id);
                    // Nobody pressed Start, so no route announced it: the open pages and the audit trail hear it here.
                    const campaign = started?.campaign ?? store?.get(id);
                    if (campaign) {
                        const channel = runtimeFor(tenantId).channels.get(campaign.channelId ?? channelId);
                        const state = channel ? runtimeFor(tenantId).runtimeFor(channel).state : null;
                        state?.broadcast?.({ type: 'campaignStarted', campaign });
                        state?.broadcast?.({ type: 'changed', topic: 'campaigns' });
                        tenancy.audit({ tenantId, userId: null, requestId: null, action: 'campaign.start', target: id,
                            detail: { name: campaign.name, scheduled: true, audience: started?.audience ?? null, queued: started?.queued ?? null } });
                    }
                } catch (err) {
                    // Past its time and still scheduled: it says why (no connection, an empty list...) unless the start
                    // already left its own note (a plan limit it waits on).
                    if (store && err instanceof CampaignError && (store.get(id)?.options?.statusReason ?? null) === before) {
                        store.note(id, `Not started yet: ${err.message.charAt(0).toUpperCase()}${err.message.slice(1)}`);
                    }
                    // A campaign waiting its turn that a plan limit still holds now says so (store.start): tell its
                    // open pages, once, when the note changed.
                    const campaign = store?.get(id);
                    const reason = campaign?.options?.statusReason ?? null;
                    if (campaign && reason !== before) {
                        const channel = runtimeFor(tenantId).channels.get(campaign.channelId ?? channelId);
                        (channel ? runtimeFor(tenantId).runtimeFor(channel).state : null)
                            ?.broadcast?.({ type: 'changed', topic: 'campaigns' });
                        // Past its time for a reason (not a plan limit it waits its turn for): once, in the problems log.
                        if (reason?.startsWith('Not started yet')) {
                            void opsAlert({ kind: 'campaign_not_started', tenantId, channelId, text: `"${campaign.name}": ${reason.slice(17)}` });
                        }
                    }
                    // An empty audience, a deleted template or a disconnected
                    // number must not stop the sweep for every other tenant. The
                    // campaign stays `scheduled` and is retried next tick, so
                    // say so once per campaign rather than every tick.
                    const key = `${tenantId}:${id}`;
                    if (!sweepWarned.has(key)) {
                        sweepWarned.add(key);
                        console.error(`[campaigns] ${id} failed to start (will keep retrying):`, err.message);
                    }
                }
            }
            // A subscription runs out (or into grace) with the clock, not with a request: tell that business's open
            // pages so the banner and limits follow at once instead of at the next reload.
            for (const tenantId of runtimes.keys()) {
                const subState = new BillingStore(db.forTenant(tenantId)).subscription()?.state ?? null;
                if (subscriptionStates.has(tenantId) && subscriptionStates.get(tenantId) !== subState) touchTenants([tenantId]);
                subscriptionStates.set(tenantId, subState);
            }
            // Nothing left to send: the run is over, whether or not anyone has its page open (stats() closes it).
            for (const { id, tenantId, channelId } of finishedCampaigns(db)) {
                try {
                    campaignsOn(tenantId, channelId)?.stats(id);
                } catch (err) {
                    console.error(`[campaigns] ${id} could not be closed:`, err.message);
                }
            }
            // Spread campaigns: close out today's batch (books tomorrow) and lift a daily-cap pause.
            for (const { id, tenantId, channelId } of runningSpreadCampaigns(db)) {
                try {
                    campaignsOn(tenantId, channelId)?.tick(id);
                } catch (err) {
                    console.error(`[campaigns] spread tick ${id} failed:`, err.message);
                }
            }
            // Repeating campaigns: a finished run books the next one (once; see spawnRecurrences).
            for (const tenantId of recurringTenants(db)) {
                if (!sweepable(tenantId)) continue;
                try {
                    const channel = runtimeFor(tenantId).channels.getDefault();
                    const state = channel ? runtimeFor(tenantId).runtimeFor(channel).state : null;
                    const booked = state?.campaigns?.spawnRecurrences() ?? [];
                    for (const campaign of booked) {
                        state.broadcast?.({ type: 'campaignCreated', campaign });
                    }
                    // Pages that watch the `campaigns` topic rather than the campaign events.
                    if (booked.length) state.broadcast?.({ type: 'changed', topic: 'campaigns' });
                } catch (err) {
                    console.error(`[campaigns] repeat booking for tenant ${tenantId} failed:`, err.message);
                }
            }
        } catch (err) {
            console.error('[campaigns] sweep failed:', err.message);
        }
        try {
            retentionSweep(db, policyStore); // campaigns.retentionDays, throttled to hourly
        } catch (err) {
            console.error('[campaigns] retention sweep failed:', err.message);
        }

        for (const { runId, tenantId } of due) {
            if (!sweepable(tenantId)) continue;
            try {
                const tenant = runtimeFor(tenantId);
                const channel = tenant.channels.getDefault();
                if (!channel) continue;
                await tenant.runtimeFor(channel).state.engine.resume(runId);
            } catch (err) {
                // One bad run must not stop the sweep for every other tenant.
                console.error(`[workflows] run ${runId} failed to resume:`, err.message);
            }
        }

        // School clock: auto absent alerts, monthly summaries, overdue fees,
        // scheduled homework/notices. Only tenants that have used the school
        // portal have a settings row, so other tenants never get a runtime here.
        try {
            for (const { tenant_id: tenantId } of db.db.prepare('SELECT tenant_id FROM school_settings').all()) {
                try {
                    const tenant = tenancy.getTenant(tenantId);
                    if (tenant?.status !== 'active' || !tenant.services.includes('school_whatsapp_bot')) continue;
                    const runtime = runtimeFor(tenantId);
                    const channel = runtime.channels.getDefault();
                    if (channel) await schoolSweep(runtime.runtimeFor(channel).state);
                } catch (err) {
                    console.error(`[school] sweep for tenant ${tenantId} failed:`, err.message);
                }
            }
        } catch (err) {
            console.error('[school] sweep failed:', err.message);
        }

        // Business modules' built-in reminders and follow-ups (moduleSweeps.js), per tenant with the service.
        if (MODULE_SWEEPS.length) {
            for (const tenant of tenancy.listTenants()) {
                const sweeps = MODULE_SWEEPS.filter((s) => tenant.status === 'active' && tenant.services.includes(s.service));
                if (!sweeps.length) continue;
                try {
                    const runtime = runtimeFor(tenant.id);
                    const channel = runtime.channels.getDefault();
                    if (!channel) continue;
                    const state = runtime.runtimeFor(channel).state;
                    for (const s of sweeps) {
                        try {
                            await s.run(state, new Date());
                        } catch (err) {
                            console.error(`[${s.name}] sweep for tenant ${tenant.id} failed:`, err.message);
                        }
                    }
                } catch (err) {
                    console.error(`[modules] sweep for tenant ${tenant.id} failed:`, err.message);
                }
            }
        }
    };

    /**
     * Bring back every connection a user left up. Runs once at boot and then as a
     * watchdog, so a restart or a dropped session never leaves a number offline
     * until someone opens the Connection page.
     */
    // Up to RECONNECT_AT_ONCE numbers connect together: one after another, a deploy with 150 numbers brought the last
    // ones back minutes later, and one slow connect held up every number behind it (TR5).
    let reconnecting = false;
    const reconnectAll = async () => {
        if (reconnecting) return; // the last pass is still connecting: the next one would only wait on the same connects
        reconnecting = true;
        const connects = new Set();
        try {
            await reconnectPass(connects);
            await Promise.all(connects);
        } finally {
            reconnecting = false;
        }
    };
    const reconnectPass = async (connects) => {
        void opsAlerts.tick(); // the hourly "N alerts held back" summary
        // Wuzie's own number (platform/notify.js) stays up through restarts like a business's.
        for (const tenant of [...tenancy.listTenants(), tenancy.systemTenant()].filter(Boolean)) {
            if (tenant.status !== 'active' && tenant.status !== 'system') continue;
            try {
                const runtime = runtimeFor(tenant.id);
                for (const channel of runtime.channels.list()) {
                    if (channel.status !== 'active' || !channel.settings.autoConnect) continue;
                    const { state } = runtime.runtimeFor(channel);
                    const t = state.transport;
                    if (await state.releaseOverCap?.()) {
                        logger.warn('number over its business limit: released', { tenantId: tenant.id, channelId: channel.id });
                        continue;
                    }
                    // Block, delivery and stuck checks every 10 minutes per connected number, sending or not.
                    if (t?.isConnected?.()) {
                        try {
                            state.manager.scanHealthIfDue();
                        } catch (err) {
                            logger.warn('health scan failed', { tenantId: tenant.id, channelId: channel.id, error: err.message });
                        }
                    }
                    // Dead-man: messages waiting in sending hours, nothing sent for 6h.
                    try {
                        const idleMs = state.manager.deadManIdleMs();
                        if (idleMs) {
                            state.manager.opsAlert?.({
                                kind: 'dead_man',
                                text: `Messages are waiting but nothing was sent for ${Math.floor(idleMs / 3_600_000)} hours.`,
                            });
                        }
                    } catch (err) {
                        logger.warn('dead-man check failed', { tenantId: tenant.id, channelId: channel.id, error: err.message });
                    }
                    // A transport mid-reconnect has its own backoff: do not fight it.
                    // An unscanned QR that expired waits for the user to press Connect, or it would show codes forever.
                    if (state.connecting || t?.isConnected?.() || t?.reconnectTimer || t?.connecting || t?.replaced || t?.banned || t?.qrExpired) continue;
                    if (connects.size >= RECONNECT_AT_ONCE) await Promise.race(connects);
                    const connect = (async () => {
                        try {
                            const result = await state.connect();
                            if (result.status >= 400) {
                                logger.warn('auto-reconnect failed', { tenantId: tenant.id, channelId: channel.id, error: result.body?.errors?.[0] });
                            }
                        } catch (err) {
                            logger.warn('auto-reconnect error', { tenantId: tenant.id, channelId: channel.id, error: err.message });
                        }
                    })();
                    connects.add(connect);
                    void connect.finally(() => connects.delete(connect));
                }
            } catch (err) {
                logger.warn('auto-reconnect error', { tenantId: tenant.id, error: err.message });
            }
        }
    };
    app.locals.reconnectAll = reconnectAll;

    if (scheduler) {
        // A slow pass (ban pauses, workflow resumes) must not overlap the next one: the sweep assumes it runs alone.
        let sweeping = false;
        const timer = setInterval(() => {
            if (sweeping) return;
            sweeping = true;
            void sweep().finally(() => { sweeping = false; });
        }, sweepMs);
        timer.unref();
        const boot = setTimeout(() => { void reconnectAll(); }, 1500);
        const watchdog = setInterval(() => { void reconnectAll(); }, 30_000);
        boot.unref();
        watchdog.unref();
        // The daily encrypted backup (backup.js): checked hourly, runs once per UTC day.
        let prunedDay = '';
        const backupCheck = () => {
            void runBackupIfDue({ db: db.db, dataDir, alert: opsAlert });
            // Once a day, the tables that only grew; every hour, a full disk before it corrupts a login (OPS6).
            const today = new Date().toISOString().slice(0, 10);
            if (prunedDay !== today) {
                prunedDay = today;
                const removed = pruneOldRows(db.db);
                if (Object.values(removed).some(Boolean)) logger.info('old rows pruned', removed);
            }
            const free = diskFree(dataDir);
            if (free && free.share < 0.1) {
                void opsAlert({ kind: 'disk_low', text: `The server's disk is ${Math.round((1 - free.share) * 100)}% full (${Math.round(free.bytes / 1e9)} GB left).` });
            }
        };
        const backupBoot = setTimeout(backupCheck, 60_000);
        const backupTimer = setInterval(backupCheck, 3_600_000);
        backupBoot.unref();
        backupTimer.unref();
        // "Your plan ends in 3 days" / "ended": checked hourly; each message's key sends it once per end date.
        const planEndsBoot = setTimeout(() => notifyPlanEnds(), 90_000);
        const planEndsTimer = setInterval(() => {
            notifyPlanEnds();
            limitRequests.expire(revertLimit);
        }, 3_600_000);
        planEndsBoot.unref();
        planEndsTimer.unref();
        // "Delivered" is not "shown" (messaging/unseen.js): hourly, a kind of message nobody on a number reads, taps
        // or answers is raised to the super admin (ops alert, so Audit logs and the webhook) and told to the business
        // owner on WhatsApp, once a day per number and kind.
        const checkUnseen = () => {
            try {
                const day = utcNow().slice(0, 10);
                for (const u of unseenKinds(db.db)) {
                    const tenant = tenancy.getTenant(u.tenantId);
                    if (tenant?.status !== 'active') continue;
                    const kind = `unseen_${u.kind}`;
                    const target = `${kind}:channel-${u.channelId}`;
                    const told = db.db.prepare("SELECT 1 FROM audit_logs WHERE action = 'ops.alert' AND tenant_id = ? AND target = ? AND created_at >= ?")
                        .get(u.tenantId, target, day);
                    if (told) continue;
                    const runtime = runtimeFor(u.tenantId);
                    const channel = runtime.channels.get(u.channelId);
                    const name = channel?.displayName || 'this number';
                    const text = unseenText(u, name);
                    void opsAlert({ kind, tenantId: u.tenantId, channelId: u.channelId, number: channel?.phoneNumber ?? '', text, detail: JSON.stringify(u) });
                    if (channel?.status === 'active') ownerAlert(runtime.runtimeFor(channel).state, `Wuzie: ${text}`, `unseen.${u.channelId}.${u.kind}.${day}`);
                }
            } catch (err) {
                console.error('[unseen] check failed:', err.message);
            }
        };
        const unseenBoot = setTimeout(checkUnseen, 120_000);
        const unseenTimer = setInterval(checkUnseen, 3_600_000);
        unseenBoot.unref();
        unseenTimer.unref();
        app.locals.checkUnseen = checkUnseen;

        // Outbound webhooks are durable jobs, not a second retry loop.
        const jobs = new JobStore(db);
        const worker = new SchedulerWorker(jobs, { allTenants: true });
        worker.register(WEBHOOK_JOB_KIND, createWebhookDeliveryHandler({ db }));
        // A business's own webhook receiver (outside the platform) refused every retry: its integration is broken.
        worker.on('event', (event) => {
            if (event.type !== 'jobDead' || event.job?.kind !== WEBHOOK_JOB_KIND) return;
            void opsAlert({ kind: 'webhook_failed', tenantId: event.job.tenantId ?? null, text: event.job.lastError || 'no answer after every retry' });
        });
        worker.start();
        app.locals.worker = worker;

        app.locals.stopScheduler = async () => {
            clearInterval(timer);
            clearInterval(watchdog);
            clearTimeout(boot);
            clearInterval(backupTimer);
            clearTimeout(backupBoot);
            clearInterval(planEndsTimer);
            clearTimeout(planEndsBoot);
            await worker.shutdown();
        };
    }
    app.locals.sweep = sweep;

    /**
     * A session is checked when a stream opens, and an open stream carries inbound messages: so a user who is
     * disabled, signed out, reset or whose business was suspended must lose it now, not when the tab closes.
     * Their EventSource reconnects, gets the 401, and the page signs out.
     */
    const pruneRevokedStreams = () => {
        const valid = new Map();
        const alive = (token) => {
            if (!valid.has(token)) valid.set(token, tenancy.sessionValid(token));
            return valid.get(token);
        };
        for (const tenant of runtimes.values()) {
            for (const { state } of tenant.runtimes.values()) {
                for (const client of state.clients) {
                    if (client.sessionToken === undefined || alive(client.sessionToken)) continue;
                    state.clients.delete(client);
                    client.end();
                }
            }
        }
        adminFeed.prune(alive);
    };
    const pruneTimer = setInterval(pruneRevokedStreams, 5000);
    pruneTimer.unref();
    app.locals.pruneRevokedStreams = pruneRevokedStreams;

    app.locals.runtimes = runtimes;
    app.locals.tenancy = tenancy;
    // Section 4's backup and re-encryption jobs report failures here: opsAlert({ kind: 'backup_failed' |
    // 'reencrypt_failed', text, detail }).
    app.locals.opsAlert = opsAlert;
    app.locals.opsAlerts = opsAlerts;
    app.locals.policy = policyStore;
    app.locals.runtimeFor = runtimeFor;

    // A thrown error is logged with its stack and answered as JSON, so the UI
    // shows the cause instead of "500 Internal Server Error".
    const serverErrorAt = new Map(); // route -> ms of its last problem row
    app.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        // Multer errors carry a code, not a status: too big is 413, the rest the caller's fault.
        const multerStatus = err.name === 'MulterError' ? (err.code === 'LIMIT_FILE_SIZE' ? 413 : 400) : null;
        const status = multerStatus ?? (Number(err.status ?? err.statusCode) || 500);
        if (status >= 500) {
            logger.error('unhandled error', { path: req.path, error: err.message, stack: err.stack });
            // A bug or a broken dependency: in the problems log, once an hour per route (ids folded) so a loop cannot flood it.
            const route = `${req.method} ${req.path.replace(/\/\d+(?=\/|$)/g, '/:id')}`;
            if (Date.now() - (serverErrorAt.get(route) ?? 0) > 3_600_000) {
                serverErrorAt.set(route, Date.now());
                void Promise.resolve(opsAlert({ kind: 'server_error', tenantId: req.tenantId ?? null, text: `${route}: ${err.message}` }))
                    .catch(() => undefined);
            }
        }
        const message = err.code === 'LIMIT_FILE_SIZE' ? `Files can be up to ${MAX_UPLOAD_MB} MB.` : err.message;
        return res.status(status).json({ errors: [status >= 500 ? `Server error: ${err.message}` : message] });
    });
    return app;
}

async function handleInbound(state, message) {
    const saved = state.db.insertInbound(message);
    // A message id we already have is a redelivery (webhook retry, reconnect
    // replay): it was counted and answered the first time.
    if (!saved.isNew) return saved;
    // Every inbound message belongs to a conversation, whether or not anyone is
    // watching the inbox. Created here because this is the one place every
    // transport's inbound converges.
    const conversation = state.conversations?.upsertForInbound({
        phone: saved.sender, channelId: state.channel.id, at: saved.receivedAt,
    });
    broadcast(state, { type: 'inbound_message', message: saved, conversationId: conversation?.id ?? null });
    // Onto the customer's open ticket (tickets/whatsapp.js); the mark tells the end whether anything replied.
    const ticketMark = ticketInbound(state, saved);
    // "spam" / "I will report you": a report in the making. Recorded with who and when; may pause the run.
    // Only from someone we really sent to: a stranger's text cannot be a report of us.
    if (COMPLAINT_WORDS.test(saved.body ?? '') && state.db.hasSentTo(saved.sender)) {
        const fresh = state.db.addSafetyEvent({
            kind: 'report', phone: saved.sender, messageId: saved.messageId ?? saved.id ?? '',
            detail: String(saved.body).slice(0, 160),
        });
        if (fresh) {
            broadcast(state, { type: 'safety_event', kind: 'report', phone: saved.sender });
            state.manager.checkBlockRate();
        }
    }
    try {
        const optOut = await processOptOut(state.db, state.transport, saved, state.platformPolicy()['autoReplies.optOutWords']);
        if (optOut.handled) {
            broadcast(state, { type: 'optout', sender: saved.sender, action: optOut.action });
            if (optOut.action === 'opted_out') state.manager.checkStopRate();
            return saved;
        }
        // Leads > "make a lead from every new person who messages" (objects/leads.js); never in the way of the reply.
        await captureLead(state, saved).catch((err) => console.error('[leads] capture failed:', err.message));
        // A cart sent from the WhatsApp catalog becomes an Orders record, whether or not auto replies are on.
        if (message.order && await handleCatalogOrder(state, saved, message.order)) return saved;
        // An answer to a campaign's buttons/list (native tap or typed "1"):
        // counted, and the campaign's reply rules run. A rule that acted owns
        // the message; a click without a rule falls through to auto-replies.
        if ((await handleInteractiveReply(state, saved, message.replyId ?? null)).handled) return saved;
        // Opt-out is always honoured; auto-replies are a capability the
        // channel can be switched out of without going dark on STOP.
        // Every way out below leaves a line in the Activity log, so a business can see why the bot said nothing (IN5).
        const skipped = (why) => {
            state.autoReply?.log?.(saved, 'skipped', '', why);
            return saved;
        };
        if (!state.channel.capabilities.includes('auto_replies')) return skipped('Auto replies are switched off for this number');
        // The admin switched automations/sending off, or the message quota is used up: keep
        // the message, send nothing (the message service would refuse every reply, one inbound_error each).
        const blocked = state.manager.sendBlock?.('auto_reply') ?? state.manager.capBlock?.(false, 'auto_reply');
        if (blocked) return skipped(typeof blocked === 'string' ? blocked : 'Automatic replies are paused for this business');
        // A human has the conversation: the bot does not talk over them. The
        // message service enforces this too, but returning early also skips the
        // typing delay and the FAQ lookup.
        if (state.conversations?.isBotPaused(saved.sender, state.channel.id)) return skipped('A person is answering this chat, so the bot stays quiet for now');
        // The business switched its auto replies off (Auto replies > Settings); opt-out above still ran.
        if (!state.autoReply.active()) return skipped('Auto replies are switched off in Auto replies > Settings');
        // A number linked here (this business's other number, another business's, Wuzie's own) is another bot: two of
        // them would answer each other until a cap stopped them (IN2). Kept, never answered.
        const linkedNumber = state.db.db.prepare(
            "SELECT 1 FROM whatsapp_channels WHERE provider_account_id = ? AND status = 'active' LIMIT 1").get(String(saved.sender));
        if (linkedNumber) return skipped('This is a WhatsApp number linked to Wuzie, so it gets no automatic reply');
        // HELP, school and FAQ answers count toward the per-contact hourly cap like keyword replies: without it two
        // bots answering each other's FAQ words would never stop. Over the cap they are left to the engine, which logs it.
        const roomLeft = state.autoReply.budgetLeft(saved) > 0;

        // Menu answers, human handoff, welcome and away messages (autoreply/engine.js).
        // A text-only welcome/away comes back unsent as `early.greeting`: the
        // first stage below that answers puts it in front of its own text, so
        // the contact gets one message; handleInbound sends it alone otherwise.
        // The business's own rules (menus, welcome/away, keywords) only run when the platform gave it Auto replies;
        // shop, payments, HELP, school and FAQ below check their own services.
        const rulesOn = state.tenancy?.getTenant(state.db.tenantId)?.services.includes('auto_replies') ?? true;
        const early = rulesOn
            ? await state.autoReply.handlePre({ ...saved, replyId: message.replyId ?? null })
            : { handled: false, greeted: false, greeting: null, replies: [], actions: [] };
        if (early.replies.some((r) => r.accepted)) {
            state.db.markInboundReplied(saved.messageId, early.replies.find((r) => r.accepted).source);
            broadcast(state, { type: 'auto_reply', sender: saved.sender, rule: early.replies.map((r) => r.ruleName).join(', ') });
        }
        if (early.handled) return saved;
        const { greeting } = early;
        const greet = (text) => state.autoReply.withGreeting(text, greeting);
        const greetingSent = () => state.autoReply.noteGreeting(saved, greeting);

        // MENU / CART / CHECKOUT / PAID / STATUS / INFO and a live cart's numbers (shop/bot.js). Ahead of HELP:
        // with the shop on, MENU is its catalogue; with it off, nothing here answers and MENU is the HELP list.
        const shop = await handleShopCommand(state, { ...saved, replyId: message.replyId ?? null }, { greeting: greeting?.text ?? '' });
        if (shop.handled) {
            if (shop.sent) greetingSent();
            return saved;
        }
        // PAID / a screenshot from someone with an open payment due (paymentDues.js). After the shop: its PAID wins.
        const due = await handlePaymentReply(state, saved, { greeting: greeting?.text ?? '' });
        if (due.handled) {
            if (due.sent) greetingSent();
            return saved;
        }

        // HELP lists every keyword the customer can use, whichever engine owns it.
        if (roomLeft && isHelp(saved.body) && !state.autoReply.quiet()) {
            const text = helpText(state);
            if (text) {
                const outcome = state.messages.send({
                    messageType: 'auto_reply', recipient: saved.sender, text: greet(text), idempotencyKey: `help.${saved.messageId}`,
                });
                if (outcome.accepted) {
                    greetingSent();
                    state.autoReply.noteHit('help', saved);
                    state.db.markInboundReplied(saved.messageId, 'help');
                    state.autoReply.log(saved, 'replied', 'HELP list', text);
                    return saved;
                }
            }
        }

        // Parent keywords (ATTENDANCE, FEES, LEAVE...) before the FAQ; only a
        // number linked to a student is answered, everyone else falls through.
        const school = roomLeft ? await handleSchoolCommand(state, saved, { greeting: greeting?.text ?? '' }) : { handled: false };
        if (school.handled) {
            if (school.sent) {
                greetingSent();
                state.autoReply.noteHit('school', saved);
            }
            return saved;
        }

        // The knowledge base answers first and the keyword engine is the
        // fallback, so an operator migrates at their own pace: with no FAQ
        // items the match is always null and behaviour is unchanged.
        // Platform: FAQ answers need autoReplies.allowAi, and respect quiet hours.
        // The FAQ answers only for a business that has the FAQ service and is allowed to answer from it.
        const policy = state.platformPolicy();
        const faqOn = policy['autoReplies.allowAi'] !== false && policy['faq.autoAnswer'] !== false
            && (state.tenancy?.getTenant(state.db.tenantId)?.services.includes('faq') ?? true) && !state.autoReply.quiet();
        const hit = faqOn && roomLeft
            ? state.knowledge?.answer(saved.body, { channel: state.channel, synonyms: policy['faq.allowSynonyms'] !== false })
            : null;
        if (hit?.item) {
            const outcome = state.messages.send({
                messageType: 'auto_reply',
                recipient: saved.sender,
                text: greet(hit.item.answer),
                idempotencyKey: `faq.${saved.messageId}.${hit.item.id}`,
            });
            if (outcome.accepted) {
                greetingSent();
                state.autoReply.noteHit(`faq:${hit.item.id}`, saved);
                state.db.markInboundReplied(saved.messageId, `faq:${hit.item.id}`);
                state.autoReply.log(saved, 'replied', `FAQ: ${hit.item.question ?? hit.item.id}`, hit.item.answer);
                broadcast(state, {
                    type: 'faq_reply', sender: saved.sender, itemId: hit.item.id, level: hit.level,
                });
                return saved;
            }
        }
        const reply = rulesOn ? await state.autoReply.handleInbound(saved, { greeted: early.greeted, greeting }) : null;
        if (reply?.rule) {
            state.db.markInboundReplied(saved.messageId, reply.rule.keyword);
            broadcast(state, {
                type: 'auto_reply',
                sender: saved.sender,
                rule: reply.rule.keyword,
                providerId: reply.result?.providerId ?? null,
            });
        } else if (faqOn && saved.body && followUpMiss(state, saved).noted) {
            // Nothing answered (FAQ nor keywords): the FAQ's gap list and its "when nothing answers" setting.
            broadcast(state, { type: 'changed', topic: 'faq' });
        }
    } catch (err) {
        console.error(`[auto-replies] handling a message from ...${String(saved.sender).slice(-4)} failed:`, err);
        state.autoReply?.log?.(saved, 'failed', '', `Error: ${err.message ?? String(err)}`);
        broadcast(state, { type: 'inbound_error', sender: saved.sender, error: err.message ?? String(err) });
    } finally {
        ticketAfterInbound(state, saved, ticketMark);
        // The Activity log has a new line (or the page has nothing new to show, which costs one reload).
        broadcast(state, { type: 'changed', topic: 'auto-replies' });
    }
    return saved;
}

/**
 * Stop the engine and the transport this app owns.  The worker loop outlives a
 * closed HTTP server otherwise, and then writes to a closed database.
 */
export async function closeApp(app) {
    await app.locals.stopScheduler?.();
    await app.locals.platformEmails?.stop();
    for (const tenant of app.locals.runtimes?.values() ?? []) {
        for (const { state } of tenant.runtimes.values()) await closeState(state);
    }
}

async function closeState(state) {
    clearInterval(state.offlineWatch);
    unregisterQueue(state.channel?.id);
    await state.manager.shutdown();
    if (state.transport) {
        try {
            await state.transport.disconnect();
        } catch {
            // shutting down anyway
        }
    }
    for (const client of state.clients) {
        try {
            client.end();
        } catch {
            // already gone
        }
    }
    state.clients.clear();
}

function connectionState(state) {
    const transport = state.transport;
    const connected = Boolean(transport?.isConnected?.());
    return {
        connected,
        connecting: Boolean(state.connecting),
        transport: state.config.transport,
        name: transport?.name ?? null,
        account: state.info?.account ?? '',
        accountType: state.info?.accountType ?? null,
        detail: state.info?.detail ?? '',
        error: state.info?.error ?? null,
        code: state.info?.code ?? null,
        realDelivery: Boolean(state.info?.realDelivery),
        supportsReceipts: Boolean(transport?.supportsReceipts),
        qr: state.qr,
        qrExpiresAt: state.qr ? transport?.qrExpiresAt ?? null : null,
        paused: state.paused?.() ?? null,
    };
}

const digitsOf = (phone) => String(phone ?? '').replace(/\D/g, '');

const SSE_MAX_BUFFERED = 1024 * 1024;

function broadcast(state, event) {
    state.adminFeed?.(event);
    if (event.type === 'connection' || event.type === 'connectionLost') {
        for (const other of state.siblings?.() ?? []) broadcast(other, { type: 'changed', topic: 'channels' });
    }
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of state.clients) {
        if (client.writableEnded || client.destroyed) {
            state.clients.delete(client);
            continue;
        }
        // A tab that stopped reading would buffer every event in this process: drop it, its EventSource reconnects.
        if (client.writableLength > SSE_MAX_BUFFERED) {
            state.clients.delete(client);
            client.end();
            continue;
        }
        try {
            client.write(payload, (err) => {
                if (err) state.clients.delete(client);
            });
        } catch {
            state.clients.delete(client);
        }
    }
}

async function toQrDataUrl(qr) {
    try {
        const QRCode = await import('qrcode');
        return await QRCode.toDataURL(qr, { width: 320, margin: 2 });
    } catch {
        return null; // the raw payload still goes out, the UI can render text
    }
}

/** Placeholder before Connect is pressed. It never pretends to send. */
class NullTransport {
    name = 'not connected';
    realDelivery = false;
    supportsReceipts = false;

    isConnected() {
        return false;
    }

    async sendMessage() {
        const { TransportConnectionError } = await import('./transports/base.js');
        throw new TransportConnectionError('No transport connected', { retryable: false });
    }

    getStatus() {
        return null;
    }

    async disconnect() {}
}
