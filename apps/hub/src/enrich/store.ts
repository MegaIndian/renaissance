/**
 * The model fill-in's tables (ADR 0018): guesses per song, the Message Batches sent, new songs
 * waiting, and the spend, which goes in the household `usage` table under one profile so the month's
 * total is one query.
 */
import type { DatabaseSync } from 'node:sqlite';

import type { SongTags } from '@renaissance/core';

/** The `usage.profile` the fill-in's spend is kept under; replayed batches cost nothing real. */
export const ENRICH_USAGE_PROFILE = {
  live: 'hub:enrich',
  recorded: 'hub:enrich:recorded',
} as const;

export type ModelTags = Omit<SongTags, 'guessed'>;

export interface BatchResult {
  sent: number;
  stored: number;
  malformed: number;
  failed: number;
  missing: number;
  costUsd: number;
}

export interface BatchRow {
  id: string;
  mode: 'recorded' | 'live';
  status: 'submitted' | 'ended' | 'failed';
  items: string[];
  estimateUsd: number;
  submittedAt: string;
  endedAt: string | null;
  result: BatchResult | null;
}

export interface QueuedSong {
  key: string;
  title: string;
  artist: string;
  recordingId: string | null;
}

interface RawBatch {
  id: string;
  mode: 'recorded' | 'live';
  status: 'submitted' | 'ended' | 'failed';
  items: string;
  estimate_usd: number;
  submitted_at: string;
  ended_at: string | null;
  result: string | null;
}

const toBatch = (r: RawBatch): BatchRow => ({
  id: r.id,
  mode: r.mode,
  status: r.status,
  items: JSON.parse(r.items) as string[],
  estimateUsd: r.estimate_usd,
  submittedAt: r.submitted_at,
  endedAt: r.ended_at,
  result: r.result ? (JSON.parse(r.result) as BatchResult) : null,
});

export function enrichStore(db: DatabaseSync) {
  const putTags = db.prepare(
    `INSERT INTO model_tags (item_id, tags, model, batch_id, tagged_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (item_id) DO UPDATE SET tags = excluded.tags, model = excluded.model,
       batch_id = excluded.batch_id, tagged_at = excluded.tagged_at`,
  );
  const allTags = db.prepare('SELECT item_id, tags FROM model_tags');
  const addBatch = db.prepare(
    `INSERT INTO tag_batches (id, mode, status, items, estimate_usd, submitted_at)
     VALUES (?, ?, 'submitted', ?, ?, ?)`,
  );
  const endBatch = db.prepare(
    'UPDATE tag_batches SET status = ?, ended_at = ?, result = ? WHERE id = ?',
  );
  const lastBatch = db.prepare(
    "SELECT * FROM tag_batches WHERE status != 'submitted' ORDER BY ended_at DESC LIMIT 1",
  );
  const prune = db.prepare('DELETE FROM tag_queue WHERE added_at < ?');
  const openBatch = db.prepare(
    "SELECT * FROM tag_batches WHERE status = 'submitted' ORDER BY submitted_at LIMIT 1",
  );
  const queue = db.prepare(
    `INSERT INTO tag_queue (key, title, artist, recording_id, added_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (key) DO NOTHING`,
  );
  const queued = db.prepare('SELECT key, title, artist, recording_id FROM tag_queue');
  const unqueue = db.prepare('DELETE FROM tag_queue WHERE key = ?');
  const spend = db.prepare(
    `INSERT INTO usage (profile, day, calls, input_tokens, output_tokens, cost_usd)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (profile, day) DO UPDATE SET calls = calls + excluded.calls,
       input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       cost_usd = cost_usd + excluded.cost_usd`,
  );
  const monthSpend = db.prepare(
    'SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage WHERE profile = ? AND day LIKE ?',
  );

  return {
    setTags(itemId: string, tags: ModelTags, model: string, batchId: string, at: string): void {
      putTags.run(itemId, JSON.stringify(tags), model, batchId, at);
    },
    tags(): Map<string, ModelTags> {
      const out = new Map<string, ModelTags>();
      for (const row of allTags.all() as unknown as { item_id: string; tags: string }[])
        out.set(row.item_id, JSON.parse(row.tags) as ModelTags);
      return out;
    },
    addBatch(row: {
      id: string;
      mode: 'recorded' | 'live';
      items: string[];
      estimateUsd: number;
      at: string;
    }): void {
      addBatch.run(row.id, row.mode, JSON.stringify(row.items), row.estimateUsd, row.at);
    },
    endBatch(id: string, status: 'ended' | 'failed', result: BatchResult, at: string): void {
      endBatch.run(status, at, JSON.stringify(result), id);
    },
    /** The batch sent before a restart and not yet read back, if any. */
    openBatch(): BatchRow | undefined {
      const row = openBatch.get() as unknown as RawBatch | undefined;
      return row ? toBatch(row) : undefined;
    },
    /** The newest batch read back, for the status line after a restart. */
    lastBatch(): BatchRow | undefined {
      const row = lastBatch.get() as unknown as RawBatch | undefined;
      return row ? toBatch(row) : undefined;
    },
    /** New songs that never turned up in the library by `before` are let go. */
    prune(before: string): void {
      prune.run(before);
    },
    queue(song: QueuedSong, at: string): void {
      queue.run(song.key, song.title, song.artist, song.recordingId, at);
    },
    queued(): QueuedSong[] {
      return (
        queued.all() as unknown as {
          key: string;
          title: string;
          artist: string;
          recording_id: string | null;
        }[]
      ).map((r) => ({ key: r.key, title: r.title, artist: r.artist, recordingId: r.recording_id }));
    },
    unqueue(key: string): void {
      unqueue.run(key);
    },
    /** Adds to today's row of the fill-in's spend. */
    spend(
      mode: 'recorded' | 'live',
      day: string,
      usage: { calls: number; input: number; output: number; costUsd: number },
    ): void {
      spend.run(
        ENRICH_USAGE_PROFILE[mode],
        day,
        usage.calls,
        usage.input,
        usage.output,
        usage.costUsd,
      );
    },
    /** Spent in the month `yyyy-mm`, in US dollars. */
    monthSpend(mode: 'recorded' | 'live', month: string): number {
      const row = monthSpend.get(ENRICH_USAGE_PROFILE[mode], `${month}-%`) as unknown as {
        total: number;
      };
      return row.total;
    },
  };
}
export type EnrichStore = ReturnType<typeof enrichStore>;
