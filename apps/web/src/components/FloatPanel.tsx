import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { addRow, addsStore, requestsStore, rowStatus, rowStatusText } from '../lib/hub';
import { titleOf } from '../lib/names';
import { getPlayer } from '../lib/player';
import { previousTrack } from '../lib/sample-hold';
import { nextSample, previousSample, sampleStore, toggleSample } from '../lib/preview';
import { useStoreValue } from '../lib/useStore';
import { useCurrentTrack, usePlayer } from '../lib/usePlayer';
import { Artwork, colorIndex } from './Artwork';
import { Button } from './Button';
import { RemoteArt } from './CatalogueRow';
import { FavoriteButton } from './FavoriteButton';
import { Icon } from './Icon';
import { focusRing } from './focus';

const control = `grid size-9 place-items-center rounded-pill text-foreground disabled:text-muted-foreground ${focusRing}`;
const playButton = `grid size-10 place-items-center rounded-pill bg-primary text-primary-foreground ${focusRing}`;

/**
 * What the floating window shows (lib/float.ts): the sample with previous, play, next and a large
 * Add, so a song is kept from any app; between samples, the song playing with its heart. Space
 * plays or pauses, A adds the sample, while the window has focus.
 */
export function FloatPanel({ win }: { win: Window }) {
  return createPortal(<FloatContent win={win} />, win.document.body);
}

function FloatContent({ win }: { win: Window }) {
  const { t } = useTranslation();
  const sample = useStoreValue(sampleStore);
  const adds = useStoreValue(addsStore);
  const requests = useStoreValue(requestsStore);
  const track = useCurrentTrack();
  const { status } = usePlayer();
  const song = sample.song;
  const row = song ? ({ kind: 'song', item: song } as const) : null;
  const rowState = row ? rowStatus(row, adds, requests) : null;
  const canAdd = !!rowState && (rowState.kind === 'none' || rowState.kind === 'failed');
  const said = rowState ? rowStatusText(rowState, t) : null;

  // The keys read the latest sample through a ref, so the listener is added once per window.
  const latest = useRef({ song, canAdd, t });
  useEffect(() => {
    latest.current = { song, canAdd, t };
  });
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const { song: now, canAdd: addable, t: tr } = latest.current;
      if (event.key === ' ') {
        // A focused button answers Space itself.
        if ((event.target as Element | null)?.tagName === 'BUTTON') return;
        event.preventDefault();
        if (now) toggleSample();
        else getPlayer().toggle();
      } else if ((event.key === 'a' || event.key === 'A' || event.key === '+') && now && addable) {
        void addRow({ kind: 'song', item: now }, tr);
      }
    };
    win.addEventListener('keydown', onKey);
    return () => win.removeEventListener('keydown', onKey);
  }, [win]);

  if (song && row) {
    const at = sample.list.findIndex((s) => s.id === song.id);
    const hasNext = at !== -1 && at < sample.list.length - 1;
    const pct = sample.duration > 0 ? Math.min(100, (sample.position / sample.duration) * 100) : 0;
    return (
      <div className="flex h-full flex-col justify-between">
        <div className="flex items-center gap-3 px-3 pt-3">
          <RemoteArt src={song.art} index={colorIndex(song.id)} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-medium">{song.title}</span>
            <span className="truncate text-caption text-muted-foreground">
              {[t('sample.label'), song.artist, said].filter(Boolean).join(' · ')}
            </span>
          </span>
        </div>
        <div className="flex items-center gap-1 px-3 pb-2">
          <button
            type="button"
            aria-label={t('player.previous')}
            onClick={() => previousSample()}
            className={control}
          >
            <Icon name="previous" className="size-4" />
          </button>
          <button
            type="button"
            aria-label={sample.playing ? t('player.pause') : t('player.play')}
            onClick={() => toggleSample()}
            className={playButton}
          >
            <Icon name={sample.playing ? 'pause' : 'play'} className="size-4" />
          </button>
          <button
            type="button"
            aria-label={t('player.next')}
            disabled={!hasNext}
            onClick={() => nextSample()}
            className={control}
          >
            <Icon name="next" className="size-4" />
          </button>
          {canAdd ? (
            <Button
              tone="primary"
              className="ml-auto"
              aria-label={t('catalogue.addLabel', { title: song.title, artist: song.artist })}
              onClick={() => void addRow(row, t)}
            >
              <Icon name="plus" className="size-4" />
              {t('catalogue.add')}
            </Button>
          ) : (
            <span className="ml-auto inline-flex items-center gap-1 text-caption text-muted-foreground">
              <Icon name="check" className="size-4" />
              {said}
            </span>
          )}
        </div>
        <div aria-hidden className="h-0.5 w-full bg-muted">
          <div className="h-full bg-info" style={{ width: `${pct}%` }} />
        </div>
      </div>
    );
  }

  if (!track) {
    return (
      <div className="grid h-full place-items-center px-4 text-center text-muted-foreground">
        {t('float.idle')}
      </div>
    );
  }

  const player = getPlayer();
  const playing = status === 'playing' || status === 'loading';
  return (
    <div className="flex h-full flex-col justify-between">
      <div className="flex items-center gap-3 px-3 pt-3">
        <Artwork
          imageId={track.imageId}
          label={titleOf(track, t)}
          index={colorIndex(track.id)}
          size="xs"
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium">{titleOf(track, t)}</span>
          <span className="truncate text-caption text-muted-foreground">{track.artistName}</span>
        </span>
      </div>
      <div className="flex items-center gap-1 px-3 pb-3">
        <button
          type="button"
          aria-label={t('player.previous')}
          onClick={() => previousTrack(player)}
          className={control}
        >
          <Icon name="previous" className="size-4" />
        </button>
        <button
          type="button"
          aria-label={playing ? t('player.pause') : t('player.play')}
          onClick={() => player.toggle()}
          className={playButton}
        >
          <Icon name={playing ? 'pause' : 'play'} className="size-4" />
        </button>
        <button
          type="button"
          aria-label={t('player.next')}
          onClick={() => player.next()}
          className={control}
        >
          <Icon name="next" className="size-4" />
        </button>
        <span className="ml-auto">
          <FavoriteButton kind="track" item={track} />
        </span>
      </div>
    </div>
  );
}
