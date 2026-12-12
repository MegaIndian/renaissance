/**
 * The Ask answer (F75, F76, ADR 0010): the shapes `POST /ask` answers with and the small client the
 * apps use for it. A subpath of its own (`@renaissance/core/ask`) so the web shell does not carry
 * it: the answer code loads only when someone asks.
 */
import { z } from 'zod';

import { CatalogueSearch, InstantResults } from './hub';
import { HubError, parseSseChunk } from './hub-client';
import { trimTrailingSlashes } from './url';

/** The fixed tool set (ADR 0007, ADR 0010): the model acts through these and nothing else. */
export const askTools = [
  'search_library',
  'lookup_catalogue',
  'play',
  'queue',
  'make_playlist',
  'request',
  'set_rule',
  'explain',
] as const;
export const AskTool = z.enum(askTools);
export type AskTool = z.infer<typeof AskTool>;

/** A client's id for one ask: the same id twice is the same ask, answered once (StrictMode, retries). */
export const ASK_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

export const AskRequest = z.object({
  text: z.string().trim().min(1).max(2000),
  language: z.enum(['en', 'gu']).optional(),
  /**
   * Makes the ask idempotent: a second `POST /ask` from the same person with the same id joins the
   * first one's answer (its events so far, then the rest) and runs nothing again.
   */
  requestId: z.string().regex(ASK_REQUEST_ID).optional(),
});
export type AskRequest = z.infer<typeof AskRequest>;

/** A standing preference in a person's own words (F80); the Ask bar's `set_rule` writes one. */
export const Rule = z.object({
  id: z.number().int(),
  profile: z.string().min(1),
  text: z.string().min(1),
  createdAt: z.iso.datetime(),
});
export type Rule = z.infer<typeof Rule>;

/** The only routes an answer's undo may name; anything else is refused before it is called. */
export const UNDO_PATH = /^\/(requests\/[A-Za-z0-9_-]{1,80}|rules\/\d{1,12})$/;

export const AskAction = z.object({
  tool: AskTool,
  /** Arguments as the hub validated them; every id came from a tool result in the same call. */
  input: z.record(z.string(), z.unknown()),
  /**
   * One line in the question's language: what the hub did (`ranBy: hub`, past tense) or what the
   * app will do on a tap (`ranBy: app`, imperative: "Play Carefree").
   */
  summary: z.string(),
  /** For app actions: the past-tense line the app shows once it has done the action. */
  doneSummary: z.string().optional(),
  /** `hub`: done already, with `result`. `app`: the app does it when the card is tapped. */
  ranBy: z.enum(['hub', 'app']),
  result: z.unknown().optional(),
  undoable: z.boolean(),
  /** How to undo a hub action: the route to call. Absent for app actions. */
  undo: z.object({ method: z.literal('DELETE'), path: z.string().regex(UNDO_PATH) }).optional(),
});
export type AskAction = z.infer<typeof AskAction>;

/**
 * Why the model gave no actions: `no_key` (the assistant is off), `budget` (the household's month
 * is spent), `daily_limit` (this person's calls for today are spent), `deterministic` (an exact
 * library title, no model needed), `refusal`, `error`, `not_recorded` (the recorded-answers mode
 * has nothing for these words).
 */
export const AskReason = z.enum([
  'no_key',
  'budget',
  'daily_limit',
  'deterministic',
  'refusal',
  'error',
  'not_recorded',
]);
export type AskReason = z.infer<typeof AskReason>;

export const AskResponse = z.object({
  /** The model id that answered, `recorded` in the recorded-answers mode, or `off`. */
  model: z.string(),
  language: z.enum(['en', 'gu']),
  /** The library hits the hub grounded the answer on (the apps show their own, from the index). */
  instant: InstantResults,
  /** The catalogue rows the answer was grounded on; absent after an exact library hit. */
  catalogue: CatalogueSearch.optional(),
  actions: z.array(AskAction),
  /** One line saying what was done or why not, in the question's language. */
  why: z.string(),
  reason: AskReason.optional(),
  /** Tool calls the hub refused: an unknown tool, bad input, an id no tool returned, a failure. */
  rejected: z.array(z.object({ tool: z.string(), reason: z.string() })),
  usage: z
    .object({
      inputTokens: z.number().int(),
      outputTokens: z.number().int(),
      cacheReadTokens: z.number().int(),
      costUsd: z.number(),
    })
    .optional(),
  tools: z.array(AskTool),
});
export type AskResponse = z.infer<typeof AskResponse>;

/**
 * What the hub is doing while the answer is not ready, streamed as `progress` events: searching the
 * library, asking the catalogue, waiting on the assistant, running the actions.
 */
export const AskStep = z.enum(['library', 'catalogue', 'thinking', 'acting']);
export type AskStep = z.infer<typeof AskStep>;

/** The stream's events before `answer`, each as soon as it is known. */
export interface AskHandlers {
  onInstant?: (instant: InstantResults) => void;
  onCatalogue?: (catalogue: CatalogueSearch) => void;
  onProgress?: (step: AskStep) => void;
  /** One action, as soon as the hub has run (or worded) it; the answer repeats them all. */
  onAction?: (action: AskAction) => void;
}

/** A fresh id for `AskRequest.requestId`; random enough, and works outside secure contexts. */
export function newAskRequestId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const BudgetDay = z.object({
  day: z.iso.date(),
  calls: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  costUsd: z.number(),
});

/** `GET /budget`: this month's model spend against the household cap (ADR 0007 point 6). */
export const Budget = z.object({
  model: z.string(),
  month: z.string(),
  capUsd: z.number(),
  spentUsd: z.number(),
  remainingUsd: z.number(),
  /** Calls one person may make a day; 0 means no daily limit. */
  dailyCalls: z.number().int(),
  /** True when the cap is reached and the model is off until next month. */
  off: z.boolean(),
  days: z.array(BudgetDay),
});
export type Budget = z.infer<typeof Budget>;

export interface AskClientOptions {
  url: string;
  token?: string;
  fetch?: typeof fetch;
}

export function createAskClient(options: AskClientOptions) {
  const base = trimTrailingSlashes(options.url);
  const doFetch = options.fetch ?? fetch;
  const auth: Record<string, string> = options.token
    ? { authorization: `Bearer ${options.token}` }
    : {};

  async function failure(res: Response): Promise<HubError> {
    let code = 'http_error';
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body.error === 'string') code = body.error;
    } catch {
      /* not JSON: the generic code stands */
    }
    return new HubError(res.status, code);
  }

  return {
    /**
     * `POST /ask` as a stream: the handlers fire with the hub's library hits, the catalogue rows,
     * each step and each action as they come (a bare function is `onInstant`); the promise resolves
     * with the answer once the model (or the deterministic layer) is done.
     */
    async ask(
      input: AskRequest,
      handlers?: AskHandlers | ((instant: InstantResults) => void),
      signal?: AbortSignal,
    ): Promise<AskResponse> {
      const on: AskHandlers =
        typeof handlers === 'function' ? { onInstant: handlers } : (handlers ?? {});
      const res = await doFetch(`${base}/ask?stream=1`, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json', accept: 'text/event-stream' },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok || !res.body) throw await failure(res);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let answer: AskResponse | undefined;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { events, rest } = parseSseChunk(buffer);
        buffer = rest;
        for (const e of events) {
          if (e.event === 'instant') on.onInstant?.(InstantResults.parse(JSON.parse(e.data)));
          else if (e.event === 'catalogue')
            on.onCatalogue?.(CatalogueSearch.parse(JSON.parse(e.data)));
          else if (e.event === 'progress') {
            const step = AskStep.safeParse(JSON.parse(e.data));
            if (step.success) on.onProgress?.(step.data);
          } else if (e.event === 'action') on.onAction?.(AskAction.parse(JSON.parse(e.data)));
          else if (e.event === 'answer') answer = AskResponse.parse(JSON.parse(e.data));
          else if (e.event === 'error') throw new HubError(502, 'ask_failed');
        }
      }
      if (!answer) throw new HubError(502, 'stream_ended');
      return answer;
    },

    /** Undoes a hub action by its own route; refuses a route outside `UNDO_PATH`. */
    async undo(action: AskAction): Promise<void> {
      if (!action.undo || !UNDO_PATH.test(action.undo.path)) throw new HubError(400, 'no_undo');
      const res = await doFetch(`${base}${action.undo.path}`, {
        method: action.undo.method,
        headers: { ...auth, accept: 'application/json' },
      });
      if (!res.ok) throw await failure(res);
    },

    async budget(scope: 'mine' | 'house' = 'mine'): Promise<Budget> {
      const res = await doFetch(`${base}/budget${scope === 'house' ? '?scope=house' : ''}`, {
        headers: { ...auth, accept: 'application/json' },
      });
      if (!res.ok) throw await failure(res);
      return Budget.parse(await res.json());
    },
  };
}
export type AskClient = ReturnType<typeof createAskClient>;
