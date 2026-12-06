import { readFileSync } from 'node:fs';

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

const { version } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as {
  version: string;
};

/**
 * The shell must stay under 200 kB gzipped (scripts/check-bundle-size.mjs enforces it after a build):
 * routes are lazy, and the vendor code is split so React, the router, the query client and the
 * catalogs each cache on their own.
 */
export default defineConfig({
  plugins: [react(), tailwindcss(), preloadStartupChunks()],
  define: { __APP_VERSION__: JSON.stringify(version) },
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
