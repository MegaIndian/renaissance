import type { Track } from '@renaissance/core';
import type { IconName } from '@renaissance/design';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { addToQueue, playNext } from '../lib/actions';
import { bulkExtensions, playSelection, setFavorites } from '../lib/bulk-actions';
import { openDialog } from '../lib/dialogs';
import type { ListSelection } from '../lib/selection';
import { Button } from './Button';
import { Icon } from './Icon';

/** A context action beside the built-in ones: Remove from playlist, Remove from queue. */
export interface BulkRemove {
  label: string;
  run: () => void;
}

/**
 * The bar a list shows while songs are picked (F16): how many, Select all, Clear, Done, and the bulk
 * actions, each ending the selection and toasting one Undo. Its own chunk, loaded on the first
 * Select; its strings are the `tracks` namespace every song list loads.
 */
export function SelectionBar({
  selection,
  tracks,
  remove,
}: {
  selection: ListSelection;
  /** The picked songs in list order. */
  tracks: Track[];
  remove?: BulkRemove | undefined;
}) {
  const { t } = useTranslation();
  const bar = useRef<HTMLDivElement>(null);
  // Opened from the Select button, which this bar replaced, focus was dropped: it goes to the
  // bar's first control. Opened from a row (Shift+arrow, Ctrl-click), focus stays with the rows.
  useEffect(() => {
    const lost = !document.activeElement || document.activeElement === document.body;
    if (lost) bar.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus();
  }, []);
  const none = tracks.length === 0;
  const anyFavourite = tracks.some((x) => x.isFavorite);
  const anyNot = tracks.some((x) => !x.isFavorite);
  const act = (run: () => void) => () => {
    run();
    selection.exit();
  };
  const actions: { key: string; label: string; icon: IconName; run: () => void; show: boolean }[] =
    [
      {
        key: 'play',
        label: t('album.play'),
        icon: 'play',
        run: () => playSelection(tracks, t),
        show: true,
      },
      {
        key: 'next',
        label: t('queue.playNext'),
        icon: 'next',
        run: () => playNext(tracks, t),
        show: true,
      },
      {
        key: 'queue',
        label: t('queue.addToQueue'),
        icon: 'queue',
        run: () => addToQueue(tracks, t),
        show: true,
      },
      {
        key: 'playlist',
        label: t('playlist.addTo'),
        icon: 'playlist',
        run: () => openDialog({ kind: 'addToPlaylist', tracks }),
        show: true,
      },
      {
        key: 'favourite',
        label: t('selection.favourite'),
        icon: 'heartFilled',
        run: () => void setFavorites(tracks, true, t),
        show: anyNot || none,
      },
      {
        key: 'unfavourite',
        label: t('selection.unfavourite'),
        icon: 'heart',
        run: () => void setFavorites(tracks, false, t),
        show: anyFavourite,
      },
      // Download and other add-ons (see `bulkExtensions` in lib/bulk-actions.ts).
      ...bulkExtensions.map((x) => ({
        key: x.key,
        label: x.label(t),
        icon: x.icon,
        run: () => x.run(tracks, t),
        show: true,
      })),
      ...(remove
        ? [
            {
              key: 'remove',
              label: remove.label,
              icon: 'close' as const,
              run: remove.run,
              show: true,
            },
          ]
        : []),
    ];

  return (
    <div
      ref={bar}
      role="toolbar"
      aria-label={t('selection.bar')}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        selection.exit();
      }}
      className="sticky top-0 z-10 flex flex-col gap-2 border-b border-border bg-background py-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span role="status" aria-live="polite" className="text-body font-medium text-foreground">
          {t('selection.count', { count: selection.count })}
        </span>
        <span className="flex-1" />
        <Button
          tone="ghost"
          disabled={selection.count === selection.total}
          onClick={selection.selectAll}
        >
          {t('selection.selectAll')}
        </Button>
        <Button tone="ghost" disabled={none} onClick={selection.clear}>
          {t('selection.clear')}
        </Button>
        <Button tone="secondary" onClick={selection.exit}>
          <Icon name="check" className="size-4" />
          {t('actions.done')}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {actions
          .filter((a) => a.show)
          .map((a) => (
            <Button
              key={a.key}
              tone="secondary"
              disabled={none}
              onClick={act(a.run)}
              data-bulk={a.key}
            >
              <Icon name={a.icon} className="size-4" />
              {a.label}
            </Button>
          ))}
      </div>
    </div>
  );
}
