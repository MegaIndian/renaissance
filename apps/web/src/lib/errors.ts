/**
 * The error log, player side. Anything that fails where the person would only see "nothing
 * happened" (a sample or song that will not play, a failed call, a crash) is reported here: it goes
 * to the browser console, and in batches to the hub (`POST /log`), which keeps it with the hub's own
 * problems. Settings, Error log reads them back. Never sends a token: URLs lose their query.
 */
import { createStore } from '@renaissance/core';
import type { ClientErrorEntry, ClientErrorReport } from '@renaissance/core';

import { crashConsent } from './crash-consent';

type Sender = (report: ClientErrorReport) => Promise<unknown>;

/** The ones this tab reported, newest first, for Settings while the hub cannot be reached. */
export const localErrorsStore = createStore<ClientErrorEntry[]>([]);

let sender: Sender | null = null;
let pending: ClientErrorEntry[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let lastKey = '';
let lastAt = 0;

/** hub.ts hands over its client's report call once signed in, and null once signed out. */
export function setErrorSender(next: Sender | null): void {
  sender = next;
  if (sender && pending.length) schedule();
}

/** A URL without its query and fragment: preview links and streams carry tokens there. */
export function plainUrl(url: string | undefined | null): string | undefined {
  if (!url) return undefined;
  return url.split(/[?#]/)[0];
}

function describe(error: unknown): Record<string, unknown> {
  if (error instanceof Error) return { error: error.name, reason: error.message.slice(0, 300) };
  if (error && typeof error === 'object' && 'code' in error) return { code: String(error.code) };
  if (error === undefined) return {};
  return { reason: String(error).slice(0, 300) };
}

/** Reports one problem. `kind` is short and stable: sample, playback, request, crash, hub. */
export function reportError(
  kind: string,
  message: string,
  detail: Record<string, unknown> = {},
  error?: unknown,
): void {
  const entry: ClientErrorEntry = {
    at: new Date().toISOString(),
    kind: kind.slice(0, 40),
    message: message.slice(0, 500) || kind,
    detail: { ...detail, ...describe(error) },
  };
  // Shared on only with this device's yes at the time it happened (F71).
  const share = crashConsent();
  if (share === 'errors' || share === 'playing') entry.share = share;
  // The same problem tapped ten times in a row is one row a second, not ten.
  const key = `${entry.kind}|${entry.message}|${JSON.stringify(entry.detail)}`;
  const now = Date.now();
  if (key === lastKey && now - lastAt < 1000) return;
  lastKey = key;
  lastAt = now;
  console.warn(`[renaissance] ${kind}: ${message}`, entry.detail);
  localErrorsStore.set((list) => [entry, ...list].slice(0, 100));
  pending.push(entry);
  if (pending.length > 100) pending = pending.slice(-100);
  schedule();
}

function schedule(): void {
  if (timer || !sender) return;
  timer = setTimeout(() => {
    timer = null;
    void flush();
  }, 1500);
}

async function flush(): Promise<void> {
  if (!sender || !pending.length) return;
  const entries = pending.slice(0, 25);
  pending = pending.slice(25);
  const report: ClientErrorReport = {
    entries,
    page: window.location.pathname.slice(0, 200),
    agent: navigator.userAgent.slice(0, 300),
  };
  const build = import.meta.env['VITE_BUILD_SHA'] as string | undefined;
  if (build) report.build = build.slice(0, 80);
  try {
    await sender(report);
  } catch {
    // The hub is away: keep them for the next try, never loop on the report itself.
    pending = [...entries, ...pending].slice(-100);
    setTimeout(schedule, 30_000);
    return;
  }
  if (pending.length) schedule();
}

let installed = false;

/** Crashes and promises nobody caught, once per page. */
export function installErrorReporting(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('error', (event) => {
    reportError(
      'crash',
      event.message || 'script error',
      {
        file: plainUrl(event.filename),
        line: event.lineno,
      },
      event.error,
    );
  });
  window.addEventListener('unhandledrejection', (event) => {
    reportError('crash', 'a promise failed and nothing caught it', {}, event.reason);
  });
}
