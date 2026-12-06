import { afterEach, describe, expect, it, vi } from 'vitest';

import { DomAudioPort, getPlayer, resetPlayerForTests } from './player';
import { setPreviewVolume, startPreview, stopPreview } from './preview';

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
