import { LB_ROW_LENGTH, showMixOnHome } from '@renaissance/core/listenbrainz-mix';
import { useTranslation } from 'react-i18next';

import { playNow } from '../lib/actions';
import { useListenBrainzMix, useMixTracks } from '../lib/listenbrainz-mix';
import { useMode } from '../lib/mode';
import { TrackCard } from './Cards';
import { Row, RowItem } from './Row';

/**
 * Home's "From ListenBrainz" row (F49), its own chunk, loaded with the `listenbrainz` strings: the
 * mix's songs that are in the library.
 * Advanced mode shows it whenever one matches; simple mode only once ten or more do, so a thin
 * week never takes one of simple mode's three rows. Nothing shows until the mix is in, and nothing
 * at all without a connected ListenBrainz.
 */
export default function ListenBrainzRow() {
  const { t } = useTranslation();
  const mode = useMode();
  const { data } = useListenBrainzMix();
  const mix = data?.status === 'ready' ? data.mix : undefined;
  const tracks = useMixTracks(mix?.inLibrary);
  // Counted on the songs this browser can play now, not on the hub's matches.
  if (!showMixOnHome(mode, tracks.length)) return null;
  const row = tracks.slice(0, LB_ROW_LENGTH);
  return (
    <Row
      title={t('listenbrainz.title')}
      to="/listenbrainz"
      toLabel={t('listenbrainz.seeAll')}
      empty={t('listenbrainz.nothingMatched')}
      count={row.length}
    >
      {row.map((track, i) => (
        <RowItem key={track.id}>
          {/* The whole mix plays from the card tapped, not only the row's twelve. */}
          <TrackCard track={track} onPlay={() => playNow(tracks, i)} />
        </RowItem>
      ))}
    </Row>
  );
}
