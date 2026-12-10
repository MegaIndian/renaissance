import { songKey } from '@renaissance/core';
import type { Discover as DiscoverData, HubClient } from '@renaissance/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DISCOVER_RETRY_MS, discoverSeeds, resetDiscoverForTests } from '../lib/discover';
import { requestsStore, setHubForTests } from '../lib/hub';
import { sampleStore, stopPreview } from '../lib/preview';
import { setLanguage } from '../lib/i18n';
import { request } from '../test/hub';
import { track } from '../test/fakes';
import { renderWithI18n } from '../test/render';
import { Discover } from './Discover';

afterEach(() => {
  vi.useRealTimers();
  setHubForTests(null);
  requestsStore.set(new Map());
  resetDiscoverForTests();
});

const answer: DiscoverData = {
  seeds: ['Calling My Phone', 'Drowning'],
  songs: [
    {
      song: {
        id: 'dz:track:1',
        title: 'RAPSTAR',
        artist: 'Polo G',
        preview: 'https://cdn.test/rapstar.mp3',
      },
      because: ['Calling My Phone', 'Drowning'],
    },
    {
      song: { id: 'dz:track:4', title: 'Ransom', artist: 'Lil Tecca' },
      because: ['Drowning'],
    },
  ],
  releases: [
    {
      album: 'New One',
      artist: 'Lil Tjay',
      date: '2026-11-28',
      type: 'single',
      song: { id: 'dz:track:2', title: 'Big Track', artist: 'Lil Tjay' },
    },
  ],
  chart: [{ id: 'dz:track:3', title: 'Chart Song', artist: 'Somebody' }],
  generatedAt: '2026-12-05T12:00:00.000Z',
};

describe('discoverSeeds', () => {
  it('ranks songs by plays, favourites, newness and asks, one per artist, and lists every song', () => {
    const now = Date.parse('2026-12-05T12:00:00Z');
    const { songs, have } = discoverSeeds(
      [
        track('a', { title: 'Love Story', artistName: 'Taylor Swift', playCount: 10 }),
        track('a2', { title: 'Shake It Off', artistName: 'Taylor Swift', playCount: 4 }),
        track('b', { title: 'Calling My Phone', artistName: 'Lil Tjay feat. 6LACK' }),
        track('c', { title: 'Blinding Lights', artistName: 'The Weeknd', isFavorite: true }),
        track('d', { title: 'Halo', artistName: 'Beyoncé' }),
      ],
      [
        request({ title: 'Drowning', artist: 'A Boogie Wit da Hoodie' }),
        request({ title: 'Gone', artist: 'Gone', status: 'cancelled' }),
        request({ title: 'Fetched', artist: 'Nobody Asked', origin: 'discover' }),
      ],
      now,
    );
    expect(songs).toEqual([
      { title: 'Love Story', artist: 'Taylor Swift' },
      { title: 'Blinding Lights', artist: 'The Weeknd' },
      { title: 'Drowning', artist: 'A Boogie Wit da Hoodie' },
      { title: 'Calling My Phone', artist: 'Lil Tjay feat. 6LACK' },
      { title: 'Halo', artist: 'Beyoncé' },
    ]);
    expect(have).toEqual(
      expect.arrayContaining([
        songKey('Shake It Off', 'Taylor Swift'),
        songKey('Calling My Phone', 'Lil Tjay'),
        songKey('Drowning', 'A Boogie Wit da Hoodie'),
        songKey('Fetched', 'Nobody Asked'),
      ]),
    );
    expect(have).not.toContain(songKey('Gone', 'Gone'));
  });
});

describe('Discover tab (F88)', () => {
  it('lists songs, not artists, each saying which of yours it is like; Not for me hides a song', async () => {
    setLanguage('en');
    const discover = vi.fn().mockResolvedValue(answer);
    const hideSong = vi.fn().mockResolvedValue(undefined);
    setHubForTests({ discover, hideSong } as unknown as HubClient);
    renderWithI18n(<Discover />);
    const list = await screen.findByRole('region', { name: 'Songs like yours' });
    expect(screen.queryByRole('article')).toBeNull();
    expect(within(list).getByText('RAPSTAR')).toBeInTheDocument();
    expect(
      within(list).getByText('Like Calling My Phone and Drowning · Polo G'),
    ).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: 'Preview RAPSTAR' })).toBeInTheDocument();
    expect(within(list).getByRole('button', { name: /Add RAPSTAR/ })).toBeInTheDocument();
    expect(screen.getByText(/New single · Nov 28 · Lil Tjay/)).toBeInTheDocument();
    expect(screen.getByText('Chart Song')).toBeInTheDocument();
    expect(screen.getByText(/like Calling My Phone and Drowning\./)).toBeInTheDocument();
    expect(discover).toHaveBeenCalledTimes(1);

    const user = userEvent.setup();
    await user.click(within(list).getByRole('button', { name: 'Hide RAPSTAR from Discover' }));
    expect(screen.queryByText('RAPSTAR')).toBeNull();
    expect(screen.getByText('Ransom')).toBeInTheDocument();
    expect(hideSong).toHaveBeenCalledWith({ id: 'dz:track:1', name: 'RAPSTAR · Polo G' });

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    expect(discover.mock.calls[1]![0]).toMatchObject({ refresh: true });
  });

  it('turns the whole tab to another vibe and back, instantly the second time', async () => {
    setLanguage('en');
    const edm: DiscoverData = {
      seeds: ['Calling My Phone'],
      vibe: 'edm',
      songs: [
        { song: { id: 'dz:track:301', title: 'Bangarang', artist: 'Skrillex' }, because: [] },
        {
          song: { id: 'dz:track:304', title: 'Party Lyfe', artist: 'Polo G' },
          because: ['Calling My Phone'],
        },
      ],
      releases: [],
      chart: [],
      generatedAt: '2026-12-05T12:00:00.000Z',
    };
    const discover = vi
      .fn()
      .mockImplementation((input: { vibe?: string }) =>
        Promise.resolve(input.vibe === 'edm' ? edm : answer),
      );
    setHubForTests({ discover } as unknown as HubClient);
    renderWithI18n(<Discover />);
    await screen.findByRole('region', { name: 'Songs like yours' });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'EDM' }));
    const list = await screen.findByRole('region', { name: 'EDM for you' });
    expect(discover.mock.calls[1]![0]).toMatchObject({ vibe: 'edm' });
    expect(screen.getByRole('button', { name: 'EDM' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(list).getByText('Bangarang')).toBeInTheDocument();
    expect(within(list).getByText('Like Calling My Phone · Polo G')).toBeInTheDocument();
    expect(screen.queryByText('RAPSTAR')).toBeNull();
    expect(screen.queryByText('Chart Song')).toBeNull();
    expect(screen.getByText(/EDM songs you don't have yet/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Your mix' }));
    expect(await screen.findByRole('region', { name: 'Songs like yours' })).toBeInTheDocument();
    expect(screen.getByText('RAPSTAR')).toBeInTheDocument();
    expect(discover).toHaveBeenCalledTimes(2);

    await user.click(screen.getByRole('button', { name: /Surprise me/ }));
    await waitFor(() => expect(discover).toHaveBeenCalledTimes(3));
    expect(discover.mock.calls[2]![0].vibe).toEqual(expect.any(String));
  });

  it('gives each Popular right now song Not for me, and its sample moves on through the chart', async () => {
    setLanguage('en');
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    const discover = vi.fn().mockResolvedValue({
      ...answer,
      chart: [
        {
          id: 'dz:track:3',
          title: 'Chart Song',
          artist: 'Somebody',
          preview: 'https://cdn.test/chart.mp3',
        },
        {
          id: 'dz:track:5',
          title: 'Next Chart Song',
          artist: 'Someone Else',
          preview: 'https://cdn.test/next.mp3',
        },
      ],
    });
    const hideSong = vi.fn().mockResolvedValue(undefined);
    setHubForTests({ discover, hideSong } as unknown as HubClient);
    renderWithI18n(<Discover />);
    const chart = await screen.findByRole('region', { name: 'Popular right now' });
    const user = userEvent.setup();
    await user.click(within(chart).getByRole('button', { name: 'Preview Chart Song' }));
    expect(sampleStore.get().list.map((s) => s.title)).toContain('Next Chart Song');

    await user.click(within(chart).getByRole('button', { name: 'Hide Chart Song from Discover' }));
    expect(screen.queryByText('Chart Song')).toBeNull();
    expect(within(chart).getByText('Next Chart Song')).toBeInTheDocument();
    expect(
      within(chart).getByRole('button', { name: 'Hide Next Chart Song from Discover' }),
    ).toBeInTheDocument();
    expect(hideSong).toHaveBeenCalledWith({ id: 'dz:track:3', name: 'Chart Song · Somebody' });
    stopPreview();
    vi.restoreAllMocks();
  });

  it('says so when the hub does not answer', async () => {
    setLanguage('en');
    setHubForTests({
      discover: vi.fn().mockRejectedValue(new Error('down')),
    } as unknown as HubClient);
    renderWithI18n(<Discover />);
    expect(await screen.findByText(/Discover couldn't load/)).toBeInTheDocument();
  });

  it('counts songs on their way and plays samples through the page until songs are ready', async () => {
    setLanguage('en');
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    setHubForTests({ discover: vi.fn().mockResolvedValue(answer) } as unknown as HubClient);
    requestsStore.set(
      new Map([
        [
          'r1',
          request({
            id: '66666666-6666-4666-8666-666666666666',
            title: 'RAPSTAR',
            artist: 'Polo G',
            status: 'downloading',
            origin: 'discover',
          }),
        ],
      ]),
    );
    renderWithI18n(<Discover />);
    await screen.findByText('RAPSTAR');
    expect(screen.getByText('1 more on its way')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Play samples' }));
    expect(play).toHaveBeenCalled();
    expect(sampleStore.get().song?.title).toBe('RAPSTAR');
    expect(sampleStore.get().list.length).toBeGreaterThan(0);
    stopPreview();
    vi.restoreAllMocks();
  });
});

describe('Discover answers that come back without songs like yours', () => {
  const halfAnswer: DiscoverData = { ...answer, songs: [] };
  /** A song asked for: something to start from, so an answer without songs like it is half. */
  function seeded() {
    requestsStore.set(
      new Map([['r1', request({ title: 'Calling My Phone', artist: 'Lil Tjay' })]]),
    );
  }

  it('shows what came, says it is finding songs like yours, and shows them when a try brings them', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setLanguage('en');
    const discover = vi.fn().mockResolvedValueOnce(halfAnswer).mockResolvedValue(answer);
    setHubForTests({ discover } as unknown as HubClient);
    seeded();
    renderWithI18n(<Discover />);
    expect(await screen.findByText('Finding songs like yours…')).toBeInTheDocument();
    expect(screen.getByText('Chart Song')).toBeInTheDocument();
    expect(screen.queryByText('RAPSTAR')).toBeNull();

    await vi.advanceTimersByTimeAsync(DISCOVER_RETRY_MS[0]);
    const list = await screen.findByRole('region', { name: 'Songs like yours' });
    expect(within(list).getByText('RAPSTAR')).toBeInTheDocument();
    expect(screen.queryByText('Finding songs like yours…')).toBeNull();
    expect(discover).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('asks again on coming back to the page with a half answer', async () => {
    setLanguage('en');
    const discover = vi.fn().mockResolvedValueOnce(halfAnswer).mockResolvedValue(answer);
    setHubForTests({ discover } as unknown as HubClient);
    seeded();
    const first = renderWithI18n(<Discover />);
    await screen.findByText('Finding songs like yours…');
    first.unmount();
    renderWithI18n(<Discover />);
    expect(await screen.findByText('RAPSTAR')).toBeInTheDocument();
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('stops after the last try and says Songs like yours could not load', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setLanguage('en');
    const discover = vi.fn().mockResolvedValue(halfAnswer);
    setHubForTests({ discover } as unknown as HubClient);
    seeded();
    renderWithI18n(<Discover />);
    await screen.findByText('Finding songs like yours…');
    for (const wait of DISCOVER_RETRY_MS) await vi.advanceTimersByTimeAsync(wait);
    expect(
      await screen.findByText("Songs like yours couldn't load. Refresh to try again."),
    ).toBeInTheDocument();
    expect(discover).toHaveBeenCalledTimes(1 + DISCOVER_RETRY_MS.length);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(discover).toHaveBeenCalledTimes(1 + DISCOVER_RETRY_MS.length);
    expect(screen.getByText('Chart Song')).toBeInTheDocument();
  });
});
