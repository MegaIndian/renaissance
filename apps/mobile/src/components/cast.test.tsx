import { act, fireEvent, screen } from '@testing-library/react-native';
import CastContext from 'react-native-google-cast';

import { castStore, resetCastForTests, SEARCH_MS } from '@/lib/cast/session';
import { renderWithApp } from '@/test/render';

import { CastBarButton, CastRow } from './CastButton';

describe('cast button (F51)', () => {
  afterEach(async () => {
    await act(() => resetCastForTests());
  });

  it('Now playing: pressing it searches and opens the picker; no TV on the Wi-Fi is said', async () => {
    await renderWithApp(<CastRow />);
    const button = screen.getByTestId('now-playing-cast');
    expect(button.props.accessibilityLabel).toBe('Cast to a TV');
    // Before a first search, "no devices" is the SDK's starting state and is not shown.
    expect(screen.queryByTestId('cast-line')).toBeNull();
    jest.useFakeTimers();
    await fireEvent.press(button);
    expect(CastContext.discoveryManager.startDiscovery).toHaveBeenCalled();
    expect(CastContext.showCastDialog).toHaveBeenCalled();
    expect(screen.queryByTestId('cast-line')).toBeNull();
    await act(() => jest.advanceTimersByTimeAsync(SEARCH_MS));
    jest.useRealTimers();
    expect(screen.getByTestId('cast-line').props.children).toBe(
      'No Chromecast or Google TV found on this Wi-Fi',
    );
  });

  it('while casting, the bar button is named for the TV and the row says where the song plays', async () => {
    await renderWithApp(
      <>
        <CastBarButton />
        <CastRow />
      </>,
    );
    await act(() => {
      castStore.set({ status: 'on', device: 'Kitchen', noDevices: false, searched: true });
    });
    expect(screen.getByTestId('bar-cast').props.accessibilityLabel).toBe('Stop casting to Kitchen');
    expect(screen.getByTestId('cast-line').props.children).toBe('Playing on Kitchen');
    await act(() => {
      castStore.set({ status: 'connecting', device: null, noDevices: false, searched: true });
    });
    expect(screen.getByTestId('cast-line').props.children).toBe('Connecting to a TV…');
  });
});
