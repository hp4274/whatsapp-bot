/**
 * Trims the built Tabler icon stylesheet (dist/web/browser/assets/icons/tabler-icons/tabler-icons.min.css) to the
 * icons the app can show. The full sheet is 202 KB of render-blocking CSS for ~5,000 icons; the app uses a few hundred.
 *
 * An icon is kept when its name appears anywhere in src/ as a word: `ti-upload`, or a bare `'upload'` that a template
 * turns into `ti-{{ name }}`. That keeps some unused ones (any word that happens to be an icon name), never drops a
 * used one, as long as names are written out in the source, not pieced together at runtime.
 *
 * Runs after `ng build` (postbuild in package.json). The source file in public/ stays whole.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sheet = path.join(root, 'dist/web/browser/assets/icons/tabler-icons/tabler-icons.min.css');

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return /\.(ts|html|scss)$/.test(e.name) ? [p] : [];
  });
}

const words = new Set();
const literal = new Set();
for (const file of sourceFiles(path.join(root, 'src'))) {
  const text = fs.readFileSync(file, 'utf8');
  for (const w of text.match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []) words.add(w);
  for (const [, name] of text.matchAll(/\bti-([a-z0-9]+(?:-[a-z0-9]+)*)/g)) literal.add(name);
}
for (const name of literal) words.add(name);

const css = fs.readFileSync(sheet, 'utf8');
const first = css.indexOf('.ti-');
const head = css.slice(0, first); // licence, @font-face and the base .ti rule
const rules = css.slice(first).replace(/\/\*# sourceMappingURL=.*?\*\//, '').match(/\.ti-[a-z0-9-]+:before\{[^}]*\}/g) ?? [];
const kept = rules.filter((r) => words.has(r.slice(4, r.indexOf(':before'))));
const out = head + kept.join('');

// Self-check: every icon named in full in the source must still be there.
const all = new Set(rules.map((r) => r.slice(4, r.indexOf(':before'))));
const missing = [...literal].filter((n) => all.has(n) && !out.includes(`.ti-${n}:before{`));
if (missing.length) throw new Error(`icons.mjs dropped icons the app uses: ${missing.join(', ')}`);

fs.writeFileSync(sheet, out);
console.log(`Icons: kept ${kept.length} of ${rules.length} (${Math.round(css.length / 1024)} KB -> ${Math.round(out.length / 1024)} KB)`);
