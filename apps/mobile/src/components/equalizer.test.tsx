import { routeSetting } from '@renaissance/core/equalizer';
import { act, fireEvent, screen } from '@testing-library/react-native';

import EqualizerScreen from '@/app/equalizer';
import SettingsScreen from '@/app/settings';
import { equalizerStore, outputStore, resetEqualizerForTests } from '@/lib/equalizer';
import { resetKvForTests } from '@/lib/kv';
import { toastStore } from '@/lib/toast';
import { renderWithApp } from '@/test/render';
import { router } from '@/test/router';

import type { RenaissanceEqModule } from '../../modules/renaissance-eq';

jest.mock('expo-router', () =>
  jest.requireActual<{ expoRouterMock: () => unknown }>('@/test/router').expoRouterMock(),
);

const native = {
  setCurve: jest.fn(),
  currentRoute: jest.fn(() => ({ portType: 'Speaker', portName: 'Speaker', uid: 'spk' })),
  stats: jest.fn(),
  addListener: jest.fn(() => ({ remove: jest.fn() })),
} as unknown as RenaissanceEqModule;

const current = () => routeSetting(equalizerStore.get(), outputStore.get());

beforeEach(() => {
  resetKvForTests();
  resetEqualizerForTests(native);
});

describe('equalizer screen', () => {
  it('settings shows the equalizer row with its state and opens the screen', async () => {
    await renderWithApp(<SettingsScreen />);
    expect(screen.getByText('Off')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('equalizer-row'));
    expect(router.push).toHaveBeenCalledWith('/equalizer');
  });

  it('picks a preset, moves a band, and names the output playing now', async () => {
    await renderWithApp(<EqualizerScreen />);
    expect(screen.getByText('Playing on Phone speaker')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('preset-bassBoost'));
    expect(current()).toMatchObject({ enabled: true, preset: 'bassBoost' });
    expect(screen.getByTestId('equalizer-guard-now')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('band-1000-up'));
    expect(current().gains[5]).toBe(1);
    expect(current().preset).toBeNull();
    expect(screen.getByTestId('band-1000-value').props.children).toBe('+1 dB');
    expect(screen.getByText('Your own')).toBeTruthy();

    await fireEvent(screen.getByTestId('band-31'), 'accessibilityAction', {
      nativeEvent: { actionName: 'decrement' },
    });
    expect(current().gains[0]).toBe(5);

    await fireEvent.press(screen.getByTestId('preamp-down'));
    expect(current().preamp).toBe(-1);

    await fireEvent(screen.getByTestId('equalizer-guard'), 'valueChange', false);
    expect(equalizerStore.get().guard).toBe(false);
    await fireEvent(screen.getByTestId('equalizer-enabled'), 'valueChange', false);
    expect(current().enabled).toBe(false);
  });

  it('choosing a preset says so and can be undone back to the listener’s own curve', async () => {
    await renderWithApp(<EqualizerScreen />);
    await fireEvent.press(screen.getByTestId('band-500-up'));
    await fireEvent.press(screen.getByTestId('preset-rock'));
    expect(toastStore.get()?.message).toBe('Rock on Phone speaker');
    expect(current().preset).toBe('rock');
    await act(async () => toastStore.get()?.undo?.());
    expect(current()).toMatchObject({ preset: null, enabled: true });
    expect(current().gains[4]).toBe(1);
  });

  it('a Bluetooth device shows its own name', async () => {
    outputStore.set({ key: 'bluetooth:aa', kind: 'bluetooth', name: 'Kitchen speaker' });
    await renderWithApp(<EqualizerScreen />);
    expect(screen.getByText('Playing on Kitchen speaker')).toBeTruthy();
  });

  it('saves a custom preset, deletes it, and undoes the delete', async () => {
    await renderWithApp(<EqualizerScreen />);
    await fireEvent.press(screen.getByTestId('preset-vocal'));
    await fireEvent.press(screen.getByTestId('band-16000-up'));
    await fireEvent.press(screen.getByTestId('preset-save'));
    await fireEvent.changeText(screen.getByTestId('preset-name'), 'Late night');
    await fireEvent.press(screen.getByTestId('preset-save-confirm'));
    expect(equalizerStore.get().custom).toHaveLength(1);
    expect(current().preset).toBe('custom:1');
    expect(toastStore.get()?.message).toBe('Saved “Late night”');
    expect(screen.getByTestId('preset-custom:1')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('preset-delete'));
    expect(equalizerStore.get().custom).toEqual([]);
    expect(toastStore.get()?.message).toBe('Deleted “Late night”');
    await act(async () => toastStore.get()?.undo?.());
    expect(equalizerStore.get().custom).toHaveLength(1);
  });

  it('says so when the phone has no equalizer', async () => {
    resetEqualizerForTests(null);
    await renderWithApp(<EqualizerScreen />);
    expect(screen.getByText('The equalizer isn’t available on this device yet.')).toBeTruthy();
  });
});
