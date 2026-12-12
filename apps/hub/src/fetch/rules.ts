/**
 * Household rules (F80) as the ranking step reads them: plain words, matched to a small vocabulary.
 * A rule the vocabulary does not know is kept (the intent engine still sees it) but changes nothing
 * here, and `policy.unknown` lists it so the apps can say so.
 */
import type { RuleSkip } from '@renaissance/core';
import type { RuleUse } from '@renaissance/core/rules';

import { normalize } from '../text.js';

/** File-name tokens that mark a version someone may not want. */
export const VERSION_TOKENS: Record<string, RegExp> = {
  live: /\b(live|concert|unplugged|mtv|tour)\b/i,
  remix: /\b(remix|rmx|mix|edit|bootleg|mashup)\b/i,
  instrumental: /\b(instrumental|karaoke|backing)\b/i,
  karaoke: /\bkaraoke\b/i,
  cover: /\b(cover|tribute|in the style of)\b/i,
  acoustic: /\b(acoustic|unplugged)\b/i,
  'sped up': /\b(sped|speed|nightcore)\b/i,
  slowed: /\b(slowed|reverb)\b/i,
  demo: /\b(demo|snippet|preview|leak)\b/i,
  explicit: /\b(explicit|dirty)\b/i,
  clean: /\b(clean|censored|radio)\b/i,
};

/** Rule phrases that mean "exclude" and the vocabulary word they attach to. */
const NEGATIONS = /\b(no|not|never|avoid|skip|without|don'?t want|don'?t like|hate|dislike)\b/;

export interface RulePolicy {
  /** Vocabulary keys whose files are excluded. */
  exclude: string[];
  preferLossless: boolean;
  preferSmall: boolean;
  /** Rules that matched nothing in the vocabulary. */
  unknown: string[];
  /** The rule, in the person's words, that excluded each vocabulary key (the first that did). */
  sources: Record<string, string>;
}

export const emptyPolicy = (): RulePolicy => ({
  exclude: [],
  preferLossless: false,
  preferSmall: false,
  unknown: [],
  sources: {},
});

export function parseRules(texts: readonly string[]): RulePolicy {
  const policy = emptyPolicy();
  for (const raw of texts) {
    const text = normalize(raw);
    let matched = false;
    if (NEGATIONS.test(text)) {
      for (const key of Object.keys(VERSION_TOKENS)) {
        const word = key.replace(/\s+/g, ' ');
        if (new RegExp(`\\b${word}(s|es|d| version| versions| songs| tracks)?\\b`).test(text)) {
          if (!policy.exclude.includes(key)) {
            policy.exclude.push(key);
            policy.sources[key] = raw;
          }
          matched = true;
        }
      }
    }
    if (
      /\b(prefer|want|only|always)\b.*\b(flac|lossless|hi res|hires|high quality|best quality)\b/.test(
        text,
      )
    ) {
      policy.preferLossless = true;
      matched = true;
    }
    if (
      /\b(mp3|small|smaller|space|data)\b/.test(text) &&
      /\b(fine|ok|okay|prefer|enough|save)\b/.test(text)
    ) {
      policy.preferSmall = true;
      matched = true;
    }
    if (!matched) policy.unknown.push(raw);
  }
  return policy;
}

/**
 * Where one rule is used (the rules screen says so): a version it excludes is left out of fetches
 * and mixes, a quality preference steers fetches, and every rule reaches the assistant.
 */
export function ruleUses(text: string): RuleUse[] {
  const policy = parseRules([text]);
  const uses: RuleUse[] = [];
  if (policy.exclude.length > 0) uses.push('fetch', 'mixes');
  else if (policy.preferLossless || policy.preferSmall) uses.push('fetch');
  uses.push('assistant');
  return uses;
}

/**
 * The version key a song's own title carries that the rules exclude ("Halo (Live)" under "no live
 * versions"), unless the words the song was asked for carry it too. For mixes, where only the
 * title is known.
 */
export function excludedBy(title: string, policy: RulePolicy, asked = ''): string | undefined {
  if (policy.exclude.length === 0) return undefined;
  const spaced = title.replace(/[_-]/g, ' ');
  for (const key of policy.exclude) {
    const re = VERSION_TOKENS[key];
    if (!re || !re.test(spaced)) continue;
    if (asked && re.test(asked)) continue;
    // "Clean" and "explicit" are tags on a release, not words a title uses on its own.
    if (key === 'clean' && !/[([].*\b(clean|censored|radio)\b.*[)\]]|- .*radio/i.test(title))
      continue;
    return key;
  }
  return undefined;
}

/** Counts per excluded key, as the rules that excluded them, for "skipped because of your rule". */
export function skipsFor(counts: ReadonlyMap<string, number>, policy: RulePolicy): RuleSkip[] {
  const byRule = new Map<string, number>();
  for (const [key, count] of counts) {
    const rule = policy.sources[key];
    if (!rule || count <= 0) continue;
    byRule.set(rule, (byRule.get(rule) ?? 0) + count);
  }
  return [...byRule].map(([rule, count]) => ({ rule, count }));
}
