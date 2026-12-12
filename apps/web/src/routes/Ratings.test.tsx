import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { libraryStore, patchItems } from '../lib/library';
import { updateSettings } from '../lib/settings';
import { signInFake, tracks } from '../test/fakes';
import { renderApp } from '../test/render';

/** Rate cached songs as if the server had sent the ratings. */
function rate(ratings: Record<string, number>): void {
  patchItems('track', (item) =>
    item.id in ratings ? ({ ...item, rating: ratings[item.id] } as typeof item) : item,
  );
}

describe('star ratings on the screens (F18)', () => {
  afterEach(() => updateSettings({ mode: 'simple' }));

  it('Library songs sort by rating, best first and unrated last', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    rate({ t3: 5, t2: 2.5 });
    renderApp('/library?section=tracks');
    const user = userEvent.setup();
    await screen.findByRole('radiogroup', { name: 'Library section' });
    await user.click(screen.getByRole('button', { name: 'Sort by' }));
    await user.click(screen.getByRole('menuitem', { name: 'Rating' }));
    const rows = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Fluffing a Duck');
    expect(rows[1]).toHaveTextContent('Carefree');
  });

  it('simple mode shows only the heart: no stars on Now playing, the album page or the menu', async () => {
    setLanguage('en');
    const { player } = signInFake();
    player.playTracks(tracks, 0);
    renderApp('/album/al1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    expect(screen.queryByRole('radiogroup', { name: /^Rating for/ })).not.toBeInTheDocument();
    const rows = screen.getAllByRole('listitem');
    await user.click(within(rows[0]!).getByRole('button', { name: /^More options for/ }));
    expect(screen.queryByRole('menuitem', { name: /^Rate/ })).not.toBeInTheDocument();
  });

  it('advanced mode: stars on each album row, and the menu’s Rate opens them in a dialog', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    const { calls } = signInFake();
    rate({ t1: 4 });
    renderApp('/album/al1');
    const user = userEvent.setup();
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    const row = within(screen.getByRole('radiogroup', { name: 'Rating for Sneaky Snitch' }));
    expect(row.getByRole('radio', { name: '4 stars' })).toBeChecked();
    expect(screen.getByRole('radiogroup', { name: 'Rating for Carefree' })).toBeInTheDocument();
    const rows = screen.getAllByRole('listitem');
    await user.click(within(rows[0]!).getByRole('button', { name: /^More options for Sneaky/ }));
    await user.click(screen.getByRole('menuitem', { name: /^Rate.*4 stars/ }));
    // The dialog opens on the song's own rating, not on half a star.
    const first = within(await screen.findByRole('dialog', { name: 'Rate Sneaky Snitch' }));
    expect(first.getByRole('radio', { name: '4 stars' })).toHaveFocus();
    await user.click(first.getByRole('button', { name: 'Done' }));
    await user.click(within(rows[1]!).getByRole('button', { name: 'More options for Carefree' }));
    await user.click(screen.getByRole('menuitem', { name: /^Rate.*Not rated/ }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Rate Carefree' }));
    await user.click(dialog.getByRole('radio', { name: '2.5 stars' }));
    await user.click(dialog.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await screen.findByText('Rated Carefree 2.5 stars');
    expect(calls.ratings).toEqual([{ id: 't2', stars: 2.5 }]);
    expect(libraryStore.get().snapshot.tracks.find((x) => x.id === 't2')?.rating).toBe(2.5);
  });

  it('no stars, Rate or Rating sort until the cache has read the ratings', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    libraryStore.set((s) => ({ ...s, snapshot: { ...s.snapshot, ratingsSynced: false } }));
    renderApp('/library?section=tracks&sort=rating');
    const user = userEvent.setup();
    await screen.findByRole('radiogroup', { name: 'Library section' });
    await user.click(screen.getByRole('button', { name: 'Sort by' }));
    expect(screen.queryByRole('menuitem', { name: 'Rating' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    const rows = within(screen.getByRole('list')).getAllByRole('listitem');
    await user.click(within(rows[0]!).getByRole('button', { name: /^More options for/ }));
    expect(screen.queryByRole('menuitem', { name: /^Rate/ })).not.toBeInTheDocument();
  });

  it('advanced mode: Now playing has the star group beside the heart', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    const { player } = signInFake();
    player.playTracks(tracks, 1);
    renderApp('/now-playing');
    const stars = within(await screen.findByTestId('now-playing-rating'));
    expect(stars.getByRole('radiogroup', { name: 'Rating for Carefree' })).toBeInTheDocument();
    await userEvent.setup().click(stars.getByRole('radio', { name: '5 stars' }));
    expect(libraryStore.get().snapshot.tracks.find((x) => x.id === 't2')?.rating).toBe(5);
  });
});
