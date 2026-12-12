import { HouseRule, Rule, createRulesClient } from '@renaissance/core/rules';
import { afterEach, describe, expect, it } from 'vitest';

import { staticAuthenticator } from '../src/auth/authenticator.js';
import { loadConfig } from '../src/config.js';
import { excludedBy, parseRules, ruleUses, skipsFor } from '../src/fetch/rules.js';
import { fakeCatalogue, fakeLibrary } from './fakes.js';
import { buildApp, memoryStores, mom, sahil } from './helpers.js';

describe('parseRules', () => {
  it('turns "no live versions" into an exclusion', () => {
    expect(parseRules(['No live versions'])).toEqual({
      exclude: ['live'],
      preferLossless: false,
      preferSmall: false,
      unknown: [],
      sources: { live: 'No live versions' },
    });
  });

  it('reads several words and phrasings', () => {
    const p = parseRules([
      "I don't want remixes or karaoke tracks",
      'skip the sped up ones',
      'prefer flac',
      'mp3 is fine',
    ]);
    expect(p.exclude).toEqual(['remix', 'karaoke', 'sped up']);
    expect(p.preferLossless).toBe(true);
    expect(p.preferSmall).toBe(true);
    expect(p.unknown).toEqual([]);
  });

  it('a negation excludes the words of its own clause only', () => {
    expect(parseRules(['live versions are fine, no remixes']).exclude).toEqual(['remix']);
    expect(parseRules(['no karaoke but live is ok']).exclude).toEqual(['karaoke']);
  });

  it('keeps rules it cannot read as unknown', () => {
    const p = parseRules(['Dad likes the 80s Bollywood ones', 'live']);
    expect(p.exclude).toEqual([]);
    expect(p.unknown).toEqual(['Dad likes the 80s Bollywood ones', 'live']);
  });
});

describe('where a rule is used', () => {
  it('a version it excludes is used by fetches and mixes, a quality one by fetches, all by the assistant', () => {
    expect(ruleUses('no live versions')).toEqual(['fetch', 'mixes', 'assistant']);
    expect(ruleUses('prefer flac')).toEqual(['fetch', 'assistant']);
    expect(ruleUses('Dad likes the 80s Bollywood ones')).toEqual(['assistant']);
  });

  it('finds an excluded version in a song title, unless the words asked for it', () => {
    const policy = parseRules(['no live versions', 'no remixes']);
    expect(excludedBy('Halo (Live)', policy)).toBe('live');
    expect(excludedBy('Halo - Live at Wembley', policy)).toBe('live');
    expect(excludedBy('Halo (Remix)', policy)).toBe('remix');
    expect(excludedBy('Halo', policy)).toBeUndefined();
    // A word of the song's own name is never a version.
    expect(excludedBy('Live Forever', policy)).toBeUndefined();
    expect(excludedBy('Live Your Life (feat. Rihanna)', policy)).toBeUndefined();
    expect(excludedBy('Cover Me Up', parseRules(['no covers']))).toBeUndefined();
    expect(excludedBy('Cover Me Up (Tribute)', parseRules(['no covers']))).toBe('cover');
    expect(excludedBy('Halo (Live)', policy, 'halo live')).toBeUndefined();
    expect(excludedBy('Halo (Live)', parseRules(['Dad likes the 80s Bollywood ones']))).toBe(
      undefined,
    );
    // "Radio" in a title is no clean edit; a bracketed "Radio Edit" is.
    const clean = parseRules(['no clean versions']);
    expect(excludedBy('Radio Ga Ga', clean)).toBeUndefined();
    expect(excludedBy('Fireman (Radio Edit)', clean)).toBe('clean');
  });

  it('counts skips by the rule that made them, in its own words', () => {
    const policy = parseRules(['No live versions', 'no live or remixes']);
    const counts = new Map([
      ['live', 2],
      ['remix', 1],
      ['karaoke', 4],
    ]);
    expect(skipsFor(counts, policy)).toEqual([
      { rule: 'No live versions', count: 2 },
      { rule: 'no live or remixes', count: 1 },
    ]);
  });
});

describe('/rules: own rules, edits, and the house view', () => {
  const apps: { close(): Promise<unknown> }[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
  });

  async function setup() {
    const stores = memoryStores();
    const app = await buildApp({
      config: loadConfig({
        RENAISSANCE_HUB_DB: ':memory:',
        JELLYFIN_URL: 'http://jf.test',
        JELLYFIN_API_KEY: 'k',
      }),
      stores,
      authenticator: staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom }),
      library: fakeLibrary().library,
      catalogue: fakeCatalogue(),
      libraryWaitMs: 0,
      startRunner: false,
    });
    await app.ready();
    apps.push(app);
    // The core client, with the app standing in for the network.
    const client = (token: string) =>
      createRulesClient({
        url: 'http://hub.test',
        token,
        fetch: (async (url: string, init: RequestInit = {}) => {
          const res = await app.inject({
            method: (init.method ?? 'GET') as 'GET',
            url: url.replace('http://hub.test', ''),
            headers: init.headers as Record<string, string>,
            ...(init.body ? { payload: init.body as string } : {}),
          });
          return new Response(res.body, { status: res.statusCode });
        }) as typeof fetch,
      });
    return { app, stores, sahil: client('tok-sahil'), mom: client('tok-mom') };
  }

  it('adds a rule in the words typed, says where it is used, edits and deletes it', async () => {
    const t = await setup();
    const added = await t.mom.add('  no live versions ');
    expect(Rule.parse(added)).toMatchObject({
      profile: mom.id,
      text: 'no live versions',
      applies: ['fetch', 'mixes', 'assistant'],
    });
    const memory = await t.mom.add('Dad likes the 80s Bollywood ones');
    expect(memory.applies).toEqual(['assistant']);
    expect((await t.mom.list()).map((r) => r.text)).toEqual([
      'no live versions',
      'Dad likes the 80s Bollywood ones',
    ]);
    const edited = await t.mom.edit(added.id, 'no remixes');
    expect(edited).toMatchObject({ id: added.id, text: 'no remixes' });
    expect(await t.mom.remove(memory.id)).toMatchObject({ id: memory.id });
    expect((await t.mom.list()).map((r) => r.text)).toEqual(['no remixes']);
  });

  it("keeps every member to their own rules: nobody sees, edits or deletes another's", async () => {
    const t = await setup();
    const momRule = await t.mom.add('no live versions');
    const sahilRule = await t.sahil.add('prefer flac');
    expect((await t.sahil.list()).map((r) => r.id)).toEqual([sahilRule.id]);
    expect((await t.mom.list()).map((r) => r.id)).toEqual([momRule.id]);
    // Not even an admin changes a member's rule: the house view is read-only.
    await expect(t.sahil.edit(momRule.id, 'live is fine')).rejects.toMatchObject({ status: 404 });
    await expect(t.sahil.remove(momRule.id)).rejects.toMatchObject({ status: 404 });
    await expect(t.mom.edit(sahilRule.id, 'mp3 is fine')).rejects.toMatchObject({ status: 404 });
    await expect(t.mom.remove(sahilRule.id)).rejects.toMatchObject({ status: 404 });
    expect(t.stores.rules.list(mom.id).map((r) => r.text)).toEqual(['no live versions']);
    expect(t.stores.rules.list(sahil.id).map((r) => r.text)).toEqual(['prefer flac']);
  });

  it("shows an admin everyone else's rules by name; a member gets 403", async () => {
    const t = await setup();
    await t.mom.add('no live versions');
    await t.sahil.add('Dad likes the 80s Bollywood ones');
    // The admin's own rules are on their own list already: the house view is everyone else's.
    const house = await t.sahil.house();
    expect(house.map((r) => HouseRule.parse(r))).toEqual([
      expect.objectContaining({ profileName: 'Mom', text: 'no live versions' }),
    ]);
    await expect(t.mom.house()).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    expect((await t.app.inject({ url: '/rules/house' })).statusCode).toBe(401);
  });

  it('refuses empty, long and too many rules, and ids that are not numbers', async () => {
    const t = await setup();
    const post = (payload: unknown) =>
      t.app.inject({
        method: 'POST',
        url: '/rules',
        headers: { authorization: 'Bearer tok-mom' },
        payload: payload as object,
      });
    expect((await post({ text: '   ' })).statusCode).toBe(400);
    expect((await post({ text: 'x'.repeat(201) })).statusCode).toBe(400);
    expect((await post({})).statusCode).toBe(400);
    for (let i = 0; i < 50; i += 1) t.stores.rules.add(mom.id, `rule ${i}`);
    expect((await post({ text: 'one more' })).json()).toEqual({ error: 'too_many_rules' });
    const patch = await t.app.inject({
      method: 'PATCH',
      url: '/rules/abc',
      headers: { authorization: 'Bearer tok-mom' },
      payload: { text: 'x' },
    });
    expect(patch.statusCode).toBe(404);
    const blank = await t.app.inject({
      method: 'PATCH',
      url: '/rules/1',
      headers: { authorization: 'Bearer tok-mom' },
      payload: { text: '' },
    });
    expect(blank.statusCode).toBe(400);
  });
});
