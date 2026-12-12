import { LibraryIndex, buildSnapshot, weekOf } from '@renaissance/core';
import type { Discover, HubClient, SongTags, Track } from '@renaissance/core';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { forgetDailyMixes } from '../lib/daily-mixes';
import { resetDiscoverForTests } from '../lib/discover';
import { historyDbName, recordListen, resetHistoryForTests, startHistory } from '../lib/history';
import { setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { forgetMoreMixes, newForYouStorageKey, timeMixStorageKey } from '../lib/more-mixes';
import { updateSettings } from '../lib/settings';
import { listen, session, signInFake, track } from '../test/fakes';
import { renderApp } from '../test/render';

/** Thirty calm Hindi songs; the first ten are played (three times), the rest never. */
function hindiLibrary(): { tracks: Track[]; tags: Record<string, SongTags> } {
  const tracks: Track[] = [];
  const tags: Record<string, SongTags> = {};
  for (let i = 0; i < 30; i++) {
    const id = `h${i}`;
    tracks.push(
      track(id, {
        title: `Gaana ${i}`,
        artistIds: [`ha${i % 3}`],
        artistName: `Gayak ${i % 3}`,
        genres: ['Bollywood'],
        year: 1993 + (i % 5),
      }),
    );
    tags[id] = { moods: ['romantic'], energy: 0.2 };
  }
  return { tracks, tags };
}

const answer: Discover = {
  seeds: ['Gaana 0'],
  songs: [
    {
      song: {
        id: 'dz:track:1',
        title: 'Tum Hi Ho',
        artist: 'Arijit Singh',
        preview: 'https://cdn.test/tum.mp3',
      },
      because: ['Gaana 0'],
    },
    {
      song: { id: 'dz:track:2', title: 'Kesariya', artist: 'Arijit Singh' },
      because: ['Gaana 1'],
    },
  ],
  releases: [],
  chart: [],
  generatedAt: '2026-12-07T12:00:00.000Z',
};

/** The mix page's header, where its Play is (the player bar has one too). */
const header = () => screen.getByRole('heading', { level: 1 }).closest('header')!;

const PART_NAME = /^(Morning|Afternoon|Evening|Late-night) mix/;

async function seed(options: { hub?: boolean } = {}) {
  const fake = signInFake();
  const { tracks, tags } = hindiLibrary();
  const snapshot = buildSnapshot(tracks, [], [], [], {
    syncedAt: '2026-12-01T00:00:00.000Z',
    albumArtistIds: [],
  });
  libraryStore.set({
    snapshot,
    index: new LibraryIndex(snapshot),
    sync: { status: 'idle', progress: null, mode: 'delta', error: null },
    ready: true,
    persisted: true,
  });
  await startHistory(session);
  // Plays an hour apart through the last day and a half, so every part of the day has some.
  for (let i = 0; i < 10; i++) {
    for (let k = 0; k < 3; k++) {
      await recordListen(
        listen({
          trackId: `h${i}`,
          title: `Gaana ${i}`,
          at: new Date(Date.now() - (i * 3 + k + 1) * 3_600_000).toISOString(),
        }),
      );
    }
  }
  const hub = {
    tags: vi.fn(() => Promise.resolve({ tags, done: 30, total: 30 })),
    discover: vi.fn(() => Promise.resolve(answer)),
    hideSong: vi.fn(() => Promise.resolve(undefined)),
    createRequest: vi.fn(() => Promise.reject(new Error('offline'))),
  };
  if (options.hub !== false) setHubForTests(hub as unknown as HubClient, session.userId);
  return { ...fake, hub, tracks };
}

describe('Time-of-day mix and New for you', () => {
  afterEach(async () => {
    cleanup();
    resetHistoryForTests();
    setHubForTests(null);
    resetDiscoverForTests();
    forgetDailyMixes(session.server.id, session.userId);
    forgetMoreMixes(session.server.id, session.userId);
    await new Promise((resolve) => {
      const request = indexedDB.deleteDatabase(historyDbName(session.server.id, session.userId));
      request.onsuccess = request.onerror = request.onblocked = resolve;
    });
    updateSettings({ mode: 'simple' });
    setLanguage('en');
  });

  it('puts the time-of-day mix first in the daily mixes’ row, with New for you beside it', async () => {
    setLanguage('en');
    const { hub, player } = await seed();
    renderApp('/');
    const row = await screen.findByRole('region', { name: 'Your daily mixes' }, { timeout: 5000 });
    await waitFor(() => expect(within(row).getAllByRole('link')[1]).toBeDefined(), {
      timeout: 5000,
    });
    const links = within(row).getAllByRole('link');
    expect(links[0]).toHaveAccessibleName(PART_NAME);
    expect(links[1]).toHaveAccessibleName(/^New for you/);
    expect(within(row).getByText(/2 to add/)).toBeInTheDocument();
    // One read of the tags for all three; Discover asked once, as a one-off.
    expect(hub.tags).toHaveBeenCalledTimes(1);
    expect(hub.discover).toHaveBeenCalledTimes(1);
    expect(hub.discover.mock.calls[0]).toEqual([expect.objectContaining({ transient: true })]);
    await waitFor(() =>
      expect(localStorage.getItem(timeMixStorageKey(session.server.id, session.userId))).toContain(
        '"part"',
      ),
    );
    const user = userEvent.setup();
    const play = within(row).getAllByRole('button', { name: PLAY_PART });
    await user.click(play[0]!);
    expect(player.snapshot.queue.items.length).toBeGreaterThanOrEqual(8);
  });

  it('opens the time-of-day mix on the mix page and says when it changes in advanced mode', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    const { player } = await seed();
    renderApp('/mix/time');
    expect(
      await screen.findByRole('heading', { level: 1, name: PART_NAME }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Changes at /)).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(within(header()).getByRole('button', { name: 'Play' }));
    expect(player.snapshot.queue.items.length).toBeGreaterThanOrEqual(8);
  });

  it('New for you: unplayed library songs, songs to add with a preview, Add and Not for me', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    const { hub, player } = await seed();
    renderApp('/mix/new');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'New for you' }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.getByText(/^Week of /)).toBeInTheDocument();
    const mine = screen.getByRole('region', { name: 'In your library, not played yet' });
    // Never played: h10 to h29 only.
    expect(within(mine).queryByText('Gaana 0')).not.toBeInTheDocument();
    expect(within(mine).getAllByText(/^Gaana /).length).toBeGreaterThan(0);
    const toAdd = screen.getByRole('region', { name: 'Not in your library yet' });
    expect(within(toAdd).getByRole('button', { name: 'Preview Tum Hi Ho' })).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(within(toAdd).getByRole('button', { name: 'Add Kesariya by Arijit Singh' }));
    expect(hub.createRequest).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Kesariya', artist: 'Arijit Singh' }),
    );
    await user.click(within(toAdd).getByRole('button', { name: 'Hide Tum Hi Ho from Discover' }));
    expect(hub.hideSong).toHaveBeenCalledWith({
      id: 'dz:track:1',
      name: 'Tum Hi Ho · Arijit Singh',
    });
    await waitFor(() => expect(within(toAdd).queryByText('Tum Hi Ho')).not.toBeInTheDocument());
    // The week kept without it.
    const kept = localStorage.getItem(newForYouStorageKey(session.server.id, session.userId));
    expect(kept).toContain(`"week":"${weekOf(new Date())}"`);
    expect(kept).not.toContain('dz:track:1');
    await user.click(within(header()).getByRole('button', { name: 'Play' }));
    expect(player.snapshot.queue.items.every((t) => Number(t.id.slice(1)) >= 10)).toBe(true);
  });

  it('the week is kept: a second open neither asks Discover again nor changes', async () => {
    setLanguage('en');
    const { hub } = await seed();
    const first = renderApp('/mix/new');
    const toAdd = await screen.findByRole(
      'region',
      { name: 'Not in your library yet' },
      { timeout: 5000 },
    );
    const before = within(toAdd).getAllByRole('listitem').length;
    await waitFor(() =>
      expect(
        localStorage.getItem(newForYouStorageKey(session.server.id, session.userId)),
      ).not.toBeNull(),
    );
    first.unmount();
    renderApp('/mix/new');
    const again = await screen.findByRole('region', { name: 'Not in your library yet' });
    expect(within(again).getAllByRole('listitem')).toHaveLength(before);
    expect(hub.discover).toHaveBeenCalledTimes(1);
  });

  it('with no hub: library songs only, and reads in Gujarati', async () => {
    setLanguage('gu');
    await seed({ hub: false });
    renderApp('/mix/new');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'તમારા માટે નવું' }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'હજી તમારી લાઇબ્રેરીમાં નથી' })).toBeNull();
    expect(
      screen.getByRole('region', { name: 'તમારી લાઇબ્રેરીમાં, હજી વગાડ્યાં નથી' }),
    ).toBeInTheDocument();
  });

  it('when Discover fails, shows the library part and does not keep the week', async () => {
    setLanguage('en');
    const { hub } = await seed();
    hub.discover.mockImplementation(() => Promise.reject(new Error('down')));
    renderApp('/mix/new');
    expect(
      await screen.findByRole(
        'region',
        { name: 'In your library, not played yet' },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(localStorage.getItem(newForYouStorageKey(session.server.id, session.userId))).toBeNull();
  });
});

const PLAY_PART = /^Play (Morning|Afternoon|Evening|Late-night) mix/;
