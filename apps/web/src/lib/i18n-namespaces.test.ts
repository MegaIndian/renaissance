import { greetingKey } from '@renaissance/core';
import { catalogs, namespaces } from '@renaissance/core/i18n';
import type { Namespace, Strings } from '@renaissance/core/i18n';
import { describe, expect, it } from 'vitest';

/**
 * Every string a file shows must be loaded by the time it shows: in `shell` (with the page), or in a
 * namespace that the screen holding the file loads with its chunk (`withStrings`) or before it
 * renders (`useStrings`). Walks the static imports from `main.tsx` and from each lazy chunk, reading
 * the sources as text, so a key moved to the wrong file, or a screen that forgets a namespace,
 * fails here instead of showing a raw key.
 */
const sources = import.meta.glob<string>(
  ['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!../test/**'],
  { query: '?raw', import: 'default', eager: true },
);
/** Paths from `src/`: the glob names this folder's files `./x.ts` and the rest `../dir/x.ts`. */
const files = new Map(
  Object.entries(sources).map(([path, text]) => [
    path.startsWith('./') ? `lib/${path.slice(2)}` : path.slice(3),
    text,
  ]),
);

function keysOf(strings: Strings, prefix = ''): string[] {
  return Object.entries(strings).flatMap(([k, v]) =>
    typeof v === 'string' ? [`${prefix}${k}`] : keysOf(v, `${prefix}${k}.`),
  );
}

/** Each key (plural forms folded into one) and the namespace file it lives in. */
const home = new Map<string, Namespace>();
for (const ns of namespaces) {
  for (const key of keysOf(catalogs.en[ns])) {
    home.set(key.replace(/_(zero|one|two|few|many|other)$/, ''), ns);
  }
}

/** Keys a core function hands to `t()`, found by calling it. */
const coreKeys: Record<string, string[]> = {
  greetingKey: [9, 13, 20].map((hour) => greetingKey(new Date(2026, 0, 1, hour))),
};

function resolve(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const parts = from.split('/').slice(0, -1);
  for (const part of spec.split('/')) {
    if (part === '..') parts.pop();
    else if (part !== '.') parts.push(part);
  }
  const base = parts.join('/');
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`].find((f) => files.has(f)) ?? null;
}

function list(text: string): Namespace[] {
  return [...text.matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1] as Namespace);
}

function parse(file: string) {
  const text = files.get(file) ?? '';
  const statics = [
    ...text.matchAll(/^(?:import|export)\s+(?!type\s)[^;]*?\sfrom\s+'([^']+)'/gm),
  ].flatMap((m) => resolve(file, m[1] ?? '') ?? []);
  const lazy = new Map<string, Namespace[]>();
  for (const m of text.matchAll(/withStrings\(\s*\(\) => import\('([^']+)'\),\s*\[([^\]]*)\]/g)) {
    const target = resolve(file, m[1] ?? '');
    if (target) lazy.set(target, list(m[2] ?? ''));
  }
  // A plain `import()`: null, so the walk can tell it from `withStrings` with an empty list.
  const plain = new Set<string>();
  for (const m of text.matchAll(/import\('([^']+)'\)/g)) {
    const target = resolve(file, m[1] ?? '');
    if (target && !lazy.has(target)) {
      lazy.set(target, []);
      plain.add(target);
    }
  }
  const own = [...text.matchAll(/useStrings\(\[([^\]]*)\]\)/g)].flatMap((m) => list(m[1] ?? ''));
  const keys = new Set<string>();
  for (const m of text.matchAll(/['"`]([a-zA-Z]+(?:\.[a-zA-Z]+)+)['"`]/g)) {
    if (m[1] && home.has(m[1])) keys.add(m[1]);
  }
  for (const m of text.matchAll(/`([a-zA-Z]+\.[a-zA-Z.]*)\$\{/g)) {
    for (const key of home.keys()) if (m[1] && key.startsWith(m[1])) keys.add(key);
  }
  for (const [fn, fnKeys] of Object.entries(coreKeys)) {
    if (new RegExp(`\\b${fn}\\(`).test(text)) fnKeys.forEach((k) => keys.add(k));
  }
  return { statics, lazy, plain, own, keys };
}

/** Walks every chunk from the page: [file, namespaces loaded by then, the chunk it came in]. */
function walk(): { file: string; loaded: Set<Namespace>; via: string }[] {
  const out: { file: string; loaded: Set<Namespace>; via: string }[] = [];
  const seen = new Set<string>();
  const queue: { file: string; loaded: Namespace[]; via: string }[] = [
    { file: 'main.tsx', loaded: ['shell'], via: 'main.tsx' },
  ];
  while (queue.length) {
    const item = queue.shift();
    if (!item) break;
    const { statics, lazy, plain, own } = parse(item.file);
    const loaded = [...new Set([...item.loaded, ...own])].sort();
    const id = `${item.file}|${loaded.join(',')}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ file: item.file, loaded: new Set(loaded), via: item.via });
    for (const next of statics) queue.push({ file: next, loaded, via: item.via });
    for (const [next, extra] of lazy) {
      // A plain `import()` from a screen's chunk runs once that screen renders, after its
      // namespaces are in (the import screen's Spotify panel); from the shell it gets `shell` only.
      const inherited = plain.has(next) && item.via !== 'main.tsx' ? loaded : [];
      queue.push({ file: next, loaded: ['shell', ...inherited, ...extra], via: next });
    }
  }
  return out;
}

describe('strings per screen', () => {
  const visits = walk();

  it('reaches every screen and lazy chunk from the page', () => {
    const reached = new Set(visits.map((v) => v.file));
    for (const screen of [
      'lib/hub.ts',
      'routes/Home.tsx',
      'routes/Library.tsx',
      'components/MoodPanel.tsx',
    ]) {
      expect(reached.has(screen), screen).toBe(true);
    }
    expect(home.size).toBeGreaterThan(400);
  });

  it('every key a file uses is loaded with the chunk that shows it', () => {
    const wrong: string[] = [];
    for (const { file, loaded, via } of visits) {
      for (const key of parse(file).keys) {
        const ns = home.get(key);
        if (ns && !loaded.has(ns)) {
          wrong.push(`${key} (in ${ns}) used by ${file}, reached from ${via} with ${[...loaded]}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('the shell keeps only what the frame uses, or what screens with no namespace in common share', () => {
    const users = new Map<string, Set<Namespace>[]>();
    for (const { file, loaded } of visits) {
      for (const key of parse(file).keys) users.set(key, [...(users.get(key) ?? []), loaded]);
    }
    const misplaced = [...home]
      .filter(([, ns]) => ns === 'shell')
      .filter(([key]) => {
        const sets = users.get(key) ?? [];
        // Shown by the frame, before any screen's strings: shell is right.
        if (sets.some((loaded) => loaded.size === 1)) return false;
        // Used by mobile only, or by no screen: it belongs with a screen.
        if (!sets.length) return true;
        // Every screen that shows it loads some namespace besides shell: it belongs there.
        const common = namespaces.filter(
          (ns) => ns !== 'shell' && sets.every((loaded) => loaded.has(ns)),
        );
        return common.length > 0;
      })
      .map(([key]) => key);
    expect(misplaced).toEqual([]);
  });
});
