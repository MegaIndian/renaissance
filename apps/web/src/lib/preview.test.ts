import { afterEach, describe, expect, it, vi } from 'vitest';

import { DomAudioPort, getPlayer, resetPlayerForTests } from './player';
import { startPreview, stopPreview } from './preview';

describe('one sound at a time', () => {
  afterEach(() => {
    stopPreview();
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
});
