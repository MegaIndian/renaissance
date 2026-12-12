import { CROSSFADE_MAX_SECONDS } from '@renaissance/core';
import { useTranslation } from 'react-i18next';
import { Pressable, Switch, Text, View } from 'react-native';

import { RenaissanceCrossfade } from '../../modules/renaissance-crossfade';
import { settingsStore, updateSettings } from '@/lib/settings';
import { useTheme } from '@/lib/theme';
import { useStoreValue } from '@/lib/useStore';

/**
 * Settings → Playback → Crossfade (F32): Off or 1 to 12 seconds, and Keep albums gapless once it
 * is on. Where the phone has no second player the help says the songs fade without overlapping.
 */
export function CrossfadeSettings() {
  const { t } = useTranslation();
  const { colors, radius, space, type, scale } = useTheme();
  const settings = useStoreValue(settingsStore);
  const seconds = settings.crossfadeSeconds;
  const caption = { color: colors.mutedForeground, fontSize: type.caption.size * scale };
  const label = {
    color: colors.foreground,
    fontSize: type.label.size * scale,
    fontWeight: '500' as const,
  };
  const valueText = seconds === 0 ? t('crossfade.off') : t('crossfade.seconds', { count: seconds });
  const set = (next: number) =>
    updateSettings({ crossfadeSeconds: Math.min(CROSSFADE_MAX_SECONDS, Math.max(0, next)) });
  const step = (testID: string, glyph: string, name: string, disabled: boolean, next: number) => (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={name}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={() => set(next)}
      hitSlop={space[1]}
      style={{
        width: space[8],
        height: space[8],
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: radius.sm,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: disabled ? colors.muted : colors.secondary,
      }}
    >
      <Text
        style={{
          color: disabled ? colors.mutedForeground : colors.foreground,
          fontSize: type.title.size * scale,
        }}
      >
        {glyph}
      </Text>
    </Pressable>
  );
  return (
    <>
      <Text style={label}>{t('crossfade.title')}</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
        {step('crossfade-down', '−', t('crossfade.shorter'), seconds <= 0, seconds - 1)}
        <Text
          testID="crossfade-value"
          accessibilityRole="adjustable"
          accessibilityLabel={t('crossfade.title')}
          accessibilityValue={{ text: valueText }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          onAccessibilityAction={(e) =>
            set(e.nativeEvent.actionName === 'increment' ? seconds + 1 : seconds - 1)
          }
          style={{
            color: colors.foreground,
            fontSize: type.body.size * scale,
            fontVariant: ['tabular-nums'],
            minWidth: space[12] + space[4],
            textAlign: 'center',
          }}
        >
          {valueText}
        </Text>
        {step(
          'crossfade-up',
          '+',
          t('crossfade.longer'),
          seconds >= CROSSFADE_MAX_SECONDS,
          seconds + 1,
        )}
      </View>
      <Text style={caption}>
        {t(RenaissanceCrossfade ? 'crossfade.help' : 'crossfade.helpNoOverlap')}
      </Text>
      {seconds === 0 ? null : (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space[3] }}>
          <View style={{ flex: 1 }}>
            <Text style={label}>{t('crossfade.keepAlbums')}</Text>
            <Text style={caption}>{t('crossfade.keepAlbumsHelp')}</Text>
          </View>
          <Switch
            accessibilityLabel={t('crossfade.keepAlbums')}
            value={settings.crossfadeKeepAlbums}
            onValueChange={(crossfadeKeepAlbums) => updateSettings({ crossfadeKeepAlbums })}
            trackColor={{ true: colors.primary, false: colors.muted }}
          />
        </View>
      )}
    </>
  );
}
