import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { updateSettings } from '../lib/settings';
import { LibraryIndex, buildSnapshot } from '@renaissance/core';

import { resetHouseForTests } from '../lib/house-requests';
import { collectionStore, setHubForTests } from '../lib/hub';
import { libraryStore } from '../lib/library';
import { signInFake } from '../test/fakes';
import { entry, fakeHub } from '../test/hub';
import { renderApp } from '../test/render';

describe('Library', () => {
  afterEach(() => updateSettings({ mode: 'simple' }));

  it('simple mode: four sections, songs play from the row, favourites toggle from the heart', async () => {
    setLanguage('en');
    const { player, calls } = signInFake();
    renderApp('/library?section=tracks');
    const user = userEvent.setup();
    const sections = await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(
      within(sections)
        .getAllByRole('radio')
        .map((r) => r.textContent),
    ).toEqual(['Artists', 'Albums', 'Songs', 'Playlists']);
    expect(screen.queryByRole('toolbar')).not.toBeInTheDocument();
    expect(screen.getByText('4 songs')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Play Carefree' }));
    expect(player.snapshot.queue.items.map((t) => t.id)).toEqual(['t2', 't3', 't4', 't1']);
    expect(player.snapshot.queue.index).toBe(0);
    await user.click(
      within(screen.getByRole('list')).getAllByRole('button', { name: 'Add to favourites' })[0]!,
    );
    expect(calls.favorites).toEqual([{ id: 't2', favorite: true }]);
    expect(screen.getByRole('status')).toHaveTextContent('Added Carefree to favourites');
  });

  it('advanced mode: seven sections, sort and filter from the toolbar, URL carries the state', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    renderApp('/library?section=tracks&sort=playCount');
    const user = userEvent.setup();
    const sections = await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(within(sections).getAllByRole('radio')).toHaveLength(7);
    const list = screen.getByRole('list');
    expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent('Carefree');
    await user.click(screen.getByRole('button', { name: 'Favourites only' }));
    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText('1 song')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByText('4 songs')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sort by' }));
    await user.click(screen.getByRole('menuitem', { name: 'Name' }));
    expect(within(screen.getByRole('list')).getAllByRole('listitem')[0]).toHaveTextContent(
      'Carefree',
    );
    await user.click(screen.getByRole('button', { name: 'Sort by' }));
    await user.click(screen.getByRole('menuitem', { name: 'Descending' }));
    expect(within(screen.getByRole('list')).getAllByRole('listitem')[0]).toHaveTextContent(
      'Sneaky Snitch',
    );
    await user.click(screen.getByRole('button', { name: 'Genre' }));
    await user.click(screen.getByRole('menuitem', { name: 'Orchestra' }));
    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(1);
    await user.click(within(sections).getByRole('radio', { name: 'Genres' }));
    expect(screen.getByRole('grid')).toBeInTheDocument();
    await user.click(within(sections).getByRole('radio', { name: 'Years' }));
    expect(screen.getByRole('link', { name: /2014/ })).toBeInTheDocument();
    await user.click(within(sections).getByRole('radio', { name: 'Albums' }));
    expect(screen.getByRole('link', { name: /Royalty Free/ })).toBeInTheDocument();
  });

  it('the song count waits for the cache: no "0 songs" while the library loads from disk', async () => {
    setLanguage('en');
    signInFake();
    const empty = buildSnapshot([], [], [], [], null);
    libraryStore.set({
      snapshot: empty,
      index: new LibraryIndex(empty),
      sync: { status: 'loading', progress: null, mode: null, error: null },
      ready: false,
      persisted: true,
    });
    renderApp('/library?section=tracks');
    await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(screen.queryByText(/\d+ songs?$/)).not.toBeInTheDocument();
    // The cache was read and it was empty: the first sync is running. Still no "0 songs" (prod AE).
    libraryStore.set({
      ...libraryStore.get(),
      ready: true,
      sync: {
        status: 'syncing',
        progress: { kind: 'artist', done: 1, total: 1 },
        mode: null,
        error: null,
      },
    });
    expect(await screen.findByText(/Loading your library for the first time/)).toBeInTheDocument();
    expect(screen.queryByText(/\d+ songs?$/)).not.toBeInTheDocument();
    libraryStore.set({
      ...libraryStore.get(),
      ready: true,
      sync: { status: 'idle', progress: null, mode: null, error: null },
    });
    expect(await screen.findByText('0 songs')).toBeInTheDocument();
  });

  it('the albums and artists counts and the playlists empty state wait for the cache too (func AC)', async () => {
    setLanguage('en');
    signInFake();
    const empty = buildSnapshot([], [], [], [], null);
    libraryStore.set({
      snapshot: empty,
      index: new LibraryIndex(empty),
      sync: { status: 'loading', progress: null, mode: null, error: null },
      ready: false,
      persisted: true,
    });
    renderApp('/library?section=albums');
    const user = userEvent.setup();
    const sections = await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(screen.queryByText(/\d+ albums?$/)).not.toBeInTheDocument();
    await user.click(within(sections).getByRole('radio', { name: 'Artists' }));
    expect(screen.queryByText(/\d+ artists?$/)).not.toBeInTheDocument();
    await user.click(within(sections).getByRole('radio', { name: 'Playlists' }));
    expect(screen.queryByText('No playlists yet')).not.toBeInTheDocument();
    expect(screen.getByText(/Loading your library for the first time/)).toBeInTheDocument();
    libraryStore.set({
      ...libraryStore.get(),
      ready: true,
      sync: { status: 'idle', progress: null, mode: null, error: null },
    });
    expect(await screen.findByText('No playlists yet')).toBeInTheDocument();
    await user.click(within(sections).getByRole('radio', { name: 'Albums' }));
    expect(await screen.findByText('0 albums')).toBeInTheDocument();
  });

  it('a first sync that fails says so, instead of claiming a last time and an empty library (func AD)', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    const empty = buildSnapshot([], [], [], [], null);
    libraryStore.set({
      snapshot: empty,
      index: new LibraryIndex(empty),
      sync: { status: 'error', progress: null, mode: null, error: 'offline' },
      ready: true,
      persisted: true,
    });
    renderApp('/library?section=tracks');
    await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(
      screen.getAllByText(
        'Your library could not be loaded from the server. It will be tried again.',
      ).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByText('Nothing here yet')).not.toBeInTheDocument();
    expect(screen.queryByText(/could not be refreshed/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\d+ songs?$/)).not.toBeInTheDocument();
  });

  it('the year filter carries the filter glyph like the genre filter beside it (design AF)', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    renderApp('/library?section=tracks');
    const year = await screen.findByRole('button', { name: 'Year' });
    const genre = screen.getByRole('button', { name: 'Genre' });
    expect(genre.querySelector('svg')).not.toBeNull();
    expect(year.querySelector('svg')).not.toBeNull();
  });

  it('signed out: one sentence and the Sign in primary', async () => {
    setLanguage('en');
    renderApp('/library');
    expect(
      await screen.findByText('Your library appears here after you sign in'),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Sign in' }).length).toBeGreaterThan(0);
  });
});

describe('Library: Mine (F86)', () => {
  afterEach(() => {
    updateSettings({ mode: 'simple' });
    setHubForTests(null);
  });

  it('filters every section to what this profile holds, next to the other filters', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    setHubForTests(fakeHub().client);
    // Kevin added one song, Fluffing a Duck, and nothing else.
    collectionStore.load([entry('t3', { title: 'Fluffing a Duck' })]);
    renderApp('/library?section=tracks');
    const user = userEvent.setup();
    await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(screen.getByText('4 songs')).toBeInTheDocument();
    const mine = screen.getByRole('button', { name: 'Mine' });
    expect(mine).toHaveAttribute('aria-pressed', 'false');
    await user.click(mine);
    expect(screen.getByRole('button', { name: 'Mine' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('1 song')).toBeInTheDocument();
    expect(within(screen.getByRole('list')).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Play Fluffing a Duck' })).toBeInTheDocument();
    // The album it is not on is not "mine"; the artist of the song is.
    await user.click(screen.getByRole('radio', { name: 'Albums' }));
    expect(screen.getByText('Nothing in your collection here yet')).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Artists' }));
    expect(screen.getByText('1 artist')).toBeInTheDocument();
  });

  it('offers no Mine filter while the collection is unknown', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    renderApp('/library?section=tracks&mine=1');
    await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(screen.queryByRole('button', { name: 'Mine' })).not.toBeInTheDocument();
    // The URL asked for Mine, but nothing is known: everything shows.
    expect(screen.getByText('4 songs')).toBeInTheDocument();
  });

  it('the row "+" files a library song in the collection at once and the "+" goes', async () => {
    setLanguage('en');
    signInFake();
    const hub = fakeHub({ collection: [] });
    setHubForTests(hub.client);
    collectionStore.load([]);
    renderApp('/library?section=tracks');
    const user = userEvent.setup();
    await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(screen.getAllByRole('button', { name: /to my collection$/ })).toHaveLength(4);
    await user.click(screen.getByRole('button', { name: 'Add Carefree to my collection' }));
    expect(hub.client.addToCollection).toHaveBeenCalledWith('t2');
    expect(hub.created).toEqual([]);
    expect(screen.getByRole('status')).toHaveTextContent('Added Carefree to your collection');
    expect(
      screen.queryByRole('button', { name: 'Add Carefree to my collection' }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /to my collection$/ })).toHaveLength(3);
  });

  it('a song held through its album shows no "+"', async () => {
    setLanguage('en');
    signInFake();
    setHubForTests(fakeHub().client);
    collectionStore.load([entry('al1', { kind: 'album', title: 'Royalty Free' })]);
    renderApp('/library?section=tracks');
    await screen.findByRole('radiogroup', { name: 'Library section' });
    // Sneaky Snitch and Carefree are on Royalty Free.
    expect(
      screen.getAllByRole('button', { name: /to my collection$/ }).map((b) => b.ariaLabel),
    ).toEqual([
      'Add Fluffing a Duck to my collection',
      'Add Monkeys Spinning Monkeys to my collection',
    ]);
  });

  it('a song added says "In your collection" in its row', async () => {
    setLanguage('en');
    signInFake();
    setHubForTests(fakeHub({ collection: [] }).client);
    collectionStore.load([]);
    renderApp('/library?section=tracks');
    const user = userEvent.setup();
    await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(screen.queryByText(/In your collection/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add Carefree to my collection' }));
    const row = screen.getByRole('button', { name: 'Play Carefree' });
    expect(row).toHaveTextContent('Kevin MacLeod · Royalty Free · In your collection');
    expect(screen.getAllByText(/In your collection/)).toHaveLength(1);
  });

  it('an album card in the default grid has the "+" too, and says so once added', async () => {
    setLanguage('en');
    signInFake();
    const hub = fakeHub({ collection: [] });
    setHubForTests(hub.client);
    collectionStore.load([]);
    renderApp('/library?section=albums');
    const user = userEvent.setup();
    await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(screen.getByRole('grid')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add Royalty Free to my collection' }));
    expect(hub.client.addToCollection).toHaveBeenCalledWith('al1');
    expect(screen.getByRole('status')).toHaveTextContent('Added Royalty Free to your collection');
    expect(screen.getByRole('link', { name: /Royalty Free/ })).toHaveTextContent(
      'In your collection',
    );
    expect(
      screen.queryByRole('button', { name: 'Add Royalty Free to my collection' }),
    ).not.toBeInTheDocument();
    // Nothing is left over the art once the "+" has gone.
    expect(document.querySelectorAll('[role="grid"] .absolute.right-3')).toHaveLength(0);
  });
});

describe('Mine with an artist under two ids (F86, the demo server)', () => {
  afterEach(() => {
    updateSettings({ mode: 'simple' });
    setHubForTests(null);
  });

  /** Songs credit Kevin under the id the artist list does not use, as the demo server does. */
  function splitKevin(): void {
    const { snapshot } = libraryStore.get();
    const next = {
      ...snapshot,
      tracks: snapshot.tracks.map((x) => ({ ...x, artistIds: ['a1-song'] })),
      albums: snapshot.albums.map((a) => ({ ...a, artistIds: ['a1-song'] })),
      artists: snapshot.artists.map((a) => (a.id === 'a1' ? { ...a, ids: ['a1', 'a1-song'] } : a)),
    };
    libraryStore.set({ ...libraryStore.get(), snapshot: next, index: new LibraryIndex(next) });
  }

  it('lists the artist of a song held, whichever id the song carries', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    splitKevin();
    setHubForTests(fakeHub().client);
    collectionStore.load([entry('t3', { title: 'Fluffing a Duck' })]);
    renderApp('/library?section=artists&mine=1');
    await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(screen.getByText('1 artist')).toBeInTheDocument();
  });

  it('adds an artist from the artist page, with Undo; their songs are then yours', async () => {
    setLanguage('en');
    signInFake();
    splitKevin();
    const hub = fakeHub({ collection: [] });
    setHubForTests(hub.client);
    collectionStore.load([]);
    renderApp('/artist/a1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Kevin MacLeod' });
    await user.click(screen.getByRole('button', { name: 'Add Kevin MacLeod to my collection' }));
    expect(hub.client.addToCollection).toHaveBeenCalledWith('a1');
    expect(screen.getByRole('status')).toHaveTextContent('Added Kevin MacLeod to your collection');
    const header = screen.getByRole('banner', { name: '' });
    expect(within(header).getByText('In your collection')).toBeInTheDocument();
    // The songs credit Kevin under the other id: no "+" on them any more.
    expect(screen.queryAllByRole('button', { name: /^Add .* to my collection$/ })).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(hub.client.removeFromCollection).toHaveBeenCalled();
    expect(
      await screen.findByRole('button', { name: 'Add Kevin MacLeod to my collection' }),
    ).toBeInTheDocument();
  });
});

describe("Library: the whole house's collections (F86)", () => {
  afterEach(() => {
    updateSettings({ mode: 'simple' });
    setHubForTests(null);
    resetHouseForTests();
  });

  function houseHub(role: 'admin' | 'member') {
    const hub = fakeHub({ collection: [] });
    const c = hub.client as unknown as Record<string, unknown>;
    c.me = vi.fn().mockResolvedValue({
      id: 'u1',
      name: 'Sahil',
      role,
      mode: 'advanced',
      language: 'en',
    });
    c.collection = vi.fn(async (scope?: string) =>
      scope === 'house'
        ? [
            entry('al1', { id: 1, kind: 'album', title: 'Royalty Free', profileName: 'Sahil' }),
            entry('t9', {
              id: 2,
              profile: 'u2',
              addedBy: 'u2',
              title: 'Halo',
              artist: 'Beyoncé',
              profileName: 'Mom',
            }),
          ]
        : [],
    );
    setHubForTests(hub.client);
    collectionStore.load([]);
    return hub;
  }

  it('an admin in advanced mode switches Mine to the whole house, by name', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    const hub = houseHub('admin');
    renderApp('/library?section=albums&mine=1');
    const user = userEvent.setup();
    const whose = await screen.findByRole('radiogroup', { name: 'Whose collection' });
    await user.click(within(whose).getByRole('radio', { name: 'Whole house' }));
    const mom = await screen.findByRole('region', { name: 'Mom' });
    expect(within(mom).getByText('Mom · 1 item')).toBeInTheDocument();
    expect(within(mom).getByText('Halo')).toBeInTheDocument();
    expect(within(mom).getByText('Song · Beyoncé')).toBeInTheDocument();
    const sahil = screen.getByRole('region', { name: 'Sahil' });
    expect(within(sahil).getByRole('link', { name: /Royalty Free/ })).toHaveAttribute(
      'href',
      '/album/al1',
    );
    expect(hub.client.collection).toHaveBeenCalledWith('house');
    // An add here reads the house again.
    const calls = vi.mocked(hub.client.collection).mock.calls.length;
    act(() => collectionStore.put(entry('t3', { id: 9, title: 'Fluffing a Duck' })));
    await waitFor(() =>
      expect(vi.mocked(hub.client.collection).mock.calls.length).toBeGreaterThan(calls),
    );
    // Playlists, which Mine does not narrow, stay playlists.
    await user.click(screen.getByRole('radio', { name: 'Playlists' }));
    expect(screen.queryByRole('radiogroup', { name: 'Whose collection' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Mom' })).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('main')).getByRole('link', { name: /Drive/ }),
    ).toBeInTheDocument();
  });

  it('turning Mine off leaves the whole house behind', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    houseHub('admin');
    renderApp('/library?section=albums&mine=1&whose=house');
    const user = userEvent.setup();
    await screen.findByRole('region', { name: 'Mom' });
    await user.click(screen.getByRole('button', { name: 'Mine' }));
    await user.click(screen.getByRole('button', { name: 'Mine' }));
    expect(screen.getByRole('radio', { name: 'Mine' })).toBeChecked();
    expect(screen.queryByRole('region', { name: 'Mom' })).not.toBeInTheDocument();
  });

  it('a member, or simple mode, sees no switch', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    houseHub('member');
    renderApp('/library?section=albums&mine=1&whose=house');
    await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(screen.queryByRole('radiogroup', { name: 'Whose collection' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Mom' })).not.toBeInTheDocument();
  });
});
