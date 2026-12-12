import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { addable, forgetDeckSkip, recordDeckSkip } from '../lib/deck';
import type { DeckCard } from '../lib/deck';
import { hideDiscoverSong } from '../lib/discover';
import { addRow, addsStore, requestsStore, rowStatus } from '../lib/hub';
import { useMode } from '../lib/mode';
import { playSample, preloadPreview, sampleStore, stopPreview, toggleSample } from '../lib/preview';
import { toast } from '../lib/toast';
import { useStoreValue } from '../lib/useStore';
import { Button } from './Button';
import { EmptyState } from './EmptyState';
import { Icon } from './Icon';
import { PlaceholderArt } from './PlaceholderArt';
import { focusRing } from './focus';

/** How far a card must travel, in px, before letting go adds or skips it. */
const COMMIT_PX = 96;
/** The fly-out, ms; none with reduced motion. */
const LEAVE_MS = 180;

function reducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return true;
  }
}

/** Plays a card's sample alone: a list of one does not run on to the next card. */
function playCard(card: DeckCard): void {
  void playSample(card.song, [card.song]);
}

/**
 * Discover's swipe deck (F88): one card at a time with its 30-second sample playing. Right (drag,
 * the Add button or →) adds the song through the same add as a row; left (drag, Skip or ←) skips
 * it, which keeps it off the deck for a month (with an Undo) and, twice for one artist, sends that
 * artist to the back. Not for me hides it for good, as in the list. The next card's sample and art
 * load while this one plays, and each sample starts inside the tap or key that brings its card up
 * (iPhone Safari refuses sound started later). `cards` is dealt by the page (`dealDeck`), which
 * starts the first card's sample in the Swipe through tap; it is fixed while the deck is open.
 */
export function DiscoverDeck({ cards: deck, onClose }: { cards: DeckCard[]; onClose: () => void }) {
  const { t } = useTranslation();
  const mode = useMode();
  const adds = useStoreValue(addsStore);
  const requests = useStoreValue(requestsStore);
  const sample = useStoreValue(sampleStore);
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

  // Up next: its sample (handed to the player when its card comes up) and its art load now.
  useEffect(() => {
    if (!next) return;
    preloadPreview(next.song);
    if (next.song.art) new Image().src = next.song.art;
  }, [next]);

  // Leaving the deck stops a deck sample (not one started elsewhere since).
  useEffect(() => {
    const ids = new Set(deck.map((c) => c.song.id));
    return () => {
      const playing = sampleStore.get().song;
      if (playing && ids.has(playing.id)) stopPreview();
    };
  }, [deck]);

  /** The next card comes up, its sample starting now, inside the gesture; the old one flies out. */
  function advance(direction: 'left' | 'right'): void {
    setDx(0);
    setStart(null);
    // Focus back on the deck, so the arrows and Space work after a tap on a button.
    region.current?.focus();
    if (next) playCard(next);
    else stopPreview();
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
    if (addable(rowStatus(row, adds, requests))) void addRow(row, t, { quiet: true });
    advance('right');
  }

  function skip(): void {
    if (!card || leaving) return;
    const skipped = card;
    const index = at;
    recordDeckSkip(skipped.song);
    toast(t('discover.deck.skipped', { name: skipped.song.title }), {
      undo: () => {
        forgetDeckSkip(skipped.song.id);
        setAt(index);
        playCard(skipped);
      },
    });
    advance('left');
  }

  function notForMe(): void {
    if (!card || leaving) return;
    void hideDiscoverSong(card.pick ?? { song: card.song, because: [] }, t);
    advance('left');
  }

  function onKeyDown(event: React.KeyboardEvent): void {
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, [contenteditable="true"]')) return;
    if (event.key === 'ArrowRight') add();
    else if (event.key === 'ArrowLeft') skip();
    // Space on a focused button presses it; on the deck itself it pauses.
    else if (event.key === ' ' && target === event.currentTarget) toggleSample();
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
          key={card.song.id}
          aria-label={card.song.title}
          className={`relative flex touch-pan-y select-none flex-col gap-3 rounded-md border border-border bg-card p-3 ${
            start === null && !reduce ? 'transition-transform duration-150' : ''
          }`}
          style={{ transform, opacity: leaving ? 0 : 1 }}
          onPointerDown={(e) => {
            if (leaving || (e.target as HTMLElement).closest('button')) return;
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
          onClick={() => (sample.song?.id === card.song.id ? toggleSample() : playCard(card))}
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
