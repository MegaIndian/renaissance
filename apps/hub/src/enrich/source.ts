/**
 * Where a batch goes (ADR 0018): Anthropic's Message Batches API, or a folder of recorded batch
 * results (`RENAISSANCE_ENRICH_RECORDED`) that is replayed instead, so tests and a judge see tags
 * appear without a key. Both hand the job raw result lines; the job checks every one.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import Anthropic from '@anthropic-ai/sdk';

import { normalize } from '../text.js';
import type { batchParams } from './prompt.js';

export interface BatchRequest {
  custom_id: string;
  params: ReturnType<typeof batchParams>;
  /** For recorded mode only: lets a fixture name the song instead of the server's item id. */
  title: string;
  artist: string;
}

/** One line of the results file: parsed JSON, or the raw text when it is not JSON. */
export type ResultLine = { ok: true; value: unknown } | { ok: false; raw: string };

export interface BatchSource {
  mode: 'recorded' | 'live';
  submit(requests: BatchRequest[]): Promise<string>;
  /** True once every request has an answer (or the batch was cancelled or expired). */
  ended(id: string): Promise<boolean>;
  /** `requests` is what the batch sent, rebuilt from the database after a restart. */
  results(id: string, requests: BatchRequest[]): AsyncIterable<ResultLine>;
}

/** The live source. Created only with a key; the job never builds it otherwise. */
export function anthropicSource(options: { apiKey: string }): BatchSource {
  const client = new Anthropic({ apiKey: options.apiKey, maxRetries: 2 });
  return {
    mode: 'live',
    async submit(requests) {
      const batch = await client.messages.batches.create({
        requests: requests.map((r) => ({ custom_id: r.custom_id, params: r.params })),
      });
      return batch.id;
    },
    async ended(id) {
      const batch = await client.messages.batches.retrieve(id);
      return batch.processing_status === 'ended';
    },
    async *results(id) {
      for await (const line of await client.messages.batches.results(id))
        yield { ok: true, value: line };
    },
  };
}

const songKey = (artist: string, title: string) => `${normalize(artist)} - ${normalize(title)}`;

/**
 * Replays `*.jsonl` files from a folder, in name order, as the results of every batch sent. Each line
 * is one result in the API's shape (`{custom_id, result}`); `custom_id` is the item id or
 * "Artist - Title", so one set of fixtures fits any server holding those songs. A song no line
 * names gets no result (a partial batch); a line that is not JSON is passed on as such.
 */
export function recordedSource(dir: string): BatchSource {
  let n = 0;
  return {
    mode: 'recorded',
    async submit(requests) {
      n += 1;
      return `recorded_${Date.now().toString(36)}_${n}_${requests.length}`;
    },
    async ended() {
      return true;
    },
    async *results(_id, requests) {
      const byKey = new Map<string, string>();
      for (const r of requests) {
        byKey.set(r.custom_id, r.custom_id);
        byKey.set(songKey(r.artist, r.title), r.custom_id);
      }
      const seen = new Set<string>();
      const files = readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .sort();
      for (const file of files) {
        for (const raw of readFileSync(join(dir, file), 'utf8').split(/\r?\n/)) {
          if (!raw.trim()) continue;
          let value: unknown;
          try {
            value = JSON.parse(raw);
          } catch {
            yield { ok: false, raw };
            continue;
          }
          const named =
            typeof value === 'object' && value !== null
              ? (value as { custom_id?: unknown }).custom_id
              : undefined;
          if (typeof named !== 'string') {
            yield { ok: true, value };
            continue;
          }
          const parts = named.split(' - ');
          const id =
            byKey.get(named) ??
            (parts.length >= 2
              ? byKey.get(songKey(parts[0]!, parts.slice(1).join(' - ')))
              : undefined);
          // Lines for songs this batch did not send are someone else's answers: skipped.
          if (!id || seen.has(id)) continue;
          seen.add(id);
          yield { ok: true, value: { ...(value as object), custom_id: id } };
        }
      }
    },
  };
}
