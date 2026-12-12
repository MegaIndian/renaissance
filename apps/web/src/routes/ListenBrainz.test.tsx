import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TFunction } from 'i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HubClientError, LibraryIndex, buildSnapshot } from '@renaissance/core';
import type { LbMix, LbMixAnswer, LbMixSong } from '@renaissance/core/listenbrainz-mix';

import { setHubForTests } from '../lib/hub';
import { i18n, setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { settingsStore } from '../lib/settings';
import { signInFake, track } from '../test/fakes';
import { fakeHub } from '../test/hub';
import { renderApp, renderWithI18n } from '../test/render';
import { Home } from './Home';

const LYDIA = '0d0f442e-57fb-44b5-9d35-4a1317744ee7';

const inLib = (libraryId: string, title: string): LbMixSong => ({
  title,
  artist: 'Kevin MacLeod',
  sources: ['weekly-jams'],
  libraryId,
});

function mix(over: Partial<LbMix> = {}): LbMix {
  return {
    user: 'sahil-lb',
    builtAt: '2026-12-12T00:00:00.000Z',
    playlists: [
      {
        source: 'weekly-jams',
        title: 'Weekly Jams for sahil-lb',
        url: 'https://listenbrainz.org/playlist/54cc305b-f68e-4ab8-a2b9-3188727a3b5b/',
      },
    ],
    // t9 is not in the cache yet: left out, not shown as a broken row.
    inLibrary: [inLib('t2', 'Carefree'), inLib('t9', 'Gone'), inLib('t1', 'Sneaky Snitch')],
    missing: [
      {
        title: 'Lydia',
        artist: 'Dauwd',
        recordingId: LYDIA,
        sources: ['recommended'],
      },
      { title: 'Apricots', artist: 'Bicep', sources: ['weekly-exploration'] },
    ],
    ...over,
  };
}

/** The fake hub, answering the mix route with `answer` (or throwing it). */
function lbHub(answer: () => LbMixAnswer | Error) {
  const hub = fakeHub();
  setHubForTests(hub.client, 'u1', i18n.t.bind(i18n) as TFunction);
  const send = vi.fn(async (_schema: unknown, method: string, path: string) => {
    if (method === 'GET' && path === '/profiles/u1/listenbrainz-mix') {
      const out = answer();
      if (out instanceof Error) throw out;
      return out;
    }
    throw new Error(`no fake for ${method} ${path}`);
  });
  Object.assign(hub.client, { send });
  return { ...hub, send };
}

describe('From ListenBrainz page', () => {
  afterEach(() => setHubForTests(null));

  it('plays the library songs in mix order and requests the rest through the hub', async () => {
    setLanguage('en');
    const { player } = signInFake();
    const hub = lbHub(() => ({ status: 'ready', mix: mix() }));
    renderApp('/listenbrainz');
    // The heading shows while the mix loads; the note once it is in.
    expect(await screen.findByText(/Picked for sahil-lb by ListenBrainz/)).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 1, name: 'From ListenBrainz' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'See them on ListenBrainz' })).toHaveAttribute(
      'href',
      'https://listenbrainz.org/user/sahil-lb/recommendations/',
    );
    expect(screen.getByRole('link', { name: 'Weekly Jams' })).toHaveAttribute(
      'href',
      'https://listenbrainz.org/playlist/54cc305b-f68e-4ab8-a2b9-3188727a3b5b/',
    );
    const user = userEvent.setup();
    // The page's Play, not the player bar's.
    const header = screen.getByRole('heading', { level: 1 }).parentElement!;
    await user.click(within(header).getByRole('button', { name: 'Play' }));
    expect(player.snapshot.queue.items.map((t) => t.id)).toEqual(['t2', 't1']);

    const missing = screen.getByRole('region', { name: 'Not in your library' });
    expect(within(missing).getByText('Lydia')).toBeInTheDocument();
    expect(within(missing).getByText('Apricots')).toBeInTheDocument();
    await user.click(within(missing).getByRole('button', { name: 'Add Lydia by Dauwd' }));
    await waitFor(() => expect(hub.created).toHaveLength(1));
    expect(hub.created[0]).toMatchObject({
      kind: 'track',
      title: 'Lydia',
      artist: 'Dauwd',
      recordingId: LYDIA,
    });
    expect(hub.send).toHaveBeenCalledTimes(1);
  });

  it('sends a profile without ListenBrainz to Settings, and one with a refused token too', async () => {
    setLanguage('en');
    signInFake();
    lbHub(() => ({ status: 'not_connected' }));
    const view = renderApp('/listenbrainz');
    expect(
      await screen.findByText('Connect ListenBrainz to see its picks for you'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Settings' })).toHaveAttribute(
      'href',
      '/settings',
    );
    view.unmount();
    lbHub(() => ({ status: 'reconnect' }));
    renderApp('/listenbrainz');
    expect(
      await screen.findByText('ListenBrainz no longer accepts your token'),
    ).toBeInTheDocument();
  });

  it('says so when ListenBrainz did not answer, and tries again on a tap', async () => {
    setLanguage('en');
    signInFake();
    let fail = true;
    const hub = lbHub(() =>
      fail ? new HubClientError(502, 'listenbrainz_unreachable') : { status: 'ready', mix: mix() },
    );
    renderApp('/listenbrainz');
    expect(await screen.findByText('ListenBrainz did not answer')).toBeInTheDocument();
    fail = false;
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('region', { name: 'In your library' })).toBeInTheDocument();
    expect(hub.send.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('says the hub is needed when there is none, and blames the server when Jellyfin failed', async () => {
    setLanguage('en');
    signInFake();
    setHubForTests(null);
    const view = renderApp('/listenbrainz');
    expect(
      await screen.findByText('This mix comes through the hub, which is not answering'),
    ).toBeInTheDocument();
    view.unmount();
    lbHub(() => new HubClientError(502, 'library_unreachable'));
    renderApp('/listenbrainz');
    expect(await screen.findByText('Your music server did not answer')).toBeInTheDocument();
  });

  it('reads in Gujarati', async () => {
    setLanguage('gu');
    signInFake();
    lbHub(() => ({ status: 'ready', mix: mix() }));
    renderApp('/listenbrainz');
    expect(await screen.findByText(/ListenBrainz એ sahil-lb માટે/)).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { level: 1, name: 'ListenBrainz તરફથી' }),
    ).toBeInTheDocument();
    setLanguage('en');
  });
});

describe('From ListenBrainz on Home', () => {
  afterEach(() => {
    setHubForTests(null);
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
  });

  it('shows in advanced mode with the library matches, linking to the page', async () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'advanced' });
    signInFake();
    lbHub(() => ({ status: 'ready', mix: mix() }));
    renderWithI18n(<Home />);
    const row = await screen.findByRole('region', { name: 'From ListenBrainz' });
    expect(within(row).getByRole('button', { name: 'Play Carefree' })).toBeInTheDocument();
    expect(within(row).getByRole('link', { name: 'See all' })).toHaveAttribute(
      'href',
      '/listenbrainz',
    );
  });

  it('stays out of simple mode under ten matches, and shows from ten', async () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
    signInFake();
    const hub = lbHub(() => ({ status: 'ready', mix: mix() }));
    const view = renderWithI18n(<Home />);
    await waitFor(() => expect(hub.send).toHaveBeenCalled());
    await screen.findByRole('region', { name: 'Made for you' });
    expect(screen.queryByRole('region', { name: 'From ListenBrainz' })).not.toBeInTheDocument();
    view.unmount();

    const ten = Array.from({ length: 10 }, (_, i) => track(`m${i}`, { title: `Mix song ${i}` }));
    const snapshot = buildSnapshot(ten, [], [], [], null);
    libraryStore.set({ ...libraryStore.get(), snapshot, index: new LibraryIndex(snapshot) });
    lbHub(() => ({
      status: 'ready',
      mix: mix({ inLibrary: ten.map((t) => inLib(t.id, t.title)) }),
    }));
    renderWithI18n(<Home />);
    const row = await screen.findByRole('region', { name: 'From ListenBrainz' });
    expect(within(row).getAllByRole('button', { name: /^Play Mix song/ })).toHaveLength(10);
  });

  it('counts the songs this browser can play, not the hub matches, for simple mode', async () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'simple' });
    signInFake();
    // Ten matched on the hub, two of them in this browser's cache.
    const ids = ['t1', 't2', ...Array.from({ length: 8 }, (_, i) => `x${i}`)];
    const hub = lbHub(() => ({
      status: 'ready',
      mix: mix({ inLibrary: ids.map((id) => inLib(id, id)) }),
    }));
    renderWithI18n(<Home />);
    await waitFor(() => expect(hub.send).toHaveBeenCalled());
    await screen.findByRole('region', { name: 'Made for you' });
    expect(screen.queryByRole('region', { name: 'From ListenBrainz' })).not.toBeInTheDocument();
  });

  it('shows nothing without ListenBrainz connected', async () => {
    setLanguage('en');
    settingsStore.set({ ...settingsStore.get(), mode: 'advanced' });
    signInFake();
    const hub = lbHub(() => ({ status: 'not_connected' }));
    renderWithI18n(<Home />);
    await waitFor(() => expect(hub.send).toHaveBeenCalled());
    expect(screen.queryByRole('region', { name: 'From ListenBrainz' })).not.toBeInTheDocument();
  });
});
