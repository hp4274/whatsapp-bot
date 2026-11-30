/**
 * Tables that only ever grew (OPS6): stored API replies, spent OTP codes, auto-reply hits, webhook deliveries and
 * audit rows past their use, deleted once a day. Each keeps what any feature still reads: the API's 24 h replay
 * window, OTP stats by month, the hourly reply cap and the 90-day reports, a year of audit trail.
 * And a disk check: the database, its backups and the logins share one disk, and a full one corrupts logins.
 */

import fs from 'node:fs';

const DAY = 86_400_000;
const at = (ms) => new Date(Date.now() - ms).toISOString();

/** [table, time column, days kept]: the table may be absent on a database a module never opened. */
export const KEEP = Object.freeze([
    ['api_idempotency', 'created_at', 7],
    ['otp_codes', 'created_at', 120],
    ['autoreply_hits', 'at', 120],
    ['webhook_deliveries', 'created_at', 30],
    ['audit_logs', 'created_at', 365],
]);

/** Returns { table: rows deleted }. Never throws: one bad table must not stop the others. */
export function pruneOldRows(db, keep = KEEP) {
    const removed = {};
    for (const [table, column, days] of keep) {
        try {
            removed[table] = db.prepare(`DELETE FROM ${table} WHERE ${column} < ?`).run(at(days * DAY)).changes;
        } catch {
            // no such table or column on this database
        }
    }
    return removed;
}

/** Free space on the disk holding `dir`, as a share (0-1) and bytes, or null when it cannot be read. */
export function diskFree(dir) {
    try {
        const s = fs.statfsSync(dir);
        return { share: s.bavail / s.blocks, bytes: s.bavail * s.bsize };
    } catch {
        return null;
    }
}
