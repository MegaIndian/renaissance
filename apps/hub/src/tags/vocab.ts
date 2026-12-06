/**
 * Mood and energy from what the websites say (F77, website-first): MusicBrainz listener tags and
 * genres become one of seven mood words, and Deezer's tempo and loudness plus those words become an
 * energy from 0 (calm) to 1 (intense). Pure, so it is tested on its own.
 */
import type { MoodWord, SongTags } from '@renaissance/core';

/** A listener tag that names a mood outright. */
const MOOD_TAGS: Record<MoodWord, readonly string[]> = {
  chill: [
    'chill',
    'chillout',
    'chill out',
    'mellow',
    'relaxing',
    'relax',
    'calm',
    'laid back',
    'laid-back',
    'smooth',
    'soft',
    'peaceful',
    'easy listening',
    'lounge',
    'dreamy',
    'soothing',
    'lullaby',
  ],
  happy: [
    'happy',
    'feel good',
    'feel-good',
    'feelgood',
    'uplifting',
    'cheerful',
    'fun',
    'joyful',
    'summer',
    'sunny',
    'positive',
    'catchy',
  ],
  sad: [
    'sad',
    'melancholy',
    'melancholic',
    'heartbreak',
    'breakup',
    'break up',
    'depressing',
    'sorrow',
    'emotional',
    'bittersweet',
    'tearjerker',
    'lonely',
  ],
  energetic: [
    'energetic',
    'upbeat',
    'high energy',
    'party',
    'workout',
    'hype',
    'banger',
    'aggressive',
    'powerful',
    'intense',
    'anthem',
    'driving',
    'danceable',
  ],
  romantic: [
    'love',
    'romantic',
    'love song',
    'love songs',
    'sensual',
    'sexy',
    'romance',
    'wedding',
  ],
  dark: ['dark', 'moody', 'brooding', 'haunting', 'ominous', 'gloomy', 'eerie', 'atmospheric'],
  nostalgic: ['nostalgic', 'nostalgia', 'oldies', 'throwback', 'classic', 'retro'],
};

/**
 * Genres that hint at a mood when no listener said so outright; half the weight of a mood tag.
 * Matched as whole words inside the genre ("indie folk" has "folk").
 */
const GENRE_HINTS: Record<MoodWord, readonly string[]> = {
  chill: [
    'acoustic',
    'folk',
    'ambient',
    'lo-fi',
    'lofi',
    'singer-songwriter',
    'soul',
    'jazz',
    'bossa nova',
    'chamber pop',
    'dream pop',
  ],
  happy: ['bubblegum', 'tropical', 'disco'],
  sad: ['ballad', 'sadcore', 'slowcore', 'emo'],
  energetic: [
    'dance',
    'edm',
    'house',
    'techno',
    'trap',
    'drill',
    'punk',
    'metal',
    'hard rock',
    'electro',
    'drum and bass',
    'dubstep',
    'hip hop',
    'hip-hop',
    'rap',
    'bhangra',
  ],
  romantic: ['r&b', 'rnb', 'filmi'],
  dark: ['goth', 'gothic', 'darkwave', 'doom', 'industrial'],
  nostalgic: ['oldies', 'classic rock', 'doo-wop', 'motown'],
};

/** How each mood leans: + intense, - calm. */
const ENERGY_LEAN: Record<MoodWord, number> = {
  chill: -1,
  sad: -0.7,
  romantic: -0.3,
  dark: 0,
  nostalgic: 0,
  happy: 0.5,
  energetic: 1,
};

const tagIndex = new Map<string, MoodWord>();
for (const [mood, words] of Object.entries(MOOD_TAGS) as [MoodWord, readonly string[]][])
  for (const w of words) tagIndex.set(w, mood);

const hasWord = (text: string, word: string): boolean =>
  new RegExp(`(^|[^a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(text);

export interface TagInput {
  /** Recording tags with votes; the strongest evidence. */
  recording: { name: string; count?: number }[];
  /** The artist's tags; count for a third, since an artist has many moods. */
  artist: { name: string; count?: number }[];
  /** The file's own genres. */
  genres: string[];
  /** Deezer tempo (0 = unknown) and loudness in dB (null = unknown). */
  bpm?: number;
  gain?: number | null;
}

export function moodsFrom(input: TagInput): SongTags {
  const score = new Map<MoodWord, number>();
  const add = (mood: MoodWord, by: number) => score.set(mood, (score.get(mood) ?? 0) + by);
  const fromTags = (tags: TagInput['recording'], weight: number) => {
    for (const t of tags) {
      const name = t.name.trim().toLowerCase();
      const votes = Math.min(3, Math.max(1, t.count ?? 1));
      const direct = tagIndex.get(name);
      if (direct) add(direct, weight * votes);
      else hint(name, (weight * votes) / 2);
    }
  };
  const hint = (name: string, by: number) => {
    for (const [mood, words] of Object.entries(GENRE_HINTS) as [MoodWord, readonly string[]][])
      if (words.some((w) => hasWord(name, w))) add(mood, by);
  };
  fromTags(input.recording, 1);
  fromTags(input.artist, 1 / 3);
  for (const g of input.genres) hint(g.toLowerCase(), 0.5);

  const ranked = [...score.entries()].filter(([, v]) => v >= 0.5).sort((a, b) => b[1] - a[1]);
  const top = ranked[0]?.[1] ?? 0;
  // The strongest moods only: anything under a third of the top one is noise.
  const moods = ranked
    .filter(([, v]) => v >= top / 3)
    .slice(0, 3)
    .map(([m]) => m);

  const parts: { value: number; weight: number }[] = [];
  const total = ranked.reduce((sum, [, v]) => sum + v, 0);
  if (total > 0) {
    const lean = ranked.reduce((sum, [m, v]) => sum + ENERGY_LEAN[m] * v, 0) / total;
    parts.push({ value: 0.5 + lean / 2, weight: 2 });
  }
  if (input.bpm && input.bpm > 40) {
    // 70 bpm calm, 150 bpm intense; half-time readings above 180 are folded back.
    const bpm = input.bpm > 180 ? input.bpm / 2 : input.bpm;
    parts.push({ value: clamp((bpm - 70) / 80), weight: 1.5 });
  }
  if (typeof input.gain === 'number')
    parts.push({ value: clamp((input.gain + 13) / 8), weight: 1 });
  const weight = parts.reduce((s, p) => s + p.weight, 0);
  const energy =
    weight > 0
      ? Math.round((parts.reduce((s, p) => s + p.value * p.weight, 0) / weight) * 100) / 100
      : null;
  return { moods, energy };
}

const clamp = (v: number): number => Math.min(1, Math.max(0, v));
