import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { LibraryIndex, buildSnapshot } from '@renaissance/core';
import type { SmartPlaylist } from '@renaissance/core/smart-playlists';
import { describe, expect, it } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { sessionStore } from '../lib/session';
import { smartStore, storageKey } from '../lib/smart-playlists';
import { albums, artists, playlists, session, signInFake, tracks } from '../test/fakes';
import { renderApp } from '../test/render';

const neverPlayed: SmartPlaylist = {
  id: 'sp1',
  name: 'Fresh ears',
  match: 'all',
  rules: [{ field: 'lastPlayed', op: 'never' }],
  sort: 'title',
  seed: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

/** Saved before sign-in, as a reload finds it. */
function seed(list: SmartPlaylist[]) {
  localStorage.setItem(storageKey(session), JSON.stringify(list));
}

const saved = (): SmartPlaylist[] =>
  JSON.parse(localStorage.getItem(storageKey(session)) ?? '[]') as SmartPlaylist[];

describe('smart playlists', () => {
  it('show in the Playlists list with a Smart badge and a live count', async () => {
    setLanguage('en');
    seed([neverPlayed]);
    signInFake();
    renderApp('/library?section=playlists');
    const card = await screen.findByRole('link', { name: /Fresh ears/ });
    expect(card).toHaveAttribute('href', '/smart/sp1');
    expect(within(card).getByText('Smart')).toBeInTheDocument();
    expect(within(card).getByText('3 songs')).toBeInTheDocument();
    // A server playlist sits beside it without the badge.
    const server = within(screen.getByRole('main')).getByRole('link', { name: /Drive/ });
    expect(within(server).queryByText('Smart')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'New smart playlist' })).toHaveAttribute(
      'href',
      '/smart/new',
    );
  });

  it('the page lists the songs the rules pick, and follows the library', async () => {
    setLanguage('en');
    seed([neverPlayed]);
    const { player } = signInFake();
    renderApp('/smart/sp1');
    expect(await screen.findByRole('heading', { level: 1, name: 'Fresh ears' })).toBeVisible();
    expect(screen.getByText('Never played · Title')).toBeInTheDocument();
    const titles = () =>
      screen.getAllByRole('listitem').map((li) => li.textContent?.match(/^\D*?(\w[\w ]+)/)?.[1]);
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByText(/3 songs · 6:00 · Updates as your library changes/)).toBeVisible();

    // A play of one of them arrives with a sync: it leaves the list.
    act(() => {
      const next = tracks.map((x) =>
        x.id === 't1' ? { ...x, playCount: 1, lastPlayed: '2026-12-11T10:00:00.000Z' } : x,
      );
      const snapshot = buildSnapshot(next, albums, artists, playlists, {
        syncedAt: '2026-12-11T11:00:00.000Z',
        albumArtistIds: ['a1'],
      });
      libraryStore.set({ ...libraryStore.get(), snapshot, index: new LibraryIndex(snapshot) });
    });
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(titles().join()).not.toContain('Sneaky');

    const user = userEvent.setup();
    await user.click(within(screen.getByRole('main')).getAllByRole('button', { name: 'Play' })[0]!);
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t3', 't4']);
  });

  it('duplicates and deletes with undo, kept per account', async () => {
    setLanguage('en');
    seed([neverPlayed]);
    signInFake();
    renderApp('/smart/sp1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Fresh ears' });

    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(screen.getByRole('menuitem', { name: 'Duplicate' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Fresh ears (copy)' }),
    ).toBeVisible();
    expect(saved().map((p) => p.name)).toEqual(['Fresh ears', 'Fresh ears (copy)']);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(saved().map((p) => p.name)).toEqual(['Fresh ears']);
    // The copy on screen is gone: back to the list, and into the original again.
    await user.click(await screen.findByRole('link', { name: /Fresh ears/ }));
    await screen.findByRole('heading', { level: 1, name: 'Fresh ears' });

    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete smart playlist' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Library' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Deleted Fresh ears');
    expect(saved()).toEqual([]);
    expect(screen.queryByRole('link', { name: /Fresh ears/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByRole('link', { name: /Fresh ears/ })).toBeInTheDocument();
    expect(saved()).toEqual([neverPlayed]);

    // Another household member on this browser does not see it (F86).
    act(() => {
      sessionStore.set({
        ...sessionStore.get(),
        session: { ...session, userId: 'u2', userName: 'Mom' },
      });
    });
    expect(smartStore.get().playlists).toEqual([]);
  });

  it('saves the current songs as a normal Jellyfin playlist', async () => {
    setLanguage('en');
    seed([neverPlayed]);
    const { calls } = signInFake();
    renderApp('/smart/sp1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Fresh ears' });
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(screen.getByRole('menuitem', { name: 'Save as a normal Jellyfin playlist' }));
    expect(calls.playlists).toEqual(['create Fresh ears t3,t4,t1']);
    expect(await screen.findByRole('status')).toHaveTextContent('Fresh ears');
  });

  it('makes one from a preset in simple mode and opens it', async () => {
    setLanguage('en');
    signInFake();
    renderApp('/smart/new?preset=neverPlayed');
    const user = userEvent.setup();
    expect(
      await screen.findByRole('heading', { level: 1, name: 'New smart playlist' }),
    ).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Never played');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Never played' })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Made Never played');
    expect(saved()).toEqual([
      expect.objectContaining({
        name: 'Never played',
        sort: 'random',
        limit: { by: 'songs', value: 100 },
      }),
    ]);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(saved()).toEqual([]);
  });

  it('edits the rules of a saved one', async () => {
    setLanguage('en');
    seed([neverPlayed]);
    signInFake();
    renderApp('/smart/sp1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Fresh ears' });
    await user.click(screen.getByRole('button', { name: 'Edit rules' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Edit smart playlist' }),
    ).toBeVisible();
    const name = screen.getByRole('textbox', { name: 'Name' });
    await user.clear(name);
    await user.type(name, 'Unheard');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Unheard' })).toBeVisible();
    expect(saved()).toEqual([expect.objectContaining({ id: 'sp1', name: 'Unheard' })]);
    expect(screen.getByRole('status')).toHaveTextContent('Saved Unheard');
  });

  it('says so for an id this device does not have', async () => {
    setLanguage('en');
    signInFake();
    renderApp('/smart/nope');
    expect(
      await screen.findByText('This smart playlist is not on this device'),
    ).toBeInTheDocument();
  });
});
