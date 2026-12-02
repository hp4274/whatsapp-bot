// Builds web/public/downloads/wuzie-sender.zip, the extension the install card downloads: production addresses in
// config.js, and no localhost in the manifest (a local page must never be trusted as the dashboard).
// Usage: node extension/build.mjs [https://wuzie.in]
// Zips with `tar -a` on Windows and macOS (bsdtar), `zip` on Linux (CI), whose GNU tar cannot write a zip.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const base = (process.argv[2] ?? 'https://wuzie.in').replace(/\/+$/, '');
const out = path.join(here, '..', 'web', 'public', 'downloads', 'wuzie-sender.zip');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wuzie-sender-'));
const dir = path.join(work, 'wuzie-sender');
fs.mkdirSync(dir);

for (const name of fs.readdirSync(here)) {
    if (name.endsWith('.test.mjs') || name === 'build.mjs' || fs.statSync(path.join(here, name)).isDirectory()) continue;
    fs.copyFileSync(path.join(here, name), path.join(dir, name));
}

const config = path.join(dir, 'config.js');
fs.writeFileSync(config, fs.readFileSync(config, 'utf8')
    .replace(/const API_BASE = '[^']*'/, `const API_BASE = '${base}'`)
    .replace(/const APP_BASE = '[^']*'/, `const APP_BASE = '${base}'`));

const local = (url) => /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/)/.test(url);
const manifestPath = path.join(dir, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
manifest.host_permissions = manifest.host_permissions.filter((url) => !local(url));
if (!manifest.host_permissions.includes(`${base}/*`)) {
    manifest.host_permissions.push(`${base}/*`);
}
for (const script of manifest.content_scripts) {
    const isDashboard = script.js.includes('dashboard.js');
    script.matches = script.matches.filter((url) => !local(url));
    if (isDashboard && !script.matches.includes(`${base}/*`)) {
        script.matches.push(`${base}/*`);
    }
}
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
if (JSON.stringify(manifest).includes('localhost') || /_BASE = 'https?:\/\/localhost/.test(fs.readFileSync(config, 'utf8'))) {
    throw new Error('localhost is still in the release build');
}

fs.rmSync(out, { force: true });
// Windows' own bsdtar, not a GNU tar from Git Bash on the PATH (it reads "d:" as a remote host and cannot zip).
const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\Windows', 'System32', 'tar.exe') : 'tar';
if (process.platform === 'linux') execFileSync('zip', ['-qr', out, 'wuzie-sender'], { cwd: work, stdio: 'inherit' });
else execFileSync(tar, ['-a', '-cf', out, 'wuzie-sender'], { cwd: work, stdio: 'inherit' });
fs.rmSync(work, { recursive: true, force: true });
console.log(`Built ${out} (v${manifest.version}, ${base})`);
