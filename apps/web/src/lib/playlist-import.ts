/**
 * The playlist import (F58, F64) on the web: read the file (any encoding core can decode), name its
 * source, match it against the cached library in chunks (core does the reading and the matching),
 * and make the playlist through the usual playlist action, with its toast and undo. Only the import
 * page loads this module.
 */
import { JellyfinAdapter } from '@renaissance/core';
import type { Playlist } from '@renaissance/core';
import { jellyfinIsrcs } from '@renaissance/core/jellyfin-isrc';
import {
  buildMatchIndex,
  matchPlaylist,
  playlistTrackIds,
  resolveRow,
} from '@renaissance/core/playlist-import';
import type { ImportRow, MatchProgress } from '@renaissance/core/playlist-import';
import {
  SourceFormatError,
  decodeText,
  detectSource,
  inspectSource,
  nameFromFile,
  readSource,
} from '@renaissance/core/playlist-sources';
import type {
  ColumnMapping,
  ImportSource,
  SourceInspection,
} from '@renaissance/core/playlist-sources';
import type { TFunction } from 'i18next';

import { libraryStore } from './library';
import { createPlaylist } from './playlist-actions';
import { expireSession, sessionStore } from './session';

export type ImportError = 'notSupported' | 'empty' | 'columns' | 'read' | 'xml' | 'videoIds';

/** A file read and its source named, before anything is matched. */
export interface LoadedImport {
  fileName: string;
  text: string;
  /** `music-library-songs.csv`, when it came with a YouTube playlist that names only video ids. */
  songs?: string;
  detected: ImportSource;
  /** Other files dropped with it, left out: one playlist is imported at a time. */
  ignored: number;
}

/** How to read a loaded file: the source, and for some files the columns or one playlist. */
export interface ImportChoice {
  source: ImportSource;
  mapping?: ColumnMapping;
  playlist?: number;
}

export interface ImportResult {
  name: string;
  rows: ImportRow[];
  /** Rows left out because they had no title. */
  skipped: number;
  /** YouTube videos the songs file does not name. */
  unnamed: number;
  /** Files dropped with this one and left out. */
  ignored: number;
  source: ImportSource;
}

/** How long the ISRC read may take before the import goes on by artist and title alone. */
const ISRC_TIMEOUT_MS = 20_000;

/** A CSV, tab-separated or Apple Music text, or XML file, by name or type. */
export function isImportFile(file: File): boolean {
  return (
    /\.(?:csv|tsv|txt|xml)$/i.test(file.name) ||
    ['text/csv', 'text/tab-separated-values', 'text/plain', 'text/xml', 'application/xml'].includes(
      file.type,
    )
  );
}

/** Song id to ISRC, when the server is Jellyfin and the file names any ISRC at all. */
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

async function readText(file: File): Promise<string> {
  try {
    return decodeText(new Uint8Array(await file.arrayBuffer()));
  } catch {
    throw new ImportFileError('read');
  }
}

/**
 * Read the dropped files and name the source. One file is the usual case; a YouTube playlist that
 * names only video ids comes with `music-library-songs.csv` from the same Takeout, in any order and
 * among other Takeout files. One playlist is imported; the other files are counted as left out.
 */
export async function loadImport(files: readonly File[]): Promise<LoadedImport> {
  const usable = files.filter(isImportFile);
  if (!usable.length) throw new ImportFileError('notSupported');
  const read = await Promise.all(
    usable.map(async (file) => {
      const text = await readText(file);
      return { file, text, source: detectSource(text) };
    }),
  );
  const playlist = read.find((r) => r.source === 'youtubePlaylist');
  const songs = read.find((r) => r.source === 'youtubeSongs');
  const main = playlist ?? read[0];
  if (!main) throw new ImportFileError('notSupported');
  const used = playlist && songs ? 2 : 1;
  const loaded: LoadedImport = {
    fileName: main.file.name,
    text: main.text,
    detected: main.source,
    ignored: files.length - used,
  };
  if (playlist && songs) loaded.songs = songs.text;
  return loaded;
}

/** What the file holds for the chosen source: a CSV's columns and the playlists inside it. */
export function inspectImport(loaded: LoadedImport, source: ImportSource): SourceInspection {
  try {
    return inspectSource(loaded.text, source);
  } catch (error) {
    if (error instanceof SourceFormatError) throw new ImportFileError(error.reason);
    throw error;
  }
}

/**
 * The detected source, when it can be read without a question; null when the person has to name
 * the columns (a CSV the import does not know) or pick one of several playlists.
 */
export function autoChoice(loaded: LoadedImport): ImportChoice | null {
  const inspection = inspectImport(loaded, loaded.detected);
  if (inspection.askPlaylist) return null;
  if (
    loaded.detected === 'generic' &&
    (inspection.mapping.title < 0 || inspection.mapping.artist < 0)
  ) {
    return null;
  }
  return { source: loaded.detected };
}

/**
 * Read the loaded file as chosen and match it. Rejects with `ImportFileError` when the file is not
 * that source, and with core's `MatchCancelledError` when `signal` aborts.
 */
export async function matchImport(
  loaded: LoadedImport,
  choice: ImportChoice,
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
  let parsed;
  try {
    parsed = readSource(loaded.text, choice.source, {
      ...(choice.mapping ? { mapping: choice.mapping } : {}),
      ...(choice.playlist !== undefined ? { playlist: choice.playlist } : {}),
      ...(loaded.songs ? { songs: loaded.songs } : {}),
    });
  } catch (error) {
    if (error instanceof SourceFormatError) throw new ImportFileError(error.reason);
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
  return {
    name: parsed.name ?? nameFromFile(loaded.fileName),
    rows,
    skipped: parsed.skipped,
    unnamed: parsed.unnamed,
    ignored: loaded.ignored,
    source: choice.source,
  };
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

/** Make the playlist from the matched rows, in file order; null when it could not be made. */
export function createImportedPlaylist(
  name: string,
  rows: readonly ImportRow[],
  t: TFunction,
): Promise<Playlist | null> {
  return createPlaylist(name.trim(), playlistTrackIds(rows), t);
}
