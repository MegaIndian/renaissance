import { LibraryIndex, buildSnapshot, localDay } from '@renaissance/core';
import type { HubClient, SongTags, Track } from '@renaissance/core';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { dailyMixesStorageKey, forgetDailyMixes } from '../lib/daily-mixes';
import { forgetMoreMixes } from '../lib/more-mixes';
import { historyDbName, recordListen, resetHistoryForTests, startHistory } from '../lib/history';
import { setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { updateSettings } from '../lib/settings';
import { listen, session, signInFake, track } from '../test/fakes';
import { renderApp } from '../test/render';

/** Thirty calm 90s Hindi songs; the first ten are played (three times) and the rest barely known. */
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
  const hub = { tags: vi.fn(() => Promise.resolve({ tags, done: 30, total: 30 })) };
  if (options.hub !== false) setHubForTests(hub as unknown as HubClient, session.userId);
  return { ...fake, hub, tracks };
}

describe('Daily mixes', () => {
  afterEach(async () => {
    // Unmounted first: a mounted row would build and store again once the hub is taken away.
    cleanup();
    resetHistoryForTests();
    setHubForTests(null);
    forgetDailyMixes(session.server.id, session.userId);
    forgetMoreMixes(session.server.id, session.userId);
    await new Promise((resolve) => {
      const request = indexedDB.deleteDatabase(historyDbName(session.server.id, session.userId));
      request.onsuccess = request.onerror = request.onblocked = resolve;
    });
    updateSettings({ mode: 'simple' });
    setLanguage('en');
  });

  it('shows a named row on Home, built from the log and the hub’s tags, and keeps the day', async () => {
    setLanguage('en');
    const { hub, player } = await seed();
    renderApp('/');
    const row = await screen.findByRole('region', { name: 'Your daily mixes' }, { timeout: 5000 });
    expect(within(row).getByRole('link', { name: /Mellow 90s Hindi/ })).toBeInTheDocument();
    expect(hub.tags).toHaveBeenCalledTimes(1);
    // Stored for the day, as song ids.
    await waitFor(() =>
      expect(
        localStorage.getItem(dailyMixesStorageKey(session.server.id, session.userId)),
      ).toContain(`"day":"${localDay(new Date().toISOString())}"`),
    );
    const user = userEvent.setup();
    await user.click(within(row).getByRole('button', { name: 'Play Mellow 90s Hindi' }));
    expect(player.snapshot.queue.items.length).toBeGreaterThanOrEqual(12);
    expect(player.snapshot.queue.items.every((t) => t.id.startsWith('h'))).toBe(true);
  });

  it('opens a mix with Play, Shuffle and Add to queue', async () => {
    setLanguage('en');
    const { player } = await seed();
    renderApp('/mix/1');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Mellow 90s Hindi' }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.getByText(/and songs like them/)).toBeInTheDocument();
    // Simple mode does not say which songs are new or what the mix was built from.
    expect(screen.queryByText(/Built from/)).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Add to queue' }));
    const count = player.snapshot.queue.items.length;
    expect(count).toBeGreaterThanOrEqual(12);
    expect(await screen.findByText(`Playing ${count} songs`)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Shuffle' }));
    expect(player.snapshot.queue.items).toHaveLength(count);
    await user.click(screen.getByRole('button', { name: 'Play' }));
    expect(player.snapshot.queue.index).toBe(0);
  });

  it('says why in advanced mode, and the same mixes come back from storage', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    const { hub } = await seed();
    const first = renderApp('/mix/1');
    expect(
      await screen.findByText(/Built from: language, mood, energy, era$/, {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/^New to you · /).length).toBeGreaterThan(0);
    const stored = localStorage.getItem(dailyMixesStorageKey(session.server.id, session.userId));
    first.unmount();
    renderApp('/');
    const row = await screen.findByRole('region', { name: 'Your daily mixes' });
    expect(within(row).getByText(/new to you/)).toBeInTheDocument();
    expect(localStorage.getItem(dailyMixesStorageKey(session.server.id, session.userId))).toBe(
      stored,
    );
    // The second open read the stored day and did not ask the hub again for it; the one more read is
    // Home's time-of-day mix (F78), which the mix page does not build.
    expect(hub.tags).toHaveBeenCalledTimes(2);
  });

  it('without plays: no row in simple mode, a sentence in advanced, and a stale address says so', async () => {
    setLanguage('en');
    signInFake();
    await startHistory(session);
    const view = renderApp('/');
    await screen.findByRole('region', { name: 'Recently played' });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('region', { name: 'Your daily mixes' })).not.toBeInTheDocument();
    view.unmount();
    updateSettings({ mode: 'advanced' });
    const advanced = renderApp('/');
    expect(await screen.findByText('No daily mixes yet')).toBeInTheDocument();
    advanced.unmount();
    renderApp('/mix/4');
    expect(await screen.findByText('This mix is not in today’s mixes')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to Home' })).toBeInTheDocument();
  });

  it('works with no hub, and reads in Gujarati', async () => {
    setLanguage('gu');
    await seed({ hub: false });
    renderApp('/mix/1');
    // Without the hub's tags the mix is named by language and era only.
    expect(
      await screen.findByRole('heading', { level: 1, name: '90s હિન્દી' }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'કતારમાં ઉમેરો' })).toBeInTheDocument();
  });

  it('when the hub’s tags fail, shows mixes without them and does not keep the day', async () => {
    setLanguage('en');
    const { hub } = await seed();
    hub.tags.mockImplementation(() => Promise.reject(new Error('down')));
    renderApp('/mix/1');
    expect(
      await screen.findByRole('heading', { level: 1, name: '90s Hindi' }, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(
      localStorage.getItem(dailyMixesStorageKey(session.server.id, session.userId)),
    ).toBeNull();
  });

  it('a first listener’s mixes appear as they play, without a reload', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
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
    setHubForTests(
      { tags: () => Promise.resolve({ tags, done: 30, total: 30 }) } as unknown as HubClient,
      session.userId,
    );
    await startHistory(session);
    renderApp('/');
    expect(
      await screen.findByText('No daily mixes yet', {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    for (let i = 0; i < 6; i++) {
      await recordListen(listen({ trackId: `h${i}`, at: new Date().toISOString() }));
    }
    expect(
      await screen.findByRole('link', { name: /Mellow 90s Hindi/ }, { timeout: 5000 }),
    ).toBeInTheDocument();
  });
});
