/**
 * Settings, Diagnostics (F67): what the app knows about itself, written to one JSON file a person can
 * attach to a bug report. Built here so both apps write the same shape; the app only gathers the
 * figures and saves the file. Nothing secret leaves: server addresses lose any user, password, query
 * and fragment, and log details lose any field named like a token, key, password or cookie.
 */
import { z } from 'zod';

import type { ErrorLogRow } from './hub';
import type { Settings } from './settings';

export const DIAGNOSTICS_FORMAT = 'renaissance-diagnostics';

/** Field names whose values are dropped from log details whatever they hold. */
const SECRET_KEY = /token|api[-_]?key|password|secret|authori[sz]ation|cookie|session/i;

export interface DiagnosticsInput {
  app: { version: string; commit: string | null; platform: 'web' | 'mobile' };
  /** The signed-in server and user, or null when signed out. */
  server: { url: string; userName: string } | null;
  /** The library cache's figures, or null before the first refresh. */
  library: {
    tracks: number;
    albums: number;
    artists: number;
    playlists: number;
    syncedAt: string | null;
  } | null;
  settings: Settings;
  /** Where the rows came from: the hub's log for the whole house, or this device's own. */
  logSource: 'hub' | 'device';
  entries: readonly ErrorLogRow[];
  now: Date;
}

const LogRow = z.object({
  at: z.string(),
  source: z.enum(['web', 'hub']),
  level: z.enum(['warn', 'error']),
  kind: z.string(),
  message: z.string(),
  who: z.string().optional(),
  detail: z.record(z.string(), z.unknown()).optional(),
});

export const DiagnosticsExport = z.object({
  format: z.literal(DIAGNOSTICS_FORMAT),
  formatVersion: z.literal(1),
  exportedAt: z.iso.datetime(),
  app: z.object({
    version: z.string(),
    commit: z.string().nullable(),
    platform: z.enum(['web', 'mobile']),
  }),
  server: z.object({ url: z.string(), userName: z.string() }).nullable(),
  library: z
    .object({
      tracks: z.number().int().nonnegative(),
      albums: z.number().int().nonnegative(),
      artists: z.number().int().nonnegative(),
      playlists: z.number().int().nonnegative(),
      lastRefresh: z.string().nullable(),
    })
    .nullable(),
  settings: z.record(z.string(), z.unknown()),
  log: z.object({ source: z.enum(['hub', 'device']), entries: z.array(LogRow) }),
});
export type DiagnosticsExport = z.infer<typeof DiagnosticsExport>;

/** An address with no credentials, query or fragment. */
export function plainAddress(url: string): string {
  return (url.split(/[?#]/)[0] ?? '').replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1');
}

/** A log row's detail with secret-looking fields dropped and URLs cut to their address. */
export function redactDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (SECRET_KEY.test(key)) continue;
    out[key] =
      typeof value === 'string' && /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
        ? plainAddress(value)
        : value;
  }
  return out;
}

export function buildDiagnostics(input: DiagnosticsInput): DiagnosticsExport {
  return {
    format: DIAGNOSTICS_FORMAT,
    formatVersion: 1,
    exportedAt: input.now.toISOString(),
    app: { ...input.app },
    server: input.server
      ? { url: plainAddress(input.server.url), userName: input.server.userName }
      : null,
    library: input.library
      ? {
          tracks: input.library.tracks,
          albums: input.library.albums,
          artists: input.library.artists,
          playlists: input.library.playlists,
          lastRefresh: input.library.syncedAt,
        }
      : null,
    settings: { ...input.settings },
    log: {
      source: input.logSource,
      entries: input.entries.map((row) => ({
        at: row.at,
        source: row.source,
        level: row.level,
        kind: row.kind,
        message: row.message,
        ...(row.who ? { who: row.who } : {}),
        ...(row.detail ? { detail: redactDetail(row.detail) } : {}),
      })),
    },
  };
}

/** `renaissance-log-2026-12-10T08-35-00Z.json`: sortable, and legal on every file system. */
export function diagnosticsFileName(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/:/g, '-');
  return `renaissance-log-${stamp}.json`;
}
