import { JellyfinAdapter } from '@renaissance/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { session, signInFake } from '../test/fakes';
import {
  ImportFileError,
  autoChoice,
  isImportFile,
  loadImport,
  matchImport,
} from './playlist-import';
import type { ImportResult } from './playlist-import';
import { sessionStore } from './session';

/** Read, name and match one file as the page does when nothing needs asking. */
async function importFile(
  file: File,
  options: Parameters<typeof matchImport>[2],
): Promise<ImportResult> {
  const loaded = await loadImport([file]);
  const choice = autoChoice(loaded);
  if (!choice) throw new Error('the file needs a choice');
  return matchImport(loaded, choice, options);
}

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
    broken.arrayBuffer = () => Promise.reject(new Error('gone'));
    await expect(
      importFile(broken, { signal: new AbortController().signal, onProgress: () => undefined }),
    ).rejects.toEqual(new ImportFileError('read'));
  });

  it('knows an export by its name or its type', () => {
    expect(isImportFile(new File([''], 'a.CSV'))).toBe(true);
    expect(isImportFile(new File([''], 'Road Trip.txt'))).toBe(true);
    expect(isImportFile(new File([''], 'Library.xml'))).toBe(true);
    expect(isImportFile(new File([''], 'export', { type: 'text/csv' }))).toBe(true);
    expect(isImportFile(new File([''], 'a.xlsx'))).toBe(false);
    expect(isImportFile(new File([''], 'a.json', { type: 'application/json' }))).toBe(false);
  });

  it('turns away files that are not exports', async () => {
    await expect(loadImport([new File(['x'], 'a.xlsx')])).rejects.toEqual(
      new ImportFileError('notSupported'),
    );
  });
});

describe('other sources', () => {
  const options = { signal: new AbortController().signal, onProgress: () => undefined };
  const fixture = (name: string, bytes: BlobPart) => new File([bytes], name);

  it("reads Apple Music's UTF-16 text export and matches it", async () => {
    signInFake();
    const text = 'Name\tArtist\tAlbum\tTime\rCarefree\tKevin MacLeod\tRoyalty Free\t\r';
    const utf16 = new Uint8Array([0xff, 0xfe, ...new Uint8Array(Buffer.from(text, 'utf16le'))]);
    const loaded = await loadImport([fixture('Road Trip.txt', utf16)]);
    expect(loaded.detected).toBe('appleText');
    const result = await matchImport(loaded, { source: 'appleText' }, options);
    expect(result).toMatchObject({ name: 'Road Trip', source: 'appleText', skipped: 0 });
    expect(result.rows[0]).toMatchObject({ status: 'matched', track: { id: 't2' } });
  });

  it('pairs a YouTube playlist with its songs file, in either order', async () => {
    signInFake();
    const playlist = fixture(
      'Road trip-videos.csv',
      'Video ID,Playlist Video Creation Timestamp\nv2,x\nv9,x\n',
    );
    const songs = fixture(
      'music-library-songs.csv',
      'Video ID,Song Title,Album Title,Artist Name 1\nv2,Carefree (Official Video),,Kevin MacLeod - Topic\n',
    );
    const loaded = await loadImport([songs, playlist]);
    expect(loaded.detected).toBe('youtubePlaylist');
    const result = await matchImport(loaded, { source: 'youtubePlaylist' }, options);
    expect(result).toMatchObject({ name: 'Road trip', unnamed: 1, ignored: 0 });
    expect(result.rows[0]).toMatchObject({ status: 'matched', source: { title: 'Carefree' } });
    // Among other Takeout files, in any order; the other playlist is counted as left out.
    const other = fixture('Gym-videos.csv', 'Video ID,Playlist Video Creation Timestamp\nv2,x\n');
    const three = await loadImport([playlist, other, songs]);
    expect(three).toMatchObject({ fileName: 'Road trip-videos.csv', ignored: 1 });
    expect(three.songs).toContain('Carefree');
    const alone = await loadImport([playlist]);
    await expect(matchImport(alone, { source: 'youtubePlaylist' }, options)).rejects.toEqual(
      new ImportFileError('videoIds'),
    );
  });

  it('asks for columns or a playlist only when the file needs it', async () => {
    const own = await loadImport([fixture('mine.csv', 'Tune,Who\nCarefree,Kevin MacLeod\n')]);
    expect(autoChoice(own)).toBeNull();
    const plain = await loadImport([fixture('mine.csv', 'Title,Artist\nCarefree,Kevin MacLeod\n')]);
    expect(autoChoice(plain)).toEqual({ source: 'generic' });
    const two = await loadImport([
      fixture('tmm.csv', 'Track name,Artist name,Album,Playlist name\nA,B,,One\nC,D,,Two\n'),
    ]);
    expect(autoChoice(two)).toBeNull();
    const xml = await loadImport([
      fixture('x.xml', '<?xml version="1.0"?><plist><array/></plist>'),
    ]);
    expect(() => autoChoice(xml)).toThrow(new ImportFileError('xml'));
  });
});
