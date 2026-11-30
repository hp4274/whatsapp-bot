/**
 * Monthly restore test (docs/OPS.md): decrypt one backup into a scratch folder,
 * open the database read-only, print each table's row count, then remove the
 * scratch copy. Every run appends one line to backups/restore-tests.log.
 *
 *   npm run restore -- <backup dir>        e.g. ~/.whatsapp_sender_web/backups/2026-10-26
 *   npm run restore -- <backup dir> --keep  leave the decrypted copy (delete it yourself)
 *   npm run restore -- <backup dir> --apply put it back into service (server stopped: pm2 stop whatsapp-bot). The
 *     live database (with its -wal/-shm, which SQLite would otherwise replay over the restored file) and login
 *     folder are moved aside as *.before-restore-<time>, never deleted.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
for (const envPath of [path.join(process.cwd(), '.env'), path.join(ROOT, '.env'), path.join(ROOT, 'server', '.env')]) {
    if (!fs.existsSync(envPath)) continue;
    try {
        process.loadEnvFile(envPath);
        break;
    } catch {
        // ignore
    }
}

// After the .env: config.js reads WHATSAPP_SENDER_HOME when it loads.
const { APP_DIR, DB_PATH } = await import('../src/config.js');
const { restoreBackup } = await import('../src/backup.js');
const { logger } = await import('../src/observability/logger.js');

const args = process.argv.slice(2);
const keep = args.includes('--keep');
const apply = args.includes('--apply');
const dir = args.find((arg) => !arg.startsWith('--'));
if (!dir) {
    console.error('usage: npm run restore -- <backup dir> [--keep | --apply]');
    process.exit(2);
}
if (apply) {
    // A running server holds the database open and would write over (or alongside) the restored copy.
    const port = Number(process.env.PORT) || 3000;
    const up = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
    if (up) {
        console.error(`The server is running on port ${port}. Stop it first (pm2 stop whatsapp-bot), then run this again.`);
        process.exit(1);
    }
}

/** The live database and logins moved aside, then the decrypted backup copied into their place. */
function putInPlace(scratch) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const suffix of ['', '-wal', '-shm']) {
        if (fs.existsSync(DB_PATH + suffix)) fs.renameSync(DB_PATH + suffix, `${DB_PATH}${suffix}.before-restore-${stamp}`);
    }
    fs.copyFileSync(path.join(scratch, 'messages.db'), DB_PATH);
    const logins = path.join(scratch, 'logins');
    if (!fs.existsSync(logins)) return 0;
    let n = 0;
    const moved = new Set();
    for (const rel of fs.readdirSync(logins, { recursive: true }).map(String)) {
        const src = path.join(logins, rel);
        if (!fs.statSync(src).isFile()) continue;
        // Each login folder (wwebjs_auth/baileys/<number>) is set aside whole the first time one of its files lands.
        const folder = path.join(APP_DIR, path.dirname(rel));
        if (!moved.has(folder) && fs.existsSync(folder)) fs.renameSync(folder, `${folder}.before-restore-${stamp}`);
        moved.add(folder);
        fs.mkdirSync(folder, { recursive: true });
        fs.copyFileSync(src, path.join(APP_DIR, rel));
        n += 1;
    }
    return n;
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'wsender-restore-'));
const entry = { at: new Date().toISOString(), dir: path.resolve(dir), ok: false };
try {
    const { tables, loginFiles } = await restoreBackup(path.resolve(dir), scratch);
    Object.assign(entry, { ok: true, tables: Object.keys(tables).length, loginFiles });
    for (const [name, rows] of Object.entries(tables)) console.log(`${name.padEnd(32)} ${rows}`);
    console.log(`\n${Object.keys(tables).length} tables, ${loginFiles} login files. Restore OK.`);
    if (apply) {
        const placed = putInPlace(scratch);
        entry.applied = true;
        console.log(`Put back into service: ${DB_PATH} and ${placed} login files. Start the server (pm2 start whatsapp-bot).`);
    }
    if (keep) console.log(`Decrypted copy left in ${scratch}: it holds phone numbers, delete it when done.`);
} catch (err) {
    entry.error = err.message;
    console.error(`Restore FAILED: ${err.message}`);
    process.exitCode = 1;
} finally {
    if (!keep) fs.rmSync(scratch, { recursive: true, force: true });
    logger.info('restore test', entry);
    try {
        const log = path.join(APP_DIR, 'backups', 'restore-tests.log');
        fs.mkdirSync(path.dirname(log), { recursive: true });
        fs.appendFileSync(log, `${JSON.stringify(entry)}\n`);
    } catch {
        // the log line above already recorded it
    }
}
