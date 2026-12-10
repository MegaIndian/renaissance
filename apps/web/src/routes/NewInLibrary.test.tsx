import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { LibraryIndex, buildSnapshot } from '@renaissance/core';
import type { Album, Track } from '@renaissance/core';

import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { sessionStore } from '../lib/session';
import { settingsStore } from '../lib/settings';
import { dateLocale, weekHeading } from '../lib/weeks';
import { artists, playlists, signInFake, track } from '../test/fakes';
import { renderApp, renderWithI18n } from '../test/render';
import { Home } from './Home';
import { NewInLibrary, WEEK_CARDS } from './NewInLibrary';

/** Thursday 10 December 2026, evening. */
const now = new Date(2026, 11, 10, 20);
const at = (m: number, d: number) => new Date(2026, m - 1, d, 12).toISOString();

function album(id: string, title: string, dateAdded: string, extra: Partial<Album> = {}): Album {
  return {
    id,
    title,
    artistIds: ['a1'],
    artistName: 'Kevin MacLeod',
    genres: [],
    isFavorite: false,
    playCount: 0,
    dateAdded,
    ...extra,
  };
}

const newAlbums: Album[] = [
  album('lp', 'Winter Suite', at(12, 9), { trackCount: 2 }),
  album('one', 'Lone Bell', at(12, 1), { trackCount: 1 }),
  album('nov', 'Autumn Set', at(11, 25), { trackCount: 3 }),
  album('old', 'Long Ago', at(6, 1), { trackCount: 9 }),
];
const newTracks: Track[] = [
  track('w2', { title: 'Second Snow', albumId: 'lp', trackNumber: 2 }),
  track('w1', { title: 'First Snow', albumId: 'lp', trackNumber: 1 }),
  track('b1', { title: 'Lone Bell', albumId: 'one' }),
  track('solo', { title: 'Stray Song', dateAdded: at(12, 8) }),
];

function seed(albumList: Album[], trackList: Track[]) {
  const snapshot = buildSnapshot(trackList, albumList, artists, playlists, {
    syncedAt: '2026-12-10T19:00:00.000Z',
    albumArtistIds: ['a1'],
  });
  libraryStore.set({
    ...libraryStore.get(),
    snapshot,
    index: new LibraryIndex(snapshot),
    ready: true,
  });
}

afterEach(async () => {
  await setLanguage('en');
  settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
});

/** Stamped as the test runs, so the whole app (real clock, jsdom's en-US) counts it as this week. */
function seedToday() {
  const today = new Date().toISOString();
  seed(
    [{ ...newAlbums[0]!, dateAdded: today }, newAlbums[1]!],
    newTracks.map((x) => (x.id === 'solo' ? { ...x, dateAdded: today } : x)),
  );
}

describe('New in your library (F46)', () => {
  it('groups albums and singles under This week, Last week and Week of, newest first', () => {
    setLanguage('en');
    signInFake();
    seed(newAlbums, newTracks);
    renderWithI18n(<NewInLibrary now={now} locale="en-GB" />, '/new');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('New in your library');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'This week',
      'Last week',
      'Week of 23 Nov',
    ]);
    const thisWeek = screen.getByRole('region', { name: 'This week' });
    const cards = within(thisWeek).getAllByRole('listitem');
    expect(cards.map((c) => c.textContent)).toEqual([
      expect.stringContaining('Winter Suite'),
      expect.stringContaining('Stray Song'),
    ]);
    expect(cards[0]).toHaveTextContent('Kevin MacLeod · 2 songs');
    expect(cards[1]).toHaveTextContent('Kevin MacLeod · Single');
    expect(within(thisWeek).getByRole('link', { name: /Winter Suite/ })).toHaveAttribute(
      'href',
      '/album/lp',
    );
    const lastWeek = screen.getByRole('region', { name: 'Last week' });
    expect(lastWeek).toHaveTextContent('Lone Bell');
    expect(lastWeek).toHaveTextContent('Single');
    expect(screen.queryByText('Long Ago')).not.toBeInTheDocument();
  });

  it('plays an album in track order and adds a single to the queue, with a toast', async () => {
    setLanguage('en');
    const { player } = signInFake();
    seedToday();
    renderApp('/new');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Play Winter Suite' }));
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['w1', 'w2']);
    await user.click(screen.getByRole('button', { name: 'Add Stray Song to the queue' }));
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['w1', 'w2', 'solo']);
    expect(screen.getByRole('status')).toHaveTextContent('Added Stray Song to the queue');
  });

  it('asks the server for an album whose songs the cache has not got yet, and never empties the queue', async () => {
    setLanguage('en');
    const { player } = signInFake();
    const today = new Date().toISOString();
    seed([album('bare', 'Bare Album', today, { trackCount: 2 })], []);
    renderApp('/new');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Play Bare Album' }));
    // The fake server answers with its own album's two songs.
    await waitFor(() => expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t1', 't2']));
    const { adapter } = sessionStore.get();
    const down = {
      ...adapter!,
      library: () => ({ albumTracks: () => Promise.reject(new Error('down')) }),
    };
    sessionStore.set({ ...sessionStore.get(), adapter: down as never });
    await user.click(screen.getByRole('button', { name: 'Add Bare Album to the queue' }));
    expect(await screen.findByText('That did not work. Try again.')).toBeInTheDocument();
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t1', 't2']);
  });

  it('starts the week on Sunday for en-US and writes the date the American way', () => {
    setLanguage('en');
    signInFake();
    // Sunday 6 December: this week in the United States, last week in Britain.
    seed([album('sun', 'Sunday Disc', at(12, 6)), album('nov', 'Autumn Set', at(11, 18))], []);
    const view = renderWithI18n(<NewInLibrary now={now} locale="en-US" />, '/new');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'This week',
      'Week of Nov 15',
    ]);
    view.unmount();
    renderWithI18n(<NewInLibrary now={now} locale="en-GB" />, '/new');
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'Last week',
      'Week of 16 Nov',
    ]);
  });

  it('draws at most 48 cards a week and links the rest to the library by date added', () => {
    setLanguage('en');
    signInFake();
    seed(
      Array.from({ length: WEEK_CARDS + 2 }, (_, i) => album(`bulk${i}`, `Bulk ${i}`, at(12, 9))),
      [],
    );
    renderWithI18n(<NewInLibrary now={now} locale="en-GB" />, '/new');
    const week = screen.getByRole('region', { name: 'This week' });
    expect(within(week).getAllByRole('listitem')).toHaveLength(WEEK_CARDS);
    expect(within(week).getByRole('link', { name: 'See all' })).toHaveAttribute(
      'href',
      '/library?section=albums&sort=dateAdded',
    );
  });

  it('says so when nothing is new in the last eight weeks', () => {
    setLanguage('en');
    signInFake();
    seed([album('old', 'Long Ago', at(6, 1))], []);
    renderWithI18n(<NewInLibrary now={now} locale="en-GB" />, '/new');
    expect(screen.getByText('Nothing new in the last 8 weeks')).toBeInTheDocument();
    expect(screen.queryAllByRole('heading', { level: 2 })).toHaveLength(1);
  });

  it('asks to sign in when signed out', () => {
    setLanguage('en');
    renderWithI18n(<NewInLibrary now={now} />, '/new');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('New in your library');
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('reads in Gujarati, figures in Latin letters', async () => {
    await setLanguage('gu');
    signInFake();
    seed(newAlbums, newTracks);
    renderWithI18n(<NewInLibrary now={now} locale="en-GB" />, '/new');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('તમારી લાઇબ્રેરીમાં નવું');
    expect(screen.getAllByRole('heading', { level: 2 })[0]).toHaveTextContent('આ અઠવાડિયે');
    expect(screen.getAllByRole('heading', { level: 2 })[2]).toHaveTextContent(/23/);
  });

  it('is its own route, loaded on demand, titled in the tab', async () => {
    setLanguage('en');
    signInFake();
    seedToday();
    renderApp('/new');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'New in your library' }),
    ).toBeInTheDocument();
    expect(document.title).toBe('New in your library · Renaissance');
  });
});

describe('weekHeading', () => {
  it('adds the year to a week from another year and keeps the browser locale only for its own language', () => {
    const t = ((key: string, o?: { date?: string }) =>
      key === 'newInLibrary.weekOf' ? `Week of ${o?.date}` : key) as never;
    const week = { start: new Date(2025, 11, 22), label: 'earlier' as const, entries: [] };
    expect(weekHeading(week, t, 'en', new Date(2026, 0, 8), 'en-GB')).toBe('Week of 22 Dec 2025');
    expect(dateLocale('en', 'en-US')).toBe('en-US');
    expect(dateLocale('gu', 'en-US')).toBe('gu');
    expect(dateLocale('en', 'de-DE')).toBe('en-GB');
    expect(dateLocale('en', 'gu-IN')).toBe('en-GB');
    expect(dateLocale('en', 'es-US')).toBe('en-US');
  });
});

describe('Home row New this week (F46)', () => {
  it('shows this week in simple mode and its link opens the page', async () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
    signInFake();
    seedToday();
    renderApp('/');
    const row = await screen.findByRole('region', { name: 'New this week' });
    expect(within(row).getAllByRole('button', { name: /^Play / })).toHaveLength(2);
    expect(row).not.toHaveTextContent('Lone Bell');
    await userEvent.setup().click(within(row).getByRole('link', { name: 'See all' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'New in your library' }),
    ).toBeInTheDocument();
  });

  it('advanced always shows the row and its link; simple leaves it out when nothing arrived this week', async () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'advanced' });
    signInFake();
    seed([album('one', 'Lone Bell', at(12, 1))], []);
    const view = renderWithI18n(<Home now={now} locale="en-GB" />);
    const row = await screen.findByRole('region', { name: 'New this week' });
    expect(row).toHaveTextContent('Nothing new this week');
    expect(within(row).getByRole('link', { name: 'See all' })).toHaveAttribute('href', '/new');
    view.unmount();
    // With the row's chunk loaded, the row renders on the first pass, so its absence means something.
    await import('../components/NewThisWeekRow');
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
    renderWithI18n(<Home now={now} locale="en-GB" />);
    expect(screen.getByRole('region', { name: 'Recently played' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'New this week' })).not.toBeInTheDocument();
  });
});
