import { act, screen } from '@testing-library/react-native';
import { AccessibilityInfo, Platform } from 'react-native';

import NowPlaying from '@/app/now-playing';
import { AirPlayButton } from '@/components/AirPlayButton';
import { getPlayer, resetPlayerForTests } from '@/lib/player';
import { setLibrary, signIn, track } from '@/test/fixtures';
import { renderWithApp } from '@/test/render';

jest.mock('expo-router', () =>
  jest.requireActual<{ expoRouterMock: () => unknown }>('@/test/router').expoRouterMock(),
);

/** A route-change listener; the `mock` prefix lets the hoisted factory below name it. */
type MockListener = (route: { portType: string; portName: string }) => void;

/** The native module as it is on an iPhone: the speaker, then a TV picked in the route sheet. */
jest.mock('../../modules/renaissance-airplay', () => {
  const rn = jest.requireActual('react-native');
  const react = jest.requireActual('react');
  const listeners = new Set<MockListener>();
  const state = { route: { portType: 'Speaker', portName: 'Speaker' } };
  return {
    __state: state,
    __move: (next: typeof state.route) => {
      state.route = next;
      for (const l of listeners) l(next);
    },
    RenaissanceAirPlay: {
      currentRoute: () => state.route,
      deviceName: () => 'iPhone',
      addListener: (_: string, l: MockListener) => {
        listeners.add(l);
        return { remove: () => listeners.delete(l) };
      },
    },
    RoutePickerView: (props: object) =>
      react.createElement(rn.View, { testID: 'route-picker', ...props }),
  };
});

const native = jest.requireMock('../../modules/renaissance-airplay') as {
  __state: { route: { portType: string; portName: string } };
  __move: (route: { portType: string; portName: string }) => void;
};

const tracks = [track('1', { title: 'Carefree' }), track('2', { title: 'Sneaky Snitch' })];

beforeEach(() => {
  resetPlayerForTests();
  native.__state.route = { portType: 'Speaker', portName: 'Speaker' };
});

describe('AirPlay on iOS', () => {
  it('now playing shows the picker and the route name, and follows a move to a TV', async () => {
    signIn({} as never);
    setLibrary(tracks);
    await act(async () => getPlayer().playTracks(tracks, 0));
    await renderWithApp(<NowPlaying />);
    expect(screen.getByTestId('route-picker')).toBeTruthy();
    expect(screen.getByTestId('audio-route').props.children).toBe('Playing on iPhone');
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    await act(async () => native.__move({ portType: 'AirPlay', portName: 'Living Room TV' }));
    expect(screen.getByTestId('audio-route').props.children).toBe('Playing on Living Room TV');
    expect(announce).toHaveBeenCalledWith('Playing on Living Room TV');
    // The song carries on: the move is the session's, the player's state is untouched.
    expect(getPlayer().snapshot.queue.index).toBe(0);
  });

  it('the button draws in full ink while the sound is away, muted on the phone', async () => {
    await renderWithApp(<AirPlayButton />);
    const muted = screen.getByTestId('route-picker').props.tint;
    await act(async () => native.__move({ portType: 'AirPlay', portName: 'Kitchen' }));
    expect(screen.getByTestId('route-picker').props.tint).not.toBe(muted);
  });
});

describe('AirPlay elsewhere', () => {
  it('shows no button on Android', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'android');
    await renderWithApp(<AirPlayButton />);
    expect(screen.queryByTestId('airplay-button')).toBeNull();
    os.restore();
  });

  it('shows no button without the native view', async () => {
    await renderWithApp(<AirPlayButton picker={null} />);
    expect(screen.queryByTestId('airplay-button')).toBeNull();
  });
});
