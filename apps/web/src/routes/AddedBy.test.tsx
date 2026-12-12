/**
 * F87: "added by <name>" on albums and songs someone else in the house brought onto the server,
 * in advanced mode only; simple mode never asks the hub, and nothing is shown for "you" (the hub
 * leaves those out).
 */
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { resetAddedByForTests } from '../lib/added-by';
import { setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { updateSettings } from '../lib/settings';
import { signInFake } from '../test/fakes';
import { fakeHub } from '../test/hub';
import { renderApp } from '../test/render';

afterEach(() => {
  updateSettings({ mode: 'simple' });
  setHubForTests(null);
  resetAddedByForTests();
});

const names = [
  { item: 'al1', name: 'Kevin' },
  { item: 't3', name: 'Mom' },
];

describe('added by (F87)', () => {
  it('names who brought an album and a song in, in the Library, advanced mode', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    const hub = fakeHub({ addedBy: names });
    setHubForTests(hub.client);
    renderApp('/library?section=tracks');
    const user = userEvent.setup();
    await screen.findByRole('radiogroup', { name: 'Library section' });
    const duck = await screen.findByRole('button', { name: 'Play Fluffing a Duck' });
    expect(duck).toHaveTextContent('added by Mom');
    // Songs nobody else brought in carry no name.
    expect(screen.getByRole('button', { name: 'Play Carefree' })).not.toHaveTextContent('added by');
    await user.click(screen.getByRole('radio', { name: 'Albums' }));
    expect(screen.getByRole('link', { name: /Royalty Free/ })).toHaveTextContent(
      'Kevin MacLeod · 2010 · added by Kevin',
    );
    expect(hub.client.addedBy).toHaveBeenCalledTimes(1);
  });

  it('says it on the album page, in Gujarati too', async () => {
    setLanguage('gu');
    updateSettings({ mode: 'advanced' });
    signInFake();
    setHubForTests(fakeHub({ addedBy: names }).client);
    renderApp('/album/al1');
    expect(await screen.findByText(/Kevinએ ઉમેર્યું/)).toBeInTheDocument();
    setLanguage('en');
  });

  it('shows nothing and never asks the hub in simple mode', async () => {
    setLanguage('en');
    signInFake();
    const hub = fakeHub({ addedBy: names });
    setHubForTests(hub.client);
    renderApp('/library?section=tracks');
    await screen.findByRole('radiogroup', { name: 'Library section' });
    expect(within(screen.getByRole('list')).queryByText(/added by/)).toBeNull();
    expect(hub.client.addedBy).not.toHaveBeenCalled();
  });

  it('shows nothing when the hub has no names to give (an older hub)', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    signInFake();
    const hub = fakeHub();
    setHubForTests(hub.client);
    renderApp('/album/al1');
    await screen.findByRole('heading', { level: 1, name: 'Royalty Free' });
    expect(hub.client.addedBy).toHaveBeenCalled();
    expect(screen.queryByText(/added by/)).toBeNull();
  });
});
