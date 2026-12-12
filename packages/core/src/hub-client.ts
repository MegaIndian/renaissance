/**
 * hubClient: how the apps talk to the hub (ADR 0007 point 4). The apps send the Jellyfin token
 * they already hold; the hub turns it into a profile. Every answer is validated against the shapes
 * in `hub.ts`, so a hub of another version fails loudly instead of rendering nonsense.
 */
import { z } from 'zod';

import {
  AddedBy,
  AlreadyHere,
  AlreadyRequested,
  CatalogueSearch,
  CollectionItem,
  Discover,
  ErrorLogRow,
  HubEvent,
  MusicRequest,
  Profile,
  TagsAnswer,
} from './hub';
import type { ClientErrorReport, DiscoverHide, DiscoverInput } from './hub';
import type { HubEvent as HubEventT, NewRequest } from './hub';
import { trimTrailingSlashes } from './url';

export interface HubClientOptions {
  /** The hub's base URL, for example `http://localhost:8787`. */
  url: string;
  /** The caller's Jellyfin access token; absent means unauthenticated calls only. */
  token?: string;
  fetch?: typeof fetch;
}

export class HubError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message?: string) {
    super(message ?? `${code} (${status})`);
    this.name = 'HubError';
    this.status = status;
    this.code = code;
  }
}

/** Splits one `text/event-stream` chunk stream into parsed events; exported for tests. */
export function parseSseChunk(buffer: string): {
  events: { event: string; data: string }[];
  rest: string;
} {
  const events: { event: string; data: string }[] = [];
  let rest = buffer;
  let index = rest.indexOf('\n\n');
  while (index !== -1) {
    const block = rest.slice(0, index);
    rest = rest.slice(index + 2);
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (data.length > 0) events.push({ event, data: data.join('\n') });
    index = rest.indexOf('\n\n');
  }
  return { events, rest };
}

export function createHubClient(options: HubClientOptions) {
  const base = trimTrailingSlashes(options.url);
  const doFetch = options.fetch ?? fetch;

  function headers(json = false): Record<string, string> {
    const h: Record<string, string> = { accept: 'application/json' };
    if (json) h['content-type'] = 'application/json';
    if (options.token) h.authorization = `Bearer ${options.token}`;
    return h;
  }

  async function call<T>(
    schema: z.ZodType<T>,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const init: RequestInit = { method, headers: headers(body !== undefined) };
    if (body !== undefined) init.body = JSON.stringify(body);
    if (signal) init.signal = signal;
    const res = await doFetch(`${base}${path}`, init);
    if (!res.ok) {
      let code = 'http_error';
      let message: string | undefined;
      try {
        const parsed = (await res.json()) as { error?: string; message?: string };
        if (typeof parsed.error === 'string') code = parsed.error;
        if (typeof parsed.message === 'string') message = parsed.message;
      } catch {
        /* a body that is not JSON keeps the generic code */
      }
      throw new HubError(res.status, code, message);
    }
    if (res.status === 204) return schema.parse(undefined);
    return schema.parse(await res.json());
  }

  return {
    url: base,
    /** Typeahead (F61): abortable, so the app drops the answer to letters already replaced. */
    /**
     * `marks: false`: the caller marks the rows already in the library itself (the web app holds
     * the whole library), so the hub skips its Jellyfin lookups and answers sooner.
     */
    catalogueSearch: (
      q: string,
      signal?: AbortSignal,
      options: { full?: boolean; marks?: boolean } = {},
    ) =>
      call(
        CatalogueSearch,
        'GET',
        `/catalogue/search?q=${encodeURIComponent(q)}${options.full ? '&full=1' : ''}${options.marks === false ? '&marks=0' : ''}`,
        undefined,
        signal,
      ),
    /** Discover (F88): songs like the ones played most, new releases, the chart. */
    discover: (input: DiscoverInput) => call(Discover, 'POST', '/discover', input),
    /** A thumbs-down: the song stays out of Discover for this profile. */
    hideSong: (input: DiscoverHide) => call(z.undefined(), 'POST', '/discover/hide', input),
    /** Mood and energy tags for every library song the hub has tagged so far. */
    tags: () => call(TagsAnswer, 'GET', '/tags'),
    /** Problems the player hit, kept on the hub's error log. */
    reportErrors: (report: ClientErrorReport) => call(z.undefined(), 'POST', '/log', report),
    /** The error log, newest first: the player's and the hub's own problems. */
    errorLog: (limit = 200) => call(ErrorLogRow.array(), 'GET', `/log?limit=${limit}`),
    /** The profile the hub answers this token as; `role` says whether "Whole house" is offered. */
    me: () => call(Profile, 'GET', '/me'),
    /**
     * The caller's own requests and the ones they watch, newest first; `house` is every profile's
     * (admins only: the hub answers 403 to anyone else).
     */
    requests: (scope: 'mine' | 'house' = 'mine') =>
      call(MusicRequest.array(), 'GET', scope === 'house' ? '/requests?scope=house' : '/requests'),
    request: (id: string) => call(MusicRequest, 'GET', `/requests/${encodeURIComponent(id)}`),
    /** A new request (201), the one already on its way (`alreadyRequested`), or the item already on the server. */
    createRequest: (input: NewRequest) =>
      call(MusicRequest.or(AlreadyHere).or(AlreadyRequested), 'POST', '/requests', input),
    /**
     * The caller's collection, newest first (F86); `house` is every profile's (admins only: the
     * hub answers 403 to anyone else).
     */
    collection: (scope: 'mine' | 'house' = 'mine') =>
      call(
        CollectionItem.array(),
        'GET',
        scope === 'house' ? '/collection?scope=house' : '/collection',
      ),
    /** Who else in the house brought each item onto the server with a request (F87). */
    addedBy: () => call(AddedBy.array(), 'GET', '/collection/added-by'),
    /** Files a Jellyfin item the server already has: instant; 404 `not_in_library` otherwise. */
    addToCollection: (item: string) => call(CollectionItem, 'POST', '/collection', { item }),
    /** Takes one of the caller's own rows out; the file stays on the server. */
    removeFromCollection: (id: number) => call(CollectionItem, 'DELETE', `/collection/${id}`),
    cancelRequest: (id: string) =>
      call(MusicRequest, 'DELETE', `/requests/${encodeURIComponent(id)}`),
    retryRequest: (id: string) =>
      call(MusicRequest, 'POST', `/requests/${encodeURIComponent(id)}/retry`),
    /**
     * `GET /events`: request status changes and "Ready" for the caller, or every profile's request
     * changes with `house` (admins only). Returns a stop function.
     */
    events(
      onEvent: (event: HubEventT) => void,
      onError?: (error: unknown) => void,
      scope: 'mine' | 'house' = 'mine',
    ): () => void {
      const controller = new AbortController();
      void (async () => {
        try {
          const res = await doFetch(`${base}/events${scope === 'house' ? '?scope=house' : ''}`, {
            headers: { ...headers(), accept: 'text/event-stream' },
            signal: controller.signal,
          });
          if (!res.ok || !res.body) throw new HubError(res.status, 'http_error');
          await readSse(res.body, (_event, data) => {
            const parsed = HubEvent.safeParse(JSON.parse(data));
            if (parsed.success) onEvent(parsed.data);
          });
        } catch (error) {
          if (!controller.signal.aborted) onError?.(error);
        }
      })();
      return () => controller.abort();
    },
  };
}

export type HubClient = ReturnType<typeof createHubClient>;

async function readSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const { events, rest } = parseSseChunk(buffer);
    buffer = rest;
    for (const e of events) onEvent(e.event, e.data);
  }
}
