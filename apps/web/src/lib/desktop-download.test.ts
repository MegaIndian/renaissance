import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeDesktop } from '../test/desktop';
import { fakeAdapter, session, track } from '../test/fakes';
import { downloadSong, fileNameFor } from './desktop-download';
import { i18n, loadStrings, setLanguage } from './i18n';

describe('Download this song (desktop)', () => {
  const toast = vi.fn();
  const host = () => ({
    t: i18n.t.bind(i18n),
    session: () => ({ adapter: fakeAdapter().adapter, session }),
    toast,
  });
  beforeEach(async () => {
    await setLanguage('en');
    await loadStrings(['desktop']);
  });
  afterEach(() => toast.mockReset());

  it('names the file after the artist and the song, with the container as the extension', () => {
    expect(fileNameFor(track('t1', { title: 'Song', artistName: 'Band', container: 'flac' }))).toBe(
      'Band - Song.flac',
    );
    expect(fileNameFor(track('t1', { title: 'Song', artistName: '', container: undefined }))).toBe(
      'Song',
    );
    expect(fileNameFor(track('t9', { title: ' ', artistName: 'Band' }))).toBe('Band - t9');
    expect(fileNameFor(track('t1', { title: 'S', artistName: 'B', container: 'mp4,m4a' }))).toBe(
      'B - S.mp4',
    );
    expect(fileNameFor(track('t1', { title: 'S', artistName: 'B', container: '../x' }))).toBe(
      'B - S',
    );
  });

  it("saves the server's original file and offers to remove it again", async () => {
    const { bridge } = fakeDesktop();
    const song = track('t1', { title: 'Song', artistName: 'Band', container: 'flac' });
    await downloadSong(bridge, song, host());
    expect(bridge.saveFile).toHaveBeenCalledWith({
      url: 'http://demo.local/Items/t1/Download',
      fileName: 'Band - Song.flac',
    });
    expect(toast).toHaveBeenNthCalledWith(1, 'Saving Song…', { durationMs: 60_000 });
    const [message, options] = toast.mock.calls[1] as [string, { undo: () => void }];
    expect(message).toBe('Saved Band - Song.flac');
    options.undo();
    await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith('Removed Band - Song.flac'));
    expect(bridge.deleteSavedFile).toHaveBeenCalledWith('/Music/Band - Song.flac');
  });

  it('a closed folder dialog saves nothing and says so', async () => {
    const { bridge } = fakeDesktop({ save: () => Promise.resolve(null) });
    await downloadSong(bridge, track('t1', { title: 'Song' }), host());
    expect(toast).toHaveBeenLastCalledWith('Nothing saved');
  });

  it('a failed save is said in red', async () => {
    const { bridge } = fakeDesktop({ save: () => Promise.reject(new Error('http-404')) });
    await downloadSong(bridge, track('t1', { title: 'Song' }), host());
    expect(toast).toHaveBeenLastCalledWith('Song could not be saved', { tone: 'danger' });
  });

  it('does nothing signed out', async () => {
    const { bridge } = fakeDesktop();
    await downloadSong(bridge, track('t1'), {
      ...host(),
      session: () => ({ adapter: null, session: null }),
    });
    expect(bridge.saveFile).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });
});
