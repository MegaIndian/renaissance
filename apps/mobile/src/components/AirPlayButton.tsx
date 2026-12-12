import { showRoutePicker } from '@renaissance/core/airplay';
import type { ComponentType } from 'react';
import { Platform, StyleSheet, View } from 'react-native';

import { RoutePickerView } from '../../modules/renaissance-airplay';
import type { RoutePickerViewProps } from '../../modules/renaissance-airplay';
import { useAudioRoute } from '@/lib/airplay';
import { useTheme } from '@/lib/theme';

/**
 * The AirPlay button (F50): the system's route picker, so a tap opens the iOS sheet of AirPlay
 * targets, Bluetooth and the phone itself, and VoiceOver reads the system's own "AirPlay" label.
 * Muted like the other round buttons, full ink while the sound plays away from the phone (never a
 * second blue). Renders nothing on Android and the web build.
 */
export function AirPlayButton({
  size = 'md',
  picker = RoutePickerView,
  testID = 'airplay-button',
}: {
  size?: 'sm' | 'md';
  /** The native view; a stand-in in tests. */
  picker?: ComponentType<RoutePickerViewProps> | null;
  testID?: string;
}) {
  const { colors, space } = useTheme();
  const route = useAudioRoute();
  if (!picker || !showRoutePicker(Platform.OS, true)) return null;
  const Picker = picker;
  const box = size === 'sm' ? space[8] : space[8] + space[2];
  return (
    <View testID={testID} style={[styles.box, { width: box, height: box }]}>
      <Picker
        style={StyleSheet.absoluteFill}
        tint={route?.away ? colors.foreground : colors.mutedForeground}
        activeTint={colors.foreground}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  box: { alignItems: 'center', justifyContent: 'center' },
});
