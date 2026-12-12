import { MOOD_WORDS } from '@renaissance/core';
import type { MoodChips, SongTags, TagField } from '@renaissance/core';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { libraryStore } from '../lib/library';
import { useMode } from '../lib/mode';
import {
  moodFromSong,
  moodOptions,
  moodStore,
  moodTagsStore,
  moodSummary,
  playMood,
  resetMood,
  setKeepGoing,
  setMoodChipsNow,
} from '../lib/mood';
import { unlockAudio } from '../lib/player';
import { toast } from '../lib/toast';
import { useCurrentTrack } from '../lib/usePlayer';
import { useStoreValue } from '../lib/useStore';
import { titleOf } from '../lib/names';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { Icon } from './Icon';
import { Chip } from './Chip';
import { focusRing } from './focus';

/**
 * The session mood: what this listening session seems to want (from likes, skips and chips), a switch
 * that keeps songs like it playing next, "More like this" for the song on now, and mood, genre and
 * era chips to say the mood outright.
 */
export function MoodPanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const mood = useStoreValue(moodStore);
  const { snapshot } = useStoreValue(libraryStore);
  const track = useCurrentTrack();
  // The summary and chips are read from the stores above; recomputed when either changes.
  const summary = useMemo(() => moodSummary(), [mood, snapshot]); // eslint-disable-line react-hooks/exhaustive-deps
  const options = useMemo(() => moodOptions(), [snapshot]); // eslint-disable-line react-hooks/exhaustive-deps
  const tagState = useStoreValue(moodTagsStore);
  // Mood words at least three songs in the library carry, in the fixed order.
  const moodWords = useMemo(() => {
    const count = new Map<string, number>();
    for (const t of Object.values(tagState.tags))
      for (const m of t.moods) count.set(m, (count.get(m) ?? 0) + 1);
    return MOOD_WORDS.filter((m) => (count.get(m) ?? 0) >= 3);
  }, [tagState]);
  const advanced = useMode() === 'advanced';
  // Advanced mode: how many songs carry a model guess (ADR 0018).
  const guessedSongs = useMemo(
    () => Object.values(tagState.tags).filter((t) => t.guessed?.length).length,
    [tagState],
  );
  const songTags = track ? tagState.tags[track.id] : undefined;
  const chips = mood.session.chips;
  const chosenMoods = chips.moods ?? [];
  const decadeLabel = (d: number) => t('mood.decade', { decade: String(d).slice(-2) });

  const words = [
    ...summary.moods.map((m) => t(`mood.word.${m}`)),
    ...(summary.energy ? [t(`mood.energy.${summary.energy}`)] : []),
    ...summary.genres,
    ...summary.decades.map(decadeLabel),
    ...(summary.artists.length
      ? [t('mood.likeArtists', { names: summary.artists.join(', ') })]
      : []),
  ];

  function toggleChip(kind: keyof MoodChips, value: string | number): void {
    const list = (chips[kind] ?? []) as (string | number)[];
    const has = list.some((v) => String(v).toLowerCase() === String(value).toLowerCase());
    const nextList = has
      ? list.filter((v) => String(v).toLowerCase() !== String(value).toLowerCase())
      : [...list, value];
    setMoodChipsNow({ ...chips, [kind]: nextList } as MoodChips);
  }

  function start(): void {
    unlockAudio();
    if (!playMood()) toast(t('mood.nothingFits'), { tone: 'danger' });
    else onClose();
  }

  return (
    <Dialog title={t('mood.title')} onClose={onClose}>
      <p className="text-body" data-testid="mood-summary">
        {summary.active && words.length ? words.join(' · ') : t('mood.empty')}
      </p>
      {summary.avoiding.length ? (
        <p className="text-caption text-muted-foreground">
          {t('mood.avoiding', { names: summary.avoiding.join(', ') })}
        </p>
      ) : null}
      {summary.likes || summary.skips ? (
        <p className="text-caption text-muted-foreground">
          {t('mood.counts', { likes: summary.likes, skips: summary.skips })}
        </p>
      ) : null}

      <label className="flex items-start gap-3 text-body" htmlFor="mood-keep">
        <span className="grid size-6 shrink-0 place-items-center">
          <input
            id="mood-keep"
            type="checkbox"
            checked={mood.keepGoing}
            onChange={(e) => setKeepGoing(e.target.checked)}
            className={`size-4 accent-primary ${focusRing}`}
          />
        </span>
        <span className="flex flex-col">
          <span className="font-medium">{t('mood.keepGoing')}</span>
          <span className="text-caption text-muted-foreground">{t('mood.keepGoingHelp')}</span>
        </span>
      </label>

      {track ? (
        <Button
          tone="secondary"
          onClick={() => {
            moodFromSong(track);
            toast(t('mood.likeThisSet', { title: titleOf(track, t) }));
          }}
        >
          <Icon name="mood" className="size-4" />
          <span className="truncate">{t('mood.likeThis')}</span>
        </Button>
      ) : null}

      <div className="flex max-h-64 flex-col gap-3 overflow-y-auto">
        {moodWords.length ? (
          <ChipGroup label={t('mood.moods')}>
            {moodWords.map((m) => (
              <Chip key={m} on={chosenMoods.includes(m)} onClick={() => toggleChip('moods', m)}>
                {t(`mood.word.${m}`)}
              </Chip>
            ))}
          </ChipGroup>
        ) : null}
        {advanced && songTags ? <SongTagLine tags={songTags} /> : null}
        {advanced && guessedSongs > 0 ? (
          <p className="text-caption text-muted-foreground" data-testid="mood-guessed-count">
            {t('mood.guessedCount', { count: guessedSongs })}
          </p>
        ) : null}
        {tagState.total > 0 && tagState.done < tagState.total ? (
          <p className="text-caption text-muted-foreground">
            {t('mood.tagging', { done: tagState.done, total: tagState.total })}
          </p>
        ) : null}
        {options.genres.length ? (
          <ChipGroup label={t('mood.genres')}>
            {options.genres.map((g) => (
              <Chip
                key={g}
                on={chips.genres.includes(g.toLowerCase())}
                onClick={() => toggleChip('genres', g)}
              >
                {g}
              </Chip>
            ))}
          </ChipGroup>
        ) : null}
        {options.decades.length > 1 ? (
          <ChipGroup label={t('mood.decades')}>
            {options.decades.map((d) => (
              <Chip key={d} on={chips.decades.includes(d)} onClick={() => toggleChip('decades', d)}>
                {decadeLabel(d)}
              </Chip>
            ))}
          </ChipGroup>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-2">
        {!track && summary.active ? (
          <Button tone="primary" onClick={start}>
            <Icon name="play" className="size-4" />
            <span>{t('mood.play')}</span>
          </Button>
        ) : null}
        <Button tone="ghost" onClick={resetMood}>
          {t('mood.reset')}
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * Advanced mode: the song on now, as tagged. A field the model guessed rather than read from the
 * websites says so.
 */
function SongTagLine({ tags }: { tags: SongTags }) {
  const { t, i18n } = useTranslation();
  const mark = (field: TagField, value: string) =>
    tags.guessed?.includes(field) ? t('mood.guessedField', { value }) : value;
  let language = tags.language;
  if (language) {
    try {
      language =
        new Intl.DisplayNames([i18n.language], { type: 'language' }).of(language) ?? language;
    } catch {
      // An unknown code stays as it came.
    }
  }
  const parts = [
    tags.moods.length ? mark('moods', tags.moods.map((m) => t(`mood.word.${m}`)).join(', ')) : '',
    tags.energy !== null
      ? mark(
          'energy',
          t(`mood.energy.${tags.energy < 0.4 ? 'low' : tags.energy > 0.62 ? 'high' : 'mid'}`),
        )
      : '',
    tags.era !== undefined
      ? mark('era', t('mood.decade', { decade: String(tags.era).slice(-2) }))
      : '',
    language ? mark('language', language) : '',
    tags.vocal
      ? mark('vocal', tags.vocal === 'instrumental' ? t('mood.instrumental') : t('mood.vocal'))
      : '',
    tags.explicit ? mark('explicit', t('mood.explicit')) : '',
  ].filter(Boolean);
  if (!parts.length) return null;
  return (
    <p className="text-caption text-muted-foreground" data-testid="mood-song-tags">
      {t('mood.thisSong')}: {parts.join(' · ')}
    </p>
  );
}

function ChipGroup({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-1">
      <span className="text-caption text-muted-foreground">{label}</span>
      <div className="flex flex-wrap gap-2">{children}</div>
    </div>
  );
}
