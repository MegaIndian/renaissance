/**
 * Household rules and memory (F80): standing preferences in a person's own words ("no live
 * versions", "Dad likes the 80s Bollywood ones"), the shapes `/rules` answers with and the small
 * client the rules screen uses. A subpath of its own (`@renaissance/core/rules`) so the web shell
 * does not carry it.
 */
import { z } from 'zod';

import { HubError } from './hub-client';
import { trimTrailingSlashes } from './url';

/** Longest rule the hub keeps; the same cap as any other text it accepts. */
export const RULE_MAX_TEXT = 200;
/** How many rules one person may keep. */
export const RULES_MAX = 50;

/**
 * Where a rule is used: `fetch` (the hub picks files by it), `mixes` (Discover and its rows leave
 * matching songs out), `assistant` (the Ask bar's model reads it). Every rule reaches the
 * assistant; a rule the hub does not recognise is used there alone.
 */
export const RuleUse = z.enum(['fetch', 'mixes', 'assistant']);
export type RuleUse = z.infer<typeof RuleUse>;

/** A standing preference in a person's own words (F80); the Ask bar's `set_rule` writes one too. */
export const Rule = z.object({
  id: z.number().int(),
  profile: z.string().min(1),
  text: z.string().min(1),
  createdAt: z.iso.datetime(),
  /** Absent in answers from a hub older than the rules screen. */
  applies: z.array(RuleUse).optional(),
});
export type Rule = z.infer<typeof Rule>;

/** A rule as an admin's read-only house view shows it: whose it is, by name. */
export const HouseRule = Rule.extend({ profileName: z.string().min(1) });
export type HouseRule = z.infer<typeof HouseRule>;

export const RuleInput = z.object({ text: z.string().trim().min(1).max(RULE_MAX_TEXT) });
export type RuleInput = z.infer<typeof RuleInput>;

export interface RulesClientOptions {
  url: string;
  token?: string;
  fetch?: typeof fetch;
}

/** `/rules`: the caller's own rules (list, add, edit, delete) and, for an admin, everyone else's. */
export function createRulesClient(options: RulesClientOptions) {
  const base = trimTrailingSlashes(options.url);
  const doFetch = options.fetch ?? fetch;

  async function call<T>(
    schema: z.ZodType<T>,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await doFetch(`${base}${path}`, init);
    if (!res.ok) {
      let code = 'http_error';
      try {
        const parsed = (await res.json()) as { error?: unknown };
        if (typeof parsed.error === 'string') code = parsed.error;
      } catch {
        /* not JSON: the generic code stands */
      }
      throw new HubError(res.status, code);
    }
    return schema.parse(await res.json());
  }

  return {
    /** The caller's own rules, oldest first. */
    list: () => call(Rule.array(), 'GET', '/rules'),
    /** Every other member's rules, read-only; a member gets `HubError` 403 `forbidden`. */
    house: () => call(HouseRule.array(), 'GET', '/rules/house'),
    add: (text: string) => call(Rule, 'POST', '/rules', { text }),
    edit: (id: number, text: string) => call(Rule, 'PATCH', `/rules/${id}`, { text }),
    remove: (id: number) => call(Rule, 'DELETE', `/rules/${id}`),
  };
}
export type RulesClient = ReturnType<typeof createRulesClient>;
