import { fileURLToPath } from 'node:url';

import { TagStatus, TagsAnswer } from '@renaissance/core';
import type { SongTags } from '@renaissance/core';
import { describe, expect, it } from 'vitest';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import { loadConfig, describe as describeConfig } from '../src/config.js';
import { enrichJob, mergeTags } from '../src/enrich/job.js';
import { batchParams, estimateUsd, ModelAnswer } from '../src/enrich/prompt.js';
import type { BatchRequest, BatchSource } from '../src/enrich/source.js';
import { recordedSource } from '../src/enrich/source.js';
import { enrichStore } from '../src/enrich/store.js';
import { fakeCatalogue } from './fakes.js';
import { buildApp, memoryStores, mom, sahil } from './helpers.js';

const FIXTURES = fileURLToPath(new URL('./fixtures/enrich', import.meta.url));

const songs = [
  { Id: 'song-a', Name: 'Rain Again', Type: 'Audio', Artists: ['Grey Days'], ProductionYear: 1994 },
  { Id: 'song-b', Name: 'City Lights', Type: 'Audio', Artists: ['Night Owls'] },
  { Id: 'song-c', Name: 'Shouting', Type: 'Audio', Artists: ['Loud'] },
  { Id: 'song-d', Name: 'Overload', Type: 'Audio', Artists: ['Busy'] },
  { Id: 'song-e', Name: 'Nobody Asked', Type: 'Audio', Artists: ['Missing'] },
];

/** Song A has a website mood; the others have nothing from the websites. */
const websiteAnswer = (): TagsAnswer => ({
  tags: { 'song-a': { moods: ['happy'], energy: null } },
  done: 5,
  total: 5,
});

function library(list = songs, lyrics: Record<string, string> = {}) {
  const calls = { allTracks: 0, lyrics: [] as string[] };
  return {
    calls,
    library: {
      configured: true,
      allTracks: async () => {
        calls.allTracks += 1;
        return list;
      },
      lyrics: async (id: string) => {
        calls.lyrics.push(id);
        return lyrics[id];
      },
    },
  };
}

/** The recorded source with every submit counted. */
function counted(source: BatchSource) {
  const sent: BatchRequest[][] = [];
  return {
    sent,
    source: {
      ...source,
      submit: async (requests: BatchRequest[]) => {
        sent.push(requests);
        return source.submit(requests);
      },
    } satisfies BatchSource,
  };
}

function setup(
  options: {
    source?: BatchSource | undefined;
    caps?: Partial<{ runUsd: number; monthUsd: number; maxSongs: number }>;
    list?: typeof songs;
  } = {},
) {
  const stores = memoryStores();
  const store = enrichStore(stores.db);
  const lib = library(options.list);
  const src = counted(options.source ?? recordedSource(FIXTURES));
  const job = enrichJob({
    library: lib.library,
    website: websiteAnswer,
    store,
    source: 'source' in options && options.source === undefined ? undefined : src.source,
    model: 'claude-haiku-5-5',
    caps: { runUsd: 1, monthUsd: 5, maxSongs: 100, ...options.caps },
    sleep: async () => undefined,
    now: () => new Date('2026-12-12T10:00:00Z'),
  });
  return { stores, store, lib, job, sent: src.sent };
}

describe('the model answer', () => {
  it('is strict: unknown words, extra fields and out-of-range values fail', () => {
    const good = {
      moods: ['chill'],
      energy: 0.4,
      era: 1990,
      language: 'en',
      vocal: 'vocal',
      explicit: false,
    };
    expect(ModelAnswer.safeParse(good).success).toBe(true);
    expect(ModelAnswer.safeParse({ ...good, moods: ['furious'] }).success).toBe(false);
    expect(ModelAnswer.safeParse({ ...good, energy: 2 }).success).toBe(false);
    expect(ModelAnswer.safeParse({ ...good, language: 'english' }).success).toBe(false);
    expect(ModelAnswer.safeParse({ ...good, mood: 'x' }).success).toBe(false);
  });

  it('asks Haiku for strict JSON at low effort, with the lyrics when the server has them', () => {
    const params = batchParams('claude-haiku-5-5', {
      id: 'x',
      title: 'T',
      artist: 'A',
      lyrics: 'la la la',
    });
    expect(params.model).toBe('claude-haiku-5-5');
    expect(params.output_config.effort).toBe('low');
    expect(params.output_config.format.type).toBe('json_schema');
    expect(params.messages[0]?.content).toContain('la la la');
    expect(estimateUsd({ id: 'x', title: 'T', artist: 'A' })).toBeLessThan(0.001);
  });
});

describe('mergeTags', () => {
  it('never replaces a website tag and lists what the model filled', () => {
    const site: SongTags = { moods: ['happy'], energy: null };
    const merged = mergeTags(site, {
      moods: ['sad'],
      energy: 0.2,
      era: 1990,
      language: 'en',
      vocal: 'vocal',
      explicit: false,
    });
    expect(merged.moods).toEqual(['happy']);
    expect(merged.energy).toBe(0.2);
    expect(merged.guessed).toEqual(['energy', 'era', 'language', 'vocal', 'explicit']);
    expect(mergeTags(site, undefined)).toEqual(site);
  });
});

describe('the tag fill-in job', () => {
  it('does nothing with no key, and says so', async () => {
    const { job, lib, sent } = setup({ source: undefined });
    await job.run();
    expect(lib.calls.allTracks).toBe(0);
    expect(sent).toHaveLength(0);
    const status = job.status();
    expect(status.mode).toBe('off');
    expect(status.lastRun?.outcome).toBe('off');
  });

  it('replays a partial batch with malformed lines and stores only what passes', async () => {
    const { job, sent, store } = setup();
    await job.run();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.map((r) => r.custom_id)).toEqual([
      'song-a',
      'song-b',
      'song-c',
      'song-d',
      'song-e',
    ]);
    const status = TagStatus.parse(job.status());
    expect(status.lastRun).toMatchObject({
      outcome: 'ended',
      sent: 5,
      stored: 2, // A by its id, B by "Artist - Title"
      malformed: 2, // C fails the schema; one line is not JSON
      failed: 1, // D errored
      missing: 1, // E has no line: a partial batch
    });
    expect(status.lastRun!.costUsd).toBeGreaterThan(0);
    expect(status).toMatchObject({ total: 5, website: 1, guessed: 2, untagged: 3 });
    expect([...store.tags().keys()].sort()).toEqual(['song-a', 'song-b']);
    expect(store.monthSpend('recorded', '2026-12')).toBeGreaterThan(0);
    expect(store.monthSpend('live', '2026-12')).toBe(0);

    const merged = TagsAnswer.parse(job.merged());
    // A's website mood stands; the model filled the rest.
    expect(merged.tags['song-a']).toMatchObject({ moods: ['happy'], energy: 0.2, era: 1990 });
    expect(merged.tags['song-a']!.guessed).not.toContain('moods');
    expect(merged.tags['song-b']).toMatchObject({
      moods: ['chill', 'romantic'],
      language: 'fr',
      explicit: true,
    });
    expect(merged.tags['song-b']!.guessed).toContain('moods');
    expect(merged.tags['song-c']).toBeUndefined();
  });

  it('a song the websites tagged after the last listing still shows in GET /tags', async () => {
    const stores = memoryStores();
    const job = enrichJob({
      library: library().library,
      website: () => ({
        tags: { ...websiteAnswer().tags, 'song-new': { moods: ['dark'], energy: 0.7 } },
        done: 6,
        total: 6,
      }),
      store: enrichStore(stores.db),
      source: recordedSource(FIXTURES),
      model: 'claude-haiku-5-5',
      caps: { runUsd: 1, monthUsd: 5, maxSongs: 100 },
    });
    await job.run();
    expect(job.merged().tags['song-new']).toEqual({ moods: ['dark'], energy: 0.7 });
  });

  it('the next run sends only the songs still without a guess', async () => {
    const { job, sent } = setup();
    await job.run();
    await job.run();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.map((r) => r.custom_id)).toEqual(['song-c', 'song-d', 'song-e']);
  });

  it('stops at the monthly cap and at the run cap', async () => {
    const capped = setup({ caps: { monthUsd: 0 } });
    await capped.job.run();
    expect(capped.sent).toHaveLength(0);
    expect(capped.job.status().lastRun?.outcome).toBe('capped');

    const one = estimateUsd({ id: 'song-a', title: 'Rain Again', artist: 'Grey Days', year: 1994 });
    const small = setup({ caps: { runUsd: one * 2.5 } });
    await small.job.run();
    expect(small.sent[0]).toHaveLength(2);

    const spent = setup();
    spent.store.spend('recorded', '2026-12-01', {
      calls: 1,
      input: 0,
      output: 0,
      costUsd: 4.99999,
    });
    await spent.job.run();
    expect(spent.sent).toHaveLength(0);
  });

  it('a restart reads back the batch already sent instead of sending another', async () => {
    const { job, sent, store } = setup();
    store.addBatch({
      id: 'msgbatch_before_restart',
      mode: 'recorded',
      items: ['song-a', 'song-b'],
      estimateUsd: 0.001,
      at: '2026-12-12T09:00:00Z',
    });
    await job.run();
    expect(sent).toHaveLength(0);
    expect(store.openBatch()).toBeUndefined();
    expect([...store.tags().keys()].sort()).toEqual(['song-a', 'song-b']);
    expect(job.status().lastRun).toMatchObject({ sent: 2, stored: 2 });
  });

  it('a batch still processing is polled until it ends', async () => {
    let polls = 0;
    const base = recordedSource(FIXTURES);
    const { job, store } = setup({
      source: { ...base, ended: async () => ++polls >= 3 },
    });
    await job.run();
    expect(polls).toBe(3);
    expect(store.tags().size).toBe(2);
  });

  it('a failed poll leaves the batch open for the next run', async () => {
    const base = recordedSource(FIXTURES);
    let down = true;
    const { job, store, sent } = setup({
      source: {
        ...base,
        ended: async () => {
          if (down) throw new Error('anthropic down');
          return true;
        },
      },
    });
    await job.run();
    expect(job.status().lastRun?.outcome).toBe('failed');
    expect(store.openBatch()).toBeDefined();
    down = false;
    await job.run();
    expect(sent).toHaveLength(1);
    expect(store.openBatch()).toBeUndefined();
    expect(store.tags().size).toBe(2);
  });

  it('a batch from the other mode, or one Anthropic no longer has, is closed and sending goes on', async () => {
    const other = setup();
    other.store.addBatch({
      id: 'msgbatch_live',
      mode: 'live',
      items: ['song-a'],
      estimateUsd: 0.001,
      at: '2026-12-12T09:00:00Z',
    });
    await other.job.run();
    expect(other.store.openBatch()).toBeUndefined();
    expect(other.sent).toHaveLength(1);

    const base = recordedSource(FIXTURES);
    const gone = setup({
      source: {
        ...base,
        ended: async () => {
          throw Object.assign(new Error('not found'), { status: 404 });
        },
      },
    });
    gone.store.addBatch({
      id: 'msgbatch_expired',
      mode: 'recorded',
      items: ['song-a'],
      estimateUsd: 0.001,
      at: '2026-12-12T09:00:00Z',
    });
    await gone.job.run();
    expect(gone.store.openBatch()).toBeUndefined();
    expect(gone.job.status().lastRun).toMatchObject({ outcome: 'failed' });
  });

  it('three failed read-backs close the batch', async () => {
    const base = recordedSource(FIXTURES);
    const { job, store } = setup({
      source: {
        ...base,
        ended: async () => {
          throw new Error('anthropic down');
        },
      },
    });
    await job.run();
    await job.run();
    expect(store.openBatch()).toBeDefined();
    await job.run();
    expect(store.openBatch()).toBeUndefined();
  });

  it('a song sent three times without a usable answer is left alone', async () => {
    const { job, sent } = setup();
    for (let i = 0; i < 3; i++) await job.run();
    expect(sent.map((b) => b.length)).toEqual([5, 3, 3]);
    await job.run();
    expect(sent).toHaveLength(3);
    expect(job.status().lastRun?.outcome).toBe('nothing');
  });

  it('new songs from Ready go first and leave the queue once tagged', async () => {
    const { job, sent, store } = setup({ caps: { maxSongs: 1 } });
    job.queue({ title: 'City Lights (feat. Somebody)', artist: 'Night Owls feat. Somebody' });
    expect(job.status().queued).toBe(1);
    await job.run();
    expect(sent[0]!.map((r) => r.custom_id)).toEqual(['song-b']);
    expect(store.queued()).toHaveLength(0);
  });
});

describe('the routes and config', () => {
  it('GET /tags carries the guesses; /tags/status is for admins', async () => {
    const stores = memoryStores();
    const lib = library();
    const app = await buildApp({
      config: loadConfig({ RENAISSANCE_HUB_DB: ':memory:' }),
      stores,
      authenticator: staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom }),
      library: Object.assign(lib.library, {}) as never,
      catalogue: fakeCatalogue(),
      enrichSource: recordedSource(FIXTURES),
      startRunner: false,
    });
    const before = await app.inject({
      method: 'GET',
      url: '/tags/status',
      headers: { authorization: 'Bearer tok-sahil' },
    });
    expect(before.json()).toMatchObject({ mode: 'recorded', lastRun: null });
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/tags/status',
          headers: { authorization: 'Bearer tok-mom' },
        })
      ).statusCode,
    ).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/tags/status' })).statusCode).toBe(401);
    await app.close();
  });

  it('says which fill-in mode is set, never the key', () => {
    expect(describeConfig(loadConfig({})).enrichment).toBe('off');
    expect(describeConfig(loadConfig({ ANTHROPIC_API_KEY: 'sk-test' })).enrichment).toBe('live');
    const recorded = loadConfig({ ANTHROPIC_API_KEY: 'sk-test', RENAISSANCE_ENRICH_RECORDED: 'x' });
    expect(describeConfig(recorded).enrichment).toBe('recorded');
    expect(JSON.stringify(describeConfig(recorded))).not.toContain('sk-test');
    expect(recorded.enrich).toMatchObject({ runCapUsd: 0.25, monthCapUsd: 1 });
  });
});
