/**
 * Library care's findings and log (F83) in the household database. A finding keeps its id across
 * scans (core `detect` derives it from the items), so an ignored one stays ignored and an applied one
 * keeps its undo data until it is undone.
 */
import type { DatabaseSync } from 'node:sqlite';

import { CareFinding } from '@renaissance/core/care';
import type {
  CareFinding as CareFindingT,
  CareKind,
  CareLogAction,
  CareLogEntry,
  CareRecord,
  CareStatus,
} from '@renaissance/core/care';

/** How many log rows are kept; older ones go as new ones arrive. */
export const CARE_LOG_KEEP = 1000;

/** What an applied fix replaced, so Undo can put it back. */
export interface CareUndo {
  /** Per item, the Jellyfin fields the fix wrote and their values before it. */
  items: { id: string; before: Record<string, unknown> }[];
  /** A cover fix: the album whose downloaded cover Undo removes. */
  cover?: string;
  /** The cover's image tag right after the download; Undo leaves a cover with another tag. */
  coverTag?: string;
  /** A hide fix: the copies that carry the hidden tag. */
  hidden?: string[];
}

interface Row {
  id: string;
  kind: string;
  body: string;
  status: CareStatus;
  undo: string | null;
  applied_by: string | null;
  found_at: string;
  updated_at: string;
}

export function careStore(db: DatabaseSync, now: () => Date = () => new Date()) {
  const all = db.prepare('SELECT * FROM care_findings ORDER BY found_at, id');
  const one = db.prepare('SELECT * FROM care_findings WHERE id = ?');
  const insert = db.prepare(
    'INSERT INTO care_findings (id, kind, body, status, found_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const setBody = db.prepare('UPDATE care_findings SET body = ?, updated_at = ? WHERE id = ?');
  const setStatus = db.prepare(
    'UPDATE care_findings SET status = ?, undo = ?, applied_by = ?, updated_at = ? WHERE id = ?',
  );
  const drop = db.prepare('DELETE FROM care_findings WHERE id = ?');
  const log = db.prepare(
    'INSERT INTO care_log (at, who, action, finding, kind, title, count) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const prune = db.prepare(
    'DELETE FROM care_log WHERE id <= (SELECT id FROM care_log ORDER BY id DESC LIMIT 1 OFFSET ?)',
  );
  const recent = db.prepare(
    'SELECT id, at, who, action, finding, kind, title, count FROM care_log ORDER BY id DESC LIMIT ?',
  );
  const lastScan = db.prepare(
    "SELECT at FROM care_log WHERE action = 'scan' ORDER BY id DESC LIMIT 1",
  );

  const toRecord = (row: Row): CareRecord => {
    // A row from an older hub that no longer fits the shape is skipped by the caller.
    const finding = CareFinding.parse(JSON.parse(row.body));
    return {
      ...finding,
      status: row.status,
      foundAt: row.found_at,
      updatedAt: row.updated_at,
      ...(row.applied_by ? { appliedBy: row.applied_by } : {}),
    };
  };
  const rows = () => all.all() as unknown as Row[];

  return {
    list(): CareRecord[] {
      const out: CareRecord[] = [];
      for (const row of rows()) {
        try {
          out.push(toRecord(row));
        } catch {
          /* an unreadable row is left out */
        }
      }
      return out;
    },
    get(id: string): { record: CareRecord; undo: CareUndo | null } | undefined {
      const row = one.get(id) as unknown as Row | undefined;
      if (!row) return undefined;
      return {
        record: toRecord(row),
        undo: row.undo ? (JSON.parse(row.undo) as CareUndo) : null,
      };
    },
    /**
     * A scan's answer: new findings are added, open ones take the fresh proposal, open ones no longer
     * found are dropped (fixed outside the app). Ignored and applied ones stay as they are.
     */
    merge(found: readonly CareFindingT[]): { added: number; open: number } {
      const at = now().toISOString();
      const fresh = new Map(found.map((f) => [f.id, f]));
      let added = 0;
      db.exec('BEGIN');
      try {
        for (const row of rows()) {
          const next = fresh.get(row.id);
          if (row.status === 'open' && !next) drop.run(row.id);
          else if (next && row.status !== 'applied') setBody.run(JSON.stringify(next), at, row.id);
          fresh.delete(row.id);
        }
        for (const f of fresh.values()) {
          insert.run(f.id, f.kind, JSON.stringify(f), 'open', at, at);
          added += 1;
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      return { added, open: rows().filter((r) => r.status === 'open').length };
    },
    setStatus(
      id: string,
      status: CareStatus,
      extra: { undo?: CareUndo | null; by?: string | null } = {},
    ): void {
      setStatus.run(
        status,
        extra.undo ? JSON.stringify(extra.undo) : null,
        extra.by ?? null,
        now().toISOString(),
        id,
      );
    },
    openCount(): number {
      return rows().filter((r) => r.status === 'open').length;
    },
    log(entry: {
      /** When it happened; now by default. */
      at?: string | undefined;
      who?: string | undefined;
      action: CareLogAction;
      finding?: string | undefined;
      kind?: CareKind | undefined;
      title?: string | undefined;
      count?: number | undefined;
    }): void {
      log.run(
        entry.at ?? now().toISOString(),
        entry.who ?? null,
        entry.action,
        entry.finding ?? null,
        entry.kind ?? null,
        entry.title?.slice(0, 300) ?? null,
        entry.count ?? null,
      );
      prune.run(CARE_LOG_KEEP);
    },
    recentLog(limit = 100): CareLogEntry[] {
      const got = recent.all(Math.max(1, Math.min(Math.trunc(limit), 500))) as unknown as {
        id: number;
        at: string;
        who: string | null;
        action: CareLogAction;
        finding: string | null;
        kind: CareKind | null;
        title: string | null;
        count: number | null;
      }[];
      return got.map((r) => ({
        id: r.id,
        at: r.at,
        action: r.action,
        ...(r.who ? { who: r.who } : {}),
        ...(r.finding ? { finding: r.finding } : {}),
        ...(r.kind ? { kind: r.kind } : {}),
        ...(r.title ? { title: r.title } : {}),
        ...(r.count !== null ? { count: r.count } : {}),
      }));
    },
    /** When the last scan finished; undefined before the first. */
    lastScanAt(): Date | undefined {
      const row = lastScan.get() as unknown as { at: string } | undefined;
      return row ? new Date(row.at) : undefined;
    },
  };
}
export type CareStore = ReturnType<typeof careStore>;
