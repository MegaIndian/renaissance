import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { historyDbName, recordListen, resetHistoryForTests, startHistory } from '../lib/history';
import { setLanguage } from '../lib/i18n';
import { updateSettings } from '../lib/settings';
import { yearFromParam } from '../lib/year';
import { listen, session, signInFake } from '../test/fakes';
import { renderApp } from '../test/render';

/** Noon local time on a day, so the year and day do not depend on the test machine's zone. */
const at = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).toISOString();

async function seed() {
  await startHistory(session);
  for (const [i, day] of [3, 4, 5, 6].entries()) {
    await recordListen(listen({ id: `a${i}`, trackId: 't1', at: at(2026, 3, day) }));
  }
  await recordListen(
    listen({
      id: 'b',
      trackId: 't3',
      title: 'Fluffing a Duck',
      at: at(2026, 3, 10),
      listened: 60,
      completed: false,
      endReason: 'next',
    }),
  );
  await recordListen(
    listen({
      id: 'skip',
      trackId: 't4',
      title: 'Monkeys Spinning Monkeys',
      at: at(2026, 3, 11),
      listened: 4,
      skipped: true,
      completed: false,
      endReason: 'next',
    }),
  );
  await recordListen(listen({ id: 'old', trackId: 't1', at: at(2025, 6, 1) }));
}

describe('Year in review', () => {
  afterEach(async () => {
    resetHistoryForTests();
    await new Promise((resolve) => {
      const request = indexedDB.deleteDatabase(historyDbName(session.server.id, session.userId));
      request.onsuccess = request.onerror = request.onblocked = resolve;
    });
    updateSettings({ mode: 'simple' });
    setLanguage('en');
  });

  it('reads the year from the URL, else this year', () => {
    const now = new Date(2026, 11, 12);
    expect(yearFromParam('2024', now)).toBe(2024);
    expect(yearFromParam(undefined, now)).toBe(2026);
    expect(yearFromParam('soon', now)).toBe(2026);
    expect(yearFromParam('2099', now)).toBe(2026);
  });

  it('shows the totals, the top lists and where each number comes from', async () => {
    setLanguage('en');
    signInFake();
    await seed();
    renderApp('/year/2026');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Your 2026 in music' }),
    ).toBeInTheDocument();
    const songs = await screen.findByRole('region', { name: 'Top songs' });
    const rows = within(songs).getAllByRole('listitem');
    // Sneaky Snitch: four logged plays. Carefree: three plays only Jellyfin counted, marked ≈.
    // The skip is not a play, so Monkeys Spinning Monkeys is not here.
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('Sneaky Snitch'),
      expect.stringContaining('Carefree'),
      expect.stringContaining('Fluffing a Duck'),
    ]);
    expect(rows[1]).toHaveTextContent('3 plays ≈ · 6 minutes');
    expect(rows[2]).toHaveTextContent('1 play · 1 minute');
    expect(screen.queryByText(/Monkeys Spinning Monkeys/)).not.toBeInTheDocument();
    // 4 × 2 + 1 logged minutes, about 6 from Jellyfin.
    expect(screen.getByText('≈ 15 minutes')).toBeInTheDocument();
    expect(screen.getByText('9 in your listening log, about 6 from Jellyfin')).toBeInTheDocument();
    expect(screen.getByText('Days with music').parentElement).toHaveTextContent('5 days');
    expect(screen.getByText('March')).toBeInTheDocument();
    expect(screen.getByText('Contemporary')).toBeInTheDocument();
    // t3 is new; t1 was heard in 2025.
    expect(screen.getByText('1 song first heard this year')).toBeInTheDocument();
    const sources = screen.getByRole('region', { name: 'Where these numbers come from' });
    expect(within(sources).getByText(/^Exact: this device's listening log/)).toBeInTheDocument();
    expect(within(sources).getByText(/^About: plays Jellyfin counted/)).toBeInTheDocument();
  });

  it('splits each count by source and shows skips in advanced mode', async () => {
    setLanguage('en');
    signInFake();
    await seed();
    updateSettings({ mode: 'advanced' });
    renderApp('/year/2026');
    const songs = await screen.findByRole('region', { name: 'Top songs' });
    expect(
      within(songs).getByText(/3 plays \(0 logged, about 3 from Jellyfin\)/),
    ).toBeInTheDocument();
    expect(screen.getByText('1 skip, not counted as a play')).toBeInTheDocument();
  });

  it('plays the top songs as a queue and saves them as a playlist', async () => {
    setLanguage('en');
    const { player, calls } = signInFake();
    const playTracks = vi.spyOn(player, 'playTracks');
    await seed();
    renderApp('/year/2026');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Play your top songs' }));
    expect(playTracks).toHaveBeenLastCalledWith(
      [
        expect.objectContaining({ id: 't1' }),
        expect.objectContaining({ id: 't2' }),
        expect.objectContaining({ id: 't3' }),
      ],
      0,
      { kind: 'year' },
    );
    await user.click(screen.getByRole('button', { name: 'Save as playlist' }));
    await waitFor(() => expect(calls.playlists).toEqual(['create My top songs of 2026 t1,t2,t3']));
  });

  it('switches to a past year with data', async () => {
    setLanguage('en');
    signInFake();
    await seed();
    renderApp('/year/2026');
    const user = userEvent.setup();
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Year' }), '2025');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Your 2025 in music' }),
    ).toBeInTheDocument();
    const days = await screen.findByText('Days with music');
    expect(days.parentElement).toHaveTextContent('1 day');
  });

  it('says so when a year has nothing', async () => {
    setLanguage('en');
    signInFake();
    await startHistory(session);
    renderApp('/year/2019');
    expect(await screen.findByText('Nothing played in 2019')).toBeInTheDocument();
  });

  it('is in Gujarati', async () => {
    setLanguage('gu');
    signInFake();
    await seed();
    renderApp('/year/2026');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'સંગીતમાં તમારું 2026' }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'મુખ્ય ગીતો' })).toBeInTheDocument();
  });
});
