import { act, renderHook } from '@testing-library/react-native';

import type { RenaissanceAirPlayModule } from '../../modules/renaissance-airplay';
import { AIRPLAY_SESSION, describeRoute, hasRoutePicker, useAudioRoute } from './airplay';
import { setupPlayer } from './audio';

type Route = { portType: string; portName: string };

/** The native module in memory: a route that changes when `move` is called. */
function fakeModule(start: Route, device = 'iPhone') {
  let route = start;
  const listeners = new Set<(r: Route) => void>();
  const native: RenaissanceAirPlayModule = {
    currentRoute: () => route,
    deviceName: () => device,
    addListener: (_event, listener) => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
  };
  const move = (next: Route) => {
    route = next;
    for (const l of listeners) l(next);
  };
  return { native, move, listeners };
}

const speaker = { portType: 'Speaker', portName: 'Speaker' };
const tv = { portType: 'AirPlay', portName: 'Living Room TV' };

describe('hasRoutePicker', () => {
  it('is on for iOS with the module, off on Android, the web build, or without the module', () => {
    const { native } = fakeModule(speaker);
    expect(hasRoutePicker('ios', native)).toBe(true);
    expect(hasRoutePicker('android', native)).toBe(false);
    expect(hasRoutePicker('web', native)).toBe(false);
    expect(hasRoutePicker('ios', null)).toBe(false);
  });

  it('is off in Jest, where the native module is missing', () => {
    expect(hasRoutePicker()).toBe(false);
  });
});

describe('describeRoute', () => {
  it('names the phone for its speaker and the target for AirPlay', () => {
    expect(describeRoute(speaker, 'iPhone')).toEqual({ name: 'iPhone', away: false });
    expect(describeRoute(tv, 'iPad')).toEqual({ name: 'Living Room TV', away: true });
    expect(describeRoute(null, 'Mac')).toEqual({ name: 'Mac', away: false });
  });
});

describe('useAudioRoute', () => {
  it('reads the route and follows the session when AirPlay is picked and dropped', async () => {
    const { native, move, listeners } = fakeModule(speaker);
    const { result, unmount } = await renderHook(() => useAudioRoute(native));
    expect(result.current).toEqual({ name: 'iPhone', away: false });
    await act(async () => move(tv));
    expect(result.current).toEqual({ name: 'Living Room TV', away: true });
    await act(async () => move(speaker));
    expect(result.current).toEqual({ name: 'iPhone', away: false });
    await unmount();
    expect(listeners.size).toBe(0);
  });

  it('is null without the module', async () => {
    const { result } = await renderHook(() => useAudioRoute(null));
    expect(result.current).toBeNull();
  });

  it('falls back to the device name when the module cannot read the route', async () => {
    const { native } = fakeModule(speaker);
    native.currentRoute = () => {
      throw new Error('no session');
    };
    const { result } = await renderHook(() => useAudioRoute(native));
    expect(result.current).toEqual({ name: 'iPhone', away: false });
  });
});

describe('the audio session for AirPlay', () => {
  it('asks RNTP for music with the long-form route policy', async () => {
    await setupPlayer();
    const TrackPlayer = jest.requireMock('react-native-track-player').default as {
      setupPlayer: jest.Mock;
    };
    expect(TrackPlayer.setupPlayer).toHaveBeenCalledWith(
      expect.objectContaining({ iosCategory: 'playback', iosCategoryPolicy: 'longFormAudio' }),
    );
    expect(AIRPLAY_SESSION).toEqual({
      iosCategory: 'playback',
      iosCategoryPolicy: 'longFormAudio',
    });
  });
});
