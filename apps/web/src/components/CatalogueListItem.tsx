import type { CatalogueSong } from '@renaissance/core';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { addsStore, requestsStore, rowStatus } from '../lib/hub';
import type { CatalogueRow } from '../lib/hub';
import { useLibrary } from '../lib/queries';
import { useStoreValue } from '../lib/useStore';
import { useCollectionIndex } from '../lib/useCollectionIndex';
import { chooseCatalogue, localFor } from './AskBar';
import { Button } from './Button';
import { PreviewButton, RemoteArt, RowGlyph, rowHeading, rowSubtitle } from './CatalogueRow';

/**
 * One catalogue row in a list (the search page, Discover): art, title, what the row's add did, the
 * 30-second preview, and Add (or Play once it is here). `note` replaces the second line's start
 * ("New single · 28 Nov") while the row has nothing of its own to say.
 */
export function CatalogueListItem({
  row,
  position,
  primary = false,
  note,
  list,
  trailing,
}: {
  row: CatalogueRow;
  /** The songs around this one: the bottom bar's next and previous move through them. */
  list?: readonly CatalogueSong[];
  /** The row's place in its list: picks the placeholder colour behind the art. */
  position: number;
  primary?: boolean;
  note?: string;
  /** One more control at the row's end (Discover's Not for me). */
  trailing?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { index } = useLibrary();
  const adds = useStoreValue(addsStore);
  const requests = useStoreValue(requestsStore);
  const collection = useCollectionIndex();
  const status = rowStatus(row, adds, requests, collection);
  const { title } = rowHeading(row);
  const canAdd = status.kind === 'none' || status.kind === 'failed';
  const canPlay = (status.kind === 'ready' || status.kind === 'already') && !!localFor(row, index);
  const subtitle =
    note && status.kind === 'none'
      ? [note, row.item.artist].join(' · ')
      : rowSubtitle(row, status, t);
  return (
    <li className="flex items-center gap-3 px-3 py-2">
      <RemoteArt src={row.item.art} index={position} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-body font-medium">{title}</span>
        <span className="truncate text-caption text-muted-foreground">{subtitle}</span>
      </span>
      {row.kind === 'song' && row.item.preview ? (
        <PreviewButton song={row.item} {...(list ? { list } : {})} />
      ) : null}
      {canAdd || canPlay ? (
        <Button
          tone={primary ? 'primary' : canPlay ? 'ghost' : 'secondary'}
          className="shrink-0"
          aria-label={
            canAdd
              ? t(row.kind === 'album' ? 'catalogue.addAlbumLabel' : 'catalogue.addLabel', {
                  title: row.item.title,
                  artist: row.item.artist,
                })
              : t('catalogue.playLabel', { title: row.item.title })
          }
          onClick={() => chooseCatalogue(row, status, { index, navigate, t, onPlayed: () => {} })}
        >
          {canAdd
            ? row.kind === 'album'
              ? t('catalogue.addAlbum')
              : t('catalogue.add')
            : t('catalogue.play')}
        </Button>
      ) : (
        <RowGlyph status={status} />
      )}
      {trailing}
    </li>
  );
}
