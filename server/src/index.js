/**
 * Server entry point.
 *
 *   npm start                 # API on http://127.0.0.1:3000
 *   PORT=4000 npm start
 *
 * In production the built Angular app is served from ../web/dist, so the whole
 * thing is one origin and one process.
 */

// First: .env must be in process.env before config.js and the rest read their settings at import (env.js).
import './env.js';

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';

import { UPLOAD_DIR, closeApp, createApp } from './app.js';
import { APP_DIR, ensureAppDir, loadConfig } from './config.js';
import { Database } from './db.js';
import { createOpsAlerts } from './observability/alerts.js';
import { logger } from './observability/logger.js';
import { trackRestarts } from './observability/metrics.js';
import { migrateChannelSettings } from './security/crypto.js';
import { createMailer } from './mail/mailer.js';
import { startupKeyGate } from './security/keyGate.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));


import { Tenancy, hashPassword, verifyPassword } from './tenancy.js';
import { trackIndexHashes } from './security/headers.js';
import { publicPageFile } from './publicPages.js';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';

ensureAppDir();
moveOldUploads();
// Crash restarts (pm2, ecosystem.config.cjs) show as the process_restarts metric.
const restarts = trackRestarts(APP_DIR);
const config = loadConfig();
const db = new Database();
// The encryption key gate (security/keyGate.js), before anything writes encrypted data or links a number: a
// wrong or missing key stops here with an alert, and nothing is cleared. A changed key is re-encrypted here.
try {
    const gateAlerts = createOpsAlerts({ audit: (entry) => new Tenancy(db).audit(entry) });
    await startupKeyGate({ dataDir: APP_DIR, sqlite: db.db, alert: gateAlerts.raise });
} catch (err) {
    logger.error('startup refused by the encryption key gate', { error: err.message });
    console.error(`[whatsapp-sender] startup refused: ${err.message}`);
    db.close();
    process.exit(1);
}
// Seal any credentials written before encryption existed. A no-op without a
// key, and idempotent, so it is safe on every boot.
migrateChannelSettings(db.db);
// The real server runs the workflow sweeper; tests opt in explicitly.
// PUBLIC_BASE_URL (e.g. https://send.example.com): where recipients' phones reach /l/<code> for tracked links.
const mailer = createMailer();
if (!mailer.configured) console.log('[whatsapp-sender] email off: set SMTP_HOST, SMTP_USER and SMTP_PASSWORD to send mail');
const app = createApp({ db, config, scheduler: true, publicBaseUrl: process.env.PUBLIC_BASE_URL || null, mailer });

// Serve the built frontend when it exists, so `npm start` is the whole app.
const webDist = path.join(HERE, '..', '..', 'web', 'dist', 'web', 'browser');
if (fs.existsSync(webDist)) {
    // The CSP must allow the build's inline bootstrap script by hash (see security/headers.js).
    trackIndexHashes(app, path.join(webDist, 'index.html'));
    // The landing page, the blog and each post have their own prerendered HTML (web/scripts/seo.mjs): a crawler that
    // runs no JavaScript reads the page's title, canonical, schema and text there. The browser starts the app as usual.
    app.use((req, res, next) => {
        const file = req.method === 'GET' ? publicPageFile(webDist, req.path) : null;
        return file ? res.set('Cache-Control', 'no-cache').sendFile(file) : next();
    });
    // Built chunks carry a content hash in their name, so a browser may keep them for a year; index.html and
    // anything unhashed (icons, favicon) are checked each time so a deploy shows up at once.
    app.use(express.static(webDist, {
        setHeaders: (res, file) => {
            res.setHeader('Cache-Control', /-[A-Za-z0-9_]{8,}\.(js|css)$/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache');
        },
    }));
    // The standard name is llms.txt; llm.txt is a common guess.
    app.get('/llm.txt', (req, res) => res.redirect(301, '/llms.txt'));
    // A missing file (robots.txt before a deploy, an old asset) is a 404, not the app's page: a crawler reading
    // HTML as robots.txt or a sitemap is worse than one told it is not there. App routes have no extension.
    app.get(/^(?!\/api\/).*/, (req, res) => {
        if (path.extname(req.path)) return res.status(404).type('text/plain').send('Not found');
        // What is left is the app (sign-in, the dashboard) or a blog address with no post: none of it belongs in
        // search results. Only said when the build has its public pages, or a build without them would hide the blog.
        if (fs.existsSync(path.join(webDist, 'seo'))) res.set('X-Robots-Tag', 'noindex');
        return res.sendFile(path.join(webDist, 'index.html'));
    });
}

// First run: there is nobody to sign in as, so create the platform admin.
// Set SUPER_ADMIN_EMAIL / SUPER_ADMIN_PASSWORD, or take the generated password
// printed once below.
const tenancy = app.locals.tenancy;
if (tenancy.userCount() === 0) {
    const email = process.env.SUPER_ADMIN_EMAIL || 'admin@whatsapp.local';
    const password = process.env.SUPER_ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
    await tenancy.createUser({ email, name: 'Platform admin', password, role: 'super_admin' });
    console.log(`[whatsapp-sender] created super admin ${email}`
        + (process.env.SUPER_ADMIN_PASSWORD ? '' : ` with password ${password}  (shown once)`));
} else if (process.env.SUPER_ADMIN_PASSWORD) {
    try {
        const email = (process.env.SUPER_ADMIN_EMAIL || 'admin@whatsapp.local').trim().toLowerCase();
        const adminUser = tenancy.db.prepare('SELECT * FROM users WHERE email = ?').get(email);
        // Only when it actually changed: a new password signs the admin out everywhere.
        if (adminUser && !(await verifyPassword(process.env.SUPER_ADMIN_PASSWORD, adminUser.password_hash))) {
            const hash = await hashPassword(process.env.SUPER_ADMIN_PASSWORD);
            tenancy.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, adminUser.id);
            tenancy.revokeSessions(adminUser.id);
            console.log(`[whatsapp-sender] synced super admin password for ${email} from environment`);
        }
    } catch (err) {
        console.error('[whatsapp-sender] warning: failed to sync admin password from env:', err.message);
    }
}

const server = app.listen(PORT, HOST, () => {
    console.log(`[whatsapp-sender] API on http://${HOST}:${PORT}`);
    console.log(`[whatsapp-sender] data in ${APP_DIR}`);
    if (!fs.existsSync(webDist)) {
        console.log('[whatsapp-sender] frontend not built - run "npm run build" in ../web,'
            + ' or "npm start" there for the dev server');
    }
});

let shuttingDown = false;
/**
 * Uploads used to live in server/uploads, beside the code: lost on a re-clone and never backed up. Moves what is
 * there into the data folder, once (names are unique ids; one already moved is left where it is). Only here, at
 * startup: tests import app.js with a temporary data folder and must not take the real files.
 */
function moveOldUploads() {
    const old = path.join(HERE, '..', 'uploads');
    if (!fs.existsSync(old) || path.resolve(old) === path.resolve(UPLOAD_DIR)) return;
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    let moved = 0;
    for (const name of fs.readdirSync(old)) {
        const from = path.join(old, name);
        const to = path.join(UPLOAD_DIR, name);
        if (fs.existsSync(to) || !fs.statSync(from).isFile()) continue;
        try {
            fs.renameSync(from, to);
        } catch (err) {
            if (err.code !== 'EXDEV') throw err;
            fs.copyFileSync(from, to); // another disk: copy, then remove
            fs.rmSync(from);
        }
        moved += 1;
    }
    if (moved) logger.info('uploads moved into the data folder', { moved, to: UPLOAD_DIR });
    try {
        fs.rmdirSync(old); // only when empty
    } catch { /* files left (already there under the new folder): kept for a look by hand */ }
}

async function shutdown(signal, code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[whatsapp-sender] ${signal}, shutting down`);
    // A crash gets 3s to flush session files and close the db, then exits whatever is still pending.
    setTimeout(() => process.exit(code), code ? 3000 : 5000).unref();
    // No new requests first: one arriving after db.close() was a "database is not open" error (OPS10). Live streams
    // (SSE) never end on their own, so they are cut instead of waited for.
    server.close();
    server.closeAllConnections?.();
    try {
        await closeApp(app);
    } catch (err) {
        console.error('[whatsapp-sender] shutdown error:', err.message);
    }
    if (!code) restarts.stopped();
    try {
        db.close();
    } catch { /* already closed */ }
    process.exit(code);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// The process state is unknown after an uncaught exception: log it, close the sessions and db
// (bounded, so Baileys does not die mid-write of creds.json), exit 1, and pm2 starts a clean one.
process.on('uncaughtException', (err) => {
    logger.error('uncaught exception, exiting for a restart', { error: err?.message ?? String(err), stack: err?.stack });
    shutdown('uncaughtException', 1);
});

process.on('unhandledRejection', (reason) => {
    console.error('[whatsapp-sender] Unhandled rejection:', reason);
});
