/**
 * The household database (ADR 0009): one SQLite file through `node:sqlite`, no native build step, so
 * the Alpine image needs nothing extra. Migrations are code, run in order at start, each once.
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const migrations: readonly string[] = [
  `
  CREATE TABLE profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    mode TEXT NOT NULL DEFAULT 'simple' CHECK (mode IN ('simple', 'advanced')),
    language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'gu')),
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );
  CREATE TABLE collection (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile TEXT NOT NULL REFERENCES profiles(id),
    item TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('track', 'album')),
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT,
    added_by TEXT NOT NULL,
    added_at TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('request', 'add', 'import', 'favourite')),
    UNIQUE (profile, item)
  );
  CREATE TABLE requests (
    id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('track', 'album')),
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT,
    recording_id TEXT,
    release_group_id TEXT,
    release_id TEXT,
    artist_id TEXT,
    duration REAL,
    requested_by TEXT NOT NULL REFERENCES profiles(id),
    status TEXT NOT NULL,
    reason TEXT,
    detail TEXT,
    progress_done INTEGER,
    progress_total INTEGER,
    steps TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX requests_by_profile ON requests (requested_by, seq DESC);
  CREATE TABLE rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile TEXT NOT NULL REFERENCES profiles(id),
    text TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE usage (
    profile TEXT NOT NULL,
    day TEXT NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (profile, day)
  );
  CREATE TABLE cache (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
  // 2: the downloaded file's Soulseek path, so a failed import can be retried without a new download.
  `ALTER TABLE requests ADD COLUMN source_file TEXT;`,
  // 3: progress in a shape the apps can word (songs or percent, with an estimate), DESIGN.md rule 9.
  `ALTER TABLE requests ADD COLUMN progress_unit TEXT;
   ALTER TABLE requests ADD COLUMN progress_eta INTEGER;
   UPDATE requests SET status = 'cancelled', reason = NULL WHERE status = 'failed' AND reason = 'cancelled';`,
  // 4: what the catalogue matched when it differs from what was typed, and the profiles who asked
  // for the same thing while it was on its way (they get Ready and the item too).
  `ALTER TABLE requests ADD COLUMN matched_title TEXT;
   ALTER TABLE requests ADD COLUMN matched_artist TEXT;
   CREATE TABLE request_watchers (
     request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE,
     profile TEXT NOT NULL REFERENCES profiles(id),
     added_at TEXT NOT NULL,
     PRIMARY KEY (request_id, profile)
   );
   CREATE INDEX request_watchers_by_profile ON request_watchers (profile);`,
  // 5: the release the file lands on when it is not the album asked for, and when the request
  // last entered `requested` (a retry sets it; the album deadline runs from it, not from a step
  // the cap could drop).
  `ALTER TABLE requests ADD COLUMN matched_album TEXT;
   ALTER TABLE requests ADD COLUMN requested_at TEXT;`,
  // The parked files already handed to Lidarr for an album request, as JSON ({path: "sent" |
  // "kept"}), so a restart never hands the same file over twice (production AE).
  `ALTER TABLE requests ADD COLUMN filed_paths TEXT;`,
  // Discover (F88): artists a profile turned down, kept out of its similar-artist rows for good.
  `CREATE TABLE discover_hidden (
     profile TEXT NOT NULL,
     artist_id TEXT NOT NULL,
     name TEXT NOT NULL,
     hidden_at TEXT NOT NULL,
     PRIMARY KEY (profile, artist_id)
   );`,
  // Discover downloads (F88): `discover` for a song fetched in the background so it plays at once,
  // `discover-kept` once someone played, favourited or listed it; NULL for a person's own ask.
  `ALTER TABLE requests ADD COLUMN origin TEXT;`,
  // The error log: problems the player reported and the hub's own warnings and errors, newest kept.
  `CREATE TABLE error_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at TEXT NOT NULL,
     source TEXT NOT NULL,
     level TEXT NOT NULL,
     kind TEXT NOT NULL,
     message TEXT NOT NULL,
     who TEXT,
     detail TEXT
   );
   CREATE INDEX error_log_by_at ON error_log (at);`,
  // Scrobbling (F60): each profile's Last.fm and ListenBrainz connection (the credential sealed,
  // scrobble/sealer.ts), its own on/off switch, the queue of scrobbles still to send, and the ones
  // sent in the last two weeks so the same play is never counted twice.
  `CREATE TABLE scrobble_accounts (
     profile TEXT NOT NULL REFERENCES profiles(id),
     service TEXT NOT NULL CHECK (service IN ('lastfm', 'listenbrainz')),
     user_name TEXT NOT NULL,
     credential TEXT NOT NULL,
     connected_at TEXT NOT NULL,
     last_scrobble_at TEXT,
     last_scrobble TEXT,
     error TEXT,
     error_at TEXT,
     PRIMARY KEY (profile, service)
   );
   CREATE TABLE scrobble_settings (
     profile TEXT PRIMARY KEY REFERENCES profiles(id),
     enabled INTEGER NOT NULL
   );
   CREATE TABLE scrobble_queue (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     profile TEXT NOT NULL REFERENCES profiles(id),
     service TEXT NOT NULL,
     item TEXT NOT NULL,
     song TEXT NOT NULL,
     listened_at INTEGER NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     next_attempt_at INTEGER NOT NULL,
     last_error TEXT,
     created_at TEXT NOT NULL,
     UNIQUE (profile, service, item, listened_at)
   );
   CREATE INDEX scrobble_queue_due ON scrobble_queue (next_attempt_at);
   CREATE TABLE scrobble_sent (
     profile TEXT NOT NULL,
     service TEXT NOT NULL,
     item TEXT NOT NULL,
     listened_at INTEGER NOT NULL,
     sent_at INTEGER NOT NULL,
     PRIMARY KEY (profile, service, item, listened_at)
   );`,
];

/** The database file cannot be opened, written or migrated: a read-only volume, a full disk, a bad path. */
export class DatabaseUnavailableError extends Error {
  readonly path: string;
  constructor(path: string, cause: unknown) {
    super(
      `The hub's database at ${path} cannot be used: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = 'DatabaseUnavailableError';
    this.path = path;
  }
}

export function openDatabase(path: string): DatabaseSync {
  try {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    migrate(db);
    return db;
  } catch (error) {
    throw new DatabaseUnavailableError(path, error);
  }
}

/** Applies every migration past the stored version; returns how many ran. */
export function migrate(db: DatabaseSync): number {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version').get() as
    { version: number } | undefined;
  let version = row?.version ?? 0;
  if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
  let ran = 0;
  while (version < migrations.length) {
    const sql = migrations[version];
    if (sql === undefined) break;
    db.exec('BEGIN');
    try {
      db.exec(sql);
      version += 1;
      db.prepare('UPDATE schema_version SET version = ?').run(version);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    ran += 1;
  }
  return ran;
}
