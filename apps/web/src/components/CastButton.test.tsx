import { act, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { castStore } from '../lib/cast/state';
import { catalogSource, i18n } from '../lib/i18n';
import { getPlayer } from '../lib/player';
import { sessionStore } from '../lib/session';
import { renderWithI18n } from '../test/render';
import { CastButton, resetCastRejoinForTests, useCastRejoin } from './CastButton';

const session = vi.hoisted(() => ({
  startCasting: vi.fn(),
  stopCasting: vi.fn(),
  rejoinCasting: vi.fn(),
  endCasting: vi.fn(),
}));
vi.mock('../lib/cast/session', () => session);

const support = vi.hoisted(() => ({ supported: true, wasOn: false, remembered: [] as boolean[] }));
vi.mock('../lib/cast/support', () => ({
  castSupported: () => support.supported,
  castWasOn: () => support.wasOn,
  rememberCasting: (on: boolean) => support.remembered.push(on),
}));

beforeEach(() => {
  support.supported = true;
  support.wasOn = false;
  support.remembered = [];
  resetCastRejoinForTests();
  session.rejoinCasting.mockClear();
  castStore.set({ status: 'off', device: null });
  session.startCasting.mockClear();
  session.stopCasting.mockClear();
});

describe('CastButton', () => {
  it('shows nothing where casting does not work', () => {
    support.supported = false;
    renderWithI18n(<CastButton variant="icon" />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('starts casting with the page’s player on a press, and stops on the next once a TV plays', async () => {
    const user = userEvent.setup();
    renderWithI18n(<CastButton variant="icon" />);
    await user.click(await screen.findByRole('button', { name: 'Cast to a TV' }));
    await vi.waitFor(() => expect(session.startCasting).toHaveBeenCalledOnce());
    const host = session.startCasting.mock.calls[0]?.[0];
    expect(host.player).toBe(getPlayer());
    expect(host.state).toBe(castStore);
    expect(host.t('cast.aTv')).toBe('the TV');
    expect(host.settings().directPlayCodecs.length).toBeGreaterThan(0);
    host.remember(true);
    expect(support.remembered).toEqual([true]);
    act(() => castStore.set({ status: 'connecting', device: null }));
    expect(screen.getByRole('button', { name: 'Connecting to a TV…' })).toBeDisabled();
    act(() => castStore.set({ status: 'on', device: 'Den' }));
    const stop = screen.getByRole('button', { name: 'Stop casting to Den' });
    expect(stop).toHaveAttribute('aria-pressed', 'true');
    await user.click(stop);
    await vi.waitFor(() => expect(session.stopCasting).toHaveBeenCalledOnce());
  });

  it('a cast catalog that will not load hides the button and nothing else', async () => {
    const load = catalogSource.load;
    const bundle = i18n.getResourceBundle('en', 'cast') as Record<string, unknown>;
    i18n.removeResourceBundle('en', 'cast');
    catalogSource.load = () => Promise.reject(new Error('offline'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      renderWithI18n(
        <div>
          <p>Frame</p>
          <CastButton variant="icon" />
        </div>,
      );
      await vi.waitFor(() => expect(quiet).toHaveBeenCalled());
      expect(screen.getByText('Frame')).toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    } finally {
      quiet.mockRestore();
      catalogSource.load = load;
      i18n.addResourceBundle('en', 'cast', bundle);
    }
  });

  it('the action form shows a label, then the TV’s name', async () => {
    renderWithI18n(<CastButton variant="action" />);
    expect(await screen.findByText('Cast')).toBeInTheDocument();
    act(() => castStore.set({ status: 'on', device: 'Den' }));
    expect(screen.getByText('Den')).toBeInTheDocument();
    act(() => castStore.set({ status: 'on', device: null }));
    expect(screen.getByRole('button', { name: 'Stop casting to the TV' })).toBeInTheDocument();
  });

  it('a page reloaded while casting rejoins the TV once its queue is back, and only once', async () => {
    support.wasOn = true;
    const { rerender } = renderHook(({ ready }) => useCastRejoin(ready), {
      initialProps: { ready: false },
    });
    expect(session.rejoinCasting).not.toHaveBeenCalled();
    rerender({ ready: true });
    await vi.waitFor(() => expect(session.rejoinCasting).toHaveBeenCalledOnce());
    expect(session.rejoinCasting.mock.calls[0]?.[0].player).toBe(getPlayer());
    renderHook(() => useCastRejoin(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.rejoinCasting).toHaveBeenCalledOnce();
  });

  it('a page that was not casting, or a browser that cannot, loads nothing', async () => {
    renderHook(() => useCastRejoin(true));
    support.wasOn = true;
    support.supported = false;
    resetCastRejoinForTests();
    renderHook(() => useCastRejoin(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(session.rejoinCasting).not.toHaveBeenCalled();
  });

  it('signing out forgets casting, and ends it when a TV plays', async () => {
    renderHook(() => useCastRejoin(false));
    const before = sessionStore.get();
    try {
      act(() => sessionStore.set({ ...before, status: 'signedOut' }));
      expect(support.remembered).toEqual([false]);
      expect(session.endCasting).not.toHaveBeenCalled();
      castStore.set({ status: 'on', device: 'Den' });
      act(() => sessionStore.set({ ...before, status: 'signedOut' }));
      await vi.waitFor(() => expect(session.endCasting).toHaveBeenCalledOnce());
    } finally {
      sessionStore.set(before);
    }
  });
});
