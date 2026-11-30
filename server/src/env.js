/**
 * Loads the first .env found (the working folder, the repo root, server/) into process.env. Imported first by
 * index.js: an import is evaluated before the code of the module that imports it, so loading .env in index.js's own
 * body came after config.js, the logger and the transport had read their settings, and WHATSAPP_SENDER_HOME,
 * LOG_LEVEL or a catalog id set there were ignored by the server while the scripts honoured them (OPS9).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

for (const envPath of [path.join(process.cwd(), '.env'), path.join(HERE, '..', '..', '.env'), path.join(HERE, '..', '.env')]) {
    if (!fs.existsSync(envPath)) continue;
    try {
        process.loadEnvFile(envPath);
        break;
    } catch {
        // unreadable: try the next one
    }
}
