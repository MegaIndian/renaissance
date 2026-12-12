import { useTranslation } from 'react-i18next';
import { Text, View } from 'react-native';

import { useTheme } from '@/lib/theme';
import { i18n } from '@/lib/i18n';
import { useWatchStatus } from '@/lib/watch';
import { formatBytes, useWatchSend } from '@/lib/watch-send';

/**
 * The Apple Watch line in Settings (F54): shown only when a watch is paired with this iPhone, and it
 * says whether the remote is connected, waiting for the watch app to open, or not installed yet.
 * With songs on the watch (F55) it also says how much room they take and how sending is going.
 */
export function WatchRow() {
  const { t } = useTranslation();
  const { colors, type, scale } = useTheme();
  const status = useWatchStatus();
  const { library, progress } = useWatchSend();
  if (!status.supported || !status.paired) return null;
  const details = [
    library && library.used > 0
      ? t('settings.watchStorage', {
          used: formatBytes(library.used, i18n.language),
          cap: formatBytes(library.cap, i18n.language),
        })
      : null,
    library?.fullAt ? t('settings.watchFull') : null,
    progress.sent + progress.failed < progress.total
      ? t('settings.watchSending', { sent: progress.sent, total: progress.total })
      : null,
    progress.failed ? t('settings.watchSendFailed', { count: progress.failed }) : null,
  ].filter((line): line is string => !!line);
  const message = !status.installed
    ? t('settings.watchNotInstalled')
    : status.reachable
      ? t('settings.watchConnected')
      : t('settings.watchNotOpen');
  return (
    <View
      testID="watch-row"
      accessible
      accessibilityLabel={[`${t('settings.watchTitle')}.`, message, ...details].join(' ')}
    >
      <Text
        style={{ color: colors.foreground, fontSize: type.label.size * scale, fontWeight: '500' }}
      >
        {t('settings.watchTitle')}
      </Text>
      <Text style={{ color: colors.mutedForeground, fontSize: type.caption.size * scale }}>
        {message}
      </Text>
      {details.map((line) => (
        <Text
          key={line}
          style={{ color: colors.mutedForeground, fontSize: type.caption.size * scale }}
        >
          {line}
        </Text>
      ))}
    </View>
  );
}
