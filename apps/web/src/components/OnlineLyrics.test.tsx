import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { HubClient, Lyrics } from '@renaissance/core';
import type { LyricsMatch, OnlineLyricsAnswer } from '@renaissance/core/lrclib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { resetLyricsChoices } from '../lib/online-lyrics';
import { updateSettings } from '../lib/settings';
import { toastStore } from '../lib/toast';
import { signInFake, tracks } from '../test/fakes';
import type { FakeAdapterOptions } from '../test/fakes';
import { renderApp } from '../test/render';
import { setViewport } from '../test/setup';

const first: LyricsMatch = {
  id: 11,
  synced: true,
  text: '[00:05.00]Morning on the window\n[00:10.00]Kettle on the stove',
  title: 'Carefree',
  artist: 'Kevin MacLeod',
};
const second: LyricsMatch = {
  id: 12,
  synced: false,
  text: 'Another first line\nAnother second line',
  title: 'Carefree',
  artist: 'Kevin MacLeod',
};

/** The hub's `/lyrics/:id`, answering `answer` (or a status) and counting the asks. */
function hubAnswers(answer: OnlineLyricsAnswer | number) {
  const asked: { url: string; auth: string | null }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      asked.push({ url: input, auth: new Headers(init?.headers).get('authorization') });
      return typeof answer === 'number'
        ? new Response('{}', { status: answer })
        : new Response(JSON.stringify(answer), { status: 200 });
    }),
  );
  setHubForTests({ url: 'http://hub.test' } as HubClient);
  return asked;
}

async function open(options: FakeAdapterOptions = {}) {
  const fake = signInFake({ lyrics: () => Promise.resolve(null), ...options });
  fake.player.playTracks(tracks, 1);
  renderApp('/lyrics');
  const main = within(await screen.findByRole('main'));
  await main.findByRole('heading', { level: 1, name: 'Lyrics' });
  return { ...fake, main };
}

function onLine(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => value });
}

describe('Lyrics from LrcLib (F41)', () => {
  beforeEach(() => {
    setLanguage('en');
    setViewport(390);
    Element.prototype.scrollIntoView = vi.fn();
    localStorage.clear();
    resetLyricsChoices();
    onLine(true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setHubForTests(null);
    updateSettings({ mode: 'simple', onlineLyrics: true });
    toastStore.set(null);
  });

  it('shows the first match with its source when the server has none, and no save for a member', async () => {
    const asked = hubAnswers({ matches: [first, second], canSave: false });
    const { main } = await open();
    expect(await main.findByText('From LrcLib')).toBeInTheDocument();
    const list = main.getByRole('list', { name: 'Lyrics' });
    expect(within(list).getAllByRole('button')).toHaveLength(2);
    expect(main.getByText('Morning on the window')).toBeInTheDocument();
    expect(main.queryByRole('button', { name: 'Save to server' })).toBeNull();
    expect(asked).toEqual([{ url: 'http://hub.test/lyrics/t2', auth: 'Bearer tok' }]);
  });

  it('tries the next match, then hides them, each with an undo, and remembers the choice', async () => {
    hubAnswers({ matches: [first, second], canSave: false });
    const user = userEvent.setup();
    const { main } = await open();
    const wrong = await main.findByRole('button', { name: 'Wrong lyrics?' });
    expect(wrong).toHaveAttribute('aria-expanded', 'false');
    await user.click(wrong);
    expect(wrong).toHaveAttribute('aria-expanded', 'true');
    await user.click(main.getByRole('button', { name: 'Try another match' }));
    expect(await main.findByText('Another first line')).toBeInTheDocument();
    expect(main.getByText('From LrcLib · Showing match 2 of 2')).toBeInTheDocument();
    expect(toastStore.get()?.message).toBe('Showing match 2 of 2');
    act(() => toastStore.get()?.undo?.());
    expect(await main.findByText('Morning on the window')).toBeInTheDocument();

    // The last match offers only to hide them.
    await user.click(main.getByRole('button', { name: 'Wrong lyrics?' }));
    await user.click(main.getByRole('button', { name: 'Try another match' }));
    await user.click(await main.findByRole('button', { name: 'Wrong lyrics?' }));
    expect(main.queryByRole('button', { name: 'Try another match' })).toBeNull();
    await user.click(main.getByRole('button', { name: 'Hide these lyrics' }));
    expect(await main.findByText('Lyrics hidden for this song')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('renaissance.lyrics.choice') ?? '{}')).toEqual({
      t2: -1,
    });
    await user.click(main.getByRole('button', { name: 'Show them again' }));
    expect(await main.findByText('Morning on the window')).toBeInTheDocument();
  });

  it('lets an admin save them to the server, and the undo removes them again', async () => {
    hubAnswers({ matches: [first], canSave: true });
    let onServer: Lyrics | null = null;
    const user = userEvent.setup();
    const { main, calls } = await open({ lyrics: () => Promise.resolve(onServer) });
    const save = await main.findByRole('button', { name: 'Save to server' });
    onServer = {
      trackId: 't2',
      synced: true,
      lines: [{ start: 5000, text: 'Saved on the server' }],
    };
    await user.click(save);
    expect(calls.savedLyrics).toEqual([{ id: 't2', text: first.text, fileName: 'lyrics.lrc' }]);
    expect(toastStore.get()?.message).toBe('Saved to the server for everyone');
    // The screen now reads the server's copy, without the LrcLib controls.
    expect(await main.findByText('Saved on the server')).toBeInTheDocument();
    expect(main.queryByText('From LrcLib')).toBeNull();

    onServer = null;
    act(() => toastStore.get()?.undo?.());
    await waitFor(() => expect(calls.removedLyrics).toEqual(['t2']));
    expect(await main.findByText('From LrcLib')).toBeInTheDocument();
    expect(toastStore.get()?.message).toBe('Removed from the server');
  });

  it('says when the server refuses the save', async () => {
    hubAnswers({ matches: [first], canSave: true });
    const user = userEvent.setup();
    const { main, calls } = await open({ saveLyricsStatus: 403 });
    await user.click(await main.findByRole('button', { name: 'Save to server' }));
    await waitFor(() =>
      expect(toastStore.get()).toMatchObject({
        message: 'The server lets only admins save lyrics',
        tone: 'danger',
      }),
    );
    expect(calls.savedLyrics).toEqual([]);
  });

  it('asks nothing with the setting off, and says so in advanced mode', async () => {
    const asked = hubAnswers({ matches: [first], canSave: false });
    updateSettings({ onlineLyrics: false, mode: 'advanced' });
    const { main } = await open();
    expect(await main.findByText('No lyrics for this song')).toBeInTheDocument();
    expect(main.getByText('Looking up lyrics online is off in Settings.')).toBeInTheDocument();
    expect(asked).toEqual([]);
  });

  it('asks nothing while offline or without a hub', async () => {
    const asked = hubAnswers({ matches: [first], canSave: false });
    onLine(false);
    const { main } = await open();
    expect(await main.findByText('No lyrics for this song')).toBeInTheDocument();
    setHubForTests(null);
    onLine(true);
    act(() => void window.dispatchEvent(new Event('online')));
    expect(main.getByText('No lyrics for this song')).toBeInTheDocument();
    expect(asked).toEqual([]);
  });

  it('says LrcLib could not be reached and tries again', async () => {
    const asked = hubAnswers(502);
    const user = userEvent.setup();
    const { main } = await open();
    expect(
      await main.findByText('LrcLib could not be reached', {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    hubAnswers({ matches: [first], canSave: false });
    await user.click(main.getByRole('button', { name: 'Try again' }));
    expect(await main.findByText('From LrcLib')).toBeInTheDocument();
    expect(asked.length).toBeGreaterThan(0);
  });

  it('says the lyrics could not be loaded when the hub cannot reach Jellyfin', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'jellyfin_unreachable' }), { status: 503 }),
      ),
    );
    setHubForTests({ url: 'http://hub.test' } as HubClient);
    const { main } = await open();
    expect(
      await main.findByText('The lyrics could not be loaded', {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(main.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('reads LrcLib turned off for the house as no lyrics', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'lrclib_off' }), { status: 503 })),
    );
    setHubForTests({ url: 'http://hub.test' } as HubClient);
    const { main } = await open();
    expect(await main.findByText('No lyrics for this song')).toBeInTheDocument();
    expect(main.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('keeps the chosen record when the hub offers the matches in another order', async () => {
    hubAnswers({ matches: [second, first], canSave: false });
    localStorage.setItem('renaissance.lyrics.choice', JSON.stringify({ t2: first.id }));
    const { main } = await open();
    expect(await main.findByText('Morning on the window')).toBeInTheDocument();
    expect(main.getByText('From LrcLib · Showing match 2 of 2')).toBeInTheDocument();
  });

  it('reads a song the hub cannot find as no lyrics', async () => {
    hubAnswers(404);
    const { main } = await open();
    expect(await main.findByText('No lyrics for this song')).toBeInTheDocument();
    expect(main.queryByText('LrcLib could not be reached')).toBeNull();
  });
});

describe('the online lyrics setting', () => {
  it('turns the lookup off and on from Settings', async () => {
    signInFake();
    const user = userEvent.setup();
    renderApp('/settings');
    const box = await screen.findByRole('checkbox', { name: /Look up lyrics online/ });
    expect(box).toBeChecked();
    await user.click(box);
    expect(box).not.toBeChecked();
    await user.click(box);
    expect(box).toBeChecked();
  });
});
