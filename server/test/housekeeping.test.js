/** OPS6: the tables that only grew are pruned past what any feature reads; the disk check reads this machine's disk. */

import assert from 'node:assert/strict';
import os from 'node:os';
import { it } from 'node:test';

import { DatabaseSync } from 'node:sqlite';
import { diskFree, pruneOldRows } from '../src/housekeeping.js';

it('deletes rows past their keep, leaves recent ones, and skips a table that is not there', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE api_idempotency (created_at TEXT); CREATE TABLE audit_logs (created_at TEXT)');
    const old = new Date(Date.now() - 400 * 86_400_000).toISOString();
    const recent = new Date(Date.now() - 2 * 86_400_000).toISOString();
    for (const t of ['api_idempotency', 'audit_logs']) for (const at of [old, recent]) db.prepare(`INSERT INTO ${t} VALUES (?)`).run(at);
    const removed = pruneOldRows(db);
    assert.deepEqual([removed.api_idempotency, removed.audit_logs], [1, 1]);
    assert.equal(removed.otp_codes, undefined, 'no such table here: skipped');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_logs').get().n, 1);
});

it('reads the free space of a disk', () => {
    const free = diskFree(os.tmpdir());
    assert.ok(free && free.share > 0 && free.share <= 1 && free.bytes > 0);
});
