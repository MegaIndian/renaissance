import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';

/**
 * Chunks every start needs but loads lazily (the dialogs host mounts at once): preloaded from the
 * page, so they arrive with the shell instead of after it (speed pass, 2026-12-05). The sign-in
 * route, which only a signed-out visit needs, is prefetched at low priority.
 */
function preloadStartupChunks(): Plugin {
  const preload = /\/components\/Dialogs\.tsx$/;
  const prefetch = /\/routes\/SignIn\.tsx$/;
  return {
    name: 'renaissance-preload-startup-chunks',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const tags: { tag: string; attrs: Record<string, string | boolean>; injectTo: 'head' }[] =
          [];
        for (const chunk of Object.values(ctx.bundle ?? {})) {
          if (chunk.type !== 'chunk' || !chunk.facadeModuleId) continue;
          const rel = preload.test(chunk.facadeModuleId)
            ? 'modulepreload'
            : prefetch.test(chunk.facadeModuleId)
              ? 'prefetch'
              : null;
          if (!rel) continue;
          for (const file of [chunk.fileName, ...chunk.imports]) {
            // Shell chunks are on the page already, or were added by an earlier chunk.
            if (html.includes(`/${file}"`) || tags.some((t) => t.attrs.href === `/${file}`))
              continue;
            tags.push({
              tag: 'link',
              attrs: { rel, href: `/${file}`, crossorigin: true },
              injectTo: 'head',
            });
          }
        }
        return tags;
      },
    },
  };
}

/**
 * The i18n catalogs as plain JSON files, one per language and namespace (packages/core/src/i18n/
 * locales/<lng>/<ns>.json), fetched by `lib/i18n.ts` when a screen needs them. A build writes them to
 * `assets/i18n-<hash>/`, the hash taken over every file, so the shell carries one short path instead
 * of a chunk name per file, and a changed string is a new folder the service worker fetches fresh.
 * The dev server reads them from the source folder on each request.
 */
function i18nCatalogs(): Plugin {
  const dir = fileURLToPath(new URL('../../packages/core/src/i18n/locales/', import.meta.url));
  const files = (): string[] =>
    readdirSync(dir)
      .flatMap((lng) => readdirSync(join(dir, lng)).map((file) => `${lng}/${file}`))
      .filter((file) => file.endsWith('.json'))
      .sort();
  let base = '/i18n/';
  return {
    name: 'renaissance-i18n-catalogs',
    config(_config, { command }) {
      if (command === 'build') {
        const hash = createHash('sha256');
        for (const file of files()) hash.update(file).update(readFileSync(join(dir, file)));
        base = `/assets/i18n-${hash.digest('hex').slice(0, 10)}/`;
      }
      return { define: { __CATALOG_BASE__: JSON.stringify(base) } };
    },
    configureServer(server) {
      server.middlewares.use('/i18n/', (req, res, next) => {
        const file = (req.url ?? '').split('?')[0]?.replace(/^\//, '') ?? '';
        if (!files().includes(file)) {
          next();
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(readFileSync(join(dir, file)));
      });
    },
    generateBundle() {
      for (const file of files()) {
        this.emitFile({
          type: 'asset',
          fileName: `${base.slice(1)}${file}`,
          source: JSON.stringify(JSON.parse(readFileSync(join(dir, file), 'utf8'))),
        });
      }
    },
  };
}

const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as {
  version: string;
};

/**
 * The commit this build came from, for Settings, Diagnostics: `VITE_BUILD_SHA` when the build sets
 * it, else the checkout's own HEAD; null in a build without git (a Docker context, a tarball).
 */
function buildCommit(): string | null {
  const given = process.env['VITE_BUILD_SHA'];
  if (given) return given.slice(0, 12);
  try {
    return (
      execSync('git rev-parse --short=12 HEAD', { stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim() || null
    );
  } catch {
    return null;
  }
}

/**
 * The shell must stay under 200 kB gzipped (scripts/check-bundle-size.mjs enforces it after a build):
 * routes are lazy, and the vendor code is split so React, the router, the query client and the
 * catalogs each cache on their own.
 */
export default defineConfig({
  plugins: [react(), tailwindcss(), preloadStartupChunks(), i18nCatalogs()],
  define: {
    __APP_VERSION__: JSON.stringify(version),
    __APP_COMMIT__: JSON.stringify(buildCommit()),
  },
  server: { port: 5173 },
  build: {
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react-dom') || id.includes('node_modules/react/')) {
            return 'react';
          }
          if (id.includes('node_modules/react-router')) return 'router';
          if (id.includes('node_modules/@tanstack')) return 'query';
          if (id.includes('node_modules/i18next') || id.includes('node_modules/react-i18next')) {
            return 'i18n';
          }
          if (id.includes('node_modules/zod')) return 'zod';
          return undefined;
        },
      },
    },
  },
});
