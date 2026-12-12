/**
 * The scrobbling tables (F60): connections, the per-profile switch, the queue and the recent sends.
 * Credentials arrive here sealed and leave sealed; this module never sees them in the clear.
 */
import type { DatabaseSync } from 'node:sqlite';

import { ScrobbleSong } from '@renaissance/core/scrobble';
import type { ScrobbleErrorCode, ScrobbleService } from '@renaissance/core/scrobble';

export interface AccountRow {
  profile: string;
  service: ScrobbleService;
  userName: string;
  /** Sealed; open it with the sealer and the context `profile:service`. */
  credential: string;
  connectedAt: string;
  lastScrobbleAt?: string;
  lastScrobble?: string;
  error?: ScrobbleErrorCode;
  errorAt?: string;
}

export interface QueueRow {
  id: number;
  profile: string;
  service: ScrobbleService;
  item: string;
  song: ScrobbleSong;
  listenedAt: number;
  attempts: number;
  nextAttemptAt: number;
}

/** Two reports of one song within this many seconds of each other are one play (two tabs, a retry). */
export const DUPLICATE_WINDOW_S = 30;

interface RawAccount {
  profile: string;
  service: ScrobbleService;
  user_name: string;
  credential: string;
  connected_at: string;
  last_scrobble_at: string | null;
  last_scrobble: string | null;
  error: string | null;
  error_at: string | null;
}

interface RawQueue {
  id: number;
  profile: string;
  service: ScrobbleService;
  item: string;
  song: string;
  listened_at: number;
  attempts: number;
  next_attempt_at: number;
}

const toAccount = (r: RawAccount): AccountRow => ({
  profile: r.profile,
  service: r.service,
  userName: r.user_name,
  credential: r.credential,
  connectedAt: r.connected_at,
  ...(r.last_scrobble_at ? { lastScrobbleAt: r.last_scrobble_at } : {}),
  ...(r.last_scrobble ? { lastScrobble: r.last_scrobble } : {}),
  ...(r.error ? { error: r.error as ScrobbleErrorCode } : {}),
  ...(r.error_at ? { errorAt: r.error_at } : {}),
});

const toQueue = (r: RawQueue): QueueRow | null => {
  let song: ScrobbleSong;
  try {
    song = ScrobbleSong.parse(JSON.parse(r.song));
  } catch {
    return null;
  }
  return {
    id: r.id,
    profile: r.profile,
    service: r.service,
    item: r.item,
    song,
    listenedAt: r.listened_at,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at,
  };
};

export function scrobbleStore(db: DatabaseSync) {
  const s = {
    account: db.prepare('SELECT * FROM scrobble_accounts WHERE profile = ? AND service = ?'),
    accounts: db.prepare('SELECT * FROM scrobble_accounts WHERE profile = ?'),
    upsertAccount: db.prepare(`
      INSERT INTO scrobble_accounts (profile, service, user_name, credential, connected_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (profile, service) DO UPDATE SET user_name = excluded.user_name,
        credential = excluded.credential, connected_at = excluded.connected_at,
        error = NULL, error_at = NULL`),
    deleteAccount: db.prepare('DELETE FROM scrobble_accounts WHERE profile = ? AND service = ?'),
    setError: db.prepare(
      'UPDATE scrobble_accounts SET error = ?, error_at = ? WHERE profile = ? AND service = ?',
    ),
    setSent: db.prepare(`UPDATE scrobble_accounts SET last_scrobble_at = ?, last_scrobble = ?,
      error = NULL, error_at = NULL WHERE profile = ? AND service = ?`),
    enabled: db.prepare('SELECT enabled FROM scrobble_settings WHERE profile = ?'),
    setEnabled: db.prepare(`INSERT INTO scrobble_settings (profile, enabled) VALUES (?, ?)
      ON CONFLICT (profile) DO UPDATE SET enabled = excluded.enabled`),
    near: db.prepare(`
      SELECT 1 FROM scrobble_queue WHERE profile = ? AND service = ? AND item = ?
        AND listened_at BETWEEN ? AND ?
      UNION ALL
      SELECT 1 FROM scrobble_sent WHERE profile = ? AND service = ? AND item = ?
        AND listened_at BETWEEN ? AND ?
      LIMIT 1`),
    enqueue: db.prepare(`
      INSERT OR IGNORE INTO scrobble_queue
        (profile, service, item, song, listened_at, attempts, next_attempt_at, created_at)
      VALUES (?, ?, ?, ?, ?, 0, ?, ?)`),
    due: db.prepare(
      'SELECT * FROM scrobble_queue WHERE next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT ?',
    ),
    count: db.prepare('SELECT COUNT(*) AS n FROM scrobble_queue WHERE profile = ?'),
    remove: db.prepare('DELETE FROM scrobble_queue WHERE id = ?'),
    retry: db.prepare(
      'UPDATE scrobble_queue SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE id = ?',
    ),
    hold: db.prepare(
      'UPDATE scrobble_queue SET next_attempt_at = ?, last_error = ? WHERE profile = ? AND service = ?',
    ),
    release: db.prepare(
      'UPDATE scrobble_queue SET next_attempt_at = ?, attempts = 0 WHERE profile = ? AND service = ?',
    ),
    dropService: db.prepare('DELETE FROM scrobble_queue WHERE profile = ? AND service = ?'),
    recordSent: db.prepare(`INSERT OR IGNORE INTO scrobble_sent
      (profile, service, item, listened_at, sent_at) VALUES (?, ?, ?, ?, ?)`),
    pruneSent: db.prepare('DELETE FROM scrobble_sent WHERE sent_at < ?'),
    dropOld: db.prepare('DELETE FROM scrobble_queue WHERE listened_at < ?'),
  };

  return {
    account(profile: string, service: ScrobbleService): AccountRow | undefined {
      const row = s.account.get(profile, service) as unknown as RawAccount | undefined;
      return row ? toAccount(row) : undefined;
    },
    accounts(profile: string): AccountRow[] {
      return (s.accounts.all(profile) as unknown as RawAccount[]).map(toAccount);
    },
    connect(profile: string, service: ScrobbleService, userName: string, sealed: string): void {
      s.upsertAccount.run(profile, service, userName, sealed, new Date().toISOString());
    },
    disconnect(profile: string, service: ScrobbleService): void {
      db.exec('BEGIN');
      try {
        s.deleteAccount.run(profile, service);
        s.dropService.run(profile, service);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    setError(profile: string, service: ScrobbleService, code: ScrobbleErrorCode): void {
      s.setError.run(code, new Date().toISOString(), profile, service);
    },
    enabled(profile: string): boolean {
      const row = s.enabled.get(profile) as { enabled: number } | undefined;
      return row ? row.enabled === 1 : true;
    },
    setEnabled(profile: string, enabled: boolean): void {
      s.setEnabled.run(profile, enabled ? 1 : 0);
    },
    /** True when this play (or one within the duplicate window) is queued or was sent. */
    isDuplicate(profile: string, service: ScrobbleService, item: string, at: number): boolean {
      const lo = at - DUPLICATE_WINDOW_S;
      const hi = at + DUPLICATE_WINDOW_S;
      return (
        s.near.get(profile, service, item, lo, hi, profile, service, item, lo, hi) !== undefined
      );
    },
    enqueue(
      profile: string,
      service: ScrobbleService,
      song: ScrobbleSong,
      listenedAt: number,
      nowMs: number,
    ): boolean {
      const res = s.enqueue.run(
        profile,
        service,
        song.id,
        JSON.stringify(song),
        listenedAt,
        nowMs,
        new Date(nowMs).toISOString(),
      );
      return Number(res.changes) > 0;
    },
    due(nowMs: number, limit: number): QueueRow[] {
      const rows = s.due.all(nowMs, limit) as unknown as RawQueue[];
      const out: QueueRow[] = [];
      for (const raw of rows) {
        const row = toQueue(raw);
        if (row) out.push(row);
        else s.remove.run(raw.id); // a row that no longer parses can never be sent
      }
      return out;
    },
    queued(profile: string): number {
      return Number((s.count.get(profile) as { n: number }).n);
    },
    /** Sent: off the queue, onto the recent sends, and the account's "last scrobble". */
    sent(row: QueueRow, nowMs: number): void {
      db.exec('BEGIN');
      try {
        s.remove.run(row.id);
        s.recordSent.run(row.profile, row.service, row.item, row.listenedAt, nowMs);
        s.setSent.run(
          new Date(nowMs).toISOString(),
          `${row.song.title} — ${row.song.artist}`,
          row.profile,
          row.service,
        );
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    drop(id: number): void {
      s.remove.run(id);
    },
    retry(id: number, nextAttemptAt: number, error: ScrobbleErrorCode): void {
      s.retry.run(nextAttemptAt, error, id);
    },
    /** Every queued row of the account waits until it is connected again. */
    hold(profile: string, service: ScrobbleService, until: number, error: ScrobbleErrorCode): void {
      s.hold.run(until, error, profile, service);
    },
    /** Connected again: the held rows go at the next pass. */
    release(profile: string, service: ScrobbleService, nowMs: number): void {
      s.release.run(nowMs, profile, service);
    },
    /** Rows past the services' two-week limit, and send records older than that, go. */
    prune(nowMs: number, maxAgeS: number): number {
      const cutoff = Math.floor(nowMs / 1000) - maxAgeS;
      s.pruneSent.run(nowMs - maxAgeS * 1000);
      return Number(s.dropOld.run(cutoff).changes);
    },
  };
}
export type ScrobbleStore = ReturnType<typeof scrobbleStore>;
