import type { HubClient } from '@renaissance/core';
import type { MissingRequest, RequestBatch } from '@renaissance/core/request-batch';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { request } from '../test/hub';
import { session } from '../test/fakes';
import { requestsStore, setHubForTests } from './hub';
import { i18n } from './i18n';
import { missingRowView, requestMissing } from './import-requests';
import type { MissingStates } from './import-requests';
import { sessionStore } from './session';
import { toastStore } from './toast';

const t = i18n.t.bind(i18n);
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const rows: MissingRequest[] = Array.from({ length: 150 }, (_, i) => ({
  index: i * 2,
  request: { kind: 'track', title: `Song ${i}`, artist: 'Someone' },
}));
const source = { kind: 'import' as const, name: 'Big', playlistId: 'p1' };

afterEach(() => {
  setHubForTests(null);
  vi.restoreAllMocks();
});

describe('requestMissing', () => {
  it('sends a long list in calls of 100, in order, and marks what the hub did not take', async () => {
    sessionStore.set({
      status: 'signedIn',
      session,
      adapter: null,
      vault: 'encrypted',
      reason: null,
    });
    setHubForTests({ url: 'http://hub.test' } as unknown as HubClient);
    const sent: RequestBatch[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const batch = JSON.parse(String(init?.body)) as RequestBatch;
      sent.push(batch);
      if (sent.length === 2) return Response.json({ error: 'busy' }, { status: 503 });
      return Response.json({
        results: batch.items.map((item, i) => ({
          kind: 'requested',
          request: request({ id: uuid(i + 1), title: item.title }),
        })),
      });
    });
    const seen: MissingStates[] = [];
    const states = await requestMissing(rows, source, t, (s) => seen.push(s));
    expect(sent.map((b) => b.items.length)).toEqual([100, 50]);
    expect(sent[0]!.items[0]!.title).toBe('Song 0');
    expect(sent[1]!.items[0]!.title).toBe('Song 100');
    // Sending, then after each call.
    expect(seen).toHaveLength(3);
    expect([...seen[0]!.values()].every((s) => s.kind === 'sending')).toBe(true);
    expect(states.get(0)).toEqual({ kind: 'requested', requestId: uuid(1) });
    expect(states.get(200)).toEqual({ kind: 'notSent' });
    expect(requestsStore.get().size).toBe(100);
    // One toast says both, and keeps the Undo for the 100 that went.
    expect(toastStore.get()).toMatchObject({
      message: 'Requested 100 of 150 songs; the hub stopped answering',
      tone: 'danger',
    });
    expect(toastStore.get()?.undo).toBeTypeOf('function');
  });

  it('gives a later row naming the same song the first row’s state', async () => {
    sessionStore.set({
      status: 'signedIn',
      session,
      adapter: null,
      vault: 'encrypted',
      reason: null,
    });
    setHubForTests({ url: 'http://hub.test' } as unknown as HubClient);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ results: [{ kind: 'requested', request: request({ id: uuid(1) }) }] }),
    );
    const states = await requestMissing([{ ...rows[0]!, also: [7] }], source, t, () => undefined);
    expect(states.get(7)).toEqual({ kind: 'requested', requestId: uuid(1) });
  });

  it('sends nothing without a hub', async () => {
    setHubForTests(null);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const states = await requestMissing(rows.slice(0, 2), source, t, () => undefined);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect([...states.values()]).toEqual([{ kind: 'notSent' }, { kind: 'notSent' }]);
  });
});

describe('missingRowView', () => {
  it('words each state, following the request store', () => {
    const live = request({ id: uuid(1), status: 'finding' });
    const requests = new Map([[live.id, live]]);
    expect(missingRowView(undefined, requests, t)).toEqual({});
    expect(missingRowView({ kind: 'requested', requestId: uuid(1) }, requests, t)).toEqual({
      status: 'finding',
      tone: 'muted',
    });
    expect(missingRowView({ kind: 'onItsWay', requestId: uuid(1) }, requests, t).line).toBe(
      'Already on its way',
    );
    // A request the store has not heard of yet reads as just requested.
    expect(missingRowView({ kind: 'requested', requestId: uuid(9) }, requests, t).status).toBe(
      'requested',
    );
    const failed = request({ id: uuid(2), status: 'failed', reason: 'something_new' });
    expect(
      missingRowView({ kind: 'onItsWay', requestId: uuid(2) }, new Map([[failed.id, failed]]), t),
    ).toEqual({ status: 'failed', line: 'Something went wrong', tone: 'danger' });
  });
});
