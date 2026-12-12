import { fireEvent, screen } from '@testing-library/react-native';

import { CrossfadeSettings } from '@/components/CrossfadeSettings';
import { settingsStore, updateSettings } from '@/lib/settings';
import { renderWithApp } from '@/test/render';

describe('crossfade settings', () => {
  beforeEach(() => updateSettings({ crossfadeSeconds: 0, crossfadeKeepAlbums: true }));

  it('is off by default and steps from Off to 1 to 12 seconds and back', async () => {
    await renderWithApp(<CrossfadeSettings />);
    expect(screen.getByTestId('crossfade-value')).toHaveTextContent('Off');
    expect(screen.queryByLabelText('Keep albums gapless')).toBeNull();
    // Jest has no second player, so the help says the songs fade without overlapping.
    expect(screen.getByText(/On this phone the songs do not overlap/)).toBeTruthy();
    expect(screen.getByLabelText('Shorter crossfade')).toBeDisabled();
    await fireEvent.press(screen.getByLabelText('Longer crossfade'));
    expect(settingsStore.get().crossfadeSeconds).toBe(1);
    expect(screen.getByTestId('crossfade-value')).toHaveTextContent('1 s');
    for (let i = 0; i < 15; i++) await fireEvent.press(screen.getByTestId('crossfade-up'));
    expect(settingsStore.get().crossfadeSeconds).toBe(12);
    expect(screen.getByLabelText('Longer crossfade')).toBeDisabled();
    await fireEvent.press(screen.getByTestId('crossfade-down'));
    expect(settingsStore.get().crossfadeSeconds).toBe(11);
  });

  it('turns Keep albums gapless off once crossfade is on, and answers the screen reader', async () => {
    updateSettings({ crossfadeSeconds: 6 });
    await renderWithApp(<CrossfadeSettings />);
    const keep = screen.getByLabelText('Keep albums gapless');
    expect(keep.props.value).toBe(true);
    await fireEvent(keep, 'valueChange', false);
    expect(settingsStore.get().crossfadeKeepAlbums).toBe(false);
    const value = screen.getByTestId('crossfade-value');
    await fireEvent(value, 'accessibilityAction', { nativeEvent: { actionName: 'increment' } });
    expect(settingsStore.get().crossfadeSeconds).toBe(7);
    await fireEvent(value, 'accessibilityAction', { nativeEvent: { actionName: 'decrement' } });
    expect(settingsStore.get().crossfadeSeconds).toBe(6);
  });
});
