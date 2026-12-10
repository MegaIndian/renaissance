import { plusAction } from '@renaissance/core';
import { useTranslation } from 'react-i18next';

import { addToMine } from '../lib/collection-actions';
import { collectionStore } from '../lib/hub';
import { useStoreSlice } from '../lib/useStore';
import { Button } from './Button';
import { Icon } from './Icon';
import { focusRing } from './focus';

/**
 * The row's "+ Add to my collection" (F86): only on a library item this profile does not hold yet
 * (itself, or through `through`: a song's album and artists, an album's artists). Nothing shows
 * while the collection is unknown or once the item is the profile's. One tap files it at once.
 */
export function AddToMine({
  id,
  title,
  through = [],
  label = false,
}: {
  /** The Jellyfin item id. */
  id: string;
  title: string;
  through?: readonly (string | undefined)[];
  /** Show the words beside the "+" (an album page's header); a row shows the glyph alone. */
  label?: boolean;
}) {
  const { t } = useTranslation();
  const index = useStoreSlice(collectionStore, (s) => s.index);
  if (plusAction(id, index, through) !== 'add') return null;
  const add = (event: React.MouseEvent): void => {
    event.stopPropagation();
    void addToMine(id, title, t);
  };
  const aria = t('collection.addLabel', { title });
  if (label) {
    return (
      <Button tone="secondary" aria-label={aria} onClick={add}>
        <Icon name="plus" className="size-4" />
        {t('collection.add')}
      </Button>
    );
  }
  return (
    <button
      type="button"
      aria-label={aria}
      onClick={add}
      className={`grid size-8 min-h-6 min-w-6 shrink-0 place-items-center rounded-pill text-muted-foreground hover:text-foreground ${focusRing}`}
    >
      <Icon name="plus" className="size-4" />
    </button>
  );
}
