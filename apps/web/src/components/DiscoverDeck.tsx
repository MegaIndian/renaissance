import { deckSongs } from '@renaissance/core/discover-deck';
import type { CatalogueSong, DiscoverPick } from '@renaissance/core';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { hideDiscoverSong } from '../lib/discover';
import { readDeckSkips, recordDeckSkip } from '../lib/deck';
import { addRow, addsStore, requestsStore, rowStatus } from '../lib/hub';
import type { RowStatus } from '../lib/hub';
import { useMode } from '../lib/mode';
import { playSample, previewUrl, sampleStore, stopPreview, toggleSample } from '../lib/preview';
import { useStoreValue } from '../lib/useStore';
import { Button } from './Button';
import { EmptyState } from './EmptyState';
import { Icon } from './Icon';
import { PlaceholderArt } from './PlaceholderArt';
import { focusRing } from './focus';

/** One card: a song with a sample, what to say under it, and the pick it came from (for Not for me). */
export interface DeckCard {
  song: CatalogueSong;
  note?: string | undefined;
  pick?: DiscoverPick | undefined;
}

/** How far a card must travel, in px, before letting go adds or skips it. */
const COMMIT_PX = 96;
/** The fly-out, ms; none with reduced motion. */
const LEAVE_MS = 180;

/**
 * Whether Add would add: not yet asked for, a failed ask, or a song Discover fetched by itself
 * (adding keeps it, and the hub's clean-up then leaves it).
 */
function addable(status: RowStatus): boolean {
  if (status.kind === 'none' || status.kind === 'failed') return true;
  return (
    (status.kind === 'ready' || status.kind === 'onItsWay') && status.request?.origin === 'discover'
  );
}

function reducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return true;
  }
}

/**
 * Discover's swipe deck (F88): one card at a time with its 30-second sample playing. Right (drag,
 * the Add button or →) adds the song through the same add as a row; left (drag, Skip or ←) skips
 * it, which keeps it off the deck for a month and, twice for one artist, sends that artist to the
 * back. Not for me hides it for good, as in the list. The next card's sample and art load while
 * this one plays. The cards are fixed when the deck opens, so an add does not shift them.
 */
export function DiscoverDeck({ cards, onClose }: { cards: DeckCard[]; onClose: () => void }) {
  const { t } = useTranslation();
  const mode = useMode();
  const adds = useStoreValue(addsStore);
  const requests = useStoreValue(requestsStore);
  const sample = useStoreValue(sampleStore);
  // Songs already added or asked for are left out; one Discover fetched by itself stays in.
  const [deck] = useState(() =>
    deckSongs(
      cards
        .filter((c) => addable(rowStatus({ kind: 'song', item: c.song }, adds, requests)))
        .map((c) => ({ ...c, id: c.song.id, artist: c.song.artist, preview: c.song.preview })),
      readDeckSkips(),
    ),
  );
  const [at, setAt] = useState(0);
  const [dx, setDx] = useState(0);
  const [leaving, setLeaving] = useState<'left' | 'right' | null>(null);
  /** Where the pointer went down, while a card is held. */
  const [start, setStart] = useState<number | null>(null);
  const region = useRef<HTMLDivElement>(null);
  const card = deck[at];
  const next = deck[at + 1];
  const reduce = reducedMotion();

  useEffect(() => {
    region.current?.focus();
  }, []);

  // The card on top plays its sample, alone (a list of one does not run on to the next); past the
  // last card the deck falls quiet.
  useEffect(() => {
    if (card) void playSample(card.song, [card.song]);
    else if (deck.some((c) => c.id === sampleStore.get().song?.id)) stopPreview();
  }, [card, deck]);

  // Up next: its sample and art start loading now, so the swipe is instant.
  useEffect(() => {
    if (!next) return;
    const src = previewUrl(next.song);
    let audio: HTMLAudioElement | null = null;
    if (src) {
      audio = new Audio();
      audio.preload = 'auto';
      audio.src = src;
    }
    if (next.song.art) new Image().src = next.song.art;
    return () => {
      audio?.removeAttribute('src');
    };
  }, [next]);

  // Leaving the deck stops a deck sample (not one started elsewhere since).
  useEffect(() => {
    const ids = new Set(deck.map((c) => c.id));
    return () => {
      const playing = sampleStore.get().song;
      if (playing && ids.has(playing.id)) stopPreview();
    };
  }, [deck]);

  function advance(direction: 'left' | 'right'): void {
    setDx(0);
    if (reduce) {
      setAt((i) => i + 1);
      return;
    }
    setLeaving(direction);
    window.setTimeout(() => {
      setLeaving(null);
      setAt((i) => i + 1);
    }, LEAVE_MS);
  }

  function add(): void {
    if (!card || leaving) return;
    const row = { kind: 'song', item: card.song } as const;
    const status = rowStatus(row, adds, requests);
    if (addable(status)) void addRow(row, t, { quiet: true });
    advance('right');
  }

  function skip(): void {
    if (!card || leaving) return;
    recordDeckSkip(card.song);
    advance('left');
  }

  function notForMe(): void {
    if (!card || leaving) return;
    void hideDiscoverSong(card.pick ?? { song: card.song, because: [] }, t);
    advance('left');
  }

  function onKeyDown(event: React.KeyboardEvent): void {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'ArrowRight') add();
    else if (event.key === 'ArrowLeft') skip();
    else if (event.key === ' ') toggleSample();
    else return;
    event.preventDefault();
  }

  if (!card) {
    return (
      <div className="flex flex-col items-center gap-3">
        <EmptyState title={t('discover.deck.done')} />
        <Button tone="secondary" onClick={onClose}>
          {t('discover.deck.back')}
        </Button>
      </div>
    );
  }

  const playingThis = sample.song?.id === card.song.id && sample.playing;
  const progress =
    sample.song?.id === card.song.id && sample.duration > 0
      ? Math.min(1, sample.position / sample.duration)
      : 0;
  const offset = leaving ? (leaving === 'right' ? 1 : -1) * 480 : dx;
  const transform = `translateX(${offset}px)${reduce ? '' : ` rotate(${offset / 24}deg)`}`;
  const lean = leaving ?? (dx > 32 ? 'right' : dx < -32 ? 'left' : null);

  return (
    <div
      ref={region}
      role="region"
      aria-roledescription={t('discover.deck.role')}
      aria-label={t('discover.deck.label')}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className={`mx-auto flex w-full max-w-sm flex-col gap-3 rounded-md ${focusRing}`}
    >
      {mode === 'advanced' ? (
        <div className="flex justify-between text-caption text-muted-foreground">
          <span>{t('discover.deck.count', { at: at + 1, count: deck.length })}</span>
          <span>{t('discover.deck.keys')}</span>
        </div>
      ) : null}
      <div className="relative">
        {next ? (
          <div
            aria-hidden
            className="absolute inset-0 rounded-md border border-border bg-card"
            data-testid="deck-next"
          />
        ) : null}
        <article
          key={card.id}
          aria-label={card.song.title}
          className={`relative flex touch-pan-y select-none flex-col gap-3 rounded-md border border-border bg-card p-3 ${
            start === null && !reduce ? 'transition-transform duration-150' : ''
          }`}
          style={{ transform, opacity: leaving ? 0 : 1 }}
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest('button')) return;
            setStart(e.clientX);
            e.currentTarget.setPointerCapture?.(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (start !== null) setDx(e.clientX - start);
          }}
          onPointerUp={() => {
            if (start === null) return;
            setStart(null);
            if (dx >= COMMIT_PX) add();
            else if (dx <= -COMMIT_PX) skip();
            else setDx(0);
          }}
          onPointerCancel={() => {
            setStart(null);
            setDx(0);
          }}
        >
          <DeckArt src={card.song.art} index={at} />
          {lean ? (
            <span
              aria-hidden
              className={`absolute top-6 rounded-sm border px-2 py-1 text-body font-semibold ${
                lean === 'right'
                  ? 'left-6 border-success text-success'
                  : 'right-6 border-muted-foreground text-muted-foreground'
              }`}
            >
              {lean === 'right' ? t('discover.deck.add') : t('discover.deck.skip')}
            </span>
          ) : null}
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-heading font-semibold">{card.song.title}</span>
            <span className="truncate text-body text-muted-foreground">{card.song.artist}</span>
            {card.note ? (
              <span className="truncate text-caption text-muted-foreground">{card.note}</span>
            ) : null}
          </div>
          <div
            role="progressbar"
            aria-label={t('discover.deck.sample')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress * 100)}
            className="h-1 w-full overflow-hidden rounded-pill bg-muted"
          >
            <div className="h-full bg-foreground" style={{ width: `${progress * 100}%` }} />
          </div>
        </article>
      </div>
      <p aria-live="polite" className="sr-only">
        {t('discover.deck.now', { title: card.song.title, artist: card.song.artist })}
      </p>
      <div className="flex items-center justify-between gap-2">
        <Button
          tone="secondary"
          className="flex-1"
          aria-label={t('discover.deck.skipLabel', { name: card.song.title })}
          onClick={skip}
        >
          <Icon name="close" className="size-4" />
          <span>{t('discover.deck.skip')}</span>
        </Button>
        <Button
          tone="ghost"
          aria-label={playingThis ? t('discover.deck.pause') : t('discover.deck.play')}
          onClick={() =>
            sample.song?.id === card.song.id
              ? toggleSample()
              : void playSample(card.song, [card.song])
          }
        >
          <Icon name={playingThis ? 'pause' : 'play'} className="size-5" />
        </Button>
        <Button
          tone="primary"
          className="flex-1"
          aria-label={t('discover.deck.addLabel', { name: card.song.title })}
          onClick={add}
        >
          <Icon name="plus" className="size-4" />
          <span>{t('discover.deck.add')}</span>
        </Button>
      </div>
      <div className="flex justify-between">
        <Button tone="ghost" onClick={onClose}>
          {t('discover.deck.back')}
        </Button>
        <Button
          tone="ghost"
          aria-label={t('discover.hideLabel', { name: card.song.title })}
          onClick={notForMe}
        >
          {t('discover.hide')}
        </Button>
      </div>
    </div>
  );
}

/** The card's cover, large; the placeholder colour stands behind it until it loads. */
function DeckArt({ src, index }: { src: string | undefined; index: number }) {
  const [broken, setBroken] = useState<string | null>(null);
  return (
    <div className="relative aspect-square w-full overflow-hidden rounded-sm">
      <PlaceholderArt index={index} className="absolute inset-0 size-full" />
      {src && broken !== src ? (
        <img
          src={src}
          alt={decorativeAlt}
          draggable={false}
          decoding="async"
          className="absolute inset-0 size-full object-cover"
          onError={() => setBroken(src)}
        />
      ) : null}
    </div>
  );
}

/** The title is on the card, so the cover itself is decorative. */
const decorativeAlt = '';
