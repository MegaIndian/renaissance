import { songKey } from '@renaissance/core';
import type { Discover as DiscoverData, HubClient } from '@renaissance/core';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { discoverSeeds, resetDiscoverForTests } from '../lib/discover';
import { requestsStore, setHubForTests } from '../lib/hub';
import { sampleStore, stopPreview } from '../lib/preview';
import { setLanguage } from '../lib/i18n';
import { request, useFakeHub } from '../test/hub';
import { updateSettings } from '../lib/settings';
import { toastStore } from '../lib/toast';
import { track } from '../test/fakes';
import { renderWithI18n } from '../test/render';
import { Discover } from './Discover';

afterEach(() => {
  setHubForTests(null);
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
      within(list).getByText('Because you play Calling My Phone and Drowning · Polo G'),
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
    expect(
      within(list).getByText('Because you play Calling My Phone · Polo G'),
    ).toBeInTheDocument();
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

describe('Discover swipe deck (F88)', () => {
  const deckAnswer: DiscoverData = {
    ...answer,
    songs: [
      answer.songs[0]!,
      {
        song: { ...answer.songs[1]!.song, preview: 'https://cdn.test/ransom.mp3' },
        because: ['Drowning'],
      },
    ],
    releases: [],
    chart: [
      {
        id: 'dz:track:3',
        title: 'Chart Song',
        artist: 'Somebody',
        preview: 'https://cdn.test/c.mp3',
      },
      { id: 'dz:track:5', title: 'No Sample', artist: 'Quiet' },
    ],
  };

  afterEach(() => {
    stopPreview();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('plays one card at a time: right adds, left skips for a month, Not for me hides', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    setLanguage('en');
    const hub = useFakeHub();
    const hideSong = vi.fn().mockResolvedValue(undefined);
    Object.assign(hub.client, { discover: vi.fn().mockResolvedValue(deckAnswer), hideSong });
    renderWithI18n(<Discover />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Swipe through' }));

    const deck = await screen.findByRole('region', { name: /one at a time/ });
    expect(within(deck).getByRole('article', { name: 'RAPSTAR' })).toBeInTheDocument();
    expect(
      within(deck).getByText('Because you play Calling My Phone and Drowning'),
    ).toBeInTheDocument();
    await waitFor(() => expect(sampleStore.get().song?.title).toBe('RAPSTAR'));
    // Simple mode: no counter.
    expect(within(deck).queryByText('1 of 3')).toBeNull();

    await user.keyboard('{ArrowRight}');
    expect(hub.created).toEqual([expect.objectContaining({ title: 'RAPSTAR', artist: 'Polo G' })]);
    expect(await within(deck).findByRole('article', { name: 'Ransom' })).toBeInTheDocument();
    await waitFor(() => expect(sampleStore.get().song?.title).toBe('Ransom'));

    await user.click(within(deck).getByRole('button', { name: 'Skip Ransom' }));
    expect(await within(deck).findByRole('article', { name: 'Chart Song' })).toBeInTheDocument();
    expect(within(deck).getByText('Popular right now')).toBeInTheDocument();

    await user.click(within(deck).getByRole('button', { name: 'Hide Chart Song from Discover' }));
    expect(hideSong).toHaveBeenCalledWith({ id: 'dz:track:3', name: 'Chart Song · Somebody' });
    // "No Sample" has no preview, so the deck is done.
    expect(await screen.findByText("That's every sample for now.")).toBeInTheDocument();
    expect(sampleStore.get().song).toBeNull();

    // The added, skipped and hidden songs are not dealt again, so there is no deck to open.
    await user.click(screen.getByRole('button', { name: 'Back to the list' }));
    expect(screen.getByText('Ransom')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Swipe through' })).toBeNull();
  });

  it('a skip can be undone, the keys work after a tap, and another vibe closes the deck', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    setLanguage('en');
    const hub = useFakeHub();
    Object.assign(hub.client, { discover: vi.fn().mockResolvedValue(deckAnswer) });
    renderWithI18n(<Discover />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Swipe through' }));
    // The first sample starts in the tap itself.
    expect(sampleStore.get().song?.title).toBe('RAPSTAR');
    const deck = await screen.findByRole('region', { name: /one at a time/ });

    await user.click(within(deck).getByRole('button', { name: 'Skip RAPSTAR' }));
    expect(sampleStore.get().song?.title).toBe('Ransom');
    expect(toastStore.get()?.message).toBe('Skipped RAPSTAR');
    expect(await within(deck).findByRole('article', { name: 'Ransom' })).toBeInTheDocument();
    act(() => toastStore.get()?.undo?.());
    expect(await within(deck).findByRole('article', { name: 'RAPSTAR' })).toBeInTheDocument();
    expect(localStorage.getItem('renaissance.discoverDeckSkips:u1')).toBe('[]');

    // After a tap on a button, → still adds.
    await user.click(within(deck).getByRole('button', { name: 'Pause the sample' }));
    await user.keyboard('{ArrowRight}');
    expect(hub.created).toEqual([expect.objectContaining({ title: 'RAPSTAR' })]);

    await user.click(screen.getByRole('button', { name: 'Rap' }));
    expect(screen.queryByRole('region', { name: /one at a time/ })).toBeNull();
  });

  it('follows a drag: past the line adds, short of it springs back', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    setLanguage('en');
    const hub = useFakeHub();
    Object.assign(hub.client, { discover: vi.fn().mockResolvedValue(deckAnswer) });
    renderWithI18n(<Discover />);
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Swipe through' }));
    const card = await screen.findByRole('article', { name: 'RAPSTAR' });
    fireEvent.pointerDown(card, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(card, { clientX: 140, pointerId: 1 });
    fireEvent.pointerUp(card, { clientX: 140, pointerId: 1 });
    expect(hub.created).toEqual([]);
    expect(screen.getByRole('article', { name: 'RAPSTAR' })).toBeInTheDocument();
    fireEvent.pointerDown(card, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(card, { clientX: 260, pointerId: 1 });
    fireEvent.pointerUp(card, { clientX: 260, pointerId: 1 });
    expect(hub.created).toEqual([expect.objectContaining({ title: 'RAPSTAR' })]);
    expect(await screen.findByRole('article', { name: 'Ransom' })).toBeInTheDocument();
  });

  it('shows where you are and the keys in advanced mode, in Gujarati too', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    updateSettings({ mode: 'advanced' });
    setLanguage('gu');
    const hub = useFakeHub();
    Object.assign(hub.client, { discover: vi.fn().mockResolvedValue(deckAnswer) });
    renderWithI18n(<Discover />);
    await userEvent.setup().click(await screen.findByRole('button', { name: 'એક પછી એક સાંભળો' }));
    expect(await screen.findByText('3 માંથી 1')).toBeInTheDocument();
    expect(screen.getByText('← છોડો · → ઉમેરો · Space થોભાવો')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'RAPSTAR ઉમેરો' })).toBeInTheDocument();
    updateSettings({ mode: 'simple' });
    setLanguage('en');
  });
});
