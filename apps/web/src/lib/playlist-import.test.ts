import { JellyfinAdapter } from '@renaissance/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { session, signInFake } from '../test/fakes';
import { ImportFileError, importFile, isCsvFile } from './playlist-import';
import { sessionStore } from './session';

const header = 'Track URI,Track Name,Album Name,Artist Name(s),Duration (ms),ISRC';

afterEach(() => vi.unstubAllGlobals());

describe('importFile', () => {
  it('matches 5,000 rows in chunks, reporting progress after each one', async () => {
    signInFake();
    const lines = Array.from(
      { length: 5000 },
      (_, i) => `spotify:track:${i},Song number ${i},Album,"Artist ${i % 50}, Guest",200000,`,
    );
    const file = new File([[header, ...lines].join('\n')], 'big_one.csv');
    const progress: number[] = [];
    const pause = vi.fn(() => Promise.resolve());
    const result = await importFile(file, {
      signal: new AbortController().signal,
      onProgress: ({ done }) => progress.push(done),
      pause,
    });
    expect(result.name).toBe('big one');
    expect(result.rows).toHaveLength(5000);
    expect(result.rows.every((r) => r.status === 'missing')).toBe(true);
    // Once with the total before the library is read, then once per 200 rows.
    expect(progress).toHaveLength(27);
    expect(progress.slice(0, 3)).toEqual([0, 0, 200]);
    expect(progress.at(-1)).toBe(5000);
    expect(pause).toHaveBeenCalledTimes(24);
  });

  it('matches by ISRC when the Jellyfin library has one, and asks only when the CSV names any', async () => {
    signInFake();
    const adapter = new JellyfinAdapter(session.server, {
      deviceName: 'test',
      deviceId: 'test',
      version: '0',
    });
    sessionStore.set((s) => ({ ...s, adapter }));
    const fetch = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            Items: [{ Id: 't3', ProviderIds: { ISRC: 'GBAYE0601498' } }],
            TotalRecordCount: 1,
          }),
        ),
      ),
    );
    vi.stubGlobal('fetch', fetch);
    const options = { signal: new AbortController().signal, onProgress: () => undefined };
    const withIsrc = new File(
      [`${header}\nspotify:track:x,A title Spotify spells its own way,,Someone,1000,GBAYE0601498`],
      'x.csv',
    );
    const result = await importFile(withIsrc, options);
    expect(result.rows[0]).toMatchObject({ status: 'matched', via: 'isrc', track: { id: 't3' } });
    expect(fetch).toHaveBeenCalledTimes(1);

    const without = new File([`${header}\nspotify:track:x,Carefree,,Kevin MacLeod,,`], 'y.csv');
    await importFile(without, options);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('signs out when the server has revoked the token, as every other request does', async () => {
    signInFake();
    const adapter = new JellyfinAdapter(session.server, {
      deviceName: 'test',
      deviceId: 'test',
      version: '0',
    });
    sessionStore.set((s) => ({ ...s, adapter }));
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('', { status: 401 }))),
    );
    const file = new File(
      [`${header}\nspotify:track:x,Carefree,,Kevin MacLeod,,GBAYE0601498`],
      'x.csv',
    );
    await importFile(file, { signal: new AbortController().signal, onProgress: () => undefined });
    expect(sessionStore.get()).toMatchObject({ status: 'signedOut', reason: 'expired' });
  });

  it('names a file it cannot read', async () => {
    signInFake();
    const broken = new File(['x'], 'broken.csv');
    broken.text = () => Promise.reject(new Error('gone'));
    await expect(
      importFile(broken, { signal: new AbortController().signal, onProgress: () => undefined }),
    ).rejects.toEqual(new ImportFileError('read'));
  });

  it('knows a CSV by its name or its type', () => {
    expect(isCsvFile(new File([''], 'a.CSV'))).toBe(true);
    expect(isCsvFile(new File([''], 'export', { type: 'text/csv' }))).toBe(true);
    expect(isCsvFile(new File([''], 'a.xlsx'))).toBe(false);
  });
});
