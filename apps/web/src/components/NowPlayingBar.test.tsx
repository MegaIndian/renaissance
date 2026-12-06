import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { current as currentTrack } from '@renaissance/core';
import type { TFunction } from 'i18next';

import { setHubForTests } from '../lib/hub';
import { i18n, setLanguage } from '../lib/i18n';
import * as library from '../lib/library';
import { playSample, sampleStore, stopPreview } from '../lib/preview';
import { setViewport } from '../test/setup';
import { signInFake, track, tracks } from '../test/fakes';
import { fakeHub, request, useFakeHub } from '../test/hub';
import { renderWithI18n } from '../test/render';
import { NowPlayingBar } from './NowPlayingBar';
import { TrackRow } from './TrackRow';

describe('NowPlayingBar placeholder colour', () => {
  it('hashes the track id, so the bar and the row show the same song in the same colour', () => {
    setLanguage('en');
    setViewport(1280);
    const { player } = signInFake();
    // A track with an album: the bar used to hash the album id and disagree with its own row.
    const track = tracks.find((t) => t.albumId)!;
    player.playTracks([track], 0);
    renderWithI18n(
      <>
        <div data-testid="row">
          <TrackRow track={track} index={0} onPlay={() => undefined} />
        </div>
        <NowPlayingBar />
      </>,
    );
    const row = within(screen.getByTestId('row')).getByTestId('placeholder-art');
    const bar = within(screen.getByRole('contentinfo')).getByTestId('placeholder-art');
    expect(bar.style.background).toBe(row.style.background);
    expect(bar.style.background).not.toBe('');
  });
});

describe('NowPlayingBar with a catalogue sample', () => {
  const songs = ['A', 'B', 'C'].map((name) => ({
    id: `dz:track:${name}`,
    title: `Song ${name}`,
    artist: 'Polo G',
    preview: `https://cdn.test/${name}.mp3`,
  }));
  const playing: HTMLMediaElement[] = [];

  beforeEach(() => {
    playing.length = 0;
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      playing.push(this);
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      Object.defineProperty(this, 'paused', { value: true, configurable: true });
      this.dispatchEvent(new Event('pause'));
    });
  });
  afterEach(() => {
    stopPreview();
    vi.restoreAllMocks();
  });

  it('shows the sample with pause, next through its list, the next one when it ends, and close', async () => {
    setLanguage('en');
    setViewport(390);
    signInFake();
    renderWithI18n(<NowPlayingBar />);
    await act(async () => {
      await playSample(songs[0]!, songs);
    });
    const bar = screen.getByRole('contentinfo', { name: 'Sample of Song A' });
    expect(within(bar).getByText('Sample · Polo G')).toBeInTheDocument();
    const user = userEvent.setup();

    await user.click(within(bar).getByRole('button', { name: 'Pause' }));
    expect(within(bar).getByRole('button', { name: 'Play' })).toBeInTheDocument();
    await user.click(within(bar).getByRole('button', { name: 'Play' }));
    expect(within(bar).getByRole('button', { name: 'Pause' })).toBeInTheDocument();

    await user.click(within(bar).getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('contentinfo', { name: 'Sample of Song B' })).toBeInTheDocument();

    // The sample ends: the next one in the list starts by itself.
    await act(async () => {
      playing.at(-1)!.dispatchEvent(new Event('ended'));
    });
    const last = screen.getByRole('contentinfo', { name: 'Sample of Song C' });
    expect(within(last).getByRole('button', { name: 'Next' })).toBeDisabled();

    await user.click(within(last).getByRole('button', { name: 'Stop the sample' }));
    expect(screen.queryByRole('contentinfo', { name: /Sample of/ })).toBeNull();
  });

  it('after Add, Next still moves through the same list and plays the next sample', async () => {
    setLanguage('en');
    setViewport(390);
    signInFake();
    const hub = useFakeHub();
    renderWithI18n(<NowPlayingBar />);
    await act(async () => {
      await playSample(songs[0]!, songs);
    });
    const user = userEvent.setup();
    const bar = screen.getByRole('contentinfo', { name: 'Sample of Song A' });
    await user.click(within(bar).getByRole('button', { name: /^Add Song A/ }));
    await vi.waitFor(() => expect(hub.created).toHaveLength(1));
    const added = screen.getByRole('contentinfo', { name: 'Sample of Song A' });
    expect(within(added).queryByRole('button', { name: /^Add Song A/ })).toBeNull();

    await user.click(within(added).getByRole('button', { name: 'Next' }));
    const next = screen.getByRole('contentinfo', { name: 'Sample of Song B' });
    expect(playing.at(-1)!.src).toBe('https://cdn.test/B.mp3');
    expect(playing.at(-1)!.paused).toBe(false);
    // Add's status stays with Song A: Song B can still be added.
    expect(within(next).getByRole('button', { name: /^Add Song B/ })).toBeInTheDocument();

    await user.click(within(next).getByRole('button', { name: 'Previous' }));
    expect(screen.getByRole('contentinfo', { name: 'Sample of Song A' })).toBeInTheDocument();
    setHubForTests(null);
  });

  describe('when an added sample turns Ready while it plays', () => {
    /** Song A's sample is added from the bar and its request turns Ready: Song A from the library. */
    async function addThenReady(name: 'A' | 'B') {
      setLanguage('en');
      setViewport(1280);
      const fake = signInFake();
      vi.spyOn(library, 'refreshLibrary').mockResolvedValue();
      const full = track(`jf-${name}`, { title: `Song ${name}`, artistName: 'Polo G' });
      library.libraryStore.set((s) => ({
        ...s,
        snapshot: { ...s.snapshot, tracks: [...s.snapshot.tracks, full] },
      }));
      const hub = fakeHub();
      setHubForTests(hub.client, 'u1', i18n.t.bind(i18n) as TFunction);
      renderWithI18n(<NowPlayingBar />);
      const at = songs.findIndex((s) => s.title === `Song ${name}`);
      await act(async () => {
        await playSample(songs[at]!, songs);
      });
      const user = userEvent.setup();
      const bar = screen.getByRole('contentinfo', { name: `Sample of Song ${name}` });
      await user.click(within(bar).getByRole('button', { name: new RegExp(`^Add Song ${name}`) }));
      await vi.waitFor(() => expect(hub.created).toHaveLength(1));
      const ready = () =>
        act(() =>
          hub.emit({
            type: 'ready',
            request: request({ title: `Song ${name}`, artist: 'Polo G', status: 'ready' }),
          }),
        );
      return { ...fake, hub, user, ready };
    }

    it('plays the full song, and Next plays the next sample of the list', async () => {
      const { player, user, ready } = await addThenReady('A');
      ready();
      await vi.waitFor(() => expect(currentTrack(player.snapshot.queue)?.id).toBe('jf-A'));
      expect(sampleStore.get().song).toBeNull();
      expect(player.snapshot.status).toBe('playing');

      const bar = screen.getByRole('contentinfo');
      await user.click(within(bar).getByRole('button', { name: 'Next' }));
      expect(screen.getByRole('contentinfo', { name: 'Sample of Song B' })).toBeInTheDocument();
      expect(sampleStore.get().list.map((s) => s.id)).toEqual(songs.map((s) => s.id));
      expect(playing.at(-1)!.src).toBe('https://cdn.test/B.mp3');
      expect(playing.at(-1)!.paused).toBe(false);
      setHubForTests(null);
    });

    it('goes on to the next sample when the full song ends', async () => {
      const { player, audio, ready } = await addThenReady('A');
      ready();
      await vi.waitFor(() => expect(currentTrack(player.snapshot.queue)?.id).toBe('jf-A'));
      act(() => audio.emit({ type: 'ended' }));
      expect(screen.getByRole('contentinfo', { name: 'Sample of Song B' })).toBeInTheDocument();
      expect(playing.at(-1)!.src).toBe('https://cdn.test/B.mp3');
      setHubForTests(null);
    });

    it('goes back to the sample before it on Previous', async () => {
      const { player, user, ready } = await addThenReady('B');
      ready();
      await vi.waitFor(() => expect(currentTrack(player.snapshot.queue)?.id).toBe('jf-B'));
      const bar = screen.getByRole('contentinfo');
      await user.click(within(bar).getByRole('button', { name: 'Previous' }));
      expect(screen.getByRole('contentinfo', { name: 'Sample of Song A' })).toBeInTheDocument();
      expect(playing.at(-1)!.src).toBe('https://cdn.test/A.mp3');
      setHubForTests(null);
    });

    it('leaves the sample the user moved on to playing, with its list', async () => {
      const { player, user, ready } = await addThenReady('A');
      const bar = screen.getByRole('contentinfo', { name: 'Sample of Song A' });
      await user.click(within(bar).getByRole('button', { name: 'Next' }));
      ready();
      await vi.waitFor(() => expect(library.refreshLibrary).toHaveBeenCalled());
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByRole('contentinfo', { name: 'Sample of Song B' })).toBeInTheDocument();
      expect(sampleStore.get()).toMatchObject({ playing: true, list: songs });
      expect(player.snapshot.queue.index).toBe(-1);
      setHubForTests(null);
    });
  });

  it('keeps the volume slider on a wide screen while a sample plays, and it sets the sample volume', async () => {
    setLanguage('en');
    setViewport(1280);
    const { player } = signInFake();
    renderWithI18n(<NowPlayingBar />);
    await act(async () => {
      await playSample(songs[0]!, songs);
    });
    const bar = screen.getByRole('contentinfo', { name: 'Sample of Song A' });
    const slider = within(bar).getByRole('slider', { name: 'Volume' });
    act(() => {
      fireEvent.change(slider, { target: { value: '30' } });
    });
    // The player's setVolume passes it on to the sample (player.ts → setPreviewVolume).
    expect(player.snapshot.volume).toBeCloseTo(0.3);
    expect(within(bar).getByRole('slider', { name: 'Volume' })).toHaveValue('30');
  });
});
