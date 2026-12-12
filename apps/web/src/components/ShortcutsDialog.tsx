import { useTranslation } from 'react-i18next';

import { useStrings } from '../lib/i18n';
import { shortcutKey } from '../lib/platform';
import { shortcutsOpenStore } from '../lib/shortcuts';
import { Dialog } from './Dialog';

const close = (): void => shortcutsOpenStore.set(false);

/**
 * The keyboard shortcuts, listed (F68): opened by `?` anywhere outside a text box, or from
 * Settings. Its strings (`shortcuts`) are fetched when it first opens; the code is small enough to
 * sit in the shell, where a lazy chunk of its own would cost more than it saves.
 */
export function ShortcutsDialog() {
  useStrings(['shortcuts']);
  const { t } = useTranslation();
  const rows: [keys: string[], what: string][] = [
    [[t('shortcuts.keySpace')], t('shortcuts.playPause')],
    [['←', '→'], t('shortcuts.seek')],
    [[`${t('shortcuts.keyShift')} ↑`, `${t('shortcuts.keyShift')} ↓`], t('shortcuts.volume')],
    [['N'], t('shortcuts.next')],
    [['P'], t('shortcuts.previous')],
    [['M'], t('shortcuts.mute')],
    [[shortcutKey() === 'mac' ? t('ask.shortcutMac') : t('ask.shortcut')], t('shortcuts.search')],
    [['↑', '↓', t('shortcuts.keyHome'), t('shortcuts.keyEnd')], t('shortcuts.lists')],
    [['?'], t('shortcuts.help')],
  ];
  return (
    <Dialog title={t('shortcuts.title')} description={t('shortcuts.intro')} onClose={close}>
      <dl className="flex flex-col divide-y divide-border text-body">
        {rows.map(([keys, what]) => (
          <div
            key={what}
            className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2"
          >
            <dt className="flex shrink-0 flex-wrap gap-1">
              {keys.map((key) => (
                <kbd
                  key={key}
                  className="min-w-6 rounded-sm border border-border bg-muted px-1.5 text-center font-mono text-caption text-foreground"
                >
                  {key}
                </kbd>
              ))}
            </dt>
            <dd className="m-0 min-w-0 text-right text-muted-foreground">{what}</dd>
          </div>
        ))}
      </dl>
    </Dialog>
  );
}
