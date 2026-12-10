import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { radioStore, resetRadioForTests } from '../lib/radio';
import { settingsStore } from '../lib/settings';
import { signInFake, track, tracks } from '../test/fakes';
import { renderApp, renderWithI18n } from '../test/render';
import { Home } from './Home';

/** Twelve songs the fake server mixes around anything, over four artists. */
const mix = Array.from({ length: 12 }, (_, i) =>
  track(`x${i}`, { title: `Mixed ${i}`, artistName: `Band ${i % 4}`, artistIds: [`b${i % 4}`] }),
);
const mixes = { artist: () => mix, song: () => mix };

describe('artist and song radio on screen (F43)', () => {
  afterEach(() => {
    resetRadioForTests();
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
  });

  it('starts from the artist page; the queue names it and Stop radio ends it', async () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'advanced' });
    resetRadioForTests({ seed: 1 });
    const { player, calls } = signInFake({ mixes });
    const user = userEvent.setup();
    const view = renderApp('/artist/a1');
    await screen.findByRole('heading', { level: 1, name: 'Kevin MacLeod' });
    await user.click(screen.getByRole('button', { name: 'Artist radio' }));
    await waitFor(() => expect(player.snapshot.queue.items.length).toBeGreaterThan(0));
    expect(calls.mixes[0]).toBe('artist a1 100');
    expect(radioStore.get()?.source.name).toBe('Kevin MacLeod');
    expect(await screen.findByRole('status')).toHaveTextContent('Playing songs like Kevin MacLeod');
    view.unmount();

    renderApp('/queue');
    const header = await screen.findByRole('region', { name: 'Artist radio: Kevin MacLeod' });
    const queued = player.snapshot.queue.items.length;
    await user.click(within(header).getByRole('button', { name: 'Stop radio' }));
    expect(radioStore.get()).toBeNull();
    expect(screen.queryByTestId('queue-radio')).not.toBeInTheDocument();
    expect(player.snapshot.queue.items).toHaveLength(queued);
  });

  it('a song row menu starts a song radio, the song first', async () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'advanced' });
    resetRadioForTests({ seed: 1 });
    const { player } = signInFake({ mixes });
    const user = userEvent.setup();
    renderApp('/album/al1');
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    await user.click(screen.getByRole('button', { name: 'More options for Carefree' }));
    await user.click(screen.getByRole('menuitem', { name: 'Song radio' }));
    await waitFor(() => expect(player.snapshot.queue.items[0]?.id).toBe('t2'));
    expect(radioStore.get()?.source).toMatchObject({ kind: 'song', name: 'Carefree' });
  });

  it('simple mode: one "Play more like this" button on Home plays a radio of the last song', async () => {
    setLanguage('en');
    resetRadioForTests({ seed: 1 });
    const { player } = signInFake({ mixes });
    const user = userEvent.setup();
    renderWithI18n(<Home />);
    await user.click(screen.getByRole('button', { name: 'Play more like this' }));
    // The fake server's last played song is Carefree.
    await waitFor(() => expect(player.snapshot.queue.items[0]?.id).toBe(tracks[1]!.id));
    expect(radioStore.get()?.source.kind).toBe('song');
  });

  it('Home offers "Play more like this" to someone with no history yet who is playing a song', async () => {
    setLanguage('en');
    resetRadioForTests({ seed: 1 });
    const { player, adapter } = signInFake({ mixes });
    const base = adapter.library.bind(adapter);
    adapter.library = (s) => ({ ...base(s), recentlyPlayed: () => Promise.resolve([]) });
    const { libraryStore } = await import('../lib/library');
    libraryStore.set((st) => ({
      ...st,
      snapshot: {
        ...st.snapshot,
        tracks: st.snapshot.tracks.map(({ lastPlayed: _played, ...x }) => ({
          ...x,
          isFavorite: false,
        })),
      },
    }));
    player.playTracks([tracks[3]!], 0);
    renderWithI18n(<Home />);
    expect(await screen.findByRole('button', { name: 'Play more like this' })).toBeInTheDocument();
    // No history: the button follows the song playing.
    expect(screen.getByText('What you play shows up here')).toBeInTheDocument();
    expect(screen.getByText('Your favourite songs appear here')).toBeInTheDocument();
  });

  it('simple mode names the artist page button "Play more like this" too', async () => {
    setLanguage('en');
    signInFake({ mixes });
    renderApp('/artist/a1');
    await screen.findByRole('heading', { level: 1, name: 'Kevin MacLeod' });
    expect(screen.getByRole('button', { name: 'Play more like this' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Artist radio' })).not.toBeInTheDocument();
  });

  it('Gujarati names the radio and its stop control in the queue', async () => {
    await setLanguage('gu');
    resetRadioForTests({ seed: 1 });
    const { player } = signInFake({ mixes });
    player.playTracks(mix.slice(0, 3), 0);
    const { queue } = player.snapshot;
    radioStore.set({
      source: { kind: 'song', id: 'x0', name: 'Carefree', ids: ['x0'], artist: 'band 0' },
      seed: 1,
      round: 1,
      used: queue.items.map((x) => x.id),
      slots: queue.keys.map((key, i) => ({ key, id: queue.items[i]!.id })),
      exhausted: false,
    });
    renderApp('/queue');
    const header = await screen.findByRole('region', { name: 'ગીત રેડિયો: Carefree' });
    expect(within(header).getByRole('button', { name: 'રેડિયો બંધ કરો' })).toBeInTheDocument();
    await setLanguage('en');
  });
});
