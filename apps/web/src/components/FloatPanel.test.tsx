import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeFloat, floatStore } from '../lib/float';
import { setLanguage } from '../lib/i18n';
import * as library from '../lib/library';
import { playSample, sampleStore, stopPreview } from '../lib/preview';
import { setViewport } from '../test/setup';
import { signInFake, track } from '../test/fakes';
import { request, useFakeHub } from '../test/hub';
import { renderWithI18n } from '../test/render';
import { FloatPanel } from './FloatPanel';
import { NowPlayingBar } from './NowPlayingBar';
import type * as Hub from '../lib/hub';

type HubModule = typeof Hub;

const addRow = vi.hoisted(() => vi.fn<HubModule['addRow']>());
vi.mock('../lib/hub', async (importActual) => ({
  ...(await importActual<HubModule>()),
  addRow,
}));

/** A stand-in for Chrome's always-on-top window: its own document, events, close. */
function fakeWindow(): Window {
  const doc = document.implementation.createHTMLDocument('float');
  const events = new EventTarget();
  const win = {
    document: doc,
    closed: false,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    focus: vi.fn(),
    close: vi.fn(() => {
      win.closed = true;
      events.dispatchEvent(new Event('pagehide'));
    }),
  };
  return win as unknown as Window;
}

describe('floating mini player', () => {
  const songs = ['A', 'B'].map((name) => ({
    id: `dz:track:${name}`,
    title: `Song ${name}`,
    artist: 'Polo G',
    preview: `https://cdn.test/${name}.mp3`,
  }));

  let fake: ReturnType<typeof signInFake>;

  beforeEach(() => {
    setLanguage('en');
    setViewport(1280);
    fake = signInFake();
    addRow.mockClear();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  });

  afterEach(() => {
    act(() => {
      stopPreview();
      closeFloat();
    });
    delete window.documentPictureInPicture;
    vi.restoreAllMocks();
  });

  it('has no float button where the browser has no always-on-top window (Safari, phones)', async () => {
    await act(() => playSample(songs[0]!, songs));
    renderWithI18n(<NowPlayingBar />);
    expect(screen.queryByRole('button', { name: /float on top/i })).toBeNull();
  });

  it('opens from the bar, shows the sample, and its Add keeps the song from the window', async () => {
    const win = fakeWindow();
    const requestWindow = vi.fn(() => Promise.resolve(win));
    window.documentPictureInPicture = { requestWindow, window: null };
    await act(() => playSample(songs[0]!, songs));
    renderWithI18n(<NowPlayingBar />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /float on top/i }));
      await Promise.resolve();
    });
    expect(requestWindow).toHaveBeenCalledOnce();
    await waitFor(() => expect(floatStore.get()).toBe(win));
    // Dressed as the page: its styles copied in, its theme followed.
    expect(win.document.body.className).toContain('bg-card');

    renderWithI18n(<FloatPanel win={win} />);
    const panel = within(win.document.body);
    expect(panel.getByText('Song A')).toBeTruthy();
    act(() => {
      win.document.body
        .querySelector<HTMLButtonElement>('button[aria-label^="Add Song A"]')!
        .click();
    });
    expect(addRow).toHaveBeenCalledWith({ kind: 'song', item: songs[0] }, expect.any(Function));

    // A on the keyboard adds too, while the window has focus.
    addRow.mockClear();
    act(() => {
      win.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }));
    });
    expect(addRow).toHaveBeenCalledOnce();

    // Closing the window clears it, so the bar's button opens a new one next time.
    act(() => win.close());
    expect(floatStore.get()).toBeNull();
  });

  it('after Add in the window, Next plays the next sample of the same list', async () => {
    const actual = await vi.importActual<HubModule>('../lib/hub');
    addRow.mockImplementation(actual.addRow);
    const hub = useFakeHub();
    const win = fakeWindow();
    await act(() => playSample(songs[0]!, songs));
    renderWithI18n(<FloatPanel win={win} />);
    const body = win.document.body;
    await act(async () => {
      body.querySelector<HTMLButtonElement>('button[aria-label^="Add Song A"]')!.click();
      await Promise.resolve();
    });
    await waitFor(() => expect(hub.created).toHaveLength(1));
    expect(sampleStore.get().list).toHaveLength(2);

    const next = body.querySelector<HTMLButtonElement>('button[aria-label="Next"]')!;
    expect(next.disabled).toBe(false);
    act(() => next.click());
    expect(sampleStore.get().song?.id).toBe('dz:track:B');
    expect(sampleStore.get().playing).toBe(true);
    expect(within(body).getByText('Song B')).toBeTruthy();
    actual.setHubForTests(null);
  });

  it('when the added sample turns Ready, the full song plays and Next goes on to the next sample', async () => {
    const actual = await vi.importActual<HubModule>('../lib/hub');
    addRow.mockImplementation(actual.addRow);
    vi.spyOn(library, 'refreshLibrary').mockResolvedValue();
    const full = track('jf-A', { title: 'Song A', artistName: 'Polo G' });
    library.libraryStore.set((s) => ({
      ...s,
      snapshot: { ...s.snapshot, tracks: [...s.snapshot.tracks, full] },
    }));
    const hub = useFakeHub();
    const win = fakeWindow();
    await act(() => playSample(songs[0]!, songs));
    renderWithI18n(<FloatPanel win={win} />);
    const body = win.document.body;
    await act(async () => {
      body.querySelector<HTMLButtonElement>('button[aria-label^="Add Song A"]')!.click();
      await Promise.resolve();
    });
    await waitFor(() => expect(hub.created).toHaveLength(1));
    act(() =>
      hub.emit({
        type: 'ready',
        request: request({ title: 'Song A', artist: 'Polo G', status: 'ready' }),
      }),
    );
    await waitFor(() => expect(fake.player.snapshot.status).toBe('playing'));
    expect(sampleStore.get().song).toBeNull();

    act(() => body.querySelector<HTMLButtonElement>('button[aria-label="Next"]')!.click());
    expect(sampleStore.get().song?.id).toBe('dz:track:B');
    expect(within(body).getByText('Song B')).toBeTruthy();
    actual.setHubForTests(null);
  });

  it('shows nothing playing between samples rather than an empty window', () => {
    const win = fakeWindow();
    renderWithI18n(<FloatPanel win={win} />);
    expect(within(win.document.body).getByText(/nothing playing/i)).toBeTruthy();
  });
});
