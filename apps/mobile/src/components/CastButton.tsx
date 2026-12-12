import { playbackSettingsFrom } from '@renaissance/core';
import type { TFunction } from 'i18next';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import CastContext from 'react-native-google-cast';

import { castStore, initCast, startCasting, stopCasting } from '@/lib/cast/session';
import type { CastHost, CastState } from '@/lib/cast/session';
import { i18n } from '@/lib/i18n';
import { debug } from '@/lib/log';
import { artworkUrl, getPlayer } from '@/lib/player';
import { settingsStore } from '@/lib/settings';
import { useTheme } from '@/lib/theme';
import { toast } from '@/lib/toast';
import { useStoreValue } from '@/lib/useStore';

import { Icon } from './Icon';
import { RoundButton } from './PlayerControls';

function appHost(): CastHost {
  return {
    player: getPlayer(),
    artworkUrl,
    settings: () => playbackSettingsFrom(settingsStore.get()),
    t: (key, options = {}) => i18n.t(key, options),
    toast,
    debug,
  };
}

/** The Cast SDK is listened to from the first cast button on screen. */
function useCast() {
  useEffect(() => {
    initCast(appHost(), CastContext);
  }, []);
  return useStoreValue(castStore);
}

function labelFor(t: TFunction, state: CastState): string {
  if (state.status === 'on') return t('cast.stop', { device: state.device ?? t('cast.aTv') });
  return state.status === 'connecting' ? t('cast.connecting') : t('cast.start');
}

/** Off: open the picker. On, or still joining a TV: bring the sound back to the phone. */
function toggle(state: CastState): void {
  if (state.status === 'off') void startCasting();
  else stopCasting();
}

/**
 * The cast button (F51) in the mini player: an icon after Next, in the foreground colour while a TV
 * plays. Pressing it opens the device picker, or brings the sound back to the phone.
 */
export function CastBarButton() {
  const { t } = useTranslation();
  const { colors, radius, space } = useTheme();
  const state = useCast();
  const on = state.status === 'on';
  const label = labelFor(t, state);
  return (
    <Pressable
      testID="bar-cast"
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: on }}
      onPress={() => toggle(state)}
      style={[
        styles.icon,
        {
          width: space[8],
          height: space[8],
          borderRadius: radius.pill,
          borderWidth: on ? 1 : 0,
          borderColor: colors.border,
        },
      ]}
    >
      <Icon name="cast" color={on ? colors.foreground : undefined} />
    </Pressable>
  );
}

/**
 * The cast row on Now playing: the button and one line saying where the sound is, that a TV is
 * being joined, or that the search found no Chromecast or Google TV on this Wi-Fi.
 */
export function CastRow() {
  const { t } = useTranslation();
  const { colors, space, type, scale } = useTheme();
  const state = useCast();
  const { status, device, noDevices, searched } = state;
  const on = status === 'on';
  const label = labelFor(t, state);
  const line =
    status === 'on'
      ? t('cast.playingOn', { device: device ?? t('cast.aTv') })
      : status === 'connecting'
        ? t('cast.connecting')
        : searched && noDevices
          ? t('cast.noDevices')
          : null;
  return (
    <View style={[styles.row, { gap: space[2] }]}>
      <RoundButton
        testID="now-playing-cast"
        icon="cast"
        label={label}
        active={on}
        onPress={() => toggle(state)}
      />
      {line ? (
        <Text
          testID="cast-line"
          accessibilityLiveRegion="polite"
          numberOfLines={2}
          style={{
            flexShrink: 1,
            color: on ? colors.foreground : colors.mutedForeground,
            fontSize: type.caption.size * scale,
          }}
        >
          {line}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  icon: { alignItems: 'center', justifyContent: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
});
