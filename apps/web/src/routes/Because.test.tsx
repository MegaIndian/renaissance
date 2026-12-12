import { screen, waitFor, within } from '@testing-library/react';
import type { Album, Artist, JellyfinAdapter } from '@renaissance/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { historyDbName, recordListen, resetHistoryForTests, startHistory } from '../lib/history';
import { setLanguage } from '../lib/i18n';
import { updateSettings } from '../lib/settings';
import { listen, session, signInFake } from '../test/fakes';
import { renderApp } from '../test/render';

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

const artist = (id: string, name: string): Artist => ({
  id,
  name,
  isFavorite: false,
  playCount: 0,
});
const album = (id: string, title: string): Album => ({
  id,
  title,
  artistIds: ['z'],
  artistName: 'Someone',
  genres: [],
  isFavorite: false,
  playCount: 0,
});

/** The fake server's Similar answers, by artist or album id. */
function similar(
  adapter: JellyfinAdapter,
  answers: { artists?: Record<string, Artist[]>; albums?: Record<string, Album[]> },
) {
  const original = adapter.library.bind(adapter);
  const similarArtists = vi.fn((id: string) => Promise.resolve(answers.artists?.[id] ?? []));
  const similarAlbums = vi.fn((id: string) => Promise.resolve(answers.albums?.[id] ?? []));
  vi.spyOn(adapter, 'library').mockImplementation((s) => ({
    ...original(s),
    similarArtists,
    similarAlbums,
  }));
  return { similarArtists, similarAlbums };
}

const kin = ['Kin One', 'Kin Two', 'Kin Three', 'Kin Four'].map((name, i) =>
  artist(`k${i + 1}`, name),
);

describe('Because you listened (F44)', () => {
  afterEach(async () => {
    resetHistoryForTests();
    await new Promise((resolve) => {
      const request = indexedDB.deleteDatabase(historyDbName(session.server.id, session.userId));
      request.onsuccess = request.onerror = request.onblocked = resolve;
    });
    updateSettings({ listeningLog: true, mode: 'simple' });
    setLanguage('en');
  });

  it('Home shows one row in simple mode, seeded by the artist played, without what was played', async () => {
    const { adapter } = signInFake();
    const { similarArtists } = similar(adapter, {
      // k2 was played recently: it stays out.
      artists: { a1: kin },
    });
    await startHistory(session);
    await recordListen(listen({ at: hoursAgo(2) }));
    await recordListen(listen({ at: hoursAgo(1) }));
    await recordListen(
      listen({ trackId: 'x', artistIds: ['k2'], artistName: 'Kin Two', at: hoursAgo(30) }),
    );
    renderApp('/');
    const row = await screen.findByRole('region', {
      name: 'Because you listened to Kevin MacLeod',
    });
    expect(
      within(row)
        .getAllByRole('link')
        .map((l) => l.getAttribute('href')),
    ).toEqual(['/because', '/artist/k1', '/artist/k3', '/artist/k4']);
    expect(within(row).getByRole('link', { name: 'See all' })).toHaveAttribute('href', '/because');
    expect(similarArtists).toHaveBeenCalledWith('a1', expect.any(Number));
    // Simple mode: one row, no caption.
    expect(screen.getAllByRole('region', { name: /^Because you listened to/ })).toHaveLength(1);
    expect(screen.queryByText(/plays in the last 30 days/)).not.toBeInTheDocument();
    // It takes the place of Made for you: simple Home keeps three rows.
    expect(screen.queryByRole('region', { name: 'Made for you' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('main')).getAllByRole('heading', { level: 2 })).toHaveLength(3);
  });

  it('advanced Home shows up to three rows with why, an album seed when one album held the plays, and no item twice', async () => {
    updateSettings({ mode: 'advanced' });
    const { adapter } = signInFake();
    similar(adapter, {
      artists: {
        a1: kin.slice(0, 3),
        b1: [...kin.slice(0, 1), ...['m1', 'm2', 'm3'].map((id) => artist(id, `More ${id}`))],
      },
      albums: { al9: ['x1', 'x2', 'x3'].map((id) => album(id, `Like ${id}`)) },
    });
    await startHistory(session);
    for (const h of [1, 2, 3]) await recordListen(listen({ at: hoursAgo(h) }));
    for (const h of [4, 5]) {
      await recordListen(
        listen({ trackId: `b${h}`, artistIds: ['b1'], artistName: 'Bo', at: hoursAgo(h) }),
      );
    }
    await recordListen(
      listen({
        trackId: 'c1',
        artistIds: ['c1'],
        artistName: 'Cee',
        albumId: 'al9',
        albumTitle: 'Night Album',
        at: hoursAgo(6),
      }),
    );
    renderApp('/');
    const rows = await screen.findAllByRole('region', { name: /^Because you listened to/ });
    await waitFor(() =>
      expect(
        screen
          .getAllByRole('region', { name: /^Because you listened to/ })
          .map((r) => r.getAttribute('aria-label')),
      ).toEqual([
        'Because you listened to Kevin MacLeod',
        'Because you listened to Bo',
        'Because you listened to Night Album',
      ]),
    );
    expect(rows.length).toBeGreaterThan(0);
    const bo = screen.getByRole('region', { name: 'Because you listened to Bo' });
    // Kin One is already in the first row.
    expect(within(bo).queryByRole('link', { name: 'Kin One' })).not.toBeInTheDocument();
    expect(within(bo).getByText('2 plays in the last 30 days')).toBeInTheDocument();
    const night = screen.getByRole('region', { name: 'Because you listened to Night Album' });
    expect(
      within(night).getByText('Album by Cee · 1 play in the last 30 days'),
    ).toBeInTheDocument();
    expect(within(night).getAllByRole('link')).toHaveLength(3);
  });

  it('a new play moves the rows', async () => {
    const { adapter } = signInFake();
    similar(adapter, {
      artists: { a1: kin.slice(0, 3), b1: ['m1', 'm2', 'm3'].map((id) => artist(id, id)) },
    });
    await startHistory(session);
    await recordListen(listen({ at: hoursAgo(48) }));
    renderApp('/');
    await screen.findByRole('region', { name: 'Because you listened to Kevin MacLeod' });
    for (const h of [1, 2, 3]) {
      await recordListen(
        listen({ trackId: `b${h}`, artistIds: ['b1'], artistName: 'Bo', at: hoursAgo(h) }),
      );
    }
    expect(
      await screen.findByRole('region', { name: 'Because you listened to Bo' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: 'Because you listened to Kevin MacLeod' }),
    ).not.toBeInTheDocument();
  });

  it('Home says nothing in simple mode with an empty log; the page explains', async () => {
    signInFake();
    await startHistory(session);
    renderApp('/');
    await screen.findByRole('region', { name: 'Recently played' });
    expect(await screen.findByRole('region', { name: 'Made for you' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /^Because you listened/ })).not.toBeInTheDocument();
  });

  it('the page shows every row, how they are picked in advanced mode, and the empty state', async () => {
    updateSettings({ mode: 'advanced' });
    const { adapter } = signInFake();
    similar(adapter, { artists: { a1: kin } });
    await startHistory(session);
    renderApp('/because');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Because you listened' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/recent plays counting most/)).toBeInTheDocument();
    expect(await screen.findByText('Nothing to suggest yet')).toBeInTheDocument();
    expect(screen.getByText(/Play a few songs/)).toBeInTheDocument();
    await recordListen(listen({ at: hoursAgo(1) }));
    const row = await screen.findByRole('region', {
      name: 'Because you listened to Kevin MacLeod',
    });
    expect(within(row).getAllByRole('link')).toHaveLength(4);
  });

  it('with history off the page says so and shows no rows; Home keeps Made for you', async () => {
    updateSettings({ listeningLog: false });
    const { adapter } = signInFake();
    similar(adapter, { artists: { a1: kin } });
    await startHistory(session);
    await recordListen(listen({ at: hoursAgo(1) }));
    const { unmount } = renderApp('/because');
    expect(
      await screen.findByText('History is off, so there is nothing to base suggestions on.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: /^Because you listened to/ }),
    ).not.toBeInTheDocument();
    unmount();
    renderApp('/');
    expect(await screen.findByRole('region', { name: 'Made for you' })).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: /^Because you listened to/ }),
    ).not.toBeInTheDocument();
  });

  it('the page says so when the server cannot answer', async () => {
    const { adapter } = signInFake();
    const original = adapter.library.bind(adapter);
    vi.spyOn(adapter, 'library').mockImplementation((s) => ({
      ...original(s),
      similarArtists: () => Promise.reject(new Error('down')),
    }));
    await startHistory(session);
    await recordListen(listen({ at: hoursAgo(1) }));
    renderApp('/because');
    expect(
      await screen.findByText('Suggestions could not be loaded from the server.'),
    ).toBeInTheDocument();
  });

  it('reads in Gujarati', async () => {
    setLanguage('gu');
    const { adapter } = signInFake();
    similar(adapter, { artists: { a1: kin } });
    await startHistory(session);
    await recordListen(listen({ at: hoursAgo(1) }));
    renderApp('/because');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'કારણ કે તમે સાંભળ્યું' }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('region', { name: 'કારણ કે તમે Kevin MacLeod સાંભળ્યું' }),
    ).toBeInTheDocument();
  });
});
