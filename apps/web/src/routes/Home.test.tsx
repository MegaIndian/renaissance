import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { LibraryIndex, buildSnapshot } from '@renaissance/core';

import { collectionStore, setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { sessionStore } from '../lib/session';
import { settingsStore } from '../lib/settings';
import { signInFake } from '../test/fakes';
import { entry, fakeHub } from '../test/hub';
import { renderWithI18n } from '../test/render';
import { Home } from './Home';

describe('Home', () => {
  it('greets by the time of day', () => {
    setLanguage('en');
    const view = renderWithI18n(<Home now={new Date(2026, 10, 17, 8)} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Good morning');
    view.unmount();
    renderWithI18n(<Home now={new Date(2026, 10, 17, 20)} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Good evening');
  });

  it('shows full sentences, no placeholder art and no truncation while signed out', () => {
    setLanguage('en');
    renderWithI18n(<Home />);
    expect(screen.getByText('Sign in to a server to see your music here')).toBeInTheDocument();
    expect(screen.getByText('Your favourite songs appear here')).toBeInTheDocument();
    expect(screen.queryAllByTestId('placeholder-art')).toHaveLength(0);
    expect(document.querySelectorAll('.truncate').length).toBe(0);
  });

  it('signed in, simple mode: greets by name and shows three rows, no phase talk', async () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
    const { player } = signInFake();
    renderWithI18n(<Home now={new Date(2026, 10, 17, 20)} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Good evening, Sahil');
    const mySongs = screen.getByRole('region', { name: 'My songs' });
    expect(
      within(mySongs).getByRole('button', { name: 'Play Fluffing a Duck' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Recently played' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Made for you' })).toBeInTheDocument();
    expect(screen.queryByText(/phase 4/)).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Recently added' })).not.toBeInTheDocument();
    await userEvent
      .setup()
      .click(within(mySongs).getByRole('button', { name: 'Play Fluffing a Duck' }));
    expect(player.snapshot.queue.items[0]?.id).toBe('t3');
    expect(player.snapshot.status).toBe('playing');
  });

  it('shows no empty sentence while the cache is still loading from disk', () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
    signInFake();
    const empty = buildSnapshot([], [], [], [], null);
    libraryStore.set({
      snapshot: empty,
      index: new LibraryIndex(empty),
      sync: { status: 'loading', progress: null, mode: null, error: null },
      ready: false,
      persisted: true,
    });
    const view = renderWithI18n(<Home now={new Date(2026, 10, 17, 20)} />);
    expect(screen.getByRole('region', { name: 'My songs' })).toBeInTheDocument();
    expect(screen.queryByText('Your favourite songs appear here')).not.toBeInTheDocument();
    expect(screen.queryByText('What you play shows up here')).not.toBeInTheDocument();
    view.unmount();
    libraryStore.set({ ...libraryStore.get(), ready: true });
    renderWithI18n(<Home now={new Date(2026, 10, 17, 20)} />);
    expect(screen.getByText('Your favourite songs appear here')).toBeInTheDocument();
  });

  it('while the session is still loading: the greeting and the three row headings, no empty sentence and no sign-in prompt', () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
    sessionStore.set({
      status: 'loading',
      session: null,
      adapter: null,
      vault: null,
      reason: null,
    });
    renderWithI18n(<Home now={new Date(2026, 10, 17, 8)} />);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Good morning');
    expect(screen.getByRole('region', { name: 'My songs' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Recently played' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Made for you' })).toBeInTheDocument();
    expect(screen.queryByText('Your favourite songs appear here')).not.toBeInTheDocument();
    expect(screen.queryByText('What you play shows up here')).not.toBeInTheDocument();
    expect(screen.queryByText(/Mixes/)).not.toBeInTheDocument();
    expect(
      screen.queryByText('Sign in to a server to see your music here'),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Sign in' })).not.toBeInTheDocument();
  });

  it('advanced mode adds Recently added and Most played and names the mixes phase', () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'advanced' });
    signInFake();
    renderWithI18n(<Home />);
    expect(screen.getByRole('region', { name: 'Recently added' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Most played' })).toBeInTheDocument();
    expect(screen.getByText('Mixes arrive in phase 4.')).toBeInTheDocument();
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
  });
});

describe('Home: Mine and Everything (F86)', () => {
  afterEach(() => {
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
    setHubForTests(null);
    localStorage.clear();
  });

  it('simple mode is Mine: My songs holds what this profile added, with no switch', () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
    signInFake();
    setHubForTests(fakeHub().client);
    collectionStore.load([entry('t4', { title: 'Monkeys Spinning Monkeys' })]);
    renderWithI18n(<Home />);
    const mySongs = screen.getByRole('region', { name: 'My songs' });
    // The favourite and the song added to the collection.
    expect(
      within(mySongs)
        .getAllByRole('button', { name: /^Play / })
        .map((b) => b.getAttribute('aria-label'))
        .sort(),
    ).toEqual(['Play Fluffing a Duck', 'Play Monkeys Spinning Monkeys']);
    expect(screen.queryByRole('radiogroup', { name: 'Whose music' })).not.toBeInTheDocument();
  });

  it('advanced mode switches the library rows between Everything and Mine, and remembers it', async () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'advanced' });
    signInFake();
    setHubForTests(fakeHub().client);
    collectionStore.load([entry('t2', { title: 'Carefree' })]);
    const view = renderWithI18n(<Home />);
    const scope = screen.getByRole('radiogroup', { name: 'Whose music' });
    expect(within(scope).getByRole('radio', { name: 'Everything' })).toBeChecked();
    // Everything: the album on the server.
    const added = () => screen.getByRole('region', { name: 'Recently added' });
    expect(within(added()).getAllByText('Royalty Free').length).toBeGreaterThan(0);
    await userEvent.setup().click(within(scope).getByRole('radio', { name: 'Mine' }));
    // Mine: what this profile added, newest first; the album is not theirs.
    expect(within(added()).queryByText('Royalty Free')).not.toBeInTheDocument();
    expect(within(added()).getByRole('button', { name: 'Play Carefree' })).toBeInTheDocument();
    const mostPlayed = screen.getByRole('region', { name: 'Most played' });
    expect(within(mostPlayed).getByRole('button', { name: 'Play Carefree' })).toBeInTheDocument();
    view.unmount();
    renderWithI18n(<Home />);
    expect(screen.getByRole('radio', { name: 'Mine' })).toBeChecked();
  });

  it('an empty My songs says what fills it once there is a collection', () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
    signInFake();
    const { snapshot } = libraryStore.get();
    libraryStore.set({
      ...libraryStore.get(),
      snapshot: { ...snapshot, tracks: snapshot.tracks.map((x) => ({ ...x, isFavorite: false })) },
    });
    setHubForTests(fakeHub().client);
    collectionStore.load([]);
    renderWithI18n(<Home />);
    const mySongs = screen.getByRole('region', { name: 'My songs' });
    expect(within(mySongs).getByText('What you add or ask for appears here')).toBeInTheDocument();
    expect(within(mySongs).queryByText('Your favourite songs appear here')).toBeNull();
  });

  it('shows no switch until the collection is known', () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'advanced' });
    signInFake();
    setHubForTests(null);
    renderWithI18n(<Home />);
    expect(screen.queryByRole('radiogroup', { name: 'Whose music' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Recently added' })).toBeInTheDocument();
  });
});
