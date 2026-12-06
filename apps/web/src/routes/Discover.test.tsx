import type { Discover as DiscoverData, HubClient } from '@renaissance/core';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { discoverSeeds, resetDiscoverForTests } from '../lib/discover';
import { requestsStore, setHubForTests } from '../lib/hub';
import { sampleStore, stopPreview } from '../lib/preview';
import { setLanguage } from '../lib/i18n';
import { request } from '../test/hub';
import { track } from '../test/fakes';
import { renderWithI18n } from '../test/render';
import { Discover } from './Discover';

afterEach(() => {
  setHubForTests(null);
  resetDiscoverForTests();
});

const answer: DiscoverData = {
  seeds: ['Lil Tjay', 'A Boogie Wit da Hoodie'],
  similar: [
    {
      id: 'dz:artist:10',
      name: 'Polo G',
      because: ['Lil Tjay', 'A Boogie Wit da Hoodie'],
      songs: [
        {
          id: 'dz:track:1',
          title: 'RAPSTAR',
          artist: 'Polo G',
          preview: 'https://cdn.test/rapstar.mp3',
        },
      ],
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
  it('ranks artists by plays, favourites, songs and asks, and lists every artist named', () => {
    const now = Date.parse('2026-12-05T12:00:00Z');
    const { seeds, have } = discoverSeeds(
      [
        track('a', { artistName: 'Taylor Swift', playCount: 10 }),
        track('b', { artistName: 'Lil Tjay feat. 6LACK', albumArtistName: 'Lil Tjay' }),
        track('c', { artistName: 'The Weeknd', isFavorite: true }),
        track('d', { artistName: 'Beyoncé' }),
      ],
      [
        request({ artist: 'A Boogie Wit da Hoodie' }),
        request({ artist: 'Gone', status: 'cancelled' }),
      ],
      now,
    );
    expect(seeds).toEqual([
      'Taylor Swift',
      'The Weeknd',
      'A Boogie Wit da Hoodie',
      'Beyoncé',
      'Lil Tjay',
    ]);
    expect(have).toEqual(
      expect.arrayContaining([
        'Taylor Swift',
        'Lil Tjay',
        '6LACK',
        'The Weeknd',
        'Beyoncé',
        'A Boogie Wit da Hoodie',
      ]),
    );
    expect(have).not.toContain('Gone');
  });
});

describe('Discover tab (F88)', () => {
  it('shows artists like yours with why, new releases and the chart; Not for me hides an artist', async () => {
    setLanguage('en');
    const discover = vi.fn().mockResolvedValue(answer);
    const hideArtist = vi.fn().mockResolvedValue(undefined);
    setHubForTests({ discover, hideArtist } as unknown as HubClient);
    renderWithI18n(<Discover />);
    const card = await screen.findByRole('article', { name: 'Polo G' });
    expect(
      within(card).getByText('Because you have Lil Tjay and A Boogie Wit da Hoodie'),
    ).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Preview RAPSTAR' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /Add RAPSTAR/ })).toBeInTheDocument();
    expect(screen.getByText(/New single · Nov 28 · Lil Tjay/)).toBeInTheDocument();
    expect(screen.getByText('Chart Song')).toBeInTheDocument();
    expect(screen.getByText(/picked from Lil Tjay and A Boogie Wit da Hoodie/)).toBeInTheDocument();
    expect(discover).toHaveBeenCalledTimes(1);

    const user = userEvent.setup();
    await user.click(within(card).getByRole('button', { name: 'Hide Polo G from Discover' }));
    expect(screen.queryByRole('article', { name: 'Polo G' })).toBeNull();
    expect(hideArtist).toHaveBeenCalledWith({ artistId: 'dz:artist:10', name: 'Polo G' });

    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    expect(discover.mock.calls[1]![0]).toMatchObject({ refresh: true });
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
    await screen.findByRole('article', { name: 'Polo G' });
    expect(screen.getByText('1 more on its way')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Play samples' }));
    expect(play).toHaveBeenCalled();
    expect(sampleStore.get().song?.title).toBe('RAPSTAR');
    expect(sampleStore.get().list.length).toBeGreaterThan(0);
    stopPreview();
    vi.restoreAllMocks();
  });
});
