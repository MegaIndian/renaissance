import { describe, expect, it } from 'vitest';

import {
  WEB_AIRPLAY_HIDDEN,
  isAirPlayRoute,
  isAwayRoute,
  onTargetAvailability,
  onWirelessChange,
  routeName,
  showRoutePicker,
  showWebAirPlay,
} from '../src/airplay';

describe('routeName', () => {
  it('names the device for its own speaker', () => {
    expect(routeName({ portType: 'Speaker', portName: 'Speaker' }, 'iPhone')).toBe('iPhone');
    expect(routeName({ portType: 'Receiver', portName: 'Receiver' }, 'iPhone')).toBe('iPhone');
  });

  it('names the device when there is no route', () => {
    expect(routeName(null, 'iPad')).toBe('iPad');
    expect(routeName(undefined, 'Mac')).toBe('Mac');
  });

  it('names an AirPlay target by its own name', () => {
    expect(routeName({ portType: 'AirPlay', portName: 'Living Room TV' }, 'iPhone')).toBe(
      'Living Room TV',
    );
  });

  it('names headphones by their name and falls back to the device for a blank one', () => {
    expect(routeName({ portType: 'BluetoothA2DPOutput', portName: ' AirPods ' }, 'iPhone')).toBe(
      'AirPods',
    );
    expect(routeName({ portType: 'Headphones', portName: '' }, 'iPhone')).toBe('iPhone');
  });
});

describe('isAwayRoute and isAirPlayRoute', () => {
  it('counts AirPlay, Bluetooth and the car as away, the speaker and wired headphones not', () => {
    expect(isAwayRoute({ portType: 'AirPlay', portName: 'TV' })).toBe(true);
    expect(isAwayRoute({ portType: 'BluetoothA2DPOutput', portName: 'AirPods' })).toBe(true);
    expect(isAwayRoute({ portType: 'CarAudio', portName: 'Car' })).toBe(true);
    expect(isAwayRoute({ portType: 'Speaker', portName: 'Speaker' })).toBe(false);
    expect(isAwayRoute({ portType: 'Headphones', portName: 'Headphones' })).toBe(false);
    expect(isAwayRoute(null)).toBe(false);
  });

  it('tells AirPlay apart from Bluetooth', () => {
    expect(isAirPlayRoute({ portType: 'AirPlay', portName: 'TV' })).toBe(true);
    expect(isAirPlayRoute({ portType: 'BluetoothA2DPOutput', portName: 'AirPods' })).toBe(false);
    expect(isAirPlayRoute(undefined)).toBe(false);
  });
});

describe('showRoutePicker', () => {
  it('shows on iOS with the module and nowhere else', () => {
    expect(showRoutePicker('ios', true)).toBe(true);
    expect(showRoutePicker('ios', false)).toBe(false);
    expect(showRoutePicker('android', true)).toBe(false);
    expect(showRoutePicker('web', true)).toBe(false);
  });
});

describe('web AirPlay state', () => {
  const supported = { ...WEB_AIRPLAY_HIDDEN, supported: true };

  it('stays hidden in a browser without the picker, whatever the events say', () => {
    const state = onWirelessChange(onTargetAvailability(WEB_AIRPLAY_HIDDEN, 'available'), true);
    expect(state).toBe(WEB_AIRPLAY_HIDDEN);
    expect(showWebAirPlay(state)).toBe(false);
  });

  it('stays hidden in Safari until a target is reported', () => {
    expect(showWebAirPlay(supported)).toBe(false);
    expect(showWebAirPlay(onTargetAvailability(supported, 'not-available'))).toBe(false);
  });

  it('shows once a target is available and hides when it goes', () => {
    const on = onTargetAvailability(supported, 'available');
    expect(showWebAirPlay(on)).toBe(true);
    expect(showWebAirPlay(onTargetAvailability(on, 'not-available'))).toBe(false);
  });

  it('keeps the button while the song plays on a target, so it can come back', () => {
    const playingAway = onWirelessChange(onTargetAvailability(supported, 'available'), true);
    const gone = onTargetAvailability(playingAway, 'not-available');
    expect(showWebAirPlay(gone)).toBe(true);
    expect(showWebAirPlay(onWirelessChange(gone, false))).toBe(false);
  });
});
