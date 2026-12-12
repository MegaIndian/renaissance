import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { viewOf } from '@renaissance/core/edit';
import type { EditView, ItemDto } from '@renaissance/core/edit';

import { editAccessStore } from '../lib/edit-access';
import { setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { toastStore } from '../lib/toast';
import { signInFake } from '../test/fakes';
import { fakeHub } from '../test/hub';
import { renderApp } from '../test/render';

const carefree: ItemDto = {
  Id: 't2',
  Type: 'Audio',
  Name: 'Carefree',
  Album: 'Royalty Free',
  ArtistItems: [{ Name: 'Kevin MacLeod', Id: 'a1' }],
  AlbumArtists: [{ Name: 'Kevin MacLeod', Id: 'a1' }],
  IndexNumber: 2,
  ParentIndexNumber: 1,
  ProductionYear: 2010,
  GenreItems: [{ Name: 'Contemporary', Id: 'g1' }],
};
const first: ItemDto = { ...carefree, Id: 't1', Name: 'Ambler', IndexNumber: 1 };
const album: ItemDto = {
  Id: 'al1',
  Type: 'MusicAlbum',
  Name: 'Royalty Free',
  AlbumArtists: [{ Name: 'Kevin MacLeod', Id: 'a1' }],
  ProductionYear: 2010,
  GenreItems: [{ Name: 'Contemporary', Id: 'g1' }],
  ImageTags: { Primary: 'x' },
};

type Handler = (body: unknown) => { status?: number; body?: unknown };

/** The hub's /edit routes, answered here; every call is recorded. */
function hubEdit(routes: Record<string, Handler>) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const path = `${url.pathname}${url.search}`;
    calls.push({ method, path, body });
    const handler = routes[`${method} ${path}`] ?? routes[`${method} ${url.pathname}`];
    if (url.origin !== 'http://hub.test' || !handler)
      return new Response('{}', { status: url.origin === 'http://hub.test' ? 404 : 200 });
    const out = handler(body);
    return new Response(JSON.stringify(out.body ?? {}), {
      status: out.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetch);
  return { calls };
}

function signedInAdmin(routes: Record<string, Handler>, admin = true) {
  setLanguage('en');
  signInFake();
  const hub = hubEdit({
    'GET /edit/access': () => (admin ? { body: { admin: true } } : { status: 403 }),
    ...routes,
  });
  setHubForTests(fakeHub().client);
  return hub;
}

async function openSongEditor(user: ReturnType<typeof userEvent.setup>) {
  renderApp('/album/al1');
  await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
  await waitFor(() => expect(editAccessStore.get()).toBe(true));
  const row = screen.getAllByRole('listitem').find((r) => within(r).queryByText('Carefree'))!;
  await user.click(within(row).getByRole('button', { name: 'More options for Carefree' }));
  await user.click(screen.getByRole('menuitem', { name: 'Edit info' }));
  return screen.findByRole('dialog', { name: 'Edit info: Carefree' });
}

beforeEach(() => toastStore.set(null));
afterEach(() => {
  vi.unstubAllGlobals();
  setHubForTests(null);
});

describe('Edit info (F19)', () => {
  it('members never see it: the hub refuses them, so no menu item', async () => {
    const hub = signedInAdmin({}, false);
    renderApp('/album/al1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    await waitFor(() => expect(hub.calls.some((c) => c.path === '/edit/access')).toBe(true));
    expect(editAccessStore.get()).toBe(false);
    const row = screen.getAllByRole('listitem').find((r) => within(r).queryByText('Carefree'))!;
    await user.click(within(row).getByRole('button', { name: 'More options for Carefree' }));
    expect(screen.queryByRole('menuitem', { name: 'Edit info' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.queryByRole('menuitem', { name: 'Edit info' })).not.toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Edit songs' })).not.toBeInTheDocument();
  });

  it('saves a song’s edited fields with the stamp it opened with, and Undo puts them back', async () => {
    const opened = viewOf(carefree, 'song');
    const saved: EditView = {
      ...opened,
      stamp: 'after',
      fields: { ...opened.fields, title: 'Carefree (Live)', genres: ['Contemporary', 'Jazz'] },
    };
    const hub = signedInAdmin({
      'GET /edit/items/t2?kind=song': () => ({ body: opened }),
      'POST /edit/items/t2': () => ({ body: { undoId: 'undo-1', items: [saved] } }),
      'POST /edit/undo/undo-1': () => ({ body: { items: [opened] } }),
    });
    const user = userEvent.setup();
    const dialog = await openSongEditor(user);
    const title = await within(dialog).findByLabelText('Title');
    expect(title).toHaveValue('Carefree');
    expect(within(dialog).getByLabelText('Track')).toHaveValue('2');
    expect(within(dialog).getByText(/not in the music files/)).toBeInTheDocument();
    await user.clear(title);
    await user.type(title, 'Carefree (Live)');
    await user.type(within(dialog).getByLabelText('Genres'), 'Jazz{Enter}');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const post = hub.calls.find((c) => c.method === 'POST' && c.path === '/edit/items/t2');
    expect(post?.body).toEqual({
      kind: 'song',
      stamp: opened.stamp,
      // Only the touched fields: the rest is left as the server has it.
      fields: { title: 'Carefree (Live)', genres: ['Contemporary', 'Jazz'] },
    });
    const toast = toastStore.get();
    expect(toast?.message).toBe('Saved Carefree (Live)');
    toast?.undo?.();
    await waitFor(() => expect(toastStore.get()?.message).toBe('Put back as it was'));
    expect(hub.calls.some((c) => c.path === '/edit/undo/undo-1')).toBe(true);
  });

  it('refuses a save when the song changed since, and offers to open it again', async () => {
    const opened = viewOf(carefree, 'song');
    let opens = 0;
    const hub = signedInAdmin({
      'GET /edit/items/t2?kind=song': () => {
        opens += 1;
        return {
          body:
            opens === 1
              ? opened
              : { ...opened, stamp: 'theirs', fields: { ...opened.fields, title: 'Theirs' } },
        };
      },
      'POST /edit/items/t2': () => ({ status: 409, body: { error: 'changed' } }),
    });
    const user = userEvent.setup();
    const dialog = await openSongEditor(user);
    await user.type(await within(dialog).findByLabelText('Title'), '!');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'Someone changed this since you opened it',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Open it again' }));
    await waitFor(() => expect(within(dialog).getByLabelText('Title')).toHaveValue('Theirs'));
    expect(hub.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('checks fields before sending: a year out of range is named', async () => {
    const opened = viewOf(carefree, 'song');
    const hub = signedInAdmin({ 'GET /edit/items/t2?kind=song': () => ({ body: opened }) });
    const user = userEvent.setup();
    const dialog = await openSongEditor(user);
    const year = await within(dialog).findByLabelText('Year');
    await user.clear(year);
    await user.type(year, '99');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(within(dialog).getByText('A year such as 2016')).toBeInTheDocument();
    expect(year).toHaveAttribute('aria-invalid', 'true');
    expect(hub.calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('album page: edits every song at once, renumbered in the order shown', async () => {
    const songs = [viewOf(first, 'song'), viewOf(carefree, 'song')];
    const hub = signedInAdmin({
      'GET /edit/albums/al1': () => ({ body: { album: viewOf(album, 'album'), songs } }),
      'POST /edit/albums/al1/songs': () => ({
        body: { undoId: 'undo-2', items: [viewOf(album, 'album'), ...songs] },
      }),
    });
    renderApp('/album/al1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    await waitFor(() => expect(editAccessStore.get()).toBe(true));
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit songs' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit songs on Royalty Free' });
    const save = await within(dialog).findByRole('button', { name: 'Save for every song' });
    expect(save).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox', { name: 'Year' }));
    const year = within(dialog).getByRole('textbox', { name: 'Year' });
    await user.clear(year);
    await user.type(year, '2011');
    await user.click(within(dialog).getByRole('button', { name: 'Move Carefree up' }));
    expect(
      within(dialog).getByRole('checkbox', { name: 'Number the tracks 1 to 2 in this order' }),
    ).toBeChecked();
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const post = hub.calls.find((c) => c.path === '/edit/albums/al1/songs');
    expect(post?.body).toEqual({
      albumStamp: viewOf(album, 'album').stamp,
      stamps: { t1: songs[0]!.stamp, t2: songs[1]!.stamp },
      set: { year: 2011 },
      order: ['t2', 't1'],
    });
    expect(toastStore.get()?.message).toBe('Saved 2 songs');
  });

  it('album: picks a cover from MusicBrainz and Deezer', async () => {
    const view = viewOf(album, 'album');
    const hub = signedInAdmin({
      'GET /edit/items/al1?kind=album': () => ({ body: view }),
      'GET /edit/albums/al1/covers': () => ({
        body: [
          {
            source: 'deezer',
            url: 'https://cdn-images.dzcdn.net/a/500x500.jpg',
            thumb: 'https://cdn-images.dzcdn.net/a/250x250.jpg',
            title: 'Royalty Free',
            artist: 'Kevin MacLeod',
            year: 2010,
          },
        ],
      }),
      'POST /edit/albums/al1/cover': () => ({ body: { undoId: 'undo-3', items: [view] } }),
    });
    renderApp('/album/al1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    await waitFor(() => expect(editAccessStore.get()).toBe(true));
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit info' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit album: Royalty Free' });
    expect(await within(dialog).findByLabelText('Album title')).toHaveValue('Royalty Free');
    await user.click(within(dialog).getByRole('button', { name: 'Find covers' }));
    await user.click(
      await within(dialog).findByRole('button', {
        name: 'Use the cover from Deezer: Royalty Free by Kevin MacLeod',
      }),
    );
    await waitFor(() =>
      expect(toastStore.get()?.message).toBe('Changed the cover of Royalty Free'),
    );
    // The dialog stays open, so fields typed before are kept.
    expect(screen.getByRole('dialog', { name: 'Edit album: Royalty Free' })).toBeInTheDocument();
    expect(hub.calls.find((c) => c.path === '/edit/albums/al1/cover')?.body).toEqual({
      stamp: view.stamp,
      url: 'https://cdn-images.dzcdn.net/a/500x500.jpg',
    });
  });

  it('artist page: edits the name for admins', async () => {
    const artist: ItemDto = { Id: 'a1', Type: 'MusicArtist', Name: 'Kevin MacLeod' };
    const view = viewOf(artist, 'artist');
    signedInAdmin({
      'GET /edit/items/a1?kind=artist': () => ({ body: view }),
      'POST /edit/items/a1': () => ({
        body: {
          undoId: 'undo-4',
          items: [{ ...view, stamp: 'n', fields: { title: 'Kevin Macleod', genres: [] } }],
        },
      }),
    });
    renderApp('/artist/a1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Kevin MacLeod' });
    await waitFor(() => expect(editAccessStore.get()).toBe(true));
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit info' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit artist: Kevin MacLeod' });
    const name = await within(dialog).findByLabelText('Name');
    await user.clear(name);
    await user.type(name, 'Kevin Macleod');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toastStore.get()?.message).toBe('Saved Kevin Macleod'));
    // The cache has the new name at once; the page's server read is asked again.
    expect(libraryStore.get().snapshot.artists.find((a) => a.id === 'a1')?.name).toBe(
      'Kevin Macleod',
    );
  });

  it('a name with a comma stays one chip, and a save that touched nothing sends nothing', async () => {
    const opened = viewOf(carefree, 'song');
    const hub = signedInAdmin({
      'GET /edit/items/t2?kind=song': () => ({ body: opened }),
      'POST /edit/items/t2': () => ({ body: { undoId: 'u', items: [opened] } }),
    });
    const user = userEvent.setup();
    let dialog = await openSongEditor(user);
    await user.type(await within(dialog).findByLabelText('Artists'), 'Tyler, The Creator{Enter}');
    expect(
      within(dialog).getByRole('button', { name: 'Remove Tyler, The Creator' }),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(hub.calls.find((c) => c.method === 'POST')?.body).toMatchObject({
      fields: { artists: ['Kevin MacLeod', 'Tyler, The Creator'] },
    });

    const row = screen.getAllByRole('listitem').find((r) => within(r).queryByText('Carefree'))!;
    await user.click(within(row).getByRole('button', { name: 'More options for Carefree' }));
    await user.click(screen.getByRole('menuitem', { name: 'Edit info' }));
    dialog = await screen.findByRole('dialog', { name: 'Edit info: Carefree' });
    await within(dialog).findByLabelText('Title');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(toastStore.get()?.message).toBe('Nothing changed');
    expect(hub.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });
});
