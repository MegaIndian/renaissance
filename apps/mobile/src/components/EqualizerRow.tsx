import { routeSetting } from '@renaissance/core/equalizer';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { Pressable, Text, View } from 'react-native';

import { equalizerStore, outputStore, presetLabel } from '@/lib/equalizer';
import { useTheme } from '@/lib/theme';
import { useStoreValue } from '@/lib/useStore';

import { Icon } from './Icon';

/** Settings → Playback → Equalizer: what the output playing now uses, and the way in. */
export function EqualizerRow() {
  const { t } = useTranslation();
  const router = useRouter();
  const { colors, space, type, scale } = useTheme();
  const state = useStoreValue(equalizerStore);
  const route = useStoreValue(outputStore);
  const setting = routeSetting(state, route);
  const presetName = presetLabel(t, state, setting.preset);
  const status = setting.enabled
    ? t('equalizer.statusOn', { preset: presetName })
    : t('equalizer.statusOff');
  return (
    <Pressable
      testID="equalizer-row"
      accessibilityRole="button"
      accessibilityLabel={`${t('equalizer.title')}, ${status}`}
      onPress={() => router.push('/equalizer')}
      style={{ flexDirection: 'row', alignItems: 'center', gap: space[3], minHeight: space[8] }}
    >
      <View style={{ flex: 1 }}>
        <Text
          style={{
            color: colors.foreground,
            fontSize: type.label.size * scale,
            fontWeight: '500',
          }}
        >
          {t('equalizer.title')}
        </Text>
        <Text style={{ color: colors.mutedForeground, fontSize: type.caption.size * scale }}>
          {status}
        </Text>
      </View>
      <Icon name="chevronRight" color={colors.mutedForeground} />
    </Pressable>
  );
}
