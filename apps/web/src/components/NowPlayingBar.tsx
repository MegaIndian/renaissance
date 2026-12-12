import { Suspense, lazy } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';

import type { CatalogueSong } from '@renaissance/core';

import { withStrings } from '../lib/i18n';
import { addRow, addsStore, requestsStore, rowStatus, rowStatusText } from '../lib/hub';
import { titleOf } from '../lib/names';
import { nextSample, previousSample, sampleStore, stopPreview, toggleSample } from '../lib/preview';
import type { SampleState } from '../lib/preview';
import { useStoreValue } from '../lib/useStore';
import { useIsDesktop } from '../lib/media';
import { useMode } from '../lib/mode';
import { getPlayer } from '../lib/player';
import { remoteModeStore } from '../lib/remote-mode';
import { useCurrentTrack, usePlayer } from '../lib/usePlayer';
import { Artwork, colorIndex } from './Artwork';
import { Button } from './Button';
import { RemoteArt } from './CatalogueRow';
import { FavoriteButton } from './FavoriteButton';
import { Icon } from './Icon';
import { Scrubber, TransportControls, VolumeControl } from './PlayerControls';
import { focusRing } from './focus';

/**
 * Play on another Jellyfin app (F57, ADR 0030): the "Play on…" button and the bar that controls the
 * other app, in their own chunk with the `remote` strings, fetched once the bar holds a song.
 */
const remoteChunk = withStrings(() => import('./remote/PlayOn'), ['remote', 'tracks']);
/** A chunk that will not load (offline, a deploy since) leaves the button out, never the bar. */
const Nothing = (): ReactNode => null;
const PlayOnButton = lazy(() =>
  remoteChunk().then(
    (m) => ({ default: m.PlayOnButton }),
    () => ({ default: Nothing }),
  ),
);
const RemoteBar = lazy(() =>
  remoteChunk().then(
    (m) => ({ default: m.RemoteBar }),
    () => ({ default: Nothing }),
  ),
);

/**
 * Bottom player, on every screen (F24 bar form). Nothing queued: the Play button is muted, never a
 * second blue. From the tablet breakpoint the bar adds the transport and the scrubber; the title
 * block has no fixed basis below `lg`, so an 820 px bar keeps the scrubber visible and the heart and
 * queue on one line. From `lg` the title takes 14 rem, from `xl` 16 rem, so the scrubber keeps at
 * least 160 px beside a 12.5 rem sidebar at every width in both modes. The times and the volume
 * slider show from `lg` in advanced mode and from `xl` in simple mode, where everything is 1.25×
 * and a 1024 to 1279 px bar has no room for them. The phone keeps art, title, play and next, and
 * tapping the title opens the now-playing screen. Hidden on the now-playing route on phones; shown
 * there on wider screens, where it owns the transport.
 */
export function NowPlayingBar() {
  const { t } = useTranslation();
  const desktop = useIsDesktop();
  const mode = useMode();
  const track = useCurrentTrack();
  const { status, error } = usePlayer();
  const location = useLocation();
  const sample = useStoreValue(sampleStore);
  const remote = useStoreValue(remoteModeStore);
  // Another Jellyfin app plays: the bar controls it, on every screen.
  if (remote) {
    return (
      <Suspense fallback={null}>
        <RemoteBar />
      </Suspense>
    );
  }
  if (location.pathname === '/now-playing' && !desktop) return null;
  // A catalogue sample owns the bar while it is loaded: the player is paused meanwhile.
  if (sample.song) return <SampleBar sample={sample} song={sample.song} />;
  const player = getPlayer();
  const playing = status === 'playing' || status === 'loading';
  const wideFrom = mode === 'simple' ? 'xl' : 'lg';
  const statusLine =
    status === 'error'
      ? error === 'signed-out'
        ? t('player.signedOut')
        : t('player.error')
      : status === 'loading'
        ? t('player.loading')
        : null;

  if (!track) {
    return (
      <footer className="flex items-center gap-3 border-t border-border bg-card px-4 py-3 text-body">
        <span aria-hidden className="size-9 shrink-0 rounded-sm bg-muted" />
        <span className="min-w-0 truncate text-muted-foreground">{t('player.nothingPlaying')}</span>
        <button
          type="button"
          aria-label={t('player.play')}
          disabled
          className={`ml-auto grid size-8 shrink-0 place-items-center rounded-pill bg-muted text-muted-foreground disabled:cursor-not-allowed ${focusRing}`}
        >
          <Icon name="play" className="size-4" />
        </button>
      </footer>
    );
  }

  return (
    <footer className="flex flex-col border-t border-border bg-card text-body">
      <div className="flex items-center gap-3 px-3 py-2 md:px-4">
        <Link
          to="/now-playing"
          aria-label={t('player.openNowPlaying')}
          className={`flex min-w-0 flex-1 items-center gap-3 rounded-sm md:w-44 md:flex-none lg:w-56 xl:w-64 ${focusRing}`}
        >
          <Artwork
            imageId={track.imageId}
            label={titleOf(track, t)}
            index={colorIndex(track.id)}
            size="xs"
          />
          <span className="flex min-w-0 flex-col">
            <span className="truncate font-medium text-foreground">{titleOf(track, t)}</span>
            <span className="truncate text-caption text-muted-foreground">
              {statusLine ?? track.artistName}
            </span>
          </span>
        </Link>
        {desktop ? (
          <div className="flex min-w-0 flex-1 flex-col items-center gap-1">
            <TransportControls size="sm" withModes />
            <Scrubber className="max-w-xl" timesFrom={wideFrom} />
          </div>
        ) : null}
        <div className="flex shrink-0 flex-nowrap items-center gap-1">
          {desktop ? <FavoriteButton kind="track" item={track} /> : null}
          {desktop ? <VolumeControl from={wideFrom} /> : null}
          <Suspense fallback={null}>
            <PlayOnButton />
          </Suspense>
          {desktop ? (
            <Link
              to="/queue"
              aria-label={t('player.queue')}
              className={`grid size-8 min-h-6 min-w-6 place-items-center rounded-pill text-muted-foreground hover:text-foreground ${focusRing} ${location.pathname === '/queue' ? 'bg-muted text-foreground' : ''}`}
            >
              <Icon name="queue" className="size-4" />
            </Link>
          ) : (
            <>
              <button
                type="button"
                aria-label={playing ? t('player.pause') : t('player.play')}
                onClick={() => player.toggle()}
                className={`grid size-9 place-items-center rounded-pill bg-primary text-primary-foreground ${focusRing}`}
              >
                <Icon name={playing ? 'pause' : 'play'} className="size-4" />
              </button>
              <button
                type="button"
                aria-label={t('player.next')}
                onClick={() => player.next()}
                className={`grid size-9 place-items-center rounded-pill text-foreground ${focusRing}`}
              >
                <Icon name="next" className="size-4" />
              </button>
            </>
          )}
        </div>
      </div>
      {desktop ? null : <MiniProgress />}
    </footer>
  );
}

/** A 3 px progress hairline under the phone bar (DESIGN.md rule 9). */
function MiniProgress() {
  const { position, duration } = usePlayer();
  const pct = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;
  return (
    <div aria-hidden className="h-0.5 w-full bg-muted">
      <div className="h-full bg-info" style={{ width: `${pct}%` }} />
    </div>
  );
}

/**
 * The bar while a catalogue sample plays (Discover, search): its art and title, "Sample" and what
 * its add did, previous, play or pause, next through the list it came from, the volume slider (wide
 * screens, as in the player's bar; it sets the sample's volume too), Add, and a close that stops it.
 * The hairline is the sample's 30 seconds.
 */
function SampleBar({ sample, song }: { sample: SampleState; song: CatalogueSong }) {
  const { t } = useTranslation();
  const desktop = useIsDesktop();
  const mode = useMode();
  const adds = useStoreValue(addsStore);
  const requests = useStoreValue(requestsStore);
  const row = { kind: 'song', item: song } as const;
  const status = rowStatus(row, adds, requests);
  const canAdd = status.kind === 'none' || status.kind === 'failed';
  const said = rowStatusText(status, t);
  const at = sample.list.findIndex((s) => s.id === song.id);
  const hasNext = at !== -1 && at < sample.list.length - 1;
  const pct = sample.duration > 0 ? Math.min(100, (sample.position / sample.duration) * 100) : 0;
  const control = `grid size-9 place-items-center rounded-pill text-foreground disabled:text-muted-foreground ${focusRing}`;
  return (
    <footer
      aria-label={t('sample.bar', { title: song.title })}
      className="flex flex-col border-t border-border bg-card text-body"
    >
      <div className="flex items-center gap-3 px-3 py-2 md:px-4">
        <RemoteArt src={song.art} index={colorIndex(song.id)} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium text-foreground">{song.title}</span>
          <span className="truncate text-caption text-muted-foreground">
            {[t('sample.label'), song.artist, said].filter(Boolean).join(' · ')}
          </span>
        </span>
        <div className="flex shrink-0 flex-nowrap items-center gap-1">
          <button
            type="button"
            aria-label={t('player.previous')}
            onClick={() => previousSample()}
            className={`hidden sm:grid ${control}`}
          >
            <Icon name="previous" className="size-4" />
          </button>
          <button
            type="button"
            aria-label={sample.playing ? t('player.pause') : t('player.play')}
            onClick={() => toggleSample()}
            className={`grid size-9 place-items-center rounded-pill bg-primary text-primary-foreground ${focusRing}`}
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
          {desktop ? <VolumeControl from={mode === 'simple' ? 'xl' : 'lg'} /> : null}
          {canAdd ? (
            <Button
              tone="secondary"
              className="shrink-0"
              aria-label={t('catalogue.addLabel', { title: song.title, artist: song.artist })}
              onClick={() => void addRow(row, t)}
            >
              {t('catalogue.add')}
            </Button>
          ) : null}
          <button
            type="button"
            aria-label={t('sample.close')}
            onClick={() => stopPreview()}
            className={`grid size-8 place-items-center rounded-pill text-muted-foreground hover:text-foreground ${focusRing}`}
          >
            <Icon name="close" className="size-4" />
          </button>
        </div>
      </div>
      <div aria-hidden className="h-0.5 w-full bg-muted">
        <div className="h-full bg-info" style={{ width: `${pct}%` }} />
      </div>
    </footer>
  );
}
