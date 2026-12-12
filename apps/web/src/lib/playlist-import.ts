/**
 * The Spotify playlist import (F58) on the web: read the file, match it against the cached library
 * in chunks (core does the matching), and make the playlist through the usual playlist action, with
 * its toast and undo. Only the import page loads this module.
 */
import { JellyfinAdapter } from '@renaissance/core';
import type { Playlist } from '@renaissance/core';
import { jellyfinIsrcs } from '@renaissance/core/jellyfin-isrc';
import {
  CsvFormatError,
  buildMatchIndex,
  matchPlaylist,
  parseExportify,
  playlistNameFromFile,
  playlistTrackIds,
  resolveRow,
} from '@renaissance/core/playlist-import';
import type { ImportRow, MatchProgress } from '@renaissance/core/playlist-import';
import type { TFunction } from 'i18next';

import { libraryStore } from './library';
import { createPlaylist } from './playlist-actions';
import { expireSession, sessionStore } from './session';

export type ImportError = 'notCsv' | 'empty' | 'columns' | 'read';

export interface ImportResult {
  name: string;
  rows: ImportRow[];
  /** CSV rows left out because they had no title. */
  skipped: number;
  /** Where the list came from (F79); absent for an Exportify CSV. */
  origin?: 'image' | 'text' | 'link';
  service?: 'spotify' | 'apple';
  /** Row indexes that stand for a whole album (a CD on a shelf). */
  albums?: ReadonlySet<number>;
  /** Entries left out because they could not be read clearly. */
  unclear?: number;
  /** Entries the model named that the source does not: dropped by the no-invention check. */
  dropped?: number;
}

/** How long the ISRC read may take before the import goes on by artist and title alone. */
const ISRC_TIMEOUT_MS = 20_000;

/** A CSV by name or type; Exportify names its files `<playlist>.csv`. */
export function isCsvFile(file: File): boolean {
  return /\.csv$/i.test(file.name) || file.type === 'text/csv';
}

/** Song id to ISRC, when the server is Jellyfin and the CSV names any ISRC at all. */
async function libraryIsrcs(signal: AbortSignal): Promise<Map<string, string>> {
  const { adapter, session } = sessionStore.get();
  if (!(adapter instanceof JellyfinAdapter) || !session) return new Map();
  const timeout =
    typeof AbortSignal.timeout === 'function' && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, AbortSignal.timeout(ISRC_TIMEOUT_MS)])
      : signal;
  // A revoked token signs out here as on every other request (`createAdapter`).
  const checked: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (response.status === 401 && sessionStore.get().adapter === adapter) expireSession();
    return response;
  };
  return jellyfinIsrcs(adapter, session, { signal: timeout, fetch: checked });
}

export class ImportFileError extends Error {
  constructor(readonly reason: ImportError) {
    super(reason);
    this.name = 'ImportFileError';
  }
}

/**
 * Read, parse and match one file. Rejects with `ImportFileError` for a file that is not an
 * Exportify CSV, and with core's `MatchCancelledError` when `signal` aborts.
 */
export async function importFile(
  file: File,
  {
    signal,
    onProgress,
    pause,
  }: {
    signal: AbortSignal;
    onProgress: (progress: MatchProgress) => void;
    pause?: () => Promise<void>;
  },
): Promise<ImportResult> {
  if (!isCsvFile(file)) throw new ImportFileError('notCsv');
  let text: string;
  try {
    text = await file.text();
  } catch {
    throw new ImportFileError('read');
  }
  let parsed;
  try {
    parsed = parseExportify(text);
  } catch (error) {
    if (error instanceof CsvFormatError) throw new ImportFileError(error.reason);
    throw error;
  }
  // The total shows while the ISRCs are read, so the bar never says "0 of 0".
  onProgress({ done: 0, total: parsed.tracks.length });
  const isrcs = parsed.tracks.some((t) => t.isrc) ? await libraryIsrcs(signal) : new Map();
  const index = buildMatchIndex(libraryStore.get().snapshot.tracks, isrcs);
  const rows = await matchPlaylist(parsed.tracks, index, {
    signal,
    onProgress,
    ...(pause ? { pause } : {}),
  });
  return { name: playlistNameFromFile(file.name), rows, skipped: parsed.skipped };
}

/** The rows with the person's picks applied (a song id, or null for "none of these"). */
export function withChoices(
  rows: readonly ImportRow[],
  choices: ReadonlyMap<number, string | null>,
): ImportRow[] {
  return rows.map((row) => {
    const choice = choices.get(row.source.index);
    return choice === undefined ? row : resolveRow(row, choice);
  });
}

/** Make the playlist from the matched rows, in CSV order; null when it could not be made. */
export function createImportedPlaylist(
  name: string,
  rows: readonly ImportRow[],
  t: TFunction,
): Promise<Playlist | null> {
  return createPlaylist(name.trim(), playlistTrackIds(rows), t);
}
