import { LibraryIndex, buildSnapshot } from '@renaissance/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { historyDbName, recordListen, resetHistoryForTests, startHistory } from '../lib/history';
import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { resetRediscoverForTests, snoozeStorageKey } from '../lib/rediscover';
import { updateSettings } from '../lib/settings';
import { albums, artists, listen, playlists, session, signInFake, track } from '../test/fakes';
import { renderApp } from '../test/render';

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();

/** The fixture library plus songs from a year and more ago, one of them played again last week. */
function seedLibrary() {
  const extra = [
    track('old1', {
      title: 'Old Flame',
      albumId: 'al1',
      albumTitle: 'Royalty Free',
      playCount: 9,
      lastPlayed: daysAgo(400),
    }),
    track('old2', { title: 'Long Gone', playCount: 7, lastPlayed: daysAgo(500) }),
    track('fav', {
      title: 'Loved Once',
      isFavorite: true,
      playCount: 1,
      lastPlayed: daysAgo(600),
    }),
    track('back', { title: 'Played Again', playCount: 20, lastPlayed: daysAgo(450) }),
  ];
  const snapshot = buildSnapshot(
    [
      ...libraryStore.get().snapshot.tracks.filter((x) => x.albumId !== 'al1'),
      ...extra.map((x) => ({ ...x })),
    ],
    albums,
    artists,
    playlists,
    { syncedAt: '2026-11-17T21:00:00.000Z', albumArtistIds: ['a1'] },
  );
  libraryStore.set({ ...libraryStore.get(), snapshot, index: new LibraryIndex(snapshot) });
}

describe('Rediscover', () => {
  afterEach(async () => {
    resetHistoryForTests();
    resetRediscoverForTests();
    localStorage.removeItem(snoozeStorageKey(session.server.id, session.userId));
    await new Promise((resolve) => {
      const request = indexedDB.deleteDatabase(historyDbName(session.server.id, session.userId));
      request.onsuccess = request.onerror = request.onblocked = resolve;
    });
    updateSettings({ mode: 'simple' });
    setLanguage('en');
  });

  it('lists songs loved or played a lot a year ago, leaving out one the log heard last week', async () => {
    setLanguage('en');
    const { player } = signInFake();
    seedLibrary();
    await startHistory(session);
    await recordListen(listen({ trackId: 'back', title: 'Played Again', at: daysAgo(6) }));
    renderApp('/rediscover');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Rediscover' }),
    ).toBeInTheDocument();
    const songs = await screen.findByRole('region', { name: 'Songs' });
    await waitFor(() =>
      expect(
        within(songs)
          .getAllByRole('button', { name: /^Play / })
          .map((b) => b.getAttribute('aria-label')),
      ).toEqual(['Play Loved Once', 'Play Old Flame', 'Play Long Gone']),
    );
    expect(screen.queryByText('Played Again')).not.toBeInTheDocument();

    await userEvent.setup().click(screen.getByRole('button', { name: 'Play all' }));
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['fav', 'old1', 'old2']);
  });

  it('"Not now" hides a song, says so with an undo, and the page can show it again', async () => {
    setLanguage('en');
    signInFake();
    seedLibrary();
    await startHistory(session);
    const user = userEvent.setup();
    renderApp('/rediscover');
    const songs = await screen.findByRole('region', { name: 'Songs' });
    await within(songs).findByRole('button', { name: 'Play Long Gone' });
    // Another tab hid something meanwhile: its choice is kept.
    const later = new Date(Date.now() + 86_400_000).toISOString();
    localStorage.setItem(
      snoozeStorageKey(session.server.id, session.userId),
      JSON.stringify({ 'album:elsewhere': later }),
    );
    await user.click(within(songs).getByRole('button', { name: 'More options for Long Gone' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Not now' }));
    await waitFor(() =>
      expect(within(songs).queryByRole('button', { name: 'Play Long Gone' })).toBeNull(),
    );
    expect(await screen.findByText('Hidden Long Gone for now')).toBeInTheDocument();
    expect(screen.getByText('1 hidden for now')).toBeInTheDocument();
    const stored = JSON.parse(
      localStorage.getItem(snoozeStorageKey(session.server.id, session.userId)) ?? '{}',
    ) as Record<string, string>;
    expect(Object.keys(stored).sort()).toEqual(['album:elsewhere', 'track:old2']);

    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(
      await within(songs).findByRole('button', { name: 'Play Long Gone' }),
    ).toBeInTheDocument();
    expect(localStorage.getItem(snoozeStorageKey(session.server.id, session.userId))).toBe(
      JSON.stringify({ 'album:elsewhere': later }),
    );
  });

  it('shows the album and artist with play, queue and Not now, and says why in advanced mode', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    const { player } = signInFake();
    // The whole album and artist went quiet a year ago.
    const quiet = libraryStore.get().snapshot.tracks.map((x) => ({
      ...x,
      playCount: 12,
      lastPlayed: daysAgo(400),
    }));
    const snapshot = buildSnapshot(quiet, albums, artists, playlists, {
      syncedAt: '2026-11-17T21:00:00.000Z',
      albumArtistIds: ['a1'],
    });
    libraryStore.set({ ...libraryStore.get(), snapshot, index: new LibraryIndex(snapshot) });
    await startHistory(session);
    const user = userEvent.setup();
    renderApp('/rediscover');
    const albumsRow = await screen.findByRole('region', { name: 'Albums' });
    expect(within(albumsRow).getByRole('link', { name: /Royalty Free/ })).toHaveAttribute(
      'href',
      '/album/al1',
    );
    expect(within(albumsRow).getByText(/24 plays · last played/)).toBeInTheDocument();
    expect(
      screen.getByText(/Picked from your favourites and play counts on the server/),
    ).toBeInTheDocument();
    const artistsRow = screen.getByRole('region', { name: 'Artists' });
    expect(within(artistsRow).getByRole('link', { name: /Kevin MacLeod/ })).toBeInTheDocument();

    await user.click(within(albumsRow).getByRole('button', { name: 'Play Royalty Free' }));
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t1', 't2']);
    await user.click(
      within(artistsRow).getByRole('button', { name: 'Add Kevin MacLeod to queue' }),
    );
    expect(player.snapshot.queue.items).toHaveLength(6);

    await user.click(within(artistsRow).getByRole('button', { name: 'Not now: Kevin MacLeod' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Artists' })).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Show them again' }));
    expect(await screen.findByRole('region', { name: 'Artists' })).toBeInTheDocument();
  });

  it('says there is nothing yet when nothing qualifies', async () => {
    setLanguage('en');
    signInFake();
    await startHistory(session);
    renderApp('/rediscover');
    expect(await screen.findByText('Nothing to rediscover yet')).toBeInTheDocument();
  });

  it('reads in Gujarati', async () => {
    setLanguage('gu');
    signInFake();
    seedLibrary();
    await startHistory(session);
    renderApp('/rediscover');
    expect(await screen.findByRole('heading', { level: 1, name: 'ફરી શોધો' })).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'ગીતો' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'બધું વગાડો' })).toBeInTheDocument();
  });
});

describe('Rediscover on Home', () => {
  afterEach(() => {
    resetHistoryForTests();
    resetRediscoverForTests();
    localStorage.removeItem(snoozeStorageKey(session.server.id, session.userId));
    updateSettings({ mode: 'simple' });
    setLanguage('en');
  });

  it('simple mode: the row takes the place of Made for you when it has something, with See all', async () => {
    setLanguage('en');
    signInFake();
    seedLibrary();
    renderApp('/');
    const row = await screen.findByRole('region', { name: 'Rediscover' });
    expect(screen.queryByRole('region', { name: 'Made for you' })).toBeNull();
    expect(within(row).getByRole('button', { name: 'Play Loved Once' })).toBeInTheDocument();
    expect(within(row).getByRole('link', { name: 'See all' })).toHaveAttribute(
      'href',
      '/rediscover',
    );
    // Old Flame's album is not in the row (two songs, not played enough), so the song stays.
    expect(within(row).getByRole('button', { name: 'Play Old Flame' })).toBeInTheDocument();
  });

  it('simple mode with nothing to rediscover keeps Made for you', async () => {
    setLanguage('en');
    signInFake();
    renderApp('/');
    expect(await screen.findByRole('region', { name: 'Made for you' })).toBeInTheDocument();
    // Give the lazy row time to settle: it must leave Made for you in place.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByRole('region', { name: 'Made for you' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Rediscover' })).toBeNull();
  });

  it('advanced mode: the row shows with its empty sentence, beside Made for you', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    await startHistory(session);
    renderApp('/');
    const row = await screen.findByRole('region', { name: 'Rediscover' });
    expect(within(row).getByText('Nothing to rediscover yet')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Made for you' })).toBeInTheDocument();
  });
});
