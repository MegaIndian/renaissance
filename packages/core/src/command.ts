/**
 * The words of a command around a title (F75): "play monkeys", "monkeys vagad", "monkeys વગાડો".
 * The Ask bar's instant library search runs on the title inside them as well as on the words as
 * typed, so a command never hides a song the library holds. English, Gujarati script and Gujarati in
 * Latin letters, as the household types it.
 */
import { normalize } from './search';

/** Leading phrases, longest first so "get me" goes before "get". */
const LEADING = [
  'can you please',
  'could you please',
  'i would like',
  'can you',
  'could you',
  'please',
  'i want',
  'play me',
  'put on',
  'listen to',
  'get me',
  'give me',
  'find me',
  'play',
  'start',
  'queue',
  'get',
  'find',
  // Gujarati in Latin letters and in its own script: "mane …" / "મને …" (me).
  'mane',
  'મને',
];

/** Trailing verbs: "monkeys vagad", "monkeys વગાડો", "fireman lavo". */
const TRAILING = [
  'chalu kar',
  'chalu karo',
  'lavi aapo',
  'vagado',
  'vagad',
  'vagadi do',
  'chalavo',
  'sambhalavo',
  'lavo',
  'aapo',
  'apo',
  'ચાલુ કર',
  'ચાલુ કરો',
  'વગાડો',
  'વગાડ',
  'ચલાવો',
  'સંભળાવો',
  'લાવો',
  'લાવ',
  'આપો',
  'please',
];

/** Words for "song" left behind a trailing verb: "monkeys gaan vagad" → "monkeys". */
const SONG_WORDS = new Set([
  'song',
  'gaan',
  'gaanu',
  'gaana',
  'gana',
  'geet',
  'ગીત',
  'ગાન',
  'ગાયન',
]);

function dropLeading(words: string): string {
  for (;;) {
    const hit = LEADING.find((p) => words.startsWith(`${p} `));
    if (!hit) return words;
    words = words.slice(hit.length + 1).trim();
  }
}

function dropTrailing(words: string): string {
  for (;;) {
    const hit = TRAILING.find((p) => words.endsWith(` ${p}`));
    if (!hit) return words;
    words = words.slice(0, -(hit.length + 1)).trim();
  }
}

/**
 * The title inside a command, normalized ("Play Monkeys!" → "monkeys"); the words themselves,
 * normalized, when there is no command around them. Never empty for non-empty words: "play" alone
 * is a title.
 */
export function stripCommand(text: string): string {
  const all = normalize(text);
  let words = dropTrailing(dropLeading(all));
  const parts = words.split(' ');
  while (parts.length > 1 && SONG_WORDS.has(parts.at(-1)!)) parts.pop();
  words = parts.join(' ');
  return words || all;
}
