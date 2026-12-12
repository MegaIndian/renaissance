import { describe, expect, it, vi } from 'vitest';

import { NewRequest } from '../src/hub';
import { HubError } from '../src/hub-client';
import { missingTracks } from '../src/playlist-import';
import type { ImportRow, MissingTrack } from '../src/playlist-import';
import {
  MAX_REQUEST_BATCH,
  RequestBatch,
  batches,
  missingRequests,
  sendRequestBatch,
} from '../src/request-batch';

const missing = (over: Partial<MissingTrack> & { index: number }): MissingTrack => ({
  title: 'Song',
  artist: 'Artist',
  ...over,
});

describe('missingRequests', () => {
  it('turns missing rows into track requests in CSV order, with album, seconds and ISRC', () => {
    const rows: ImportRow[] = [
      {
        status: 'missing',
        source: {
          index: 0,
          title: 'Kesariya',
          artists: ['Arijit Singh', 'Pritam'],
          album: 'Brahmastra',
          durationMs: 268_000,
          isrc: 'INS171200123',
          uri: 'spotify:track:x',
        },
      },
      {
        status: 'missing',
        source: { index: 3, title: 'Halo', artists: ['Beyoncé'], album: '' },
      },
    ];
    expect(missingRequests(missingTracks(rows))).toEqual([
      {
        index: 0,
        request: {
          kind: 'track',
          title: 'Kesariya',
          artist: 'Arijit Singh, Pritam',
          album: 'Brahmastra',
          duration: 268,
          isrc: 'INS171200123',
        },
      },
      { index: 3, request: { kind: 'track', title: 'Halo', artist: 'Beyoncé' } },
    ]);
  });

  it('leaves out the rows the person unticked', () => {
    const list = [missing({ index: 1, title: 'A' }), missing({ index: 2, title: 'B' })];
    expect(missingRequests(list, new Set([1])).map((r) => r.index)).toEqual([2]);
    expect(missingRequests(list, new Set([1, 2]))).toEqual([]);
  });

  it('leaves out a row with no artist, and points a second row for the same song at the first', () => {
    const list = [
      missing({ index: 0, title: 'Halo', artist: 'Beyoncé' }),
      missing({ index: 1, title: 'halo ', artist: 'BEYONCÉ' }),
      missing({ index: 2, title: 'Alone', artist: '  ' }),
      missing({ index: 3, title: 'One', isrc: 'USAT21300001' }),
      missing({ index: 4, title: 'One (Live)', isrc: 'USAT21300001' }),
    ];
    const out = missingRequests(list);
    expect(out.map((r) => r.index)).toEqual([0, 3]);
    expect(out.map((r) => r.also)).toEqual([[1], [4]]);
  });

  it('clips words the hub would refuse, so one long title never sinks the batch', () => {
    const [row] = missingRequests([missing({ index: 0, title: 'x'.repeat(300), album: ' ' })]);
    expect(row!.request.title).toHaveLength(200);
    expect(row!.request.album).toBeUndefined();
    expect(NewRequest.safeParse(row!.request).success).toBe(true);
  });

  it('builds requests the batch schema accepts', () => {
    const items = missingRequests([missing({ index: 0, durationMs: 1500 })]).map((r) => r.request);
    expect(
      RequestBatch.safeParse({
        source: { kind: 'import', name: 'Road trip', playlistId: 'a1b2c3' },
        items,
      }).success,
    ).toBe(true);
    expect(items[0]!.duration).toBe(1.5);
  });
});

describe('RequestBatch', () => {
  it('takes 1 to 100 songs and a playlist id that is safe in a path', () => {
    const one = [{ kind: 'track', title: 'A', artist: 'B' }];
    const source = { kind: 'import', name: 'Mix' };
    expect(RequestBatch.safeParse({ source, items: one }).success).toBe(true);
    expect(RequestBatch.safeParse({ source, items: [] }).success).toBe(false);
    expect(
      RequestBatch.safeParse({
        source,
        items: Array.from({ length: MAX_REQUEST_BATCH + 1 }, () => one[0]),
      }).success,
    ).toBe(false);
    expect(
      RequestBatch.safeParse({ source: { ...source, playlistId: '../Users' }, items: one }).success,
    ).toBe(false);
    expect(RequestBatch.safeParse({ source: { ...source, name: ' ' }, items: one }).success).toBe(
      false,
    );
  });

  it('takes songs only, never an album', () => {
    const source = { kind: 'import', name: 'Mix' };
    expect(
      RequestBatch.safeParse({ source, items: [{ kind: 'album', title: 'A', artist: 'B' }] })
        .success,
    ).toBe(false);
  });

  it('refuses an ISRC that is not one', () => {
    expect(
      NewRequest.safeParse({ kind: 'track', title: 'A', artist: 'B', isrc: 'nope' }).success,
    ).toBe(false);
  });
});

describe('batches', () => {
  it('cuts a list into calls of at most the size, in order', () => {
    expect(batches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(batches([], 2)).toEqual([]);
    expect(batches(Array.from({ length: 250 }, (_, i) => i)).map((b) => b.length)).toEqual([
      100, 100, 50,
    ]);
  });
});

describe('sendRequestBatch', () => {
  const batch: RequestBatch = {
    source: { kind: 'import', name: 'Mix', playlistId: 'p1' },
    items: [{ kind: 'track', title: 'A', artist: 'B' }],
  };

  it('posts the batch with the token and parses the answer', async () => {
    const fetchFn = vi.fn(async () =>
      Response.json({
        results: [
          {
            kind: 'already',
            item: {
              id: 0,
              profile: 'u1',
              item: 'j1',
              kind: 'track',
              title: 'A',
              artist: 'B',
              addedBy: 'u1',
              addedAt: '2026-12-10T00:00:00.000Z',
              source: 'import',
            },
          },
        ],
      }),
    );
    const answer = await sendRequestBatch(
      { url: 'http://hub.test/', token: 'tok', fetch: fetchFn as unknown as typeof fetch },
      batch,
    );
    expect(answer.results[0]!.kind).toBe('already');
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://hub.test/requests/batch');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body as string)).toEqual(batch);
  });

  it("throws the hub's code and message on a refusal, and a generic one for a body that is not JSON", async () => {
    const refuse = (async () =>
      Response.json({ error: 'invalid_request', message: 'no' }, { status: 400 })) as typeof fetch;
    await expect(
      sendRequestBatch({ url: 'http://hub.test', token: 't', fetch: refuse }, batch),
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request', message: 'no' });
    const broken = (async () => new Response('oops', { status: 502 })) as typeof fetch;
    const error = await sendRequestBatch(
      { url: 'http://hub.test', token: 't', fetch: broken },
      batch,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HubError);
    expect(error).toMatchObject({ status: 502, code: 'http_error' });
  });
});
