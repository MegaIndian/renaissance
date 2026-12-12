import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { bulkExtensions } from '../lib/bulk-actions';
import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { updateSettings } from '../lib/settings';
import { toastStore } from '../lib/toast';
import { signInFake, tracks } from '../test/fakes';
import { renderApp, renderWithI18n } from '../test/render';
import { QueueList } from './QueueList';

const songs = () => screen.getByRole('grid', { name: 'Songs' });
const checkbox = (title: string) => screen.getByRole('checkbox', { name: `Select ${title}` });
const isFavourite = (id: string) =>
  libraryStore.get().snapshot.tracks.find((x) => x.id === id)?.isFavorite;

async function openSongs() {
  setLanguage('en');
  const fake = signInFake();
  renderApp('/library?section=tracks');
  await screen.findByText('4 songs');
  return { ...fake, user: userEvent.setup() };
}

describe('multi-select (F16)', () => {
  afterEach(() => updateSettings({ mode: 'simple' }));

  it('simple mode: Select shows a checkbox per row, a bar with the count, Select all, Clear and Done', async () => {
    const { user } = await openSongs();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    const bar = await screen.findByRole('toolbar', { name: 'Selected songs' });
    expect(within(bar).getByRole('status')).toHaveTextContent('0 selected');
    expect(within(bar).getByRole('button', { name: 'Play' })).toBeDisabled();
    expect(songs()).toHaveAttribute('aria-multiselectable', 'true');

    await user.click(checkbox('Carefree'));
    expect(within(bar).getByRole('status')).toHaveTextContent('1 selected');
    const rows = within(songs()).getAllByRole('row');
    expect(rows[0]).toHaveAttribute('aria-selected', 'true');
    expect(rows[1]).toHaveAttribute('aria-selected', 'false');

    // A tap on the title picks while selecting, it does not play.
    await user.click(screen.getByText('Fluffing a Duck'));
    expect(within(bar).getByRole('status')).toHaveTextContent('2 selected');

    await user.click(within(bar).getByRole('button', { name: 'Select all' }));
    expect(within(bar).getByRole('status')).toHaveTextContent('4 selected');
    expect(within(bar).getByRole('button', { name: 'Select all' })).toBeDisabled();
    await user.click(within(bar).getByRole('button', { name: 'Clear' }));
    expect(within(bar).getByRole('status')).toHaveTextContent('0 selected');
    await user.click(within(bar).getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('toolbar', { name: 'Selected songs' })).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Songs' })).toBeInTheDocument();
  });

  it('simple mode: Ctrl-click plays; only the Select button enters selection', async () => {
    const { user, player } = await openSongs();
    await user.keyboard('{Control>}');
    await user.click(screen.getByRole('button', { name: 'Play Carefree' }));
    await user.keyboard('{/Control}');
    expect(player.snapshot.queue.index).toBe(0);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('adds the picked songs to the queue in list order, with one undo for all of them', async () => {
    const { user, player } = await openSongs();
    player.playTracks([tracks[0]!], 0);
    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    await screen.findByRole('toolbar', { name: 'Selected songs' });
    await user.click(checkbox('Monkeys Spinning Monkeys'));
    await user.click(checkbox('Carefree'));
    await user.click(screen.getByRole('button', { name: 'Add to queue' }));
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t1', 't2', 't4']);
    expect(toastStore.get()?.message).toBe('Added 2 songs to the queue');
    // The action ends the selection.
    expect(screen.queryByRole('toolbar', { name: 'Selected songs' })).not.toBeInTheDocument();
    act(() => toastStore.get()?.undo?.());
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t1']);
  });

  it('plays the picked songs and the undo puts the old queue back', async () => {
    const { user, player } = await openSongs();
    player.playTracks([tracks[0]!], 0);
    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    await screen.findByRole('toolbar', { name: 'Selected songs' });
    await user.click(checkbox('Fluffing a Duck'));
    await user.click(checkbox('Carefree'));
    await user.click(screen.getByRole('button', { name: 'Play' }));
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t2', 't3']);
    expect(toastStore.get()?.message).toBe('Playing 2 songs');
    act(() => toastStore.get()?.undo?.());
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t1']);
  });

  it('favourites only the songs that are not yet favourites, and the undo unhearts only those', async () => {
    const { user, calls } = await openSongs();
    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    const bar = await screen.findByRole('toolbar', { name: 'Selected songs' });
    await user.click(checkbox('Carefree'));
    await user.click(checkbox('Fluffing a Duck'));
    // One of them is a favourite already: both buttons are offered.
    expect(within(bar).getByRole('button', { name: 'Unfavourite' })).toBeInTheDocument();
    await user.click(within(bar).getByRole('button', { name: 'Favourite' }));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(calls.favorites).toEqual([{ id: 't2', favorite: true }]);
    expect(toastStore.get()?.message).toBe('Added 1 song to favourites');
    expect(isFavourite('t2')).toBe(true);
    act(() => toastStore.get()?.undo?.());
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(calls.favorites).toEqual([
      { id: 't2', favorite: true },
      { id: 't2', favorite: false },
    ]);
    expect(isFavourite('t2')).toBe(false);
    expect(isFavourite('t3')).toBe(true);
  });

  it('unfavourites and rolls back with an error when the server refuses', async () => {
    setLanguage('en');
    signInFake({ fail: { favorites: true } });
    renderApp('/library?section=tracks');
    await screen.findByText('4 songs');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    await screen.findByRole('toolbar', { name: 'Selected songs' });
    await user.click(checkbox('Fluffing a Duck'));
    await user.click(screen.getByRole('button', { name: 'Unfavourite' }));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(isFavourite('t3')).toBe(true);
    expect(toastStore.get()?.tone).toBe('danger');
  });

  it('advanced mode: Ctrl-click enters selection, Shift-click picks a range, Escape leaves', async () => {
    updateSettings({ mode: 'advanced' });
    const { user, player } = await openSongs();
    await user.keyboard('{Control>}');
    await user.click(screen.getByRole('button', { name: 'Play Carefree' }));
    await user.keyboard('{/Control}');
    expect(player.snapshot.queue.index).toBe(-1);
    const bar = await screen.findByRole('toolbar', { name: 'Selected songs' });
    expect(within(bar).getByRole('status')).toHaveTextContent('1 selected');
    await user.keyboard('{Shift>}');
    await user.click(screen.getByText('Monkeys Spinning Monkeys'));
    await user.keyboard('{/Shift}');
    expect(within(bar).getByRole('status')).toHaveTextContent('3 selected');
    fireEvent.keyDown(checkbox('Carefree'), { key: 'Escape' });
    expect(screen.queryByRole('toolbar', { name: 'Selected songs' })).not.toBeInTheDocument();
  });

  it('advanced mode: Shift+arrow picks a range from the keyboard, Ctrl+A picks all', async () => {
    updateSettings({ mode: 'advanced' });
    const { user } = await openSongs();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Play Carefree' }), {
      key: 'ArrowDown',
      shiftKey: true,
    });
    const bar = await screen.findByRole('toolbar', { name: 'Selected songs' });
    expect(within(bar).getByRole('status')).toHaveTextContent('2 selected');
    expect(checkbox('Carefree')).toBeChecked();
    expect(checkbox('Fluffing a Duck')).toBeChecked();
    fireEvent.keyDown(checkbox('Fluffing a Duck'), { key: 'ArrowDown', shiftKey: true });
    expect(within(bar).getByRole('status')).toHaveTextContent('3 selected');
    fireEvent.keyDown(checkbox('Monkeys Spinning Monkeys'), { key: 'ArrowUp', shiftKey: true });
    expect(within(bar).getByRole('status')).toHaveTextContent('2 selected');
    fireEvent.keyDown(checkbox('Carefree'), { key: 'a', ctrlKey: true });
    expect(within(bar).getByRole('status')).toHaveTextContent('4 selected');
    await user.click(within(bar).getByRole('button', { name: 'Done' }));
  });

  it('advanced mode: a long press on touch enters selection and the tap that ends it does not play', async () => {
    updateSettings({ mode: 'advanced' });
    const { player } = await openSongs();
    const title = screen.getByRole('button', { name: 'Play Carefree' });
    const row = title.closest('[data-select-key]')!;
    fireEvent.pointerDown(row, { pointerType: 'touch', clientX: 5, clientY: 5 });
    await act(() => new Promise((r) => setTimeout(r, 550)));
    fireEvent.pointerUp(row, { pointerType: 'touch' });
    fireEvent.click(title);
    const bar = await screen.findByRole('toolbar', { name: 'Selected songs' });
    expect(within(bar).getByRole('status')).toHaveTextContent('1 selected');
    expect(player.snapshot.queue.index).toBe(-1);
    // A press that moves is a scroll, not a long press.
    fireEvent.click(within(bar).getByRole('button', { name: 'Done' }));
    const again = screen.getByRole('button', { name: 'Play Fluffing a Duck' });
    const row2 = again.closest('[data-select-key]')!;
    fireEvent.pointerDown(row2, { pointerType: 'touch', clientX: 5, clientY: 5 });
    fireEvent.pointerMove(row2, { pointerType: 'touch', clientX: 5, clientY: 40 });
    await act(() => new Promise((r) => setTimeout(r, 550)));
    expect(screen.queryByRole('toolbar', { name: 'Selected songs' })).not.toBeInTheDocument();
  });

  it('shows a registered bulk extension (the download slot) beside the built-in actions', async () => {
    const ran: string[][] = [];
    bulkExtensions.push({
      key: 'download',
      icon: 'arrowDown',
      label: () => 'Download',
      run: (picked) => ran.push(picked.map((x) => x.id)),
    });
    try {
      const { user } = await openSongs();
      await user.click(screen.getByRole('button', { name: 'Select songs' }));
      await screen.findByRole('toolbar', { name: 'Selected songs' });
      await user.click(checkbox('Carefree'));
      await user.click(screen.getByRole('button', { name: 'Download' }));
      expect(ran).toEqual([['t2']]);
    } finally {
      bulkExtensions.length = 0;
    }
  });

  it('the queue: removes picked songs from up next with one undo', async () => {
    setLanguage('en');
    const { player } = signInFake();
    player.playTracks(tracks, 0);
    renderWithI18n(<QueueList />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    const bar = await screen.findByRole('toolbar', { name: 'Selected songs' });
    await user.click(checkbox('Carefree'));
    await user.click(checkbox('Monkeys Spinning Monkeys'));
    await user.click(within(bar).getByRole('button', { name: 'Remove from queue' }));
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t1', 't3']);
    expect(toastStore.get()?.message).toBe('Removed 2 songs from the queue');
    const status = player.snapshot.status;
    act(() => toastStore.get()?.undo?.());
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t1', 't2', 't3', 't4']);
    // The song playing was never touched: the undo puts songs back around it.
    expect(player.snapshot.status).toBe(status);
    expect(player.snapshot.queue.index).toBe(0);
  });

  it('the album page: rows are a multiselect grid and Play next takes the picked songs', async () => {
    setLanguage('en');
    const { player } = signInFake();
    player.playTracks([tracks[3]!], 0);
    renderApp('/album/al1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Select songs' }));
    const bar = await screen.findByRole('toolbar', { name: 'Selected songs' });
    await user.click(checkbox('Carefree'));
    const grid = screen.getByRole('grid', { name: 'Songs' });
    expect(
      within(grid)
        .getAllByRole('row')
        .map((r) => r.getAttribute('aria-selected')),
    ).toEqual(['false', 'true']);
    await user.click(within(bar).getByRole('button', { name: 'Play next' }));
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t4', 't2']);
  });

  it('the playlist page: removes the picked entries with a count in the toast', async () => {
    setLanguage('en');
    const { calls } = signInFake();
    renderApp('/playlist/p1');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Select songs' }));
    const bar = await screen.findByRole('toolbar', { name: 'Selected songs' });
    await user.click(await screen.findByRole('checkbox', { name: 'Select Fluffing a Duck' }));
    await user.click(within(bar).getByRole('button', { name: 'Remove from playlist' }));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(calls.playlists).toEqual(['remove p1 e3']);
    expect(toastStore.get()?.message).toBe('Removed 1 song from Drive');
  });

  it('Undo of a bulk Play on an empty queue stops the music and empties the queue', async () => {
    const { user, player } = await openSongs();
    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    await screen.findByRole('toolbar', { name: 'Selected songs' });
    await user.click(checkbox('Carefree'));
    await user.click(
      within(screen.getByRole('toolbar', { name: 'Selected songs' })).getByRole('button', {
        name: 'Play',
      }),
    );
    expect(player.snapshot.queue.items).toHaveLength(1);
    act(() => toastStore.get()?.undo?.());
    expect(player.snapshot.queue.items).toHaveLength(0);
    expect(player.snapshot.queue.index).toBe(-1);
  });

  it('Select moves focus into the bar; Escape there closes it and focus returns to Select', async () => {
    const { user } = await openSongs();
    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    const bar = await screen.findByRole('toolbar', { name: 'Selected songs' });
    expect(within(bar).getByRole('button', { name: 'Select all' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('toolbar', { name: 'Selected songs' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Select songs' })).toHaveFocus();
  });

  it('Escape that closes a row menu keeps the selection', async () => {
    const { user } = await openSongs();
    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    const bar = await screen.findByRole('toolbar', { name: 'Selected songs' });
    await user.click(checkbox('Carefree'));
    await user.click(screen.getByRole('button', { name: 'More options for Carefree' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(within(bar).getByRole('status')).toHaveTextContent('1 selected');
  });

  it('speaks Gujarati', async () => {
    setLanguage('gu');
    signInFake();
    renderApp('/library?section=tracks');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'ગીતો પસંદ કરો' }));
    const bar = await screen.findByRole('toolbar', { name: 'પસંદ કરેલાં ગીતો' });
    expect(within(bar).getByRole('status')).toHaveTextContent('0 પસંદ કર્યાં');
    setLanguage('en');
  });
});
