import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { Button, LinkButton } from './Button';
import { Icon } from './Icon';

/**
 * The line under the top bar while offline (Q19, F36): why (offline mode is on, or the server does
 * not answer), that only downloads play, and the way back: Go online, or Try again. Its own chunk,
 * with the `downloads` strings; the shell renders it only while offline and hands it the state, so
 * the chunk reaches nothing the shell's own chunks do not.
 */
export function OfflineBanner({
  manual,
  onOnline,
  onRetry,
  onHint,
}: {
  /** Offline mode is on (otherwise the server does not answer). */
  manual: boolean;
  onOnline: () => void;
  onRetry: () => void;
  /** Takes the tooltip of the controls that need the server (the heart, Download), in this language. */
  onHint: (hint: string) => void;
}) {
  const { t } = useTranslation();
  useEffect(() => onHint(t('downloads.needsServer')), [t, onHint]);
  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-card px-4 py-2 md:px-6"
    >
      <Icon name="wifi" className="size-4 shrink-0 text-muted-foreground" />
      <p className="min-w-0 flex-1 text-caption text-muted-foreground">
        {manual ? t('downloads.offlineOn') : t('downloads.offlineUnreachable')}
      </p>
      <div className="flex gap-2">
        <LinkButton tone="ghost" to="/downloads">
          {t('downloads.title')}
        </LinkButton>
        {manual ? (
          <Button tone="secondary" onClick={onOnline}>
            {t('downloads.goOnline')}
          </Button>
        ) : (
          <Button tone="secondary" onClick={onRetry}>
            {t('downloads.tryAgain')}
          </Button>
        )}
      </div>
    </div>
  );
}
