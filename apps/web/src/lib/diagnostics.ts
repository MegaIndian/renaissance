/**
 * Settings, Diagnostics (F67): the app's version and commit, and the error log (errors.ts, the hub's
 * `/log`) read back or saved as one JSON file for a bug report. Loaded with the Settings chunk only.
 */
import { HubClientError } from '@renaissance/core';
import type { ErrorLogRow } from '@renaissance/core';
// A subpath, not the index: the export's schema stays in the Settings chunk, out of the shell.
import { buildDiagnostics, diagnosticsFileName } from '@renaissance/core/diagnostics';
import type { DiagnosticsExport } from '@renaissance/core/diagnostics';

import { localErrorsStore } from './errors';
import { hubStore } from './hub';
import { libraryStore } from './library';
import { sessionStore } from './session';
import { settingsStore } from './settings';

declare const __APP_VERSION__: string;
declare const __APP_COMMIT__: string | null;

export const appVersion: string = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0';
export const appCommit: string | null =
  typeof __APP_COMMIT__ === 'string' && __APP_COMMIT__ ? __APP_COMMIT__ : null;

export interface ErrorLogRead {
  rows: ErrorLogRow[];
  source: 'hub' | 'device';
  /** Why the hub's log is not the one shown: unreachable, or this profile is not an admin. */
  fallback: false | 'away' | 'admins';
}

/** This browser's own reports in the hub's row shape, newest first. */
export function deviceRows(): ErrorLogRow[] {
  return localErrorsStore.get().map((e, i) => ({
    id: -i,
    at: e.at,
    source: 'web' as const,
    level: 'error' as const,
    kind: e.kind,
    message: e.message,
    ...(e.detail ? { detail: e.detail } : {}),
  }));
}

/** The whole house's log from the hub; this browser's own when the hub is away or says no. */
export async function readErrorLog(limit = 200): Promise<ErrorLogRead> {
  const client = hubStore.get().client;
  try {
    if (!client) throw new Error('no hub');
    return { rows: await client.errorLog(limit), source: 'hub', fallback: false };
  } catch (error) {
    // Only admins read the whole house's log; anyone else sees this browser's own.
    const admins = error instanceof HubClientError && error.status === 403;
    return { rows: deviceRows(), source: 'device', fallback: admins ? 'admins' : 'away' };
  }
}

/** Everything Diagnostics shows, plus the log, as the file's contents. */
export async function collectDiagnostics(now: Date = new Date()): Promise<DiagnosticsExport> {
  const log = await readErrorLog();
  const { session } = sessionStore.get();
  const { snapshot, ready } = libraryStore.get();
  return buildDiagnostics({
    app: { version: appVersion, commit: appCommit, platform: 'web' },
    server: session ? { url: session.server.url, userName: session.userName } : null,
    library:
      session && ready
        ? {
            tracks: snapshot.tracks.length,
            albums: snapshot.albums.length,
            artists: snapshot.artists.length,
            playlists: snapshot.playlists.length,
            syncedAt: snapshot.syncedAt,
          }
        : null,
    settings: settingsStore.get(),
    logSource: log.source,
    entries: log.rows,
    now,
  });
}

/** Saves the diagnostics file through the browser's download; resolves to its name. */
export async function exportDiagnostics(now: Date = new Date()): Promise<string> {
  const data = await collectDiagnostics(now);
  const name = diagnosticsFileName(now);
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.rel = 'noopener';
    document.body.append(link);
    link.click();
    link.remove();
  } finally {
    // Revoked after the click has handed the blob to the download.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return name;
}
