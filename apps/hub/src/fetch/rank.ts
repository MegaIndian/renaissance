/**
 * Deterministic ranking of Soulseek files (F61, ADR 0006): duration within 3 s of the catalogue,
 * lossless or 320 kbps, a free upload slot, a clean file name, a short queue. Rules exclude versions.
 * No model here; the scores and reasons are stored on the request so a pick can be explained.
 */
import { normalize, tokenOverlap, tokens } from '../text.js';
import { VERSION_TOKENS } from './rules.js';
import type { RulePolicy } from './rules.js';

export const AUDIO_EXTENSIONS = new Set([
  'flac',
  'mp3',
  'm4a',
  'aac',
  'ogg',
  'opus',
  'wav',
  'aiff',
  'aif',
  'alac',
  'ape',
  'wv',
]);
export const LOSSLESS = new Set(['flac', 'wav', 'aiff', 'aif', 'alac', 'ape', 'wv']);

export interface Candidate {
  username: string;
  /** The remote path with backslashes, as slskd reports it. */
  filename: string;
  size: number;
  extension?: string;
  bitRate?: number;
  /** Seconds. */
  length?: number;
  isLocked?: boolean;
  hasFreeUploadSlot: boolean;
  queueLength: number;
  uploadSpeed: number;
}

export interface Want {
  title: string;
  artist: string;
  /** Catalogue duration in seconds, when known. */
  duration?: number;
  /** The release the song is on; its words in a file name are expected, not foreign. */
  album?: string;
  policy: RulePolicy;
}

export interface Scored {
  candidate: Candidate;
  score: number;
  reasons: string[];
}

export const DJ_FOLDER =
  /\b(dj|edit|edits|remix|remixes|mashup|mashups|bootleg|pack|transition|intro|acapella|instrumentals?)\b/i;

/**
 * A username that is a web address is an advertising account: its files carry the site's name and
 * its transfers never start (functionality S). The penalty puts every such file under any plain one.
 */
export const URL_USERNAME =
  /(https?:\/\/|www\.|\.(com|net|org|ru|io|me|cc|xyz|biz|info|tv|to|fm|club|site|online|co|us|uk|de|nl|fr)$)/i;
export const URL_USERNAME_PENALTY = 40;

/** The excluded reason a household rule gives, before the vocabulary key: `rule: no live`. */
export const RULE_REASON = 'rule: no ';

export const DURATION_TOLERANCE_S = 3;
export const DURATION_REJECT_S = 10;

/**
 * Words a file name may carry beside the title, artist and album without being another song:
 * track and disc labels, format and source tags, and the small words every language joins with.
 */
const NAME_FILLER = new Set(
  'a an the and of feat ft featuring prod original mix version album single official audio track disc cd hq hd web flac mp3 m4a aac wav kbps khz bit lossless remaster remastered deluxe edition bonus'.split(
    ' ',
  ),
);

/** More words than this outside the title, artist and album: the file is another song. */
export const FOREIGN_WORDS_MAX = 3;

/**
 * Words in a file name that belong to neither the song, its artists nor its release: "Bernard
 * Herrmann - Citizen Kane - Passage of Time" holds six for TIME by Citizen, "Next Time You See Me"
 * four for Time. A featured artists' clause, track numbers and single letters do not count.
 */
export function foreignWords(
  base: string,
  want: Pick<Want, 'title' | 'artist' | 'album'>,
): string[] {
  const known = new Set([
    ...tokens(want.title),
    ...tokens(want.artist),
    ...(want.album ? tokens(want.album) : []),
  ]);
  const name = base
    .replace(/[([]\s*(?:feat|ft|featuring|with|prod)\b[^)\]]*[)\]]/gi, ' ')
    .replace(/\b(?:feat|ft|featuring)\b\.?.*$/i, ' ');
  return tokens(name).filter(
    (t) =>
      t.length > 1 &&
      !known.has(t) &&
      !NAME_FILLER.has(t) &&
      !/^\d+$/.test(t) &&
      !VERSION_WORD.test(t),
  );
}

/** Version words are judged by the rules below, not as foreign words. */
const VERSION_WORD = new RegExp(
  `^(?:${Object.values(VERSION_TOKENS)
    .map((re) => re.source.replace(/\\b/g, ''))
    .join('|')})$`,
  'i',
);

export function baseName(filename: string): string {
  const parts = filename.split(/[\\/]/);
  return parts[parts.length - 1] ?? filename;
}

export function parentName(filename: string): string {
  const parts = filename.split(/[\\/]/);
  return parts.length >= 2 ? (parts[parts.length - 2] ?? '') : '';
}

export function extensionOf(c: Candidate): string {
  const ext =
    c.extension?.toLowerCase().replace(/^\./, '') ||
    baseName(c.filename).split('.').pop()?.toLowerCase() ||
    '';
  return ext;
}

/** Score one file, or the reason it is out. */
export function score(c: Candidate, want: Want): { scored?: Scored; excluded?: string } {
  const ext = extensionOf(c);
  if (c.isLocked) return { excluded: 'locked' };
  if (!AUDIO_EXTENSIONS.has(ext)) return { excluded: `not audio (${ext || 'no extension'})` };
  const base = baseName(c.filename).replace(/\.[^.]+$/, '');
  const path = c.filename;
  const reasons: string[] = [];
  let s = 0;

  const titleOverlap = tokenOverlap(want.title, base);
  if (titleOverlap < 0.5) return { excluded: 'title not in file name' };
  s += Math.round(titleOverlap * 15);
  reasons.push(`title ${Math.round(titleOverlap * 100)}% in name`);

  // A short title is in many other songs' names ("Time"): the rest of the name must be this song's.
  const artistInPath = tokenOverlap(want.artist, path) >= 0.5;
  const foreign = foreignWords(base, want);
  if (foreign.length > FOREIGN_WORDS_MAX || (!artistInPath && foreign.length > 0))
    return { excluded: `another song (${foreign.slice(0, 4).join(' ')})` };
  if (foreign.length > 0) {
    s -= 5 * foreign.length;
    reasons.push(`${foreign.length} other word${foreign.length === 1 ? '' : 's'} in name`);
  }

  const titleTokens = new Set(tokens(want.title));
  const folder = parentName(path).replace(/[_-]/g, ' ');
  for (const [key, re] of Object.entries(VERSION_TOKENS)) {
    const inName = re.test(base.replace(/[_-]/g, ' '));
    // "Eagles Live/03 Hotel California.flac": the version word sits on the folder, not the file.
    const inFolder = !inName && key !== 'explicit' && key !== 'clean' && re.test(folder);
    const askedFor = [...titleTokens].some((t) => re.test(t));
    if ((!inName && !inFolder) || askedFor) continue;
    if (want.policy.exclude.includes(key)) return { excluded: `${RULE_REASON}${key}` };
    if (key === 'explicit') continue;
    // A censored edit is another cut than the song (functionality T), unless the household rules
    // keep explicit versions out, in which case it is the one wanted.
    if (key === 'clean' && want.policy.exclude.includes('explicit')) continue;
    // A folder is as telling as the name: "Eagles Live" holds live takes whatever the files say.
    s -= key === 'remix' ? 45 : 30;
    reasons.push(inName ? `${key} in name` : `${key} in folder`);
  }
  if (URL_USERNAME.test(c.username.trim())) {
    s -= URL_USERNAME_PENALTY;
    reasons.push('username is a web address');
  }
  // DJ edit packs and remix folders: the file is a version even when its name looks plain.
  if (DJ_FOLDER.test(parentName(path).replace(/[_-]/g, ' '))) {
    s -= 25;
    reasons.push('dj folder');
  }

  if (want.duration !== undefined && c.length !== undefined && c.length > 0) {
    const diff = Math.abs(c.length - want.duration);
    if (diff > DURATION_REJECT_S) return { excluded: `duration off by ${Math.round(diff)} s` };
    if (diff <= DURATION_TOLERANCE_S) {
      s += 40;
      reasons.push('duration matches');
    } else {
      s += 10;
      reasons.push(`duration off by ${Math.round(diff)} s`);
    }
  }

  if (LOSSLESS.has(ext)) {
    s += want.policy.preferSmall ? 5 : want.policy.preferLossless ? 35 : 25;
    reasons.push(ext);
  } else if (c.bitRate !== undefined && c.bitRate > 0) {
    if (c.bitRate >= 320) s += want.policy.preferSmall ? 25 : 20;
    else if (c.bitRate >= 256) s += 12;
    else if (c.bitRate >= 192) s += 5;
    else s -= 10;
    reasons.push(`${ext} ${c.bitRate} kbps`);
  } else {
    reasons.push(ext);
  }

  if (c.hasFreeUploadSlot) {
    s += 15;
    reasons.push('free slot');
  }
  const queue = Math.min(Math.max(c.queueLength, 0), 20);
  if (queue > 0) {
    s -= queue;
    reasons.push(`queue ${c.queueLength}`);
  }
  // Speed decides how long the person waits for Ready (bytes per second, as slskd reports it).
  if (c.uploadSpeed >= 5_000_000) {
    s += 14;
    reasons.push('fast');
  } else if (c.uploadSpeed >= 2_000_000) s += 10;
  else if (c.uploadSpeed >= 1_000_000) s += 6;
  else if (c.uploadSpeed > 0 && c.uploadSpeed < 300_000) {
    s -= 12;
    reasons.push('slow');
  }

  if (artistInPath) {
    s += 10;
    reasons.push('artist in path');
  }
  return { scored: { candidate: c, score: s, reasons } };
}

export interface Ranking {
  ranked: Scored[];
  excluded: { username: string; filename: string; reason: string }[];
}

export function rank(candidates: readonly Candidate[], want: Want): Ranking {
  const ranked: Scored[] = [];
  const excluded: Ranking['excluded'] = [];
  for (const c of candidates) {
    const r = score(c, want);
    if (r.scored) ranked.push(r.scored);
    else if (r.excluded)
      excluded.push({ username: c.username, filename: c.filename, reason: r.excluded });
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      b.candidate.size - a.candidate.size ||
      normalize(a.candidate.filename).localeCompare(normalize(b.candidate.filename)),
  );
  return { ranked, excluded };
}
