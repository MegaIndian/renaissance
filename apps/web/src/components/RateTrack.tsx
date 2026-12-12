import type { Track } from '@renaissance/core';
import { useTranslation } from 'react-i18next';

import { closeDialog, dialogStore } from '../lib/dialogs';
import { titleOf } from '../lib/names';
import { flushRatings } from '../lib/ratings';
import { useStoreValue } from '../lib/useStore';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { TrackRating } from './StarRating';

/** The open `rate` dialog, if that is the one open; the shell loads this once a menu asks for it. */
export function RateTrackHost() {
  const dialog = useStoreValue(dialogStore);
  return dialog?.kind === 'rate' ? <RateTrack track={dialog.track} /> : null;
}

/** The song menu's Rate (F18): the star group, written when the dialog closes or the stars rest. */
function RateTrack({ track }: { track: Track }) {
  const { t } = useTranslation();
  const close = (): void => {
    closeDialog();
    void flushRatings(t);
  };
  return (
    <Dialog title={t('rating.title', { title: titleOf(track, t) })} onClose={close}>
      <div className="flex flex-col items-start gap-4">
        <TrackRating track={track} size="lg" autoFocus />
        <Button tone="secondary" onClick={close}>
          {t('actions.done')}
        </Button>
      </div>
    </Dialog>
  );
}
