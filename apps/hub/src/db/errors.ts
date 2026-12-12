import type { DatabaseSync } from 'node:sqlite';

import { redactLogRow, redactText, redactValue } from '@renaissance/core';
import type { ErrorLogRow } from '@renaissance/core';

/** How many rows the log keeps; older ones are dropped as new ones arrive. */
export const ERROR_LOG_KEEP = 2000;

export interface ErrorLogInput {
  source: 'web' | 'hub';
  level: 'warn' | 'error';
  kind: string;
  message: string;
  who?: string;
  detail?: Record<string, unknown>;
  at?: string;
}

/**
 * The error log: what the player reported (`POST /log`) and the hub's own warnings and errors.
 * Read in the player's Settings, or with `GET /log`. Tokens, keys and passwords are taken out of the
 * message and detail before a row is stored, and again as rows are read, for rows kept before that.
 */
export function errorLog(db: DatabaseSync, now: () => Date = () => new Date()) {
  const insert = db.prepare(
    'INSERT INTO error_log (at, source, level, kind, message, who, detail) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const prune = db.prepare(
    'DELETE FROM error_log WHERE id <= (SELECT id FROM error_log ORDER BY id DESC LIMIT 1 OFFSET ?)',
  );
  const recent = db.prepare(
    'SELECT id, at, source, level, kind, message, who, detail FROM error_log ORDER BY id DESC LIMIT ?',
  );
  let added = 0;
  return {
    add(entry: ErrorLogInput): void {
      let detail: string | null = null;
      if (entry.detail) {
        try {
          detail = JSON.stringify(redactValue(entry.detail)).slice(0, 4000);
        } catch {
          detail = null;
        }
      }
      insert.run(
        entry.at ?? now().toISOString(),
        entry.source,
        entry.level,
        entry.kind.slice(0, 40),
        redactText(entry.message).slice(0, 500),
        entry.who ?? null,
        detail,
      );
      added += 1;
      if (added % 50 === 0) prune.run(ERROR_LOG_KEEP);
    },
    list(limit = 200): ErrorLogRow[] {
      const rows = recent.all(Math.max(1, Math.min(limit, 1000))) as unknown as {
        id: number;
        at: string;
        source: 'web' | 'hub';
        level: 'warn' | 'error';
        kind: string;
        message: string;
        who: string | null;
        detail: string | null;
      }[];
      return rows.map((r) => {
        const row: ErrorLogRow = {
          id: r.id,
          at: r.at,
          source: r.source,
          level: r.level,
          kind: r.kind,
          message: r.message,
        };
        if (r.who) row.who = r.who;
        if (r.detail) {
          try {
            row.detail = JSON.parse(r.detail) as Record<string, unknown>;
          } catch {
            /* a cut-off detail is left out */
          }
        }
        return redactLogRow(row);
      });
    },
  };
}
export type ErrorLog = ReturnType<typeof errorLog>;
