import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type Anthropic from '@anthropic-ai/sdk';
import type { ExtractResponse } from '@renaissance/core/import-anything';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ModelClient } from '../src/ask/engine.js';
import { staticAuthenticator } from '../src/auth/authenticator.js';
import { loadConfig } from '../src/config.js';
import { IMPORT_PROMPT, escapeText, sniffImage } from '../src/import/extract.js';
import {
  LINK_HOSTS,
  MAX_PAGE_BYTES,
  allowedUrl,
  fetchPage,
  pageUrl,
  parseAppleMusicPage,
  parseSpotifyEmbed,
  scriptJson,
} from '../src/import/links.js';
import {
  ImportFixture,
  contentKey,
  loadImportFixtures,
  recordedImportClient,
} from '../src/import/recorded.js';
import { fakeCatalogue, fakeLibrary } from './fakes.js';
import { buildApp, memoryStores, mom, sahil } from './helpers.js';

const FIXTURES = fileURLToPath(new URL('../fixtures/import', import.meta.url));
const PAGES = fileURLToPath(new URL('./fixtures/import', import.meta.url));
const page = (name: string) => readFileSync(`${PAGES}/${name}`, 'utf8');
const fixtureFile = (name: string) => readFileSync(`${FIXTURES}/${name}`);
const authenticator = staticAuthenticator({ 'tok-sahil': sahil, 'tok-mom': mom });

const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

/** Pages by URL; anything else is a test failure (the hub fetched a host it should not). */
function pageFetch(pages: Record<string, Response | (() => Response)>) {
  const calls: string[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    expect(init?.redirect).toBe('manual');
    const found = pages[url];
    if (!found) throw new Error(`unexpected fetch ${url}`);
    return typeof found === 'function' ? found() : found;
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}
const html = (body: string, headers: Record<string, string> = {}) =>
  new Response(body, { status: 200, headers: { 'content-type': 'text/html', ...headers } });

async function build(
  env: Record<string, string> = {},
  extra: Partial<Parameters<typeof buildApp>[0]> = {},
) {
  const stores = memoryStores();
  const app = await buildApp({
    config: loadConfig({
      RENAISSANCE_HUB_DB: ':memory:',
      RENAISSANCE_HUB_RATE_LIMIT: '0',
      ...env,
    }),
    stores,
    authenticator,
    library: fakeLibrary().library,
    catalogue: fakeCatalogue(),
    startRunner: false,
    discoverPrefetch: false,
    tagTickMs: 0,
    libraryWaitMs: 0,
    ...extra,
  });
  await app.ready();
  apps.push(app);
  const extract = async (payload: unknown, token: string | null = 'tok-sahil') => {
    const res = await app.inject({
      method: 'POST',
      url: '/import/extract',
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: payload as Record<string, unknown>,
    });
    return { status: res.statusCode, body: res.json() as ExtractResponse & { error?: string } };
  };
  return { app, stores, extract };
}
const recorded = (env: Record<string, string> = {}, extra = {}) =>
  build({ RENAISSANCE_IMPORT_RECORDED: FIXTURES, ...env }, extra);

const image = (file: string, mediaType: string) => ({
  kind: 'image',
  mediaType,
  data: fixtureFile(file).toString('base64'),
});

describe('the recorded fixtures', () => {
  it('each parses, and its key is the SHA-256 of its picture or text', () => {
    const files = readdirSync(FIXTURES).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) {
      const fixture = ImportFixture.parse(JSON.parse(readFileSync(`${FIXTURES}/${file}`, 'utf8')));
      const content = fixture.kind === 'image' ? fixtureFile(fixture.file!) : fixture.text!;
      expect(contentKey(content), file).toBe(fixture.sha256);
    }
    const bad: string[] = [];
    expect(loadImportFixtures(FIXTURES, (f) => bad.push(f)).size).toBe(files.length);
    expect(bad).toEqual([]);
  });
});

describe('POST /import/extract with recorded readings', () => {
  it('replays the playlist screenshot: six songs, the name, billed to the budget', async () => {
    const { extract, stores } = await recorded();
    const { status, body } = await extract(image('playlist-screenshot.png', 'image/png'));
    expect(status).toBe(200);
    expect(body.model).toBe('recorded');
    expect(body.extraction).toMatchObject({ origin: 'image', via: 'recorded', name: 'Road Trip' });
    expect(body.extraction?.entries.map((e) => [e.title, e.artist])).toEqual([
      ['Monkeys Spinning Monkeys', 'Kevin MacLeod'],
      ['Carefree', 'Kevin MacLeod'],
      ['Levitating', 'Dua Lipa'],
      ['Fluffing a Duck', 'Kevin MacLeod'],
      ['Blinding Lights', 'The Weeknd'],
      ['Here Comes the Sun', 'The Beatles'],
    ]);
    expect(body.usage).toMatchObject({ inputTokens: 1650, outputTokens: 520 });
    expect(stores.usage.callsToday(sahil.id)).toBe(1);
  });

  it('replays the CD shelf as albums, leaving the blurred spine out as unclear', async () => {
    const { extract } = await recorded();
    const { body } = await extract(image('cd-shelf.jpg', 'image/jpeg'));
    expect(body.extraction?.entries.map((e) => `${e.kind}:${e.title}`)).toEqual([
      'album:Royalty Free',
      'album:Discovery',
      'album:Rumours',
      'album:Modal Soul',
    ]);
    expect(body.extraction).toMatchObject({ unclear: 1, dropped: 0 });
  });

  it('reads a list the patterns can, with no model call', async () => {
    const model = { messages: { create: vi.fn() } } as unknown as ModelClient;
    const { extract } = await build({}, { importModel: model });
    const { body } = await extract({ kind: 'text', text: 'Mix\nKevin MacLeod - Carefree' });
    expect(body).toMatchObject({ model: 'off', extraction: { via: 'parse', name: 'Mix' } });
    expect(model.messages.create).not.toHaveBeenCalled();
  });

  it('sends a messy list to the model and drops the song the text never names', async () => {
    const { extract } = await recorded();
    const text = readFileSync(`${FIXTURES}/messy-list.txt`, 'utf8');
    const { body } = await extract({ kind: 'text', text });
    expect(body.extraction).toMatchObject({ origin: 'text', via: 'recorded', dropped: 1 });
    expect(body.extraction?.entries.map((e) => e.title)).toEqual([
      'Carefree',
      'Sneaky Snitch',
      'Fluffing a Duck',
      'Levitating',
      'Here Comes the Sun',
    ]);
  });

  it('says so for a picture with no recorded reading, and bills nothing', async () => {
    const { extract, stores } = await recorded();
    const png = Buffer.concat([fixtureFile('playlist-screenshot.png'), Buffer.from([0])]);
    const { body } = await extract({
      kind: 'image',
      mediaType: 'image/png',
      data: png.toString('base64'),
    });
    expect(body).toEqual({ model: 'recorded', error: 'not_recorded' });
    expect(stores.usage.callsToday(sahil.id)).toBe(0);
  });

  it('refuses a picture whose bytes are not its type, before any model call', async () => {
    const { extract, stores } = await recorded();
    const { body } = await extract({
      kind: 'image',
      mediaType: 'image/png',
      data: fixtureFile('cd-shelf.jpg').toString('base64'),
    });
    expect(body).toEqual({ model: 'off', error: 'bad_image' });
    expect(stores.usage.callsToday(sahil.id)).toBe(0);
  });
});

describe('POST /import/extract: the model and its limits', () => {
  const reading = (value: unknown, extra: Partial<Anthropic.Message> = {}): ModelClient => ({
    messages: {
      create: vi.fn(
        async () =>
          ({
            id: 'm',
            type: 'message',
            role: 'assistant',
            model: 'claude-opus-5-5',
            content: [{ type: 'text', text: JSON.stringify(value), citations: null }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 100, output_tokens: 50 },
            ...extra,
          }) as unknown as Anthropic.Message,
      ),
    },
  });
  const live = { ANTHROPIC_API_KEY: 'sk-test' };

  it('asks for strict JSON with the picture as vision input and the never-invent prompt', async () => {
    const model = reading({ name: null, entries: [] });
    const { extract } = await build(live, { importModel: model });
    const { body } = await extract(image('playlist-screenshot.png', 'image/png'));
    expect(body.error).toBe('nothing');
    const params = vi.mocked(model.messages.create).mock.calls[0]![0];
    expect(params.model).toBe('claude-opus-5-5');
    expect(params.output_config?.format?.type).toBe('json_schema');
    expect(params.system).toEqual([expect.objectContaining({ text: IMPORT_PROMPT })]);
    expect(IMPORT_PROMPT).toMatch(/Never add a song/);
    const content = params.messages[0]!.content as Anthropic.ContentBlockParam[];
    expect(content[0]).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png' },
    });
  });

  it('answers model_failed for JSON outside the schema, and refused for a refusal', async () => {
    const odd = await build(live, { importModel: reading({ songs: ['x'] }) });
    expect((await odd.extract(image('cd-shelf.jpg', 'image/jpeg'))).body.error).toBe(
      'model_failed',
    );
    const notJson: ModelClient = {
      messages: {
        create: async () =>
          ({
            content: [{ type: 'text', text: 'Sure! Here are the songs' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          }) as unknown as Anthropic.Message,
      },
    };
    const prose = await build(live, { importModel: notJson });
    expect((await prose.extract(image('cd-shelf.jpg', 'image/jpeg'))).body.error).toBe(
      'model_failed',
    );
    const refused = await build(live, {
      importModel: reading({ name: null, entries: [] }, { stop_reason: 'refusal' }),
    });
    expect((await refused.extract(image('cd-shelf.jpg', 'image/jpeg'))).body.error).toBe('refused');
  });

  it('is off with no key, but text and links still work', async () => {
    const { extract } = await build();
    expect((await extract(image('cd-shelf.jpg', 'image/jpeg'))).body).toEqual({
      model: 'off',
      error: 'off',
    });
    expect(
      (await extract({ kind: 'text', text: 'Kevin MacLeod - Carefree' })).body.extraction?.entries,
    ).toHaveLength(1);
  });

  it('stops at the budget and at the daily limit', async () => {
    const spent = await build({ ...live, RENAISSANCE_ASK_BUDGET_USD_MONTH: '0' });
    expect((await spent.extract(image('cd-shelf.jpg', 'image/jpeg'))).body.error).toBe('off');
    const model = reading({ name: null, entries: [] });
    const daily = await build(
      { ...live, RENAISSANCE_ASK_DAILY_CALLS: '1' },
      { importModel: model },
    );
    await daily.extract(image('cd-shelf.jpg', 'image/jpeg'));
    expect((await daily.extract(image('cd-shelf.jpg', 'image/jpeg'))).body.error).toBe(
      'daily_limit',
    );
    expect(model.messages.create).toHaveBeenCalledTimes(1);
  });

  it('needs a signed-in person, a valid body, and keeps to the per-person limit', async () => {
    const { extract } = await build({ RENAISSANCE_IMPORT_RATE_LIMIT: '2' });
    expect((await extract({ kind: 'text', text: 'a - b' }, null)).status).toBe(401);
    const bad = await extract({ kind: 'image', mediaType: 'image/png', data: '!!' });
    expect(bad).toEqual({ status: 400, body: { error: 'invalid_request' } });
    expect((await extract({ kind: 'text', text: 'a - b' })).status).toBe(200);
    expect((await extract({ kind: 'text', text: 'a - b' }, 'tok-mom')).status).toBe(200);
    expect((await extract({ kind: 'text', text: 'a - b' })).status).toBe(429);
  });
});

describe('links', () => {
  it('reads a recorded Spotify playlist and album embed', () => {
    const playlist = parseSpotifyEmbed(page('spotify-embed-playlist.html'))!;
    expect(playlist.name).toBe('Today’s Top Hits');
    expect(playlist.entries).toHaveLength(50);
    expect(playlist.entries[0]).toMatchObject({
      title: 'VOGUE (feat. Tame Impala & FKA Twigs)',
      artist: 'Don Toliver, Tame Impala, FKA twigs',
      durationMs: 187906,
    });
    const album = parseSpotifyEmbed(page('spotify-embed-album.html'))!;
    expect(album.name).toBe('Discovery');
    expect(album.entries).toHaveLength(14);
    expect(album.entries[0]).toMatchObject({
      title: 'One More Time',
      artist: 'Daft Punk',
      album: 'Discovery',
    });
  });

  it('reads a recorded Apple Music playlist and album, and an album from JSON-LD alone', () => {
    const playlist = parseAppleMusicPage(page('apple-playlist.html'))!;
    expect(playlist.name).toBe('Today’s Hits');
    expect(playlist.entries).toHaveLength(50);
    expect(playlist.entries[0]).toMatchObject({ artist: 'Don Toliver', durationMs: 187907 });
    const album = parseAppleMusicPage(page('apple-album.html'))!;
    expect(album.entries).toHaveLength(14);
    expect(album.entries[0]).toMatchObject({ title: 'One More Time', album: 'Discovery' });
    const ldOnly = page('apple-album.html').replace(/id="serialized-server-data"/, 'id="other"');
    expect(parseAppleMusicPage(ldOnly)!.entries[13]).toMatchObject({
      title: 'Too Long',
      artist: 'Daft Punk',
    });
  });

  it('gives nothing for a page without a list', () => {
    expect(parseSpotifyEmbed('<html><body>Page not found</body></html>')).toBeNull();
    expect(parseAppleMusicPage('<html></html>')).toBeNull();
    expect(scriptJson('<script id="__NEXT_DATA__">{broken</script>', '__NEXT_DATA__')).toBe(
      undefined,
    );
  });

  it('builds the page address from the id, never from the pasted text', () => {
    expect(pageUrl({ service: 'spotify', kind: 'album', id: '2noRn2Aes5aoNVsU6iWThc' })).toBe(
      'https://open.spotify.com/embed/album/2noRn2Aes5aoNVsU6iWThc',
    );
    expect(pageUrl({ service: 'apple', kind: 'album', id: '697194953', storefront: 'gb' })).toBe(
      'https://music.apple.com/gb/album/697194953',
    );
    expect([...LINK_HOSTS]).toEqual(['open.spotify.com', 'music.apple.com']);
    for (const bad of [
      'http://music.apple.com/us/album/1',
      'https://music.apple.com:8443/us/album/1',
      'https://evil@music.apple.com/us/album/1',
      'https://127.0.0.1/',
      'https://music.apple.com.evil.test/',
    ])
      expect(allowedUrl(new URL(bad)), bad).toBe(false);
  });

  it('follows a redirect on the same hosts only, at most twice', async () => {
    const start = 'https://music.apple.com/us/album/697194953';
    const slug = 'https://music.apple.com/us/album/discovery/697194953';
    const ok = pageFetch({
      [start]: new Response(null, {
        status: 301,
        headers: { location: '/us/album/discovery/697194953' },
      }),
      [slug]: html('<p>hi</p>'),
    });
    await expect(fetchPage(start, ok.fetch)).resolves.toBe('<p>hi</p>');
    const away = pageFetch({
      [start]: new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data' },
      }),
    });
    await expect(fetchPage(start, away.fetch)).rejects.toMatchObject({ reason: 'link_failed' });
    expect(away.calls).toEqual([start]);
    const loop = pageFetch({
      [start]: () => new Response(null, { status: 301, headers: { location: start } }),
    });
    await expect(fetchPage(start, loop.fetch)).rejects.toMatchObject({ reason: 'link_failed' });
    expect(loop.calls).toHaveLength(3);
  });

  it('refuses a page that is not HTML, too large, missing, or too slow', async () => {
    const url = 'https://open.spotify.com/embed/album/2noRn2Aes5aoNVsU6iWThc';
    const json = pageFetch({
      [url]: new Response('{}', { headers: { 'content-type': 'application/json' } }),
    });
    await expect(fetchPage(url, json.fetch)).rejects.toMatchObject({ reason: 'link_failed' });
    const big = pageFetch({ [url]: () => html('x'.repeat(MAX_PAGE_BYTES + 1)) });
    await expect(fetchPage(url, big.fetch)).rejects.toMatchObject({ reason: 'link_failed' });
    const declared = pageFetch({
      [url]: () => html('x', { 'content-length': String(MAX_PAGE_BYTES * 2) }),
    });
    await expect(fetchPage(url, declared.fetch)).rejects.toMatchObject({ reason: 'link_failed' });
    const gone = pageFetch({ [url]: new Response('', { status: 404 }) });
    await expect(fetchPage(url, gone.fetch)).rejects.toMatchObject({ reason: 'link_not_found' });
    const slow: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      );
    await expect(fetchPage(url, slow, 20)).rejects.toMatchObject({ reason: 'link_failed' });
  });

  it('answers a link through the route, with no model and no key', async () => {
    const { fetch, calls } = pageFetch({
      'https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M': html(
        page('spotify-embed-playlist.html'),
      ),
    });
    const { extract } = await build({}, { fetch });
    const { body } = await extract({
      kind: 'link',
      url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x',
    });
    expect(body.extraction).toMatchObject({ origin: 'link', via: 'page', service: 'spotify' });
    expect(body.extraction?.entries).toHaveLength(50);
    expect(calls).toEqual(['https://open.spotify.com/embed/playlist/37i9dQZF1DXcBWIGoYBM5M']);
    expect((await extract({ kind: 'link', url: 'http://10.0.0.1/admin' })).body.error).toBe(
      'link_unsupported',
    );
  });
});

describe('sniffImage', () => {
  it('knows the four types by their first bytes', () => {
    expect(sniffImage(fixtureFile('playlist-screenshot.png'))).toBe('image/png');
    expect(sniffImage(fixtureFile('cd-shelf.jpg'))).toBe('image/jpeg');
    expect(sniffImage(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(sniffImage(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffImage(Buffer.from('<svg xmlns'))).toBeUndefined();
  });
});

describe('the recorded key of a pasted text', () => {
  it('survives escaping: & and < come back as typed', async () => {
    const text = 'a &lt;3 & <b> list';
    const fixture = ImportFixture.parse({
      kind: 'text',
      sha256: contentKey(text),
      reading: { name: null, entries: [] },
    });
    const client = recordedImportClient(new Map([[fixture.sha256, fixture]]));
    const res = await client.messages.create({
      model: 'x',
      max_tokens: 1,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: `x\n<list>\n${escapeText(text)}\n</list>` }],
        },
      ],
    });
    expect(res.stop_reason).toBe('end_turn');
  });
});

describe('recordedImportClient', () => {
  it('throws for an unknown key and replays an error fixture as a failure', async () => {
    const client = recordedImportClient(
      new Map([
        [
          contentKey('boom'),
          ImportFixture.parse({ kind: 'text', sha256: contentKey('boom'), error: 'overloaded' }),
        ],
      ]),
    );
    const call = (text: string) =>
      client.messages.create({
        model: 'x',
        max_tokens: 1,
        messages: [
          { role: 'user', content: [{ type: 'text', text: `x\n<list>\n${text}\n</list>` }] },
        ],
      });
    await expect(call('nope')).rejects.toThrow(/no recorded reading/);
    await expect(call('boom')).rejects.toThrow('overloaded');
  });
});
