import { act, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { updateSettings } from '../lib/settings';
import { getSleepTimer } from '../lib/sleep';
import { signInFake, tracks } from '../test/fakes';
import { renderApp } from '../test/render';
import { setViewport } from '../test/setup';

/**
 * The timer runs on `setInterval` and `Date`; only those are faked, so React, the toasts and the
 * queries keep their real `setTimeout`. Faked once the screen is up, so `findBy` waits normally.
 */
function fakeClock(): void {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe('SleepTimer', () => {
  afterEach(() => {
    getSleepTimer().cancel();
    vi.useRealTimers();
    updateSettings({ mode: 'simple' });
  });

  it('simple mode: one big button stops in 30 minutes, shows the countdown, fades and pauses', async () => {
    setLanguage('en');
    setViewport(390);
    const { player } = signInFake();
    player.playTracks(tracks, 1);
    renderApp('/now-playing');
    const main = within(await screen.findByRole('main'));
    const big = await main.findByRole('button', { name: 'Stop in 30 minutes' });
    // Simple mode has no panel: no presets, no custom entry.
    expect(main.queryByRole('button', { name: 'Sleep timer' })).not.toBeInTheDocument();

    fakeClock();
    fireEvent.click(big);
    expect(main.getByRole('timer')).toHaveTextContent('Stops in 30:00');
    expect(screen.getByText('Stops in 30:00', { selector: ':not([role=timer])' })).toBeVisible();

    advance(10 * 60_000);
    expect(main.getByRole('timer')).toHaveTextContent('Stops in 20:00');
    expect(player.snapshot.status).toBe('playing');

    advance(20 * 60_000 - 2500);
    expect(main.getByRole('timer')).toHaveTextContent('Stops in 0:03');
    expect(player.snapshot.status).toBe('playing');

    advance(2500);
    // Paused, not stopped: the same song, the same place in the queue.
    expect(player.snapshot.status).toBe('paused');
    expect(player.snapshot.queue.index).toBe(1);
    expect(player.snapshot.volume).toBe(1);
    expect(screen.getByText('Paused by the sleep timer')).toBeInTheDocument();
    expect(main.queryByRole('timer')).not.toBeInTheDocument();
    expect(main.getByRole('button', { name: 'Stop in 30 minutes' })).toBeInTheDocument();
  });

  it('simple mode: cancel stops the countdown and can be undone', async () => {
    setLanguage('en');
    setViewport(390);
    const { player } = signInFake();
    player.playTracks(tracks, 0);
    renderApp('/now-playing');
    const main = within(await screen.findByRole('main'));
    fakeClock();
    fireEvent.click(await main.findByRole('button', { name: 'Stop in 30 minutes' }));
    advance(60_000);
    fireEvent.click(main.getByRole('button', { name: 'Cancel timer' }));
    expect(main.queryByRole('timer')).not.toBeInTheDocument();
    expect(screen.getByText('Sleep timer off')).toBeInTheDocument();
    advance(60 * 60_000);
    expect(player.snapshot.status).toBe('playing');

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(main.getByRole('timer')).toHaveTextContent('Stops in 29:00');
  });

  it('advanced mode: the panel sets a preset, the action shows the countdown, cancel turns it off', async () => {
    setLanguage('en');
    setViewport(390);
    updateSettings({ mode: 'advanced' });
    const { player } = signInFake();
    player.playTracks(tracks, 0);
    renderApp('/now-playing');
    const user = userEvent.setup();
    const actions = within(await screen.findByTestId('now-playing-actions'));
    await user.click(actions.getByRole('button', { name: 'Sleep timer' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Sleep timer' }));
    for (const name of ['15 min', '30 min', '45 min', '60 min', 'End of this song'])
      expect(dialog.getByRole('button', { name })).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: '45 min' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const action = actions.getByRole('button', { name: 'Sleep timer: Stops in 45:00' });
    expect(action).toHaveTextContent('45:00');

    await user.click(action);
    const again = within(await screen.findByRole('dialog', { name: 'Sleep timer' }));
    expect(again.getByRole('timer')).toHaveTextContent('Stops in 45:00');
    await user.click(again.getByRole('button', { name: 'Cancel timer' }));
    expect(again.queryByRole('timer')).not.toBeInTheDocument();
    expect(getSleepTimer().state.mode).toBeNull();
  });

  it('advanced mode: a custom number of minutes, whole minutes from 1 to 720 only', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    const { player } = signInFake();
    player.playTracks(tracks, 0);
    renderApp('/now-playing');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Sleep timer' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Sleep timer' }));
    const input = dialog.getByRole('textbox', { name: 'Minutes' });
    const start = dialog.getByRole('button', { name: 'Start' });
    expect(start).toBeDisabled();
    await user.type(input, '0');
    expect(start).toBeDisabled();
    await user.clear(input);
    await user.type(input, '721');
    expect(start).toBeDisabled();
    await user.clear(input);
    await user.type(input, '20{Enter}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(getSleepTimer().state).toMatchObject({
      mode: { kind: 'minutes', minutes: 20 },
      remainingMs: 20 * 60_000,
    });
  });

  it('end of this song: counts down the song and pauses as the next one starts', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    const { player, audio } = signInFake();
    player.playTracks(tracks, 0);
    renderApp('/now-playing');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Sleep timer' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Sleep timer' }));
    act(() => audio.emit({ type: 'time', position: 100, duration: 120 }));
    await user.click(dialog.getByRole('button', { name: 'End of this song' }));
    expect(screen.getByRole('button', { name: 'Sleep timer: Stops in 0:20' })).toBeInTheDocument();
    act(() => audio.emit({ type: 'ended' }));
    expect(player.snapshot.status).toBe('paused');
    expect(player.snapshot.queue.index).toBe(1);
    expect(getSleepTimer().state.mode).toBeNull();
  });

  it('the queue screen offers it too, only while something is queued', async () => {
    setLanguage('en');
    const { player } = signInFake();
    renderApp('/queue');
    await screen.findByRole('heading', { level: 1, name: 'Queue' });
    expect(screen.queryByRole('button', { name: 'Stop in 30 minutes' })).not.toBeInTheDocument();
    act(() => player.playTracks(tracks, 0));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Stop in 30 minutes' }));
    expect(screen.getByRole('timer')).toHaveTextContent('Stops in 30:00');
    updateSettings({ mode: 'advanced' });
    expect(await screen.findByRole('button', { name: /Stops in 30:00/ })).toBeInTheDocument();
  });
});
