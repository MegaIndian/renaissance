import { describe, expect, it, vi } from 'vitest';

import { AskResponse, UNDO_PATH, createAskClient } from '../src/ask';
import type { AskAction } from '../src/ask';

const answer: AskResponse = {
  model: 'recorded',
  language: 'en',
  instant: { tracks: [], albums: [], artists: [] },
  actions: [
    {
      tool: 'set_rule',
      input: { text: 'no live versions' },
      summary: 'Rule saved',
      ranBy: 'hub',
      undoable: true,
      undo: { method: 'DELETE', path: '/rules/7' },
    },
  ],
  why: 'Noted.',
  rejected: [],
  tools: ['set_rule'],
};

/** A body that arrives in the pieces given, so an event split across reads is joined. */
function stream(...pieces: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
}

describe('createAskClient', () => {
  it('reads the instant event, then the answer, across split chunks', async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          stream(
            'event: instant\ndata: {"tracks":[],"albums":[],"art',
            'ists":[]}\n\nevent: answer\ndata: ',
            `${JSON.stringify(answer)}\n\n`,
          ),
          { status: 200 },
        ),
    );
    const client = createAskClient({ url: 'http://hub.test/', token: 'tok', fetch });
    const onInstant = vi.fn();
    await expect(client.ask({ text: 'no live' }, onInstant)).resolves.toEqual(answer);
    expect(onInstant).toHaveBeenCalledWith({ tracks: [], albums: [], artists: [] });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://hub.test/ask?stream=1');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok');
  });

  it('fails with the hub code, and when the stream ends without an answer', async () => {
    const refused = createAskClient({
      url: 'http://hub.test',
      fetch: async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 }),
    });
    await expect(refused.ask({ text: 'x' })).rejects.toMatchObject({
      status: 401,
      code: 'unauthorized',
    });
    const cut = createAskClient({
      url: 'http://hub.test',
      fetch: async () => new Response(stream('event: instant\ndata: {}\n'), { status: 200 }),
    });
    await expect(cut.ask({ text: 'x' })).rejects.toMatchObject({ code: 'stream_ended' });
    const html = createAskClient({
      url: 'http://hub.test',
      fetch: async () => new Response('<html>', { status: 502 }),
    });
    await expect(html.budget()).rejects.toMatchObject({ status: 502, code: 'http_error' });
  });

  it('asks for one JSON answer when streaming is off', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200 }));
    const client = createAskClient({ url: 'http://hub/', token: 't', fetch, stream: false });
    const onInstant = vi.fn();
    await expect(client.ask({ text: 'no live versions' }, onInstant)).resolves.toEqual(answer);
    expect(onInstant).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      'http://hub/ask',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ accept: 'application/json', authorization: 'Bearer t' }),
      }),
    );
    const failing = createAskClient({
      url: 'http://hub',
      stream: false,
      fetch: async () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 }),
    });
    await expect(failing.ask({ text: 'x' })).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it('undoes only through a request or rule route', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    const client = createAskClient({ url: 'http://hub.test', fetch });
    await client.undo(answer.actions[0]!);
    expect(fetch).toHaveBeenCalledWith(
      'http://hub.test/rules/7',
      expect.objectContaining({ method: 'DELETE' }),
    );
    const forged = { ...answer.actions[0], undo: { method: 'DELETE', path: '/log' } } as AskAction;
    await expect(client.undo(forged)).rejects.toMatchObject({ code: 'no_undo' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(UNDO_PATH.test('/requests/abc-1')).toBe(true);
    expect(UNDO_PATH.test('/requests/../log')).toBe(false);
    expect(
      AskResponse.safeParse({
        ...answer,
        actions: [{ ...answer.actions[0], undo: { method: 'DELETE', path: 'http://evil' } }],
      }).success,
    ).toBe(false);
  });

  it('reads the budget for the caller or the house', async () => {
    const budget = {
      model: 'm',
      month: '2026-12',
      capUsd: 10,
      spentUsd: 1,
      remainingUsd: 9,
      dailyCalls: 0,
      off: false,
      days: [],
    };
    const fetch = vi.fn(async () => new Response(JSON.stringify(budget), { status: 200 }));
    const client = createAskClient({ url: 'http://hub.test', fetch });
    await expect(client.budget('house')).resolves.toEqual(budget);
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe(
      'http://hub.test/budget?scope=house',
    );
  });
});
