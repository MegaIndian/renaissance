import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import type {
  MusicRequest,
  NewRequest,
  RequestProgress,
  RequestStatus,
  RequestStep,
} from '@renaissance/core';

/**
 * How many steps a request keeps: the first (requested) and the most recent ones. Progress writes
 * never add a step, so a request that polls for days stays a few kilobytes.
 */
export const MAX_STEPS = 50;

export function capSteps(steps: RequestStep[]): RequestStep[] {
  if (steps.length <= MAX_STEPS) return steps;
  return [steps[0]!, ...steps.slice(steps.length - (MAX_STEPS - 1))];
}

interface Row {
  id: string;
  kind: 'track' | 'album';
  title: string;
  artist: string;
  album: string | null;
  recording_id: string | null;
  release_group_id: string | null;
  release_id: string | null;
  artist_id: string | null;
  duration: number | null;
  requested_by: string;
  requested_by_name: string;
  status: RequestStatus;
  reason: string | null;
  detail: string | null;
  progress_done: number | null;
  progress_total: number | null;
  progress_unit: 'songs' | 'percent' | null;
  progress_eta: number | null;
  source_file: string | null;
  matched_title: string | null;
  matched_artist: string | null;
  matched_album: string | null;
  requested_at: string | null;
  filed_paths: string | null;
  origin: 'discover' | 'discover-kept' | null;
  isrc: string | null;
  /** The imports that asked for it, as a JSON array of {name, profile}. */
  imports: string;
  /** Watcher profile ids joined with a newline; empty when nobody else asked. */
  watchers: string;
  steps: string;
  created_at: string;
  updated_at: string;
}

const SELECT = `
  SELECT r.*, p.name AS requested_by_name,
    COALESCE((SELECT GROUP_CONCAT(w.profile, char(10)) FROM request_watchers w WHERE w.request_id = r.id), '') AS watchers,
    (SELECT json_group_array(json_object('name', name, 'profile', profile))
       FROM (SELECT DISTINCT s.name, s.profile FROM request_playlists s WHERE s.request_id = r.id ORDER BY s.name, s.profile)) AS imports
  FROM requests r JOIN profiles p ON p.id = r.requested_by`;

/** The moment the request last entered `requested`: creation, or the latest retry (its own column, not a step the cap could drop). */
export function lastRequestedAt(request: MusicRequest): number {
  return Date.parse(request.requestedAt ?? request.createdAt);
}

function toRequest(r: Row): MusicRequest {
  const out: MusicRequest = {
    id: r.id,
    kind: r.kind,
    title: r.title,
    artist: r.artist,
    requestedBy: r.requested_by,
    requestedByName: r.requested_by_name,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    steps: JSON.parse(r.steps) as RequestStep[],
  };
  if (r.album !== null) out.album = r.album;
  if (r.recording_id !== null) out.recordingId = r.recording_id;
  if (r.release_group_id !== null) out.releaseGroupId = r.release_group_id;
  if (r.release_id !== null) out.releaseId = r.release_id;
  if (r.artist_id !== null) out.artistId = r.artist_id;
  if (r.duration !== null) out.duration = r.duration;
  if (r.reason !== null) out.reason = r.reason;
  if (r.detail !== null) out.detail = r.detail;
  if (r.source_file !== null) out.sourceFile = r.source_file;
  if (r.matched_title !== null && r.matched_artist !== null) {
    out.matched = { title: r.matched_title, artist: r.matched_artist };
    if (r.matched_album !== null) out.matched.album = r.matched_album;
  }
  if (r.requested_at !== null) out.requestedAt = r.requested_at;
  if (r.origin) out.origin = r.origin;
  if (r.isrc !== null) out.isrc = r.isrc;
  const imports = JSON.parse(r.imports || '[]') as { name: string; profile: string }[];
  if (imports.length > 0) out.imports = imports;
  if (r.watchers) out.watchers = r.watchers.split('\n');
  if (r.progress_done !== null && r.progress_total !== null) {
    out.progress = {
      unit: r.progress_unit ?? 'percent',
      done: r.progress_done,
      total: r.progress_total,
    };
    if (r.progress_eta !== null) out.progress.etaSeconds = r.progress_eta;
  }
  return out;
}

/** One import playlist a request's song goes into when it is Ready (F62). */
export interface PlaylistLink {
  id: number;
  requestId: string;
  profile: string;
  name: string;
  playlistId: string;
}

interface LinkRow {
  id: number;
  request_id: string;
  profile: string;
  name: string;
  playlist_id: string;
}

const toLink = (r: LinkRow): PlaylistLink => ({
  id: r.id,
  requestId: r.request_id,
  profile: r.profile,
  name: r.name,
  playlistId: r.playlist_id,
});

/** A song already on the server waiting to go into an import playlist (F62). */
export interface PendingAdd {
  id: number;
  profile: string;
  playlistId: string;
  itemId: string;
  addedAt: string;
}

/** A parked file's state after it was handed to Lidarr. */
export type FiledState = 'sent' | 'kept';

export interface RequestUpdate {
  status: RequestStatus;
  reason?: string;
  detail?: string;
  progress?: RequestProgress;
  /** Catalogue ids learnt while finding, and the downloaded file once there is one. */
  ids?: Partial<
    Pick<
      NewRequest,
      'recordingId' | 'releaseGroupId' | 'releaseId' | 'artistId' | 'duration' | 'album'
    >
  > & { sourceFile?: string; matched?: { title: string; artist: string; album?: string } };
}

export function requestStore(db: DatabaseSync) {
  const insert = db.prepare(`
    INSERT INTO requests (id, seq, kind, title, artist, album, recording_id, release_group_id, release_id,
      artist_id, duration, requested_by, status, steps, created_at, updated_at, origin, isrc)
    VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM requests), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'requested', ?, ?, ?, ?, ?)
  `);
  const byId = db.prepare(`${SELECT} WHERE r.id = ?`);
  const mine = db.prepare(`${SELECT}
    WHERE r.requested_by = ? OR r.id IN (SELECT request_id FROM request_watchers WHERE profile = ?)
    ORDER BY r.seq DESC LIMIT ?`);
  const byStatus = db.prepare(`${SELECT} WHERE r.status = ? ORDER BY r.seq ASC`);
  const update = db.prepare(`
    UPDATE requests SET status = ?, reason = ?, detail = ?, progress_done = ?, progress_total = ?,
      progress_unit = ?, progress_eta = ?, steps = ?,
      recording_id = COALESCE(?, recording_id), release_group_id = COALESCE(?, release_group_id),
      release_id = COALESCE(?, release_id), artist_id = COALESCE(?, artist_id),
      duration = COALESCE(?, duration), album = COALESCE(?, album), source_file = COALESCE(?, source_file),
      matched_title = COALESCE(?, matched_title), matched_artist = COALESCE(?, matched_artist),
      matched_album = COALESCE(?, matched_album), requested_at = COALESCE(?, requested_at),
      updated_at = ?
    WHERE id = ?
  `);
  const cancelIf = db.prepare(`
    UPDATE requests SET status = 'cancelled', reason = NULL, detail = ?, steps = ?, updated_at = ?
    WHERE id = ? AND status IN ('requested', 'finding')
  `);
  const addWatcher = db.prepare(`
    INSERT INTO request_watchers (request_id, profile, added_at) VALUES (?, ?, ?)
    ON CONFLICT (request_id, profile) DO NOTHING
  `);
  const setProgress = db.prepare(`
    UPDATE requests SET progress_done = ?, progress_total = ?, progress_unit = ?, progress_eta = ?, updated_at = ?
    WHERE id = ?
  `);
  const remove = db.prepare('DELETE FROM requests WHERE id = ? RETURNING id');
  const setOrigin = db.prepare('UPDATE requests SET origin = ? WHERE id = ?');
  const byOrigin = db.prepare(`${SELECT} WHERE r.origin = ? ORDER BY r.seq ASC`);
  const readFiled = db.prepare('SELECT filed_paths FROM requests WHERE id = ?');
  const writeFiled = db.prepare('UPDATE requests SET filed_paths = ? WHERE id = ?');
  const link = db.prepare(`
    INSERT INTO request_playlists (request_id, profile, name, playlist_id, added_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
  `);
  const waitingFor = db.prepare(`
    SELECT id, request_id, profile, name, playlist_id FROM request_playlists
    WHERE request_id = ? AND appended_at IS NULL AND playlist_id IS NOT NULL ORDER BY id
  `);
  const waitingReady = db.prepare(`
    SELECT s.id, s.request_id, s.profile, s.name, s.playlist_id FROM request_playlists s
    JOIN requests r ON r.id = s.request_id
    WHERE s.appended_at IS NULL AND s.playlist_id IS NOT NULL AND r.status = 'ready' ORDER BY s.id
  `);
  const appended = db.prepare(
    'UPDATE request_playlists SET appended_at = ? WHERE id = ? AND appended_at IS NULL',
  );
  const addPending = db.prepare(
    'INSERT INTO playlist_adds (profile, playlist_id, item_id, added_at) VALUES (?, ?, ?, ?) RETURNING id',
  );
  const pendingAdds = db.prepare(
    'SELECT id, profile, playlist_id, item_id, added_at FROM playlist_adds ORDER BY id',
  );
  const addDone = db.prepare('DELETE FROM playlist_adds WHERE id = ?');

  return {
    create(
      input: NewRequest,
      requestedBy: string,
      now = new Date(),
      origin: 'discover' | null = null,
    ): MusicRequest {
      const id = randomUUID();
      const iso = now.toISOString();
      const steps: RequestStep[] = [{ at: iso, status: 'requested' }];
      insert.run(
        id,
        input.kind,
        input.title,
        input.artist,
        input.album ?? null,
        input.recordingId ?? null,
        input.releaseGroupId ?? null,
        input.releaseId ?? null,
        input.artistId ?? null,
        input.duration ?? null,
        requestedBy,
        JSON.stringify(steps),
        iso,
        iso,
        origin,
        input.isrc ?? null,
      );
      return toRequest(byId.get(id) as unknown as Row);
    },
    get(id: string): MusicRequest | undefined {
      const row = byId.get(id) as unknown as Row | undefined;
      return row ? toRequest(row) : undefined;
    },
    listMine(profile: string, limit = 200): MusicRequest[] {
      return (mine.all(profile, profile, limit) as unknown as Row[]).map(toRequest);
    },
    listByStatus(status: RequestStatus): MusicRequest[] {
      return (byStatus.all(status) as unknown as Row[]).map(toRequest);
    },
    /** Discover's background songs (F88), oldest first. */
    listByOrigin(origin: 'discover' | 'discover-kept'): MusicRequest[] {
      return (byOrigin.all(origin) as unknown as Row[]).map(toRequest);
    },
    /** Marks a Discover song kept, or (null) makes it a person's own ask. */
    setOrigin(id: string, origin: 'discover' | 'discover-kept' | null): MusicRequest | undefined {
      setOrigin.run(origin, id);
      const row = byId.get(id) as unknown as Row | undefined;
      return row ? toRequest(row) : undefined;
    },
    /**
     * The parked files already handed to Lidarr for an album request, by path: `sent` until the
     * next arrival check sees whether Lidarr moved them, `kept` once it said why it did not. Kept
     * on the row, not in memory, so a restart never hands a file over twice (production AE).
     */
    filedPaths(id: string): Map<string, FiledState> {
      const row = readFiled.get(id) as unknown as { filed_paths: string | null } | undefined;
      if (!row?.filed_paths) return new Map();
      return new Map(Object.entries(JSON.parse(row.filed_paths) as Record<string, FiledState>));
    },
    setFiledPaths(id: string, filed: ReadonlyMap<string, FiledState> | undefined): void {
      writeFiled.run(
        filed && filed.size > 0 ? JSON.stringify(Object.fromEntries(filed)) : null,
        id,
      );
    },
    /**
     * Appends a step (capped at MAX_STEPS, first and last kept) and sets the status; returns the
     * new row or undefined when the id is gone.
     */
    update(id: string, patch: RequestUpdate, now = new Date()): MusicRequest | undefined {
      const current = byId.get(id) as unknown as Row | undefined;
      if (!current) return undefined;
      const iso = now.toISOString();
      const steps = JSON.parse(current.steps) as RequestStep[];
      const step: RequestStep = { at: iso, status: patch.status };
      if (patch.reason) step.reason = patch.reason;
      if (patch.detail) step.detail = patch.detail;
      steps.push(step);
      const ids = patch.ids ?? {};
      update.run(
        patch.status,
        patch.reason ?? null,
        patch.detail ?? null,
        patch.progress?.done ?? null,
        patch.progress?.total ?? null,
        patch.progress?.unit ?? null,
        patch.progress?.etaSeconds ?? null,
        JSON.stringify(capSteps(steps)),
        ids.recordingId ?? null,
        ids.releaseGroupId ?? null,
        ids.releaseId ?? null,
        ids.artistId ?? null,
        ids.duration ?? null,
        ids.album ?? null,
        ids.sourceFile ?? null,
        ids.matched?.title ?? null,
        ids.matched?.artist ?? null,
        ids.matched?.album ?? null,
        // A retry: the deadline runs from now, whatever the step cap keeps.
        patch.status === 'requested' ? iso : null,
        iso,
        id,
      );
      return toRequest(byId.get(id) as unknown as Row);
    },
    /**
     * Cancels in one statement, only while the row is still `requested` or `finding`: a poll or a
     * pipeline step that finished in between wins, and the caller gets undefined (too late).
     */
    cancel(id: string, detail: string, now = new Date()): MusicRequest | undefined {
      const current = byId.get(id) as unknown as Row | undefined;
      if (!current) return undefined;
      const iso = now.toISOString();
      const steps = JSON.parse(current.steps) as RequestStep[];
      steps.push({ at: iso, status: 'cancelled', detail });
      const result = cancelIf.run(detail, JSON.stringify(capSteps(steps)), iso, id);
      if (result.changes === 0) return undefined;
      return toRequest(byId.get(id) as unknown as Row);
    },
    /** Someone else asked for the same thing: they get Ready and the item when it lands. */
    watch(id: string, profile: string, now = new Date()): MusicRequest | undefined {
      const current = byId.get(id) as unknown as Row | undefined;
      if (!current) return undefined;
      if (current.requested_by !== profile) addWatcher.run(id, profile, now.toISOString());
      return toRequest(byId.get(id) as unknown as Row);
    },
    /** Progress only: no step, no status change. Undefined when the id is gone. */
    progress(id: string, value: RequestProgress, now = new Date()): MusicRequest | undefined {
      const current = byId.get(id) as unknown as Row | undefined;
      if (!current) return undefined;
      setProgress.run(
        value.done,
        value.total,
        value.unit,
        value.etaSeconds ?? null,
        now.toISOString(),
        id,
      );
      return toRequest(byId.get(id) as unknown as Row);
    },
    /**
     * A Spotify import asked for it (F62): the Requests tab names the import, and Ready puts the
     * song into the import's playlist. Linking the same import twice is a no-op.
     */
    linkImport(
      id: string,
      profile: string,
      source: { name: string; playlistId?: string | undefined },
      now = new Date(),
    ): void {
      link.run(id, profile, source.name, source.playlistId ?? null, now.toISOString());
    },
    /** Import playlists still waiting for this request's song, oldest link first. */
    waitingPlaylists(id: string): PlaylistLink[] {
      return (waitingFor.all(id) as unknown as LinkRow[]).map(toLink);
    },
    /** Every link of a Ready request whose song is not in its playlist yet (a Jellyfin hiccup). */
    waitingReadyPlaylists(): PlaylistLink[] {
      return (waitingReady.all() as unknown as LinkRow[]).map(toLink);
    },
    /** The song is in the playlist (or the playlist is gone): never tried again. */
    markAppended(linkId: number, now = new Date()): void {
      appended.run(now.toISOString(), linkId);
    },
    /** A song already on the server, to go into an import playlist; kept until Jellyfin took it. */
    queueAdd(add: Omit<PendingAdd, 'id' | 'addedAt'>, now = new Date()): number {
      const row = addPending.get(add.profile, add.playlistId, add.itemId, now.toISOString()) as {
        id: number;
      };
      return row.id;
    },
    pendingAdds(): PendingAdd[] {
      return (
        pendingAdds.all() as unknown as {
          id: number;
          profile: string;
          playlist_id: string;
          item_id: string;
          added_at: string;
        }[]
      ).map((r) => ({
        id: r.id,
        profile: r.profile,
        playlistId: r.playlist_id,
        itemId: r.item_id,
        addedAt: r.added_at,
      }));
    },
    /** The song is in the playlist, or the playlist is gone: never tried again. */
    addDone(id: number): void {
      addDone.run(id);
    },
    remove(id: string): boolean {
      return remove.get(id) !== undefined;
    },
  };
}
export type RequestStore = ReturnType<typeof requestStore>;
