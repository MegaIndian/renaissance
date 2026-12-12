import type { Track } from '@renaissance/core';
import { Suspense, lazy } from 'react';
import { useTranslation } from 'react-i18next';

import { withStrings } from '../lib/i18n';
import type { ListSelection } from '../lib/selection';
import { Button } from './Button';
import { Icon } from './Icon';
import type { BulkRemove } from './SelectionBar';

const SelectionBar = lazy(() =>
  withStrings(() => import('./SelectionBar'), ['tracks'])().then((m) => ({
    default: m.SelectionBar,
  })),
);

/**
 * A song list's way into multi-select (F16): the Select button, or, once selecting, the selection
 * bar (its own chunk, loaded on the first Select). The one way in for simple mode; advanced mode
 * also enters by long-press, Shift-click, Ctrl/Cmd-click or Shift+arrow on a row.
 */
export function SelectionControls({
  selection,
  tracks,
  remove,
}: {
  selection: ListSelection;
  /** The picked songs in list order. */
  tracks: Track[];
  remove?: BulkRemove;
}) {
  const { t } = useTranslation();
  if (!selection.total) return null;
  if (!selection.active) {
    return (
      <div className="flex justify-end">
        <Button tone="ghost" onClick={selection.enter} aria-label={t('selection.selectSongs')}>
          <Icon name="check" className="size-4" />
          {t('selection.select')}
        </Button>
      </div>
    );
  }
  return (
    <Suspense fallback={null}>
      <SelectionBar selection={selection} tracks={tracks} remove={remove} />
    </Suspense>
  );
}
