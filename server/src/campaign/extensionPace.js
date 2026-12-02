/**
 * How fast Wuzie Sender (the Chrome extension) sends from WhatsApp Web, set by the super admin on the Campaigns
 * service page. Handed to the extension with each campaign (POST /campaigns/:id/extension/start); a running send
 * keeps the speed it started with.
 *
 * gapMin..gapMax: seconds between two messages, random in between.
 * breakEvery: a break about every this many messages (the extension varies it by a quarter either way).
 * breakMinutes: about how long each break lasts (varied by a third); WhatsApp Web reloads at its start.
 */
import { utcNow } from '../protocol.js';

const SCOPE = 'extension_pace';
export const DEFAULT_PACE = Object.freeze({ gapMin: 4, gapMax: 10, breakEvery: 20, breakMinutes: 3 });
const LIMITS = { gapMin: [1, 600], gapMax: [1, 900], breakEvery: [5, 500], breakMinutes: [1, 30] };

export function readExtensionPace(db) {
    const rows = db.prepare('SELECT key, value FROM platform_policy WHERE scope = ?').all(SCOPE);
    const pace = { ...DEFAULT_PACE };
    for (const { key, value } of rows) if (Object.hasOwn(pace, key) && Number.isFinite(Number(value))) pace[key] = Number(value);
    return pace;
}

/** Throws a list of what is wrong; saves and returns the whole pace otherwise. Fields left out are kept. */
export function saveExtensionPace(db, patch) {
    const next = { ...readExtensionPace(db) };
    const errors = [];
    for (const [key, [lo, hi]] of Object.entries(LIMITS)) {
        if (patch?.[key] === undefined) continue;
        const n = patch[key];
        if (!Number.isInteger(n) || n < lo || n > hi) errors.push(`${key} must be a whole number from ${lo} to ${hi}`);
        else next[key] = n;
    }
    if (!errors.length && next.gapMax < next.gapMin) errors.push('The longest gap cannot be shorter than the shortest.');
    if (errors.length) throw Object.assign(new Error(errors.join('\n')), { errors });
    const put = db.prepare(`INSERT INTO platform_policy (scope, key, value, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (scope, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
    for (const key of Object.keys(LIMITS)) put.run(SCOPE, key, String(next[key]), utcNow());
    return next;
}
