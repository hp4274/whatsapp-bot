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
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Tabler's ligature table (GSUB) makes fontTools.subset fail an assertion even with layout tables dropped, and the
// app never uses icon ligatures: delete it first, then cut the font to the given code points.
const SUBSET_PY = `
import sys
from fontTools.ttLib import TTFont
from fontTools import subset
src, out, codes = sys.argv[1], sys.argv[2], sys.argv[3]
font = TTFont(src)
del font['GSUB']
s = subset.Subsetter(subset.Options())
s.populate(unicodes=[int(c, 16) for c in codes.split(',')])
s.subset(font)
font.flavor = 'woff2'
font.save(out)
`;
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

const pointAtSubset = subsetFont(kept);
fs.writeFileSync(sheet, pointAtSubset ? pointAtSubset(out) : out);
console.log(`Icons: kept ${kept.length} of ${rules.length} (${Math.round(css.length / 1024)} KB -> ${Math.round(out.length / 1024)} KB)`);

/**
 * The font itself, cut to the kept glyphs with fonttools (`pip install fonttools brotli`, done in CI). Without it
 * the full font stays (a build on the VPS): returns null. With it, the woff2 is replaced in dist and @font-face
 * points at it alone, with a content hash so a browser never keeps the old full font for the new CSS.
 */
function subsetFont(keptRules) {
  const fonts = path.join(path.dirname(sheet), 'fonts');
  const woff2 = path.join(fonts, 'tabler-icons.woff2');
  const codes = keptRules.map((r) => r.match(/content:"\\([0-9a-f]+)"/i)[1]).join(',');
  const tmp = `${woff2}.subset`;
  const pythons = [process.env.PYTHON, 'python3', 'python'].filter(Boolean);
  const ok = pythons.some((py) => spawnSync(py, ['-c', SUBSET_PY, woff2, tmp, codes], { stdio: 'ignore' }).status === 0);
  if (!ok) {
    console.log('Icons: fonttools not found, keeping the full font (pip install fonttools brotli)');
    return null;
  }
  const before = fs.statSync(woff2).size;
  fs.renameSync(tmp, woff2);
  // Only the woff2 is referenced now: every browser the app supports reads it.
  for (const other of ['tabler-icons.woff', 'tabler-icons.ttf', 'tabler-icons.eot']) fs.rmSync(path.join(fonts, other), { force: true });
  const hash = createHash('sha256').update(fs.readFileSync(woff2)).digest('hex').slice(0, 10);
  console.log(`Icons: font ${Math.round(before / 1024)} KB -> ${Math.round(fs.statSync(woff2).size / 1024)} KB`);
  return (text) => text.replace(/src:url\("\.\/fonts\/tabler-icons\.eot[^}]*/,
    `src:url("./fonts/tabler-icons.woff2?v=${hash}") format("woff2")`);
}
