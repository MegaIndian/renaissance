import { describe, expect, it, vi } from 'vitest';

import {
  REQUEST_FAILURES,
  canCancelRequest,
  canRetryRequest,
  createHubClient,
  isActiveRequest,
  newerRequest,
  requestFailure,
  requestPercent,
  visibleProgress,
} from '../src/index';
import type { MusicRequest } from '../src/index';
import en from '../src/i18n/locales/en/requests.json';

describe('requestFailure: hub failure codes in plain words (F63)', () => {
  it('maps every code the hub fails a request with to one family', () => {
    expect(requestFailure('no_results')).toBe('nobodySharing');
    expect(requestFailure('no_candidates')).toBe('nobodySharing');
    expect(requestFailure('not_found_in_time')).toBe('nobodySharing');
    expect(requestFailure('download_failed')).toBe('downloadStopped');
    expect(requestFailure('interrupted')).toBe('downloadStopped');
    expect(requestFailure('import_failed')).toBe('couldNotAdd');
    expect(requestFailure('track_unmapped')).toBe('couldNotAdd');
    expect(requestFailure('lidarr_artist')).toBe('couldNotAdd');
    expect(requestFailure('lidarr_album')).toBe('couldNotAdd');
    expect(requestFailure('catalogue_miss')).toBe('notInCatalogue');
    expect(requestFailure('catalogue_busy')).toBe('busy');
    expect(requestFailure('soulseek_quiet')).toBe('busy');
    expect(requestFailure('not_configured')).toBe('notConfigured');
  });

  it('answers other for no code, an unknown one and inherited object keys', () => {
    expect(requestFailure(undefined)).toBe('other');
    expect(requestFailure('')).toBe('other');
    expect(requestFailure('error')).toBe('other');
    expect(requestFailure('a_code_from_a_newer_hub')).toBe('other');
    expect(requestFailure('constructor')).toBe('other');
    expect(requestFailure('toString')).toBe('other');
  });

  it('has an English sentence for every family', () => {
    for (const family of REQUEST_FAILURES) expect(en.requests.failure[family]).toBeTruthy();
    expect(en.requests.failure.nobodySharing).toBe('Nobody is sharing this song right now');
    expect(en.requests.failure.downloadStopped).toBe('The download stopped');
    expect(en.requests.failure.couldNotAdd).toBe('Found it but could not add it to the library');
  });
});

describe('what a request card offers', () => {
  it('retries failed and cancelled ones, cancels only before the download', () => {
    expect(canRetryRequest('failed')).toBe(true);
    expect(canRetryRequest('cancelled')).toBe(true);
    for (const s of ['requested', 'finding', 'downloading', 'importing', 'ready'] as const)
      expect(canRetryRequest(s)).toBe(false);
    expect(canCancelRequest('requested')).toBe(true);
    expect(canCancelRequest('finding')).toBe(true);
    for (const s of ['downloading', 'importing', 'ready', 'failed', 'cancelled'] as const)
      expect(canCancelRequest(s)).toBe(false);
    expect(isActiveRequest('importing')).toBe(true);
    expect(isActiveRequest('ready')).toBe(false);
  });

  it('shows a download percentage and an album song count, never 0 of 0', () => {
    const percent = { unit: 'percent', done: 42, total: 100 } as const;
    const songs = { unit: 'songs', done: 3, total: 9 } as const;
    expect(visibleProgress('downloading', percent)).toBe(percent);
    expect(visibleProgress('finding', songs)).toBe(songs);
    expect(visibleProgress('finding', percent)).toBeUndefined();
    expect(visibleProgress('ready', percent)).toBeUndefined();
    expect(visibleProgress('downloading', { unit: 'songs', done: 0, total: 0 })).toBeUndefined();
    expect(visibleProgress('downloading', undefined)).toBeUndefined();
    expect(requestPercent(percent)).toBe(42);
    expect(requestPercent({ unit: 'songs', done: 3, total: 9 })).toBe(33);
    expect(requestPercent({ unit: 'percent', done: 150, total: 100 })).toBe(100);
    expect(requestPercent({ unit: 'percent', done: 5, total: 0 })).toBe(0);
  });
});

describe('the hub client for the whole house', () => {
  it('asks for the house list and stream only when told, and reads the profile', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.endsWith('/me'))
        return new Response(
          JSON.stringify({
            id: 'u1',
            name: 'Sahil',
            role: 'admin',
            mode: 'advanced',
            language: 'en',
          }),
        );
      if (url.includes('/events')) return new Response(null, { status: 500 });
      return new Response('[]');
    });
    const hub = createHubClient({
      url: 'http://hub.test',
      token: 't',
      fetch: fetchMock as unknown as typeof fetch,
    });
    expect((await hub.me()).role).toBe('admin');
    await hub.requests();
    await hub.requests('house');
    await new Promise((resolve) => hub.events(() => {}, resolve));
    await new Promise((resolve) => hub.events(() => {}, resolve, 'house'));
    expect(calls).toEqual([
      'http://hub.test/me',
      'http://hub.test/requests',
      'http://hub.test/requests?scope=house',
      'http://hub.test/events',
      'http://hub.test/events?scope=house',
    ]);
  });
});

describe('newerRequest: an older copy never covers a newer one (F63)', () => {
  const base: MusicRequest = {
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'track',
    title: 'Fireman',
    artist: 'Lil Wayne',
    requestedBy: 'u1',
    requestedByName: 'Sahil',
    status: 'requested',
    createdAt: '2026-12-12T10:00:00.000Z',
    updatedAt: '2026-12-12T10:00:00.000Z',
    steps: [{ at: '2026-12-12T10:00:00.000Z', status: 'requested' }],
  };
  const failed: MusicRequest = {
    ...base,
    status: 'failed',
    reason: 'no_results',
    updatedAt: '2026-12-12T10:00:00.400Z',
    steps: [
      ...base.steps,
      { at: '2026-12-12T10:00:00.400Z', status: 'failed', reason: 'no_results' },
    ],
  };

  it('keeps the later updatedAt whichever arrives last', () => {
    expect(newerRequest(undefined, base)).toBe(base);
    expect(newerRequest(failed, base)).toBe(failed);
    expect(newerRequest(base, failed)).toBe(failed);
  });

  it('on the same instant keeps the copy with more steps, else the incoming one', () => {
    const sameInstant = { ...failed, updatedAt: base.updatedAt };
    expect(newerRequest(sameInstant, base)).toBe(sameInstant);
    const again = { ...base };
    expect(newerRequest(base, again)).toBe(again);
  });
});
