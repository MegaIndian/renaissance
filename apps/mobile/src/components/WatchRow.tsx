import { useTranslation } from 'react-i18next';
import { Text, View } from 'react-native';

import { useTheme } from '@/lib/theme';
import { useWatchStatus } from '@/lib/watch';

/**
 * The Apple Watch line in Settings (F54): shown only when a watch is paired with this iPhone, and it
 * says whether the remote is connected, waiting for the watch app to open, or not installed yet.
 */
export function WatchRow() {
  const { t } = useTranslation();
  const { colors, type, scale } = useTheme();
  const status = useWatchStatus();
  if (!status.supported || !status.paired) return null;
  const message = !status.installed
    ? t('watch.notInstalled')
    : status.reachable
      ? t('watch.connected')
      : t('watch.notOpen');
  return (
    <View testID="watch-row" accessible accessibilityLabel={`${t('watch.title')}. ${message}`}>
      <Text
        style={{ color: colors.foreground, fontSize: type.label.size * scale, fontWeight: '500' }}
      >
        {t('watch.title')}
      </Text>
      <Text style={{ color: colors.mutedForeground, fontSize: type.caption.size * scale }}>
        {message}
      </Text>
    </View>
  );
}
