/**
 * Where the song plays (F50): the audio session's current output, named for the screen. The native
 * module is iOS only; elsewhere there is no route and no AirPlay button.
 */
import { isAwayRoute, routeName, showRoutePicker } from '@renaissance/core/airplay';
import type { AudioRoute } from '@renaissance/core/airplay';
import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import type { IOSCategory } from 'react-native-track-player';

import { RenaissanceAirPlay } from '../../modules/renaissance-airplay';
import type { RenaissanceAirPlayModule } from '../../modules/renaissance-airplay';
import { debug } from './log';

/**
 * The audio session react-native-track-player sets on play: music (`playback`) with the long-form
 * audio route sharing policy, so iOS treats it as the one music app on the route and moves it
 * whole to an AirPlay 2 target picked in the route sheet or Control Center. `iosCategoryPolicy`
 * is read by RNTP's native `setupPlayer` though its types do not list it.
 */
export const AIRPLAY_SESSION = {
  iosCategory: 'playback' as IOSCategory,
  iosCategoryPolicy: 'longFormAudio',
};

export interface RouteView {
  /** `iPhone`, `iPad`, `Mac`, or the output's own name (`Living Room TV`). */
  name: string;
  /** True on AirPlay, Bluetooth, a car or other device away from the phone's speaker. */
  away: boolean;
}

/** Whether this build shows the AirPlay button: iOS with the native module in it. */
export function hasRoutePicker(
  os: string = Platform.OS,
  native: RenaissanceAirPlayModule | null = RenaissanceAirPlay,
): boolean {
  return showRoutePicker(os, native !== null);
}

/** The route as the screen shows it; the device's name when the module cannot say. */
export function describeRoute(route: AudioRoute | null, device: string): RouteView {
  return { name: routeName(route, device), away: isAwayRoute(route) };
}

/** The device's name when the module cannot say. */
function fallbackDevice(): string {
  return Platform.OS === 'ios' && Platform.isPad ? 'iPad' : 'iPhone';
}

function read(native: RenaissanceAirPlayModule): RouteView {
  try {
    return describeRoute(native.currentRoute(), native.deviceName());
  } catch (error) {
    debug('audio route read failed', error);
    return describeRoute(null, fallbackDevice());
  }
}

/**
 * The current route, kept up to date by the session's route changes (AirPlay picked or dropped,
 * headphones in or out). Null where there is no route picker.
 */
export function useAudioRoute(
  native: RenaissanceAirPlayModule | null = RenaissanceAirPlay,
): RouteView | null {
  const [route, setRoute] = useState<RouteView | null>(() => (native ? read(native) : null));
  useEffect(() => {
    if (!native) return undefined;
    setRoute(read(native));
    const device = (): string => {
      try {
        return native.deviceName();
      } catch {
        return fallbackDevice();
      }
    };
    const subscription = native.addListener('onRouteChange', (next) => {
      setRoute(describeRoute(next, device()));
    });
    return () => subscription.remove();
  }, [native]);
  return route;
}
