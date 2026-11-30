/**
 * Tenants, users, sessions and the audit trail.
 *
 * The tenant is the isolation boundary: every tenant-owned table carries
 * tenant_id and is only reached through `db.forTenant(id)`.  This module is the
 * control plane around that - it never touches tenant data.
 *
 * Roles are a fixed ladder, not a table (ponytail: a permissions table is
 * worth it once roles become customer-editable).
 */

import crypto from 'node:crypto';
import { promisify } from 'node:util';

import { DEFAULTS, POLICY_KEYS, POLICY_SPEC } from './config.js';
import { utcNow } from './protocol.js';

const scrypt = promisify(crypto.scrypt);

export const ROLES = Object.freeze(['agent', 'admin', 'owner', 'super_admin']);
export const roleRank = (role) => ROLES.indexOf(role);

const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
/** A session unused this long is dead, whatever its absolute expiry says. */
export const SESSION_IDLE_MS = 12 * 3600 * 1000;
/** last_seen_at is written at most this often, not on every request. */
const SESSION_TOUCH_MS = 60 * 1000;

export const TENANT_SERVICES = Object.freeze([
    'school_whatsapp_bot',
    'whatsapp_channels',
    'contacts',
    'templates',
    'auto_replies',
    'campaigns',
    'payment_reminders',
    'workflows',
    'faq',
    'tickets',
    'appointments',
    'orders',
    'leads',
    'otp',
    'catalog',
    'subscriptions',
    'events',
    'api',
    'analytics',
    'integrations',
    'ai',
]);

export const DEFAULT_TENANT_CONTROLS = Object.freeze({
    sendingEnabled: true,
    campaignsEnabled: true,
    automationsEnabled: true,
});

export async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const hash = await scrypt(String(password), salt, 64);
    return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
    const [scheme, salt, hash] = String(stored).split('$');
    if (scheme !== 'scrypt' || !salt || !hash) return false;
    const expected = Buffer.from(hash, 'base64');
    const actual = await scrypt(String(password), Buffer.from(salt, 'base64'), expected.length);
    return crypto.timingSafeEqual(actual, expected);
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/**
 * What a tenant agrees to before changing its own sending limits. Changing the
 * text means bumping the version: every tenant must accept again.
 */
export const CONSENT_VERSION = '2026-10-1';
export const CONSENT_TEXT = [
    'WhatsApp may restrict, suspend or permanently ban a phone number that sends fast, high-volume, repetitive or unsolicited messages.',
    'Changing these sending limits removes protections the platform set to reduce that risk.',
    'I accept full responsibility for any restriction, suspension or ban of our number(s), and for any lost messages, contacts or business that follow.',
    'The platform and its operators are not liable for any such outcome and cannot restore a banned number.',
    'I am authorised to accept this on behalf of my business.',
];
const CONSENT_HASH = sha256(CONSENT_TEXT.join('\n'));

/**
 * What a business accepts to skip a number's 2 questions and start it at the plan's day
 * (POST /api/channels/:id/start). Recorded per number as kind `number_skip_questions`.
 */
export const NUMBER_SKIP_VERSION = '2026-10-1';
export const NUMBER_SKIP_TEXT = [
    'Skipping these questions starts this number at the full daily limit of our plan, instead of a limit that suits its age and use.',
    'A number that suddenly sends that much is likely to be restricted, or banned by WhatsApp temporarily or permanently. No QR-login number is safe from that.',
    'I accept full responsibility for any restriction or ban of this number, and for any lost messages, contacts or business that follow. The platform cannot restore a banned number.',
];
/**
 * What a business accepts to leave sending safety: levels and brakes off, the plan's day and speed kept
 * (POST /api/safety/custom/exit). Asked again on every exit, as kind `safety_exit`.
 */
// v3: the business never sees levels, warm-up or brakes by name (docs/bulk.md §18). Exit is asked on every exit, so a
// new version asks nobody again. v4 (2026-11-05): quiet hours are gone from bulk sending.
export const SAFETY_EXIT_VERSION = '2026-11-5';
export const SAFETY_EXIT_TEXT = [
    'Leaving sending safety removes the gradual start and the automatic slow-downs from every number of our business.',
    'Numbers will send at our plan\'s full daily limit and speed from the first day. WhatsApp is likely to restrict or ban a number that does that, temporarily or permanently.',
    'I accept full responsibility for any restriction or ban of our number(s), and for any lost messages, contacts or business that follow. The platform cannot restore a banned number.',
];
/** Consent kinds: the text version and hash each one records. */
const CONSENT_KINDS = Object.freeze({
    custom_safety: [CONSENT_VERSION, CONSENT_HASH],
    number_skip_questions: [NUMBER_SKIP_VERSION, sha256(NUMBER_SKIP_TEXT.join('\n'))],
    safety_exit: [SAFETY_EXIT_VERSION, sha256(SAFETY_EXIT_TEXT.join('\n'))],
});

export class TenancyError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

export class Tenancy {
    constructor(database) {
        this.db = database.db;
        // Compared against when an email is unknown, so timing does not leak it.
        this.dummyHash = null;
        // Idle timeout per tenant (security.sessionIdleMinutes); app.js swaps it in. Super admins keep the default.
        this.idleMsFor = () => SESSION_IDLE_MS;
        // Tenants deleted before deletion freed their emails and slug.
        for (const { id } of this.db.prepare("SELECT id FROM tenants WHERE status = 'archived'").all()) this.#release(id);
    }

    /**
     * Fetch all contacts for a tenant.
     * @param {number} tenantId - The tenant ID
     * @param {object} options - Query options
     * @param {number} options.limit - Maximum number of contacts to return
     * @param {number} options.offset - Number of contacts to skip
     * @returns {Array} Array of contact objects
     */
    getTenantContacts(tenantId, options = {}) {
        const { limit = 1000, offset = 0 } = options;
        const sql = `SELECT id, phone, name, email, status, opt_in_status, custom_fields, tags, source, created_at, updated_at
                     FROM contacts
                     WHERE tenant_id = ?
                     ORDER BY created_at DESC
                     LIMIT ? OFFSET ?`;
        return this.db.prepare(sql).all(Number(tenantId), Number(limit), Number(offset));
    }

    /**
     * Count total contacts for a tenant.
     * @param {number} tenantId - The tenant ID
     * @returns {number} Total contact count
     */
    countTenantContacts(tenantId) {
        const result = this.db.prepare('SELECT COUNT(*) AS n FROM contacts WHERE tenant_id = ?').get(Number(tenantId));
        return result?.n || 0;
    }

    /**
     * Fetch all contact segments/groups for a tenant.
     * @param {number} tenantId - The tenant ID
     * @returns {Array} Array of segment objects
     */
    getTenantSegments(tenantId) {
        const sql = `SELECT id, name, filter, created_at, updated_at
                     FROM segments
                     WHERE tenant_id = ?
                     ORDER BY name`;
        return this.db.prepare(sql).all(Number(tenantId));
    }

    /**
     * A deleted tenant keeps its rows for history, but its users' emails and its
     * slug are suffixed so they can be registered again; its users are disabled.
     * Idempotent: an already-suffixed value is left alone.
     */
    #release(id) {
        const tag = `#deleted-${Number(id)}`;
        this.db.prepare(`UPDATE users SET email = email || ?, disabled = 1
                         WHERE tenant_id = ? AND email NOT LIKE '%#deleted-%'`).run(tag, Number(id));
        this.db.prepare(`UPDATE tenants SET slug = slug || ?
                         WHERE id = ? AND slug NOT LIKE '%#deleted-%'`).run(tag, Number(id));
    }

    // ------------------------------------------------------------ tenants --
    createTenant(name, slug, { services, controls } = {}) {
        const { cleanName, cleanSlug } = cleanTenantInput(name, slug);
        try {
            const info = this.db.prepare(
                `INSERT INTO tenants (name, slug, status, services, controls, created_at)
                 VALUES (?, ?, 'active', ?, ?, ?)`)
                .run(
                    cleanName,
                    cleanSlug,
                    JSON.stringify(normalizeTenantServices(services)),
                    JSON.stringify(normalizeTenantControls(controls)),
                    utcNow(),
                );
            return this.getTenant(Number(info.lastInsertRowid));
        } catch (err) {
            if (/users/.test(err.message) && /UNIQUE/.test(err.message)) {
                throw new TenancyError('that email is already registered', 409);
            }
            if (/UNIQUE/.test(err.message)) throw new TenancyError('that tenant slug is taken', 409);
            throw err;
        }
    }

    /** `status` 'pending': accepted from a lead, set up by the super admin, switched on by activating it. */
    async createTenantWithOwner({ name, slug, services, controls, owner = {}, status = 'active', contactPhone = '' }) {
        if (!['active', 'pending'].includes(status)) throw new TenancyError('status must be active or pending');
        const { cleanName, cleanSlug } = cleanTenantInput(name, slug);
        const phone = cleanContactPhone(contactPhone);
        const cleanEmail = cleanUserEmail(owner.email);
        const cleanOwnerName = String(owner.name ?? '').trim();
        const password = String(owner.password ?? '');
        if (password.length < 8) throw new TenancyError('password must be at least 8 characters');
        if (this.db.prepare('SELECT 1 FROM users WHERE email = ?').get(cleanEmail)) {
            throw new TenancyError('that email is already registered', 409);
        }

        const hash = await hashPassword(password);
        try {
            this.db.exec('BEGIN');
            const tenantInfo = this.db.prepare(
                `INSERT INTO tenants (name, slug, status, services, controls, contact_phone, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`)
                .run(
                    cleanName,
                    cleanSlug,
                    status,
                    JSON.stringify(normalizeTenantServices(services)),
                    JSON.stringify(normalizeTenantControls(controls)),
                    phone,
                    utcNow(),
                );
            const tenantId = Number(tenantInfo.lastInsertRowid);
            const userInfo = this.db.prepare(
                `INSERT INTO users (tenant_id, email, name, password_hash, role, created_at)
                 VALUES (?, ?, ?, ?, 'owner', ?)`)
                .run(tenantId, cleanEmail, cleanOwnerName, hash, utcNow());
            this.db.exec('COMMIT');
            return { tenant: this.getTenant(tenantId), owner: this.getUser(Number(userInfo.lastInsertRowid)) };
        } catch (err) {
            try {
                this.db.exec('ROLLBACK');
            } catch {
                // already rolled back
            }
            if (/UNIQUE/.test(err.message)) throw new TenancyError('that tenant slug is taken', 409);
            throw err;
        }
    }

    getTenant(id) {
        const row = this.db.prepare('SELECT * FROM tenants WHERE id = ?').get(Number(id));
        return row ? toTenant(row) : null;
    }

    /** Every business; never Wuzie's own system tenant (systemTenant), which is the platform, not a customer. */
    listTenants({ includeArchived = false } = {}) {
        const sql = includeArchived
            ? "SELECT * FROM tenants WHERE status != 'system' ORDER BY id"
            : "SELECT * FROM tenants WHERE status NOT IN ('archived', 'system') ORDER BY id";
        return this.db.prepare(sql).all().map(toTenant);
    }

    /**
     * The hidden tenant that holds Wuzie's own WhatsApp number (platform/notify.js), so the number links, sends and
     * is guarded exactly like a business's. Made on first use (`create`), not at boot, so tenant ids stay as they were.
     */
    systemTenant({ create = false } = {}) {
        const row = this.db.prepare("SELECT * FROM tenants WHERE status = 'system' ORDER BY id LIMIT 1").get();
        if (row || !create) return row ? toTenant(row) : null;
        const slug = this.freeSlug('wuzie-system');
        this.db.prepare(`INSERT INTO tenants (name, slug, status, wuzie_updates, created_at)
                         VALUES ('Wuzie', ?, 'system', 0, ?)`).run(slug, utcNow());
        return this.systemTenant();
    }

    /**
     * A business's own details, from Tenant settings > Edit: name, ID (slug), contact WhatsApp and whether Wuzie
     * messages it there. Fields left out stay as they are.
     */
    updateDetails(id, { name, slug, contactPhone, wuzieUpdates, profile } = {}) {
        const before = this.getTenant(id);
        if (!before || ['archived', 'system'].includes(before.status)) throw new TenancyError('tenant not found', 404);
        const { cleanName, cleanSlug } = cleanTenantInput(name ?? before.name, slug ?? before.slug);
        const phone = contactPhone === undefined ? before.contactPhone : cleanContactPhone(contactPhone);
        const updates = wuzieUpdates === undefined ? before.wuzieUpdates : Boolean(wuzieUpdates);
        const paper = profile === undefined ? before.profile : cleanProfile({ ...before.profile, ...profile });
        try {
            this.db.prepare('UPDATE tenants SET name = ?, slug = ?, contact_phone = ?, wuzie_updates = ?, profile = ? WHERE id = ?')
                .run(cleanName, cleanSlug, phone, updates ? 1 : 0, JSON.stringify(paper), Number(id));
        } catch (err) {
            if (/UNIQUE/.test(err.message)) throw new TenancyError('Another business already uses that ID.', 409);
            throw err;
        }
        return this.getTenant(id);
    }

    /** The business's owner: the person who signs in first and gets the welcome email. */
    ownerOf(tenantId) {
        const row = this.db.prepare(`SELECT id FROM users WHERE tenant_id = ? AND role = 'owner'
                                     AND email NOT LIKE '%#deleted-%' ORDER BY id LIMIT 1`).get(Number(tenantId));
        return row ? this.getUser(row.id) : null;
    }

    /** Rename the owner and/or change their sign-in email (409 when another account has it). */
    async setOwner(tenantId, { name, email } = {}) {
        const owner = this.ownerOf(tenantId);
        if (!owner) throw new TenancyError('this business has no owner account', 404);
        if (email !== undefined && email !== null && String(email).trim().toLowerCase() !== owner.email) {
            await this.setCredentials(tenantId, owner.id, { email });
        }
        if (name !== undefined && name !== null) {
            this.db.prepare('UPDATE users SET name = ? WHERE id = ?').run(String(name).trim().slice(0, 120), owner.id);
        }
        return this.getUser(owner.id);
    }

    /** A slug no business uses yet: `base`, else base-2, base-3... For accepting a lead in one click. */
    freeSlug(base) {
        const clean = String(base ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'business';
        let slug = clean;
        for (let n = 2; this.db.prepare('SELECT 1 FROM tenants WHERE slug = ?').get(slug); n += 1) slug = `${clean}-${n}`;
        return slug;
    }

    setTenantStatus(id, status) {
        if (!['active', 'suspended'].includes(status)) throw new TenancyError('status must be active or suspended');
        const info = this.db.prepare('UPDATE tenants SET status = ? WHERE id = ?').run(status, Number(id));
        if (!info.changes) throw new TenancyError('tenant not found', 404);
        if (status === 'suspended') {
            // A suspended tenant is locked out now, not at the next login.
            this.db.prepare(`DELETE FROM sessions WHERE user_id IN
                             (SELECT id FROM users WHERE tenant_id = ?)`).run(Number(id));
        }
        return this.getTenant(id);
    }

    archiveTenant(id) {
        const tenant = this.getTenant(id);
        if (!tenant) throw new TenancyError('tenant not found', 404);
        const info = this.db.prepare("UPDATE tenants SET status = 'archived' WHERE id = ?").run(Number(id));
        if (!info.changes) throw new TenancyError('tenant not found', 404);
        this.db.prepare(`DELETE FROM sessions WHERE user_id IN
                         (SELECT id FROM users WHERE tenant_id = ?)`).run(Number(id));
        this.#release(id);
        return this.getTenant(id);
    }

    /** Anti-ban policy for a tenant: stored as overrides, shown merged over the defaults. */
    setLimits(id, patch = {}) {
        const before = this.getTenant(id);
        if (!before || before.status === 'archived') throw new TenancyError('tenant not found', 404);
        const next = normalizeLimits({ ...before.limits, ...patch }, true);
        this.db.prepare('UPDATE tenants SET limits = ? WHERE id = ?').run(JSON.stringify(next), Number(id));
        return this.getTenant(id);
    }

    setSafety(id, patch = {}) {
        const before = this.getTenant(id);
        if (!before || before.status === 'archived') throw new TenancyError('tenant not found', 404);
        // A form saves back every field it showed. A value equal to what the platform already shows, for a key the
        // admin never set, is no choice: stored, it would be enforced (enforcedSafety) over each number's own start
        // values (policy/channelOps.js newNumberSafety), such as the plan's minimum gap.
        const shown = this.platformSafety(before);
        const chosen = Object.fromEntries(Object.entries(patch ?? {})
            .filter(([key, value]) => key in before.safety || value === null || String(value) !== String(shown[key])));
        const next = mergeSafety(before.safety, chosen);
        checkSafety({ ...DEFAULTS, ...next });
        this.db.prepare('UPDATE tenants SET safety = ? WHERE id = ?').run(JSON.stringify(next), Number(id));
        return this.getTenant(id);
    }

    // ------------------------------------------------ tenant-owned safety --
    // A tenant may override the platform's anti-ban policy only when the
    // platform admin allows it (limits.allowCustomSafety) AND someone at the
    // tenant accepted the current CONSENT_VERSION. Either missing: the stored
    // overrides are kept but ignored.

    /** The latest consent to the current text, or null. */
    currentConsent(tenantId) {
        const row = this.db.prepare(
            "SELECT * FROM safety_consents WHERE tenant_id = ? AND kind = 'custom_safety' AND text_version = ? ORDER BY id DESC LIMIT 1")
            .get(Number(tenantId), CONSENT_VERSION);
        return row ? toConsent(row) : null;
    }

    listConsents(tenantId) {
        return this.db.prepare('SELECT * FROM safety_consents WHERE tenant_id = ? ORDER BY id DESC')
            .all(Number(tenantId)).map(toConsent);
    }

    /** `kind`: a CONSENT_KINDS key; `channelId`: the number it is about (number_skip_questions). */
    recordConsent({ tenantId, user, fullName = '', ip = '', userAgent = '', kind = 'custom_safety', channelId = null }) {
        const [version, hash] = CONSENT_KINDS[kind];
        const info = this.db.prepare(
            `INSERT INTO safety_consents
             (tenant_id, user_id, user_email, full_name, accepted_at, ip, user_agent, text_version, text_hash, kind, channel_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(Number(tenantId), user.id, user.email, String(fullName).trim().slice(0, 200), utcNow(),
                String(ip).slice(0, 100), String(userAgent).slice(0, 500), version, hash, kind, channelId == null ? null : Number(channelId));
        return toConsent(this.db.prepare('SELECT * FROM safety_consents WHERE id = ?').get(Number(info.lastInsertRowid)));
    }

    customSafetyActive(tenant) {
        return Boolean(tenant?.limits.allowCustomSafety && Object.keys(tenant.customSafety).length
            && this.currentConsent(tenant.id));
    }

    /**
     * Platform policy: defaults < super admin overrides. dailyLimit with no admin value is 0 (no ceiling of the
     * admin's), not DEFAULTS' 250: shown as 250 and saved back by a form, it held every QR number under 250 a day
     * whatever its plan's day (channels.dailyCap).
     */
    platformSafety(tenant) {
        return Object.fromEntries(POLICY_KEYS.map((key) => [key, tenant.safety[key] ?? (key === 'dailyLimit' ? 0 : DEFAULTS[key])]));
    }

    /** What actually runs: platform policy < the tenant's own overrides, when active. */
    effectiveSafety(tenant) {
        return { ...this.platformSafety(tenant), ...(this.customSafetyActive(tenant) ? tenant.customSafety : {}), ...exitOf(tenant) };
    }

    /**
     * The values to force onto a channel's config. Only keys someone set, so a
     * channel's own unmanaged values stand; a key the tenant overrode falls back
     * to the platform value once the override stops applying.
     */
    enforcedSafety(tenant) {
        if (!tenant) return {};
        const platform = this.platformSafety(tenant);
        // dailyLimit with no admin value falls back to 0 (no own ceiling): see platformSafety.
        const touched = Object.fromEntries(Object.keys(tenant.customSafety).map((key) => [key, platform[key]]));
        // Its own day (limits.ownDailyLimit) is the admin's or none: a number's stored 250 must not stand in.
        const ownDay = tenant.limits?.ownDailyLimit ? { dailyLimit: platform.dailyLimit } : {};
        return { ...touched, ...ownDay, ...tenant.safety, ...(this.customSafetyActive(tenant) ? tenant.customSafety : {}), ...exitOf(tenant) };
    }

    /** `exit`: { at, by, fullName } when the business left sending safety, null to rejoin. */
    setSafetyExit(id, exit) {
        const info = this.db.prepare('UPDATE tenants SET safety_exit = ? WHERE id = ?').run(exit ? JSON.stringify(exit) : null, Number(id));
        if (!info.changes) throw new TenancyError('tenant not found', 404);
        return this.getTenant(id);
    }

    /** Merge a tenant's own overrides. Callers check allowance + consent first. */
    setCustomSafety(id, patch = {}) {
        const before = this.getTenant(id);
        if (!before || before.status === 'archived') throw new TenancyError('tenant not found', 404);
        const next = mergeSafety(before.customSafety, patch);
        checkSafety({ ...this.platformSafety(before), ...next });
        this.db.prepare('UPDATE tenants SET custom_safety = ? WHERE id = ?').run(JSON.stringify(next), Number(id));
        return this.getTenant(id);
    }

    clearCustomSafety(id) {
        const info = this.db.prepare("UPDATE tenants SET custom_safety = '{}' WHERE id = ?").run(Number(id));
        if (!info.changes) throw new TenancyError('tenant not found', 404);
        return this.getTenant(id);
    }

    updateTenant(id, patch = {}) {
        const before = this.getTenant(id);
        if (!before) throw new TenancyError('tenant not found', 404);
        if (before.status === 'archived') throw new TenancyError('tenant not found', 404);
        const status = patch.status ?? before.status;
        // A pending business keeps its status through any other edit; only activating it (owner's password set,
        // app.js POST /tenants/:id/activate) switches it on.
        if (before.status === 'pending' && status !== 'pending') {
            throw new TenancyError('Activate this business from its settings: that sets the owner\'s password.', 409);
        }
        if (status !== before.status && !['active', 'suspended'].includes(status)) {
            throw new TenancyError('status must be active or suspended');
        }
        const services = patch.services === undefined
            ? before.services
            : normalizeTenantServices(patch.services);
        const controls = patch.controls === undefined
            ? before.controls
            : normalizeTenantControls({ ...before.controls, ...patch.controls });
        this.db.prepare('UPDATE tenants SET status = ?, services = ?, controls = ? WHERE id = ?')
            .run(status, JSON.stringify(services), JSON.stringify(controls), Number(id));
        if (status === 'suspended') {
            this.db.prepare(`DELETE FROM sessions WHERE user_id IN
                             (SELECT id FROM users WHERE tenant_id = ?)`).run(Number(id));
        }
        return this.getTenant(id);
    }

    // -------------------------------------------------------------- users --
    async createUser({ tenantId = null, email, name = '', password, role, adminRoleId = null }) {
        const cleanEmail = cleanUserEmail(email);
        if (String(password ?? '').length < 8) throw new TenancyError('password must be at least 8 characters');
        if (!ROLES.includes(role)) throw new TenancyError(`role must be one of ${ROLES.join(', ')}`);
        if ((role === 'super_admin') !== (tenantId === null)) {
            throw new TenancyError('super_admin has no tenant; every other role needs one');
        }
        if (tenantId !== null && !this.getTenant(tenantId)) throw new TenancyError('tenant not found', 404);
        const hash = await hashPassword(password);
        try {
            const info = this.db.prepare(
                `INSERT INTO users (tenant_id, email, name, password_hash, role, created_at, admin_role_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`)
                .run(tenantId, cleanEmail, String(name).trim(), hash, role, utcNow(), role === 'super_admin' ? adminRoleId : null);
            return this.getUser(Number(info.lastInsertRowid));
        } catch (err) {
            if (/UNIQUE/.test(err.message)) throw new TenancyError('that email is already registered', 409);
            throw err;
        }
    }

    getUser(id) {
        const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
        return row ? toUser(row) : null;
    }

    userCount() {
        return this.db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    }

    /** Check credentials. Returns the user, or null for any failure. */
    async authenticate(email, password) {
        const row = this.db.prepare('SELECT * FROM users WHERE email = ?')
            .get(String(email ?? '').trim().toLowerCase());
        if (!this.dummyHash) this.dummyHash = await hashPassword(crypto.randomUUID());
        const ok = await verifyPassword(password, row?.password_hash ?? this.dummyHash);
        return ok && row && !row.disabled ? toUser(row) : null;
    }

    /** Removed members (removeUser) stay in the table for the audit trail, but are nobody's teammate. */
    listUsers(tenantId) {
        return this.db.prepare("SELECT * FROM users WHERE tenant_id = ? AND email NOT LIKE '%#deleted-%' ORDER BY id")
            .all(Number(tenantId)).map(toUser);
    }

    /** Platform users: full super admins (no staff role) and staff, oldest first. */
    listPlatformUsers() {
        return this.db.prepare("SELECT * FROM users WHERE tenant_id IS NULL AND email NOT LIKE '%#deleted-%' ORDER BY id")
            .all().map(toUser);
    }

    /** A staff member's name and role (adminRoles.js). Only staff: a full super admin is never turned into one here. */
    setStaff(userId, { name, adminRoleId }) {
        const info = this.db.prepare(
            `UPDATE users SET name = COALESCE(?, name), admin_role_id = ?
             WHERE id = ? AND tenant_id IS NULL AND admin_role_id IS NOT NULL AND email NOT LIKE '%#deleted-%'`)
            .run(name == null ? null : String(name).trim().slice(0, 120), Number(adminRoleId), Number(userId));
        if (!info.changes) throw new TenancyError('staff member not found', 404);
        return this.getUser(userId);
    }

    /**
     * Change a user's sign-in email and/or password. Scoped by tenant (null for a super admin), so a wrong pairing
     * touches nobody. A new password signs the user out everywhere except `keepToken`, the session making the change.
     */
    async setCredentials(tenantId, userId, { email, password } = {}, keepToken = null) {
        const fields = {};
        if (email !== undefined && email !== null && email !== '') fields.email = cleanUserEmail(email);
        if (password !== undefined && password !== null && password !== '') {
            if (String(password).length < 8) throw new TenancyError('password must be at least 8 characters');
            fields.password_hash = await hashPassword(String(password));
        }
        if (!Object.keys(fields).length) throw new TenancyError('nothing to change');
        try {
            const info = this.db.prepare(
                `UPDATE users SET ${Object.keys(fields).map((k) => `${k} = ?`).join(', ')}
                 WHERE id = ? AND tenant_id IS ? AND email NOT LIKE '%#deleted-%'`)
                .run(...Object.values(fields), Number(userId), tenantId == null ? null : Number(tenantId));
            if (!info.changes) throw new TenancyError('user not found', 404);
        } catch (err) {
            if (/UNIQUE/.test(err.message)) throw new TenancyError('that email is already registered', 409);
            throw err;
        }
        if (fields.password_hash) {
            this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash IS NOT ?')
                .run(Number(userId), keepToken ? sha256(keepToken) : null);
        }
        return this.getUser(userId);
    }

    /**
     * Remove a team member: signed out, unable to sign in, and the email free to use again. The row stays (renamed,
     * like an archived business's users in #release) so the audit trail and old tickets still name who did what.
     */
    removeUser(tenantId, userId) {
        const info = this.db.prepare(
            `UPDATE users SET email = email || '#deleted-' || id, disabled = 1
             WHERE id = ? AND tenant_id IS ? AND email NOT LIKE '%#deleted-%'`).run(Number(userId), tenantId == null ? null : Number(tenantId));
        if (!info.changes) throw new TenancyError('user not found', 404);
        this.revokeSessions(userId);
    }

    /** Scoped by tenant: an admin can only disable their own people. */
    setUserDisabled(tenantId, userId, disabled) {
        const info = this.db.prepare('UPDATE users SET disabled = ? WHERE id = ? AND tenant_id = ?')
            .run(disabled ? 1 : 0, Number(userId), Number(tenantId));
        if (!info.changes) throw new TenancyError('user not found', 404);
        if (disabled) this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(Number(userId));
        return this.getUser(userId);
    }

    /**
     * Set a tenant user's password (super admin reset). Scoped by tenant so a
     * wrong pairing cannot touch another business's user, and every session is
     * revoked: a reset usually means the old password is no longer trusted.
     */
    async setPassword(tenantId, userId, password) {
        if (String(password ?? '').length < 8) throw new TenancyError('password must be at least 8 characters');
        const hash = await hashPassword(password);
        const info = this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ? AND tenant_id = ?')
            .run(hash, Number(userId), Number(tenantId));
        if (!info.changes) throw new TenancyError('user not found', 404);
        this.revokeSessions(userId);
        return this.getUser(userId);
    }

    // ----------------------------------------------------------- sessions --
    createSession(userId) {
        const token = crypto.randomBytes(32).toString('base64url');
        const now = Date.now();
        this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date(now).toISOString());
        const at = new Date(now).toISOString();
        this.db.prepare(
            'INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)')
            .run(sha256(token), userId, new Date(now + SESSION_TTL_MS).toISOString(), at, at);
        return token;
    }

    /** The live user + tenant behind a token, or null. Expires idle sessions. */
    resolveSession(token, now = Date.now()) {
        if (!token) return null;
        const hash = sha256(String(token));
        const row = this.db.prepare(
            `SELECT u.*, s.expires_at, s.created_at AS session_created, s.last_seen_at, t.status AS tenant_status
             FROM sessions s JOIN users u ON u.id = s.user_id
             LEFT JOIN tenants t ON t.id = u.tenant_id
             WHERE s.token_hash = ?`).get(hash);
        if (!row || row.disabled || row.expires_at < new Date(now).toISOString()) return null;
        if (row.tenant_id !== null && row.tenant_status !== 'active') return null;
        const seen = Date.parse(row.last_seen_at ?? row.session_created);
        const idleMs = row.tenant_id === null ? SESSION_IDLE_MS : this.idleMsFor(row.tenant_id);
        if (now - seen > idleMs) {
            this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
            return null;
        }
        if (now - seen > SESSION_TOUCH_MS) {
            this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(new Date(now).toISOString(), hash);
        }
        return toUser(row);
    }

    /**
     * Whether a token still opens a session, without touching it: an open event stream is re-checked with this, and
     * a stream sitting quiet must neither keep an idle session alive nor be the thing that expires it.
     */
    sessionValid(token, now = Date.now()) {
        if (!token) return false;
        const row = this.db.prepare(
            `SELECT u.disabled, u.tenant_id, s.expires_at, s.created_at AS session_created, s.last_seen_at,
                    t.status AS tenant_status
             FROM sessions s JOIN users u ON u.id = s.user_id LEFT JOIN tenants t ON t.id = u.tenant_id
             WHERE s.token_hash = ?`).get(sha256(String(token)));
        if (!row || row.disabled || row.expires_at < new Date(now).toISOString()) return false;
        if (row.tenant_id !== null && row.tenant_status !== 'active') return false;
        const idleMs = row.tenant_id === null ? SESSION_IDLE_MS : this.idleMsFor(row.tenant_id);
        return now - Date.parse(row.last_seen_at ?? row.session_created) <= idleMs;
    }

    /** Sign a user out everywhere (password change, compromise). */
    revokeSessions(userId) {
        return this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(Number(userId)).changes;
    }

    /** Sign every user of one business out (super admin "sign everyone out"). Returns how many sessions ended. */
    revokeTenantSessions(tenantId) {
        return this.db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id = ?)')
            .run(Number(tenantId)).changes;
    }

    deleteSession(token) {
        this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
    }

    // -------------------------------------------------------------- audit --
    /**
     * `ip` and `requestId` tie a change to the request that made it (the admin opens that request's log lines).
     * A caller without the request at hand gets the ambient request id from `currentRequestId` when one is wired
     * (adminOps.js wires the logger's context); a sweep has none and stores NULL.
     */
    audit({ tenantId = null, userId = null, action, target = '', detail = '', ip = null, requestId = undefined }) {
        let reqId = requestId;
        if (reqId === undefined) {
            try {
                reqId = this.currentRequestId?.() ?? null;
            } catch {
                reqId = null;
            }
        }
        this.db.prepare(
            'INSERT INTO audit_logs (tenant_id, user_id, action, target, detail, created_at, ip, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(tenantId, userId, action, String(target), typeof detail === 'string' ? detail : JSON.stringify(detail), utcNow(),
                ip == null ? null : String(ip).slice(0, 64), reqId == null ? null : String(reqId).slice(0, 128));
        // The admin's live feed (observability/adminFeed.js); a failing listener never loses the row.
        try {
            this.onAudit?.({ tenantId, action });
        } catch {
            // the row is written; a live screen catches up on its next load
        }
    }

    /** tenantId null = every tenant (super admin only, enforced by the caller). */
    listAudit({ tenantId = null, limit = 200 } = {}) {
        const rows = tenantId === null
            ? this.db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?').all(limit)
            : this.db.prepare('SELECT * FROM audit_logs WHERE tenant_id = ? ORDER BY id DESC LIMIT ?')
                .all(Number(tenantId), limit);
        return rows.map((r) => ({
            id: r.id, tenantId: r.tenant_id, userId: r.user_id, action: r.action,
            target: r.target, detail: r.detail, ip: r.ip ?? null, requestId: r.request_id ?? null, createdAt: r.created_at,
        }));
    }
}

/**
 * The business on paper, for invoices and records: each field a trimmed string ('' = not given). GSTIN and PAN are
 * upper-cased and checked for their Indian shape; anything else is free text.
 */
export const PROFILE_FIELDS = Object.freeze({
    legalName: { label: 'Legal name', max: 160 },
    gstin: { label: 'GSTIN', max: 15, pattern: /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, upper: true },
    pan: { label: 'PAN', max: 10, pattern: /^[A-Z]{5}\d{4}[A-Z]$/, upper: true },
    industry: { label: 'Industry', max: 80 },
    website: { label: 'Website', max: 200 },
    email: { label: 'Billing email', max: 254, pattern: /^[^@\s]+@[^@\s]+\.[^@\s]+$/ },
    address: { label: 'Address', max: 300 },
    city: { label: 'City', max: 80 },
    state: { label: 'State', max: 80 },
    pincode: { label: 'PIN code', max: 10, pattern: /^[A-Za-z0-9 -]{3,10}$/ },
    country: { label: 'Country', max: 80 },
});

function cleanProfile(input = {}) {
    const out = {};
    for (const [key, spec] of Object.entries(PROFILE_FIELDS)) {
        let value = String(input?.[key] ?? '').trim().slice(0, spec.max);
        if (spec.upper) value = value.toUpperCase();
        if (value && spec.pattern && !spec.pattern.test(value)) throw new TenancyError(`Enter a valid ${spec.label}.`);
        if (value) out[key] = value;
    }
    return out;
}

/** A contact WhatsApp number as typed ('' for none); the same check as the public request form (leads.js). */
function cleanContactPhone(value) {
    const phone = String(value ?? '').trim().slice(0, 32);
    if (phone && !/^\+?[\d\s()-]{6,32}$/.test(phone)) throw new TenancyError('Enter a valid WhatsApp number.');
    return phone;
}

function cleanTenantInput(name, slug) {
    const cleanName = String(name ?? '').trim();
    const cleanSlug = String(slug ?? cleanName).trim().toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    if (!cleanName) throw new TenancyError('name is required');
    if (!cleanSlug) throw new TenancyError('slug is required');
    return { cleanName, cleanSlug };
}

function cleanUserEmail(email) {
    const cleanEmail = String(email ?? '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleanEmail)) throw new TenancyError('a valid email is required');
    // `#` never appears in a real address, and `#deleted-` marks a removed member: one named so would vanish from
    // every list, unremovable, while still able to sign in (SEC5).
    if (cleanEmail.includes('#')) throw new TenancyError('a valid email is required');
    return cleanEmail;
}

/**
 * Services not open yet ("Coming soon" in the app): no tenant or plan has one, whatever was saved, so they count for
 * nothing and their routes answer "disabled". WHATSAPP_SOON_SERVICES (comma list) overrides; '' opens them all.
 * Keep in step with web/src/app/admin/service-meta.ts SOON_SERVICES, which marks them in the menus.
 */
// Opened 2026-11-18: payment_reminders, faq, tickets, appointments, orders, leads (super admin switches them per tenant).
const DEFAULT_SOON_SERVICES = Object.freeze([
    'school_whatsapp_bot', 'workflows', 'subscriptions', 'events', 'api', 'analytics', 'integrations', 'ai',
]);

export function soonServices() {
    const env = process.env.WHATSAPP_SOON_SERVICES;
    return env === undefined ? DEFAULT_SOON_SERVICES : env.split(',').map((s) => s.trim()).filter(Boolean);
}

/** The services a tenant or plan can have today: the "of N" in "8 of 8 enabled". */
export function openServices() {
    const soon = soonServices();
    return TENANT_SERVICES.filter((service) => !soon.includes(service));
}

/**
 * Bulk messages and Campaigns are one service, `campaigns`, since 2026-11-19: a list saved with the old
 * `bulk_messages` (a tenant's or a plan's) keeps its sending as `campaigns`.
 */
export function normalizeTenantServices(services) {
    const open = openServices();
    if (!Array.isArray(services)) return open;
    const has = (service) => services.includes(service) || (service === 'campaigns' && services.includes('bulk_messages'));
    return open.filter(has);
}

/**
 * Plan limits the platform admin sets per tenant. A number of 0 means "no limit";
 * the booleans default to allowed, so an existing tenant loses nothing.
 */
export const LIMIT_SPEC = Object.freeze({
    maxChannels: [0, 1000],
    maxUsers: [0, 10000],
    maxTemplates: [0, 100000],
    maxContactsPerCampaign: [0, 1000000],
    maxMediaMb: [0, 500],
    allowWhatsappWeb: 'bool',
    blockedWords: 'text',
    allowCustomSafety: 'bool',
    // The business's own monthly message quota. Absent = the plan's; null = no limit; a number = that many (0 = none).
    // Not in DEFAULT_LIMITS, so "absent" survives; the value 'plan' removes it again.
    messagesPerMonth: [0, 100000000],
    // True: safety.dailyLimit replaces the plan's per-number day (channels.dailyCap) instead of only lowering it;
    // with it 0 there is no day cap at all. Sending levels still apply. Absent = the plan's day, as before.
    ownDailyLimit: 'bool',
    // Its own sending speed, messages a day per number: only how fast messages go (campaign/safety.js speedRow), never
    // how many. Absent, null or 0 = automatic: spaced by the number's level, or to fit an own day.
    sendSpeed: [0, 250000],
});
/** A numeric tenant limit as a cap: null when there is none, else the number (0 is a cap of zero). */
export function capOf(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
}

/** The stricter of a tenant limit (null = none, 0 = zero) and a policy cap (0 or less = none). Null when neither caps. */
export function tighterCap(limit, policyCap) {
    const caps = [capOf(limit), Number(policyCap) > 0 ? Number(policyCap) : null].filter((n) => n !== null);
    return caps.length ? Math.min(...caps) : null;
}

/**
 * Numeric limits: null (blank in the editors) is no limit; 0 is zero, a real cap of none. Stored zeros that once
 * meant "no limit" were turned into null when this changed (db.js 'tenant-limits-null-unlimited').
 */
export const DEFAULT_LIMITS = Object.freeze({
    maxChannels: null, maxUsers: null, maxTemplates: null, maxContactsPerCampaign: null, maxMediaMb: null,
    allowWhatsappWeb: true, blockedWords: '',
    // Off: only the platform admin sets anti-ban limits.
    allowCustomSafety: false,
});

export function normalizeLimits(input = {}, strict = false) {
    const out = { ...DEFAULT_LIMITS };
    for (const [key, spec] of Object.entries(LIMIT_SPEC)) {
        const value = input?.[key];
        if (value === undefined) continue;
        if (value === 'plan') {
            delete out[key];
            continue;
        }
        // A cleared box (null or '') is no limit; booleans and text keep their defaults for it.
        if (value === null || value === '') {
            if (Array.isArray(spec)) out[key] = null;
            continue;
        }
        if (spec === 'bool') out[key] = Boolean(value);
        else if (spec === 'text') out[key] = String(value).slice(0, 2000);
        else {
            const n = Number(value);
            if (!Number.isFinite(n) || n < spec[0] || n > spec[1]) {
                if (strict) throw new TenancyError(`${key} must be between ${spec[0]} and ${spec[1]}`);
                continue;
            }
            out[key] = Math.floor(n);
        }
    }
    return out;
}

/** The first banned word or phrase found in `text`, or null. Whole words, any case. */
export function blockedWordIn(limits, text) {
    const flat = (t) => ` ${String(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
    const hay = flat(text);
    return String(limits?.blockedWords ?? '').split(/[,\n]/).map((w) => w.trim()).filter(Boolean)
        .find((w) => hay.includes(flat(w))) ?? null;
}

export function normalizeTenantControls(controls = {}) {
    return Object.fromEntries(Object.entries(DEFAULT_TENANT_CONTROLS)
        .map(([key, fallback]) => [key, controls[key] === undefined ? fallback : Boolean(controls[key])]));
}

/** Cross-field rules over a full policy view. */
function checkSafety(view) {
    if (view.maxDelaySeconds > 0 && view.maxDelaySeconds < view.minDelaySeconds) {
        throw new TenancyError('maximum delay must be at least the minimum delay');
    }
    if (view.restMaxMinutes < view.restMinMinutes) {
        throw new TenancyError('longest rest must be at least the shortest rest');
    }
}

/** `patch` over `before`; a key patched to null is dropped, so it falls back to the default. */
function mergeSafety(before, patch) {
    const next = { ...before, ...normalizeSafety(patch) };
    for (const key of Object.keys(next)) if (next[key] === null) delete next[key];
    return next;
}

/** Keep only known keys, each checked against POLICY_SPEC; null (reset) passes through. */
function normalizeSafety(input) {
    const out = {};
    for (const [key, spec] of Object.entries(POLICY_SPEC)) {
        const value = input?.[key];
        if (value === undefined) continue;
        if (value === null) out[key] = null;
        else if (spec === 'bool') out[key] = Boolean(value);
        else if (Array.isArray(spec) && typeof spec[0] === 'string') {
            if (!spec.includes(value)) throw new TenancyError(`${key} must be one of ${spec.join(', ')}`);
            out[key] = value;
        } else {
            const n = Number(value);
            if (!Number.isFinite(n) || n < spec[0] || n > spec[1]) {
                throw new TenancyError(`${key} must be between ${spec[0]} and ${spec[1]}`);
            }
            out[key] = n;
        }
    }
    return out;
}

function parseJson(value, fallback) {
    try {
        return value ? JSON.parse(value) : fallback;
    } catch {
        return fallback;
    }
}

/** A business that left sending safety runs with it off, over every other layer. */
const exitOf = (tenant) => (tenant?.safetyExit ? { safetyEnabled: false } : {});

function toTenant(row) {
    return {
        id: row.id,
        name: row.name,
        slug: row.slug,
        status: row.status,
        services: normalizeTenantServices(parseJson(row.services, null)),
        controls: normalizeTenantControls(parseJson(row.controls, {})),
        safety: parseJson(row.safety, {}),
        limits: normalizeLimits(parseJson(row.limits, {})),
        customSafety: parseJson(row.custom_safety, {}),
        safetyExit: parseJson(row.safety_exit, null),
        contactPhone: row.contact_phone ?? '',
        wuzieUpdates: row.wuzie_updates === undefined ? true : Boolean(row.wuzie_updates),
        profile: parseJson(row.profile, {}) ?? {},
        createdAt: row.created_at,
    };
}

function toConsent(row) {
    return {
        id: row.id, tenantId: row.tenant_id, userId: row.user_id, email: row.user_email, fullName: row.full_name,
        acceptedAt: row.accepted_at, ip: row.ip, userAgent: row.user_agent,
        version: row.text_version, textHash: row.text_hash, kind: row.kind ?? 'custom_safety', channelId: row.channel_id ?? null,
    };
}

/** Never includes the password hash. */
function toUser(row) {
    return {
        id: row.id, tenantId: row.tenant_id, email: row.email, name: row.name,
        role: row.role, disabled: Boolean(row.disabled), createdAt: row.created_at, adminRoleId: row.admin_role_id ?? null,
    };
}
