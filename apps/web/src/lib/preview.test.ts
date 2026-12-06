import { afterEach, describe, expect, it, vi } from 'vitest';

import { DomAudioPort, getPlayer, resetPlayerForTests } from './player';
import { localErrorsStore } from './errors';
import {
  playSample,
  previewUrl,
  setPreviewHub,
  setPreviewVolume,
  startPreview,
  stopPreview,
} from './preview';

describe('one sound at a time', () => {
  afterEach(() => {
    stopPreview();
    setPreviewVolume(1);
    resetPlayerForTests();
    vi.restoreAllMocks();
  });

  it('stops a playing sample when the player starts a song', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const onStop = vi.fn();
    expect(await startPreview('https://cdn.example/preview.mp3', onStop)).toBe(true);

    const port = new DomAudioPort(() => document.createElement('audio'));
    port.load('http://x/Audio/1/universal');
    await port.play();

    expect(onStop).toHaveBeenCalledTimes(1);
    expect(pause).toHaveBeenCalled();
  });

  it('pauses the player when a sample starts', async () => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const playerPause = vi.spyOn(getPlayer(), 'pause');

    await startPreview('https://cdn.example/preview.mp3');

    expect(playerPause).toHaveBeenCalledTimes(1);
  });

  it('plays a sample at the app volume and follows the slider while it plays', async () => {
    const volumes: number[] = [];
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      volumes.push(this.volume);
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const port = new DomAudioPort(() => document.createElement('audio'));
    port.setVolume(0.3);

    await startPreview('https://cdn.example/preview.mp3');
    expect(volumes).toEqual([0.3]);

    const seen: number[] = [];
    vi.spyOn(HTMLMediaElement.prototype, 'volume', 'set').mockImplementation((v: number) => {
      seen.push(v);
    });
    port.setVolume(0.6);
    expect(seen).toContain(0.6);
    expect(seen.length).toBe(3); // both song slots and the sample
  });
});

describe('expired Deezer sample links (they last 15 minutes; Discover is kept for hours)', () => {
  const song = (exp: number) => ({
    id: 'dz:track:42',
    title: 'RAPSTAR',
    artist: 'Polo G',
    preview: `https://cdnt-preview.dzcdn.net/p42.mp3?hdnea=exp=${exp}~acl=a~hmac=b`,
  });

  afterEach(() => {
    stopPreview();
    setPreviewHub(null);
    localErrorsStore.set([]);
    vi.restoreAllMocks();
  });

  it('keeps a link with time left and swaps an expired one for the hub', () => {
    setPreviewHub('/hub');
    const now = Date.now();
    const live = song(Math.floor(now / 1000) + 600);
    expect(previewUrl(live, now)).toBe(live.preview);
    expect(previewUrl(song(Math.floor(now / 1000) - 5), now)).toBe('/hub/preview/42');
  });

  it('tries the hub link once when the sample will not play, then logs it', async () => {
    setPreviewHub('/hub');
    const srcs: string[] = [];
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      srcs.push(this.src);
      return Promise.reject(new DOMException('no source', 'NotSupportedError'));
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await playSample(song(Math.floor(Date.now() / 1000) + 600))).toBe(false);

    expect(srcs).toHaveLength(2);
    expect(srcs[1]).toContain('/hub/preview/42');
    const [logged] = localErrorsStore.get();
    expect(logged).toMatchObject({ kind: 'sample', message: 'a sample would not play' });
    expect(JSON.stringify(logged?.detail)).not.toContain('hmac');
  });
});
