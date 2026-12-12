/**
 * The model fill-in for song tags (F77, ADR 0018). The websites (tags/service.ts) answer mood and
 * energy for some songs and nothing else; this job asks Claude Haiku, through one Message Batch per
 * run, for every song that has no model guess yet: moods, energy, era, language, vocal or
 * instrumental, explicit. Guesses are stored apart and only fill what the websites left empty
 * (`mergeTags`), never replace it.
 *
 * - Off with no `ANTHROPIC_API_KEY` (no source): nothing is sent and the status says so.
 * - A cap per run and per month, priced before sending; songs past it wait for the next run.
 * - The batch id is stored before polling, so a restart reads that batch back instead of paying
 *   for a second one.
 * - New songs from Ready are queued and go first in the next run.
 */
import type { SongTags, TagField, TagsAnswer, TagStatus } from '@renaissance/core';
import { z } from 'zod';

import type { JellyfinItem } from '../jellyfin/library.js';
import { normalize } from '../text.js';
import type { EnrichSong } from './prompt.js';
import { batchParams, costUsd, estimateUsd, ModelAnswer, toTags } from './prompt.js';
import type { BatchRequest, BatchSource } from './source.js';
import type { BatchResult, BatchRow, EnrichStore, ModelTags, QueuedSong } from './store.js';

export const POLL_MS = 60_000;
/** Queued songs that never reach the library are let go after this long. */
export const QUEUE_TTL_MS = 30 * 24 * 60 * 60_000;

type Song = JellyfinItem & { Genres?: string[]; ProductionYear?: number };

/** The envelope of one result line; the message itself is checked field by field below. */
const ResultLine = z.object({
  custom_id: z.string(),
  result: z.object({
    type: z.string(),
    message: z
      .object({
        stop_reason: z.string().nullable().optional(),
        content: z.array(z.object({ type: z.string(), text: z.string().optional() }).loose()),
        usage: z
          .object({ input_tokens: z.number().optional(), output_tokens: z.number().optional() })
          .loose()
          .optional(),
      })
      .loose()
      .optional(),
  }),
});

export const songKey = (artist: string, title: string): string =>
  `song:${normalize(artist)} - ${normalize(title)}`;

/**
 * Website tags first; a model guess fills only what they left empty, and the fields it filled are
 * listed in `guessed`.
 */
export function mergeTags(website: SongTags | undefined, model: ModelTags | undefined): SongTags {
  const out: SongTags = website
    ? { moods: website.moods, energy: website.energy }
    : { moods: [], energy: null };
  if (website?.era !== undefined) out.era = website.era;
  if (website?.language !== undefined) out.language = website.language;
  if (website?.vocal !== undefined) out.vocal = website.vocal;
  if (website?.explicit !== undefined) out.explicit = website.explicit;
  if (!model) return out;
  const guessed: TagField[] = [];
  if (out.moods.length === 0 && model.moods.length > 0) {
    out.moods = model.moods;
    guessed.push('moods');
  }
  if (out.energy === null && model.energy !== null) {
    out.energy = model.energy;
    guessed.push('energy');
  }
  if (out.era === undefined && model.era !== undefined) {
    out.era = model.era;
    guessed.push('era');
  }
  if (out.language === undefined && model.language !== undefined) {
    out.language = model.language;
    guessed.push('language');
  }
  if (out.vocal === undefined && model.vocal !== undefined) {
    out.vocal = model.vocal;
    guessed.push('vocal');
  }
  if (out.explicit === undefined && model.explicit !== undefined) {
    out.explicit = model.explicit;
    guessed.push('explicit');
  }
  if (guessed.length) out.guessed = guessed;
  return out;
}

export function enrichJob(deps: {
  library: {
    configured: boolean;
    allTracks(): Promise<Song[]>;
    lyrics(itemId: string): Promise<string | undefined>;
  };
  /** The website tags known so far (the tag service's answer). */
  website: () => TagsAnswer;
  store: EnrichStore;
  /** Undefined when the model is off (no key and no recorded answers). */
  source: BatchSource | undefined;
  model: string;
  caps: { runUsd: number; monthUsd: number; maxSongs: number };
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: {
    info(obj: Record<string, unknown>, msg: string): void;
    warn(obj: Record<string, unknown>, msg: string): void;
  };
}) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => new Date());
  const pollMs = deps.pollMs ?? POLL_MS;
  const mode = deps.source?.mode ?? 'off';
  let running: Promise<void> | null = null;
  /** The library ids from the last listing, so the status line needs no Jellyfin call. */
  let ids: string[] | null = null;
  let lastRun: TagStatus['lastRun'] = null;
  let saidOff = false;

  const none = (outcome: 'off' | 'capped' | 'nothing'): TagStatus['lastRun'] => ({
    at: now().toISOString(),
    outcome,
    sent: 0,
    stored: 0,
    malformed: 0,
    failed: 0,
    missing: 0,
    costUsd: 0,
  });

  const fromBatch = (b: BatchRow): TagStatus['lastRun'] =>
    b.result
      ? {
          at: b.endedAt ?? b.submittedAt,
          outcome: b.status === 'failed' ? 'failed' : 'ended',
          ...b.result,
        }
      : null;

  const isQueued = (song: Song, queued: QueuedSong[]): QueuedSong | undefined => {
    const rec =
      song.ProviderIds?.['MusicBrainzTrack'] ?? song.ProviderIds?.['MusicBrainzRecording'];
    const key = songKey(song.Artists?.[0] ?? song.AlbumArtist ?? '', song.Name);
    return queued.find((q) => (q.recordingId && q.recordingId === rec) || q.key === key);
  };

  async function toSong(song: Song): Promise<EnrichSong> {
    const lyrics = await deps.library.lyrics(song.Id).catch(() => undefined);
    return {
      id: song.Id,
      title: song.Name,
      artist: song.Artists?.[0] ?? song.AlbumArtist ?? '',
      album: song.Album,
      year: song.ProductionYear,
      genres: song.Genres,
      lyrics,
    };
  }

  const request = (s: EnrichSong): BatchRequest => ({
    custom_id: s.id,
    params: batchParams(deps.model, s),
    title: s.title,
    artist: s.artist,
  });

  /** Waits for the batch, reads every line back, stores what passes, and closes the batch row. */
  async function readBack(batch: BatchRow, songs: Song[], sent?: BatchRequest[]): Promise<void> {
    const source = deps.source!;
    while (!(await source.ended(batch.id))) await sleep(pollMs);
    const requests =
      sent ??
      (await Promise.all(
        songs.filter((s) => batch.items.includes(s.Id)).map(async (s) => request(await toSong(s))),
      ));
    const items = new Set(batch.items);
    const seen = new Set<string>();
    const result: BatchResult = {
      sent: batch.items.length,
      stored: 0,
      malformed: 0,
      failed: 0,
      missing: 0,
      costUsd: 0,
    };
    let input = 0;
    let output = 0;
    let calls = 0;
    const at = now().toISOString();
    for await (const line of source.results(batch.id, requests)) {
      const parsed = line.ok ? ResultLine.safeParse(line.value) : undefined;
      if (!parsed?.success) {
        result.malformed += 1;
        continue;
      }
      const { custom_id: id, result: r } = parsed.data;
      if (!items.has(id) || seen.has(id)) continue;
      seen.add(id);
      if (r.type !== 'succeeded' || !r.message) {
        result.failed += 1;
        continue;
      }
      calls += 1;
      input += r.message.usage?.input_tokens ?? 0;
      output += r.message.usage?.output_tokens ?? 0;
      result.costUsd += costUsd(r.message.usage ?? {});
      if (r.message.stop_reason === 'refusal') {
        result.failed += 1;
        continue;
      }
      const text = r.message.content.find((c) => c.type === 'text')?.text;
      let answer: unknown;
      try {
        answer = text === undefined ? undefined : JSON.parse(text);
      } catch {
        answer = undefined;
      }
      const checked = ModelAnswer.safeParse(answer);
      if (!checked.success) {
        result.malformed += 1;
        continue;
      }
      deps.store.setTags(id, toTags(checked.data), deps.model, batch.id, at);
      result.stored += 1;
    }
    result.missing = batch.items.length - seen.size;
    if (calls)
      deps.store.spend(batch.mode, at.slice(0, 10), {
        calls,
        input,
        output,
        costUsd: result.costUsd,
      });
    deps.store.endBatch(batch.id, 'ended', result, at);
    lastRun = fromBatch({ ...batch, status: 'ended', endedAt: at, result });
    const tagged = deps.store.tags();
    const queued = deps.store.queued();
    for (const s of songs) {
      if (!tagged.has(s.Id)) continue;
      const q = isQueued(s, queued);
      if (q) deps.store.unqueue(q.key);
    }
    deps.log?.info({ batch: batch.id, ...result }, 'model tagging read back');
  }

  async function pass(): Promise<void> {
    if (!deps.source) {
      lastRun = none('off');
      if (!saidOff) deps.log?.info({}, 'model tagging is off: no ANTHROPIC_API_KEY on the hub');
      saidOff = true;
      return;
    }
    if (!deps.library.configured) return;
    const songs = await deps.library.allTracks();
    ids = songs.map((s) => s.Id);
    deps.store.prune(new Date(now().getTime() - QUEUE_TTL_MS).toISOString());

    const open = deps.store.openBatch();
    if (open) {
      deps.log?.info({ batch: open.id }, 'model tagging resumes a batch sent before a restart');
      await readBack(open, songs);
      return;
    }

    const tagged = deps.store.tags();
    const queued = deps.store.queued();
    const todo = songs
      .filter((s) => !tagged.has(s.Id))
      .map((s, i) => ({ s, first: isQueued(s, queued) ? 0 : 1, i }))
      .sort((a, b) => a.first - b.first || a.i - b.i)
      .map((x) => x.s);
    if (!todo.length) {
      lastRun = none('nothing');
      return;
    }
    const month = now().toISOString().slice(0, 7);
    const budget = Math.min(
      deps.caps.runUsd,
      deps.caps.monthUsd - deps.store.monthSpend(deps.source.mode, month),
    );
    const picked: EnrichSong[] = [];
    let estimate = 0;
    for (const song of todo) {
      if (picked.length >= deps.caps.maxSongs) break;
      const s = await toSong(song);
      const price = estimateUsd(s);
      if (estimate + price > budget) break;
      picked.push(s);
      estimate += price;
    }
    if (!picked.length) {
      lastRun = none('capped');
      deps.log?.info({ waiting: todo.length }, 'model tagging is at its cost cap');
      return;
    }
    const requests = picked.map(request);
    const id = await deps.source.submit(requests);
    const batch: BatchRow = {
      id,
      mode: deps.source.mode,
      status: 'submitted',
      items: picked.map((s) => s.id),
      estimateUsd: estimate,
      submittedAt: now().toISOString(),
      endedAt: null,
      result: null,
    };
    deps.store.addBatch({
      id,
      mode: batch.mode,
      items: batch.items,
      estimateUsd: estimate,
      at: batch.submittedAt,
    });
    lastRun = { ...none('nothing')!, outcome: 'submitted', sent: picked.length };
    deps.log?.info(
      { batch: id, songs: picked.length, estimateUsd: Number(estimate.toFixed(4)) },
      'model tagging sent a batch',
    );
    await readBack(batch, songs, requests);
  }

  return {
    mode,
    /** Start a run unless one is going; resolves when it ends. */
    run(): Promise<void> {
      running ??= pass()
        .catch((error: unknown) => {
          deps.log?.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'model tagging failed; the next run tries again',
          );
          lastRun = { ...none('nothing')!, outcome: 'failed' };
        })
        .finally(() => {
          running = null;
        });
      return running;
    },
    /** A song reached Ready: it goes first in the next run. */
    queue(song: { title: string; artist: string; recordingId?: string | undefined }): void {
      deps.store.queue(
        {
          key: songKey(song.artist, song.title),
          title: song.title,
          artist: song.artist,
          recordingId: song.recordingId ?? null,
        },
        now().toISOString(),
      );
    },
    /** `GET /tags` with the model's guesses filled in under the website tags. */
    merged(): TagsAnswer {
      const site = deps.website();
      const model = deps.store.tags();
      const live = ids ? new Set(ids) : null;
      const out: Record<string, SongTags> = {};
      for (const id of new Set([...Object.keys(site.tags), ...model.keys()])) {
        if (live && !live.has(id)) continue;
        const tags = mergeTags(site.tags[id], model.get(id));
        if (tags.moods.length || tags.energy !== null || tags.guessed) out[id] = tags;
      }
      return { ...site, tags: out };
    },
    status(): TagStatus {
      const site = deps.website();
      const model = deps.store.tags();
      const all = ids ?? [...new Set([...Object.keys(site.tags), ...model.keys()])];
      let website = 0;
      let guessed = 0;
      let untagged = 0;
      for (const id of all) {
        const w = site.tags[id];
        const hasSite = w !== undefined && (w.moods.length > 0 || w.energy !== null);
        if (hasSite) website += 1;
        if (model.has(id)) guessed += 1;
        if (!hasSite && !model.has(id)) untagged += 1;
      }
      const last =
        lastRun ??
        (() => {
          const b = deps.store.lastBatch();
          return b ? fromBatch(b) : null;
        })();
      return {
        mode,
        total: Math.max(all.length, site.total),
        website,
        guessed,
        untagged,
        queued: deps.store.queued().length,
        running: running !== null,
        monthCostUsd:
          mode === 'off' ? 0 : deps.store.monthSpend(mode, now().toISOString().slice(0, 7)),
        monthCapUsd: deps.caps.monthUsd,
        lastRun: mode === 'off' ? none('off') : last,
      };
    },
  };
}
export type EnrichJob = ReturnType<typeof enrichJob>;
