import type { BecauseRow, BecauseSeed } from '@renaissance/core';
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { useBecause } from '../lib/because';
import { useSnapshot } from '../lib/queries';
import { AlbumCard, ArtistCard } from './Cards';
import { EmptyState } from './EmptyState';
import { Row, RowItem } from './Row';

type Snapshot = ReturnType<typeof useSnapshot>;

/** The seed's name as the library has it now, else as the log copied it. */
function seedName(seed: BecauseSeed, snapshot: Snapshot, t: TFunction): string {
  if (seed.kind === 'album') {
    return (
      snapshot.albums.find((a) => a.id === seed.id)?.title || seed.name || t('because.unknown')
    );
  }
  const artist = snapshot.artists.find((a) => a.id === seed.id || a.ids?.includes(seed.id));
  return artist?.name || seed.name || t('because.unknown');
}

function caption(seed: BecauseSeed, t: TFunction): string {
  const plays = t('because.playsInWindow', { count: seed.plays });
  return seed.kind === 'album' && seed.artistName
    ? `${t('because.albumBy', { artist: seed.artistName })} · ${plays}`
    : plays;
}

/**
 * "Because you listened to X" rows (F44). On Home: one row in simple mode, in the place of the
 * "Made for you" row (the `fallback`, shown while there is no row, so simple Home keeps three rows),
 * three in advanced, the first with "See all". On its page: up to eight rows, each saying in advanced mode how many plays seeded
 * it. Its own chunk with the `because` strings; Home's code only names it.
 */
export interface BecauseRowsProps {
  variant: 'home' | 'page';
  /** Passed in rather than read here, so this chunk shares no settings code with the shell's. */
  mode: 'simple' | 'advanced';
  /** The listening log switch (F47). Off, no rows: they would not follow new plays. */
  logging: boolean;
  /** On Home, what shows instead while there is no row (simple mode keeps its third row). */
  fallback?: ReactNode;
}

export function BecauseRows({ variant, mode, logging, fallback = null }: BecauseRowsProps) {
  const { t } = useTranslation();
  const snapshot = useSnapshot();
  const limit = variant === 'page' ? 8 : mode === 'advanced' ? 3 : 1;
  const { status, rows, seeds } = useBecause(limit);
  const advanced = mode === 'advanced';
  const titled = useMemo(
    () =>
      rows.map((row: BecauseRow) => ({
        row,
        title: t('because.row', { name: seedName(row.seed, snapshot, t) }),
      })),
    [rows, snapshot, t],
  );

  if (variant === 'home') {
    if (!logging || !titled.length) {
      if (!advanced || status === 'loading' || !logging) return fallback;
      return (
        <Row
          title={t('because.title')}
          empty={status === 'failed' ? t('because.failed') : t('because.empty')}
          count={0}
        >
          {null}
        </Row>
      );
    }
    return titled.map(({ row, title }, i) => (
      <BecauseRowView
        key={`${row.seed.kind}:${row.seed.id}`}
        row={row}
        title={title}
        caption={advanced ? caption(row.seed, t) : undefined}
        {...(i === 0 ? { to: '/because', toLabel: t('because.seeAll') } : {})}
      />
    ));
  }

  return (
    <>
      {!logging ? (
        <EmptyState quiet title={t('because.off')} />
      ) : status === 'loading' && !titled.length ? null : !titled.length ? (
        status === 'failed' ? (
          <EmptyState title={t('because.failed')} />
        ) : (
          <EmptyState
            title={t('because.empty')}
            {...(seeds.length ? {} : { description: t('because.emptyBody') })}
          />
        )
      ) : (
        titled.map(({ row, title }) => (
          <BecauseRowView
            key={`${row.seed.kind}:${row.seed.id}`}
            row={row}
            title={title}
            caption={advanced ? caption(row.seed, t) : undefined}
          />
        ))
      )}
    </>
  );
}

function BecauseRowView({
  row,
  title,
  caption: line,
  to,
  toLabel,
}: {
  row: BecauseRow;
  title: string;
  caption: string | undefined;
  to?: string;
  toLabel?: string;
}) {
  const { t } = useTranslation();
  return (
    <Row
      title={title}
      caption={line}
      {...(to && toLabel ? { to, toLabel } : {})}
      empty={t('because.empty')}
      count={row.artists.length + row.albums.length}
    >
      {row.artists.map((artist) => (
        <RowItem key={artist.id}>
          <ArtistCard artist={artist} />
        </RowItem>
      ))}
      {row.albums.map((album) => (
        <RowItem key={album.id}>
          <AlbumCard album={album} />
        </RowItem>
      ))}
    </Row>
  );
}
