import { useTranslation } from 'react-i18next';

import { QueueList } from '../components/QueueList';
import { SleepTimerControl } from '../components/SleepTimer';
import { useCurrentTrack } from '../lib/usePlayer';

/** The queue screen (F22), with the sleep timer (F28) in its header while something is queued. */
export function Queue() {
  const { t } = useTranslation();
  const track = useCurrentTrack();
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-heading font-semibold">{t('queue.title')}</h1>
        {track ? <SleepTimerControl place="queue" /> : null}
      </div>
      <QueueList />
    </div>
  );
}
