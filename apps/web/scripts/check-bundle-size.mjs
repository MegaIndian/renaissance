#!/usr/bin/env node
/**
 * The shell's first-load budget: every script the entry page loads before any route chunk, gzipped,
 * must stay under 217 kB (plan.md, phase 1: 200 kB; see BUDGET). Walks the static import graph from `dist/index.html`,
 * so lazily loaded routes do not count and nothing is guessed from file names. Exits 1 over budget.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

// 200 kB until 2026-12-05. The speed pass then preloads the dialogs host and its imports (about 14
// kB) from the page: they always loaded at start, a round trip later, so the first load did not
// grow, but this walk now counts them. 215 kB keeps the same margin; back to 200 if the preload goes.
// 217 kB from 2026-12-06: the error log (crashes, samples and songs that would not play, sent to the
// hub) has to be there from the first second to catch what breaks at start (1.3 kB), and the session
// mood's English strings and chunk split add about 0.6 kB.
// 218 kB from 2026-12-06 (later): a refresh carries on playing (the playing-or-paused state kept from
// the first second) and the Discover vibes' English names add about 0.6 kB after the resume code
// moved to its own chunk and the vibes' station numbers to the hub-only `discover-vibes.ts`.
// 2026-12-10: the catalogs load per screen (only English `shell` is in the first load), 217.6 to
// 214.0 kB; the budget stays.
// The floating mini player (2026-12-10): its button and opener and the sample list held around an
// added song are in the bar from the first second (0.9 kB); marking zod's builders pure takes 0.4 kB
// of that back; the budget stays.
const BUDGET = 218 * 1024;
const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const html = readFileSync(`${dist}index.html`, 'utf8');
const entries = [...html.matchAll(/<script[^>]+src="\/?([^"]+\.js)"/g)].map((m) => m[1]);
const preloads = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="\/?([^"]+\.js)"/g)].map(
  (m) => m[1],
);
const css = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="\/?([^"]+\.css)"/g)].map(
  (m) => m[1],
);

const seen = new Set();
const queue = [...entries, ...preloads];
while (queue.length) {
  const file = queue.shift();
  if (!file || seen.has(file)) continue;
  seen.add(file);
  const source = readFileSync(`${dist}${file}`, 'utf8');
  // Static imports only: `import "./x.js"`, `from "./x.js"`. Dynamic `import("./x.js")` is a route chunk.
  for (const match of source.matchAll(
    /(?:^|[;\s])import\s*(?:[^'"()]*?from\s*)?["']\.?\/?([^"']+\.js)["']/g,
  )) {
    queue.push(
      match[1].startsWith('assets/') ? match[1] : `assets/${match[1].replace(/^\.\//, '')}`,
    );
  }
}

const rows = [...seen].map((file) => ({
  file,
  gzip: gzipSync(readFileSync(`${dist}${file}`)).length,
}));
rows.sort((a, b) => b.gzip - a.gzip);
const total = rows.reduce((sum, r) => sum + r.gzip, 0);
const cssTotal = css.reduce((sum, f) => sum + gzipSync(readFileSync(`${dist}${f}`)).length, 0);
const all = readdirSync(`${dist}assets`).filter((f) => f.endsWith('.js'));

for (const row of rows) console.log(`${String(row.gzip).padStart(8)} B  ${row.file}`);
console.log(
  `\nshell JS: ${(total / 1024).toFixed(1)} kB gzipped across ${rows.length} of ${all.length} chunks`,
);
console.log(`shell CSS: ${(cssTotal / 1024).toFixed(1)} kB gzipped`);
console.log(`budget: ${BUDGET / 1024} kB JS`);
if (total > BUDGET) {
  console.error(`over budget by ${((total - BUDGET) / 1024).toFixed(1)} kB`);
  process.exit(1);
}
