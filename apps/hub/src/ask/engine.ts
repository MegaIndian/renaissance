/**
 * The intent engine (F76, ADR 0010). One model call per utterance, strict tools, and a grounding
 * check the model cannot talk its way past: every id, title and artist in an action must be in the
 * context the hub built (library search, catalogue lookup) or in the user's words. Deterministic
 * paths first: an exact library title match plays without the model and skips the catalogue; the
 * catalogue rows (the add path) are in every other answer; no key or no budget means the instant
 * layer and the catalogue alone, with `model: "off"`. The client is the Anthropic SDK, or the
 * recorded-answers replay (recorded.ts) when `RENAISSANCE_ASK_RECORDED` names a fixture folder.
 *
 * The tool boundary: an action may only name an id the hub put in this call's context (its own
 * library search with the caller's Jellyfin token, so another person's library never shows, and
 * the catalogue). Requests and rules are written as the caller; at most `MAX_ACTIONS` actions run
 * per answer; the budget holds the household cap and each person's daily calls.
 */
import type Anthropic from '@anthropic-ai/sdk';
import type { i18n as I18n } from 'i18next';

import type { CatalogueSearch, InstantResults, NewRequest, Profile } from '@renaissance/core';
import { askTools } from '@renaissance/core/ask';
import type { AskAction, AskResponse, AskStep } from '@renaissance/core/ask';
import { catalogs, createI18n } from '@renaissance/core/i18n';

import { LimiterBusyError } from '../catalogue/rate-limiter.js';
import { isSongTyped, relevantRows } from '../catalogue/relevance.js';
import { limitRows } from '../catalogue/service.js';
import type { CatalogueService } from '../catalogue/service.js';
import type { Stores } from '../db/index.js';
import type { JellyfinLibrary } from '../jellyfin/library.js';
import type { Logger } from '../log.js';
import type { RequestService } from '../requests/service.js';
import { COMMAND, COMMAND_END, normalize, typesGujarati } from '../text.js';
import type { BudgetMeter } from './budget.js';
import { NotRecordedError } from './recorded.js';
import { SYSTEM_PROMPT, userMessage } from './prompt.js';
import type { GroundingContext } from './prompt.js';
import { isToolName, toolDefinitions, toolInputs } from './tools.js';
import type { ToolInput, ToolName } from './tools.js';

/** The slice of the Anthropic client the engine uses; tests pass a fake. */
export interface ModelClient {
  messages: {
    create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>;
  };
}

export interface EngineDeps {
  client: ModelClient | undefined;
  model: string;
  budget: BudgetMeter;
  stores: Stores;
  library: JellyfinLibrary;
  catalogue: CatalogueService;
  requests: RequestService;
  log: Logger;
}

export interface AskInput {
  profile: Profile;
  token: string;
  text: string;
  language?: 'en' | 'gu';
  /**
   * Called as the answer takes shape (the streaming route sends each as an event): the library
   * hits, the catalogue rows, each step, and each action once it has run.
   */
  emit?: (event: AskEvent) => void;
}

export type AskEvent =
  | { event: 'instant'; data: InstantResults }
  | { event: 'catalogue'; data: CatalogueSearch }
  | { event: 'progress'; data: AskStep }
  | { event: 'action'; data: AskAction };

export const MAX_TOKENS = 1024;
/** Actions one answer may run; a model asking for more gets the rest refused (`too_many`). */
export const MAX_ACTIONS = 4;
/** Standing rules one person may hold; `set_rule` past it is refused (`too_many_rules`). */
export const MAX_RULES = 50;

/**
 * The language of the answer: Gujarati when the words are Gujarati (its script, or its words in
 * Latin letters) whatever the app's language; else the app's language, else the profile's.
 */
export function detectLanguage(
  text: string,
  asked: 'en' | 'gu' | undefined,
  profile: Profile,
): 'en' | 'gu' {
  if (typesGujarati(text)) return 'gu';
  return asked ?? profile.language;
}

/** "play X" / "X vagad" → "x": the title the words ask for, without the command around it. */
export function stripCommand(text: string): string {
  let words = normalize(text);
  // "can you please get me …": every leading command phrase goes, one after another.
  for (let m = COMMAND.exec(words); m && m[0].length < words.length; m = COMMAND.exec(words)) {
    words = words.slice(m[0].length).trim();
  }
  return words
    .replace(COMMAND_END, '')
    .replace(/\s+please$/, '')
    .trim();
}

/** "play X" / "X vagad" with X exactly a library track title: no model needed. */
export function exactTrack(text: string, instant: InstantResults) {
  const stripped = stripCommand(text);
  return instant.tracks.find((t) => normalize(t.title) === stripped);
}

/** Library hits for the raw words and for the stripped title, in one list, no duplicates. */
export function unionInstant(a: InstantResults, b: InstantResults): InstantResults {
  const merge = (x: InstantResults['tracks'], y: InstantResults['tracks']) => {
    const seen = new Set(x.map((h) => h.id));
    return [...x, ...y.filter((h) => !seen.has(h.id) && seen.add(h.id))];
  };
  return {
    tracks: merge(a.tracks, b.tracks),
    albums: merge(a.albums, b.albums),
    artists: merge(a.artists, b.artists),
  };
}

/** Two catalogue answers as one: the first's rows lead, the second's follow, each row once. */
export function mergeCatalogue(first: CatalogueSearch, second: CatalogueSearch): CatalogueSearch {
  const merge = <T extends { id: string }>(x: T[], y: T[]): T[] => {
    const seen = new Set(x.map((r) => r.id));
    return [...x, ...y.filter((r) => !seen.has(r.id) && seen.add(r.id))];
  };
  const merged: CatalogueSearch = {
    ...first,
    songs: merge(first.songs, second.songs),
    albums: merge(first.albums, second.albums),
    artists: merge(first.artists, second.artists),
    cached: first.cached && second.cached,
  };
  if (first.partial || second.partial) merged.partial = true;
  return merged;
}

const i18nByLanguage = new Map<'en' | 'gu', I18n>();
function t(language: 'en' | 'gu', key: string, values?: Record<string, unknown>): string {
  let instance = i18nByLanguage.get(language);
  if (!instance) {
    instance = createI18n(language, { catalogs });
    i18nByLanguage.set(language, instance);
  }
  return instance.t(key, values ?? {});
}

/** The ids the model may use, from the context of this call only. */
export function groundingIds(ctx: GroundingContext) {
  const tracks = new Set(ctx.instant.tracks.map((x) => x.id));
  const albums = new Set(ctx.instant.albums.map((x) => x.id));
  const artists = new Set(ctx.instant.artists.map((x) => x.id));
  const catalogue = new Map<
    string,
    { kind: 'song' | 'album' | 'artist'; title: string; artist: string }
  >();
  for (const s of ctx.catalogue?.songs ?? [])
    catalogue.set(s.id, { kind: 'song', title: s.title, artist: s.artist });
  for (const a of ctx.catalogue?.albums ?? [])
    catalogue.set(a.id, { kind: 'album', title: a.title, artist: a.artist });
  for (const a of ctx.catalogue?.artists ?? [])
    catalogue.set(a.id, { kind: 'artist', title: a.name, artist: a.name });
  return { tracks, albums, artists, catalogue };
}

/**
 * True when `needle`'s words appear in `haystack` in order and side by side ("lil wayne" in "get
 * me fireman by lil wayne"; "up" is not in "upbeat"). Words that normalize to nothing never match.
 */
export function hasWords(haystack: string, needle: string): boolean {
  const hay = normalize(haystack).split(' ').filter(Boolean);
  const want = normalize(needle).split(' ').filter(Boolean);
  if (want.length === 0) return false;
  for (let i = 0; i + want.length <= hay.length; i++)
    if (want.every((w, j) => hay[i + j] === w)) return true;
  return false;
}

export type Grounded =
  | { ok: true; tool: ToolName; input: ToolInput<ToolName> }
  | { ok: false; tool: string; reason: string };

/** Zod check, then the never-invent check. Pure, so the fixtures can hit every branch. */
export function ground(
  block: { name: string; input: unknown },
  ctx: GroundingContext,
  text: string,
): Grounded {
  if (!isToolName(block.name)) return { ok: false, tool: block.name, reason: 'unknown_tool' };
  const parsed = toolInputs[block.name].safeParse(block.input);
  if (!parsed.success) return { ok: false, tool: block.name, reason: 'invalid_input' };
  const ids = groundingIds(ctx);
  const input = parsed.data;
  switch (block.name) {
    case 'play': {
      const p = input as ToolInput<'play'>;
      const set = p.kind === 'track' ? ids.tracks : p.kind === 'album' ? ids.albums : ids.artists;
      if (!set.has(p.itemId)) return { ok: false, tool: block.name, reason: 'ungrounded_id' };
      break;
    }
    case 'queue':
    case 'make_playlist': {
      const q = input as ToolInput<'queue'>;
      if (!q.trackIds.every((id) => ids.tracks.has(id)))
        return { ok: false, tool: block.name, reason: 'ungrounded_id' };
      break;
    }
    case 'request': {
      const r = input as ToolInput<'request'>;
      if (r.catalogueId) {
        // Only a song or album row can be requested; the request is built from that row alone.
        const entry = ids.catalogue.get(r.catalogueId);
        if (!entry || entry.kind === 'artist')
          return { ok: false, tool: block.name, reason: 'ungrounded_id' };
        break;
      }
      const inWords = hasWords(text, r.title) && hasWords(text, r.artist);
      const inCatalogue = [...ids.catalogue.values()].some(
        (e) =>
          e.kind !== 'artist' &&
          normalize(e.title) === normalize(r.title) &&
          normalize(e.artist) === normalize(r.artist),
      );
      if (!inWords && !inCatalogue)
        return { ok: false, tool: block.name, reason: 'ungrounded_name' };
      break;
    }
    case 'explain': {
      const e = input as ToolInput<'explain'>;
      const known =
        ids.tracks.has(e.subjectId) ||
        ids.albums.has(e.subjectId) ||
        ids.artists.has(e.subjectId) ||
        ids.catalogue.has(e.subjectId);
      if (!known) return { ok: false, tool: block.name, reason: 'ungrounded_id' };
      break;
    }
    case 'set_rule': {
      // The rule is stored in the user's words: the model may only shorten them.
      const s = input as ToolInput<'set_rule'>;
      if (!hasWords(text, s.text)) (input as { text: string }).text = text.trim().slice(0, 200);
      break;
    }
    default:
      break;
  }
  return { ok: true, tool: block.name, input };
}

export function createEngine(deps: EngineDeps) {
  const { stores, library, catalogue, requests, budget, log } = deps;

  function describe(
    ctx: GroundingContext,
    id: string,
  ): { title: string; artist?: string } | undefined {
    const hit = [...ctx.instant.tracks, ...ctx.instant.albums, ...ctx.instant.artists].find(
      (x) => x.id === id,
    );
    if (hit) return hit.artist ? { title: hit.title, artist: hit.artist } : { title: hit.title };
    const song = ctx.catalogue?.songs.find((s) => s.id === id);
    if (song) return { title: song.title, artist: song.artist };
    const album = ctx.catalogue?.albums.find((a) => a.id === id);
    if (album) return { title: album.title, artist: album.artist };
    const artist = ctx.catalogue?.artists.find((a) => a.id === id);
    return artist ? { title: artist.name } : undefined;
  }

  async function execute(
    grounded: Extract<Grounded, { ok: true }>,
    ctx: GroundingContext,
    input: AskInput,
    language: 'en' | 'gu',
  ): Promise<AskAction> {
    const { tool } = grounded;
    switch (tool) {
      case 'search_library': {
        const { query } = grounded.input as ToolInput<'search_library'>;
        const result = await library.search(input.token, query);
        const count = result.tracks.length + result.albums.length + result.artists.length;
        return {
          tool,
          input: grounded.input,
          ranBy: 'hub',
          result,
          undoable: false,
          summary: t(language, 'answer.hub.summary.searchLibrary', { query, count }),
        };
      }
      case 'lookup_catalogue': {
        const { query, kind } = grounded.input as ToolInput<'lookup_catalogue'>;
        const full = await catalogue.search(query);
        const result: CatalogueSearch = {
          ...full,
          songs: kind === 'any' || kind === 'song' ? full.songs : [],
          albums: kind === 'any' || kind === 'album' ? full.albums : [],
          artists: kind === 'any' || kind === 'artist' ? full.artists : [],
        };
        const count = result.songs.length + result.albums.length + result.artists.length;
        return {
          tool,
          input: grounded.input,
          ranBy: 'hub',
          result,
          undoable: false,
          summary: t(language, 'answer.hub.summary.lookupCatalogue', { query, count }),
        };
      }
      case 'request': {
        const r = grounded.input as ToolInput<'request'>;
        const song = ctx.catalogue?.songs.find((s) => s.id === r.catalogueId);
        const album = ctx.catalogue?.albums.find((a) => a.id === r.catalogueId);
        // ground() let a catalogue id through only for a song or album row; never anything else.
        if (r.catalogueId && !song && !album)
          throw new Error('catalogue id is not a song or album');
        const newRequest: NewRequest = { kind: r.kind, title: r.title, artist: r.artist };
        if (song) {
          newRequest.kind = 'track';
          newRequest.title = song.title;
          newRequest.artist = song.artist;
          if (song.recordingId) newRequest.recordingId = song.recordingId;
          if (song.releaseGroupId) newRequest.releaseGroupId = song.releaseGroupId;
          if (song.releaseId) newRequest.releaseId = song.releaseId;
          if (song.artistId) newRequest.artistId = song.artistId;
          if (song.duration !== undefined) newRequest.duration = song.duration;
          if (song.album) newRequest.album = song.album;
        } else if (album) {
          newRequest.kind = 'album';
          newRequest.title = album.title;
          newRequest.artist = album.artist;
          if (album.releaseGroupId) newRequest.releaseGroupId = album.releaseGroupId;
          if (album.artistId) newRequest.artistId = album.artistId;
        }
        const created = await requests.create(input.profile, newRequest, { needsFetching: true });
        if (created.kind === 'unavailable') {
          // Nothing here can fetch it: the card says so, and there is nothing to undo (judge C).
          return {
            tool,
            input: grounded.input,
            ranBy: 'hub',
            result: { notFetchable: true },
            undoable: false,
            summary: t(language, 'answer.hub.summary.cannotFetch', {
              title: newRequest.title,
              artist: newRequest.artist,
            }),
          };
        }
        if (created.kind === 'duplicate') {
          // Someone already asked: nothing new to undo. The asker is a watcher now (design W).
          const mine = created.request.requestedBy === input.profile.id;
          return {
            tool,
            input: grounded.input,
            ranBy: 'hub',
            result: { alreadyRequested: true, request: created.request },
            undoable: false,
            summary: t(
              language,
              mine
                ? 'answer.hub.summary.alreadyRequestedMine'
                : 'answer.hub.summary.alreadyRequested',
              {
                title: created.request.title,
                artist: created.request.artist,
                name: created.request.requestedByName,
              },
            ),
          };
        }
        if (created.kind === 'already') {
          return {
            tool,
            input: grounded.input,
            ranBy: 'hub',
            result: created.already,
            // The collection is not stored until F86: nothing was written, nothing to undo.
            undoable: false,
            summary: t(language, 'answer.hub.summary.alreadyHere', {
              title: created.already.item.title,
              artist: created.already.item.artist,
            }),
          };
        }
        return {
          tool,
          input: grounded.input,
          ranBy: 'hub',
          result: created.request,
          undoable: true,
          undo: { method: 'DELETE', path: `/requests/${created.request.id}` },
          summary: t(language, 'answer.hub.summary.requested', {
            title: created.request.title,
            artist: created.request.artist,
          }),
        };
      }
      case 'set_rule': {
        const { text } = grounded.input as ToolInput<'set_rule'>;
        if (stores.rules.list(input.profile.id).length >= MAX_RULES) throw new TooManyRules();
        const rule = stores.rules.add(input.profile.id, text);
        return {
          tool,
          input: grounded.input,
          ranBy: 'hub',
          result: rule,
          undoable: true,
          undo: { method: 'DELETE', path: `/rules/${rule.id}` },
          summary: t(language, 'answer.hub.summary.ruleSaved', { text }),
        };
      }
      case 'explain': {
        const { subjectId } = grounded.input as ToolInput<'explain'>;
        const subject = describe(ctx, subjectId);
        const source = sourceUrl(subjectId);
        return {
          tool,
          input: grounded.input,
          ranBy: 'hub',
          // The facts the hub holds for it (kind, artist, album, year, length), for the card.
          result: { subject, facts: factsAbout(ctx, subjectId), source },
          undoable: false,
          summary: t(language, 'answer.hub.summary.explain', { title: subject?.title ?? '' }),
        };
      }
      // App-side actions are worded before they run (imperative) and carry the past-tense line
      // the app shows once it has done them (design G): the hub never claims something played.
      case 'play': {
        const { itemId } = grounded.input as ToolInput<'play'>;
        const subject = describe(ctx, itemId);
        return {
          tool,
          input: grounded.input,
          ranBy: 'app',
          undoable: true,
          summary: t(language, 'answer.hub.summary.play', { title: subject?.title ?? '' }),
          doneSummary: t(language, 'answer.hub.summary.played', { title: subject?.title ?? '' }),
        };
      }
      case 'queue': {
        const { trackIds } = grounded.input as ToolInput<'queue'>;
        return {
          tool,
          input: grounded.input,
          ranBy: 'app',
          undoable: true,
          summary: t(language, 'answer.hub.summary.queue', { count: trackIds.length }),
          doneSummary: t(language, 'answer.hub.summary.queued', { count: trackIds.length }),
        };
      }
      case 'make_playlist': {
        const { name, trackIds } = grounded.input as ToolInput<'make_playlist'>;
        return {
          tool,
          input: grounded.input,
          ranBy: 'app',
          undoable: true,
          summary: t(language, 'answer.hub.summary.playlist', { name, count: trackIds.length }),
          doneSummary: t(language, 'answer.hub.summary.playlistMade', {
            name,
            count: trackIds.length,
          }),
        };
      }
    }
  }

  return {
    async ask(input: AskInput): Promise<AskResponse> {
      const language = detectLanguage(input.text, input.language, input.profile);
      const base = { language, rejected: [] as AskResponse['rejected'], tools: [...askTools] };
      const emit = input.emit ?? (() => undefined);
      emit({ event: 'progress', data: 'library' });
      // The instant layer: the words as typed and the title inside them ("play carefree",
      // "carefree vagad"), so a command around a library title still finds it.
      const empty: InstantResults = { tracks: [], albums: [], artists: [] };
      const searchLibrary = (words: string): Promise<InstantResults> =>
        library.search(input.token, words).catch((error: unknown) => {
          log.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'instant layer failed',
          );
          return empty;
        });
      const stripped = stripCommand(input.text);
      const [raw, byTitle] = await Promise.all([
        searchLibrary(input.text),
        stripped && stripped !== normalize(input.text) ? searchLibrary(stripped) : empty,
      ]);
      const instant = unionInstant(raw, byTitle);
      emit({ event: 'instant', data: instant });

      // Deterministic first (ADR 0007 point 3): an exact title in the library plays at once, and
      // the catalogue is not asked (one MusicBrainz slot saved per such ask).
      const exact = exactTrack(input.text, instant);
      if (exact) {
        const play: AskAction = {
          tool: 'play',
          input: { itemId: exact.id, kind: 'track' },
          ranBy: 'app',
          undoable: true,
          summary: t(language, 'answer.hub.summary.play', { title: exact.title }),
          doneSummary: t(language, 'answer.hub.summary.played', { title: exact.title }),
        };
        emit({ event: 'action', data: play });
        return {
          ...base,
          model: 'off',
          reason: 'deterministic',
          instant,
          actions: [play],
          why: t(language, 'answer.hub.why.exact', { title: exact.title }),
        };
      }
      emit({ event: 'progress', data: 'catalogue' });
      // The catalogue rows are the add path with or without the model (design A). They are asked
      // about the title inside the words ("get me fireman by lil wayne" asks about "fireman lil
      // wayne"), and the rows that do not answer those words are pruned (design Q). When the
      // MusicBrainz queue is full the Deezer rows stand in rather than nothing.
      // The words as typed too, when a command was stripped: "play that funky music" is a title
      // as well as a command, and the catalogue for the whole phrase finds Wild Cherry where the
      // stripped "that funky music" finds another song first (functionality V). The rows for the
      // whole phrase lead, the rest follow without duplicates.
      const query = stripCommand(input.text) || input.text;
      const who = { owner: input.profile.id };
      const lookup = (words: string): Promise<CatalogueSearch | undefined> =>
        catalogue.search(words, who).catch(async (error: unknown) => {
          // The queue is full, or MusicBrainz is over its share (503 past the client's retries)
          // or down: the Deezer rows stand in, marked partial, rather than an empty panel. When
          // none of them is the song typed they are other versions, and the answer says so
          // (`busy`), so the app offers no primary Add on a radio edit or a live take and shows
          // the "catalogue was busy" line instead (functionality Y, design AM).
          if (!(error instanceof LimiterBusyError)) {
            log.warn(
              { error: error instanceof Error ? error.message : String(error) },
              'catalogue lookup failed; answering from the typeahead rows',
            );
          }
          const fast = await catalogue.search(words, { ...who, fast: true }).catch(() => undefined);
          if (!fast || isSongTyped(words, fast)) return fast;
          const { pending: _pending, ...rows } = fast;
          return { ...rows, busy: true, exact: false };
        });
      // The phrase as typed is looked up when one word was stripped ("play that funky music"):
      // "can you please get me …" is never part of a title, and a whole sentence sent to
      // MusicBrainz costs seconds and lists the rows that merely name the artist first.
      const typed = normalize(input.text);
      const oneWordCommand =
        query !== typed && typed.split(' ').length === query.split(' ').length + 1;
      const [forTitle, forPhrase] = await Promise.all([
        lookup(query),
        oneWordCommand ? lookup(input.text) : Promise.resolve(undefined),
      ]);
      // Merged, the rows are pruned and ordered for the title once more, so a phrase row that only
      // names the artist ("Lil Wayne Fireman" by DJ Symphony) goes when the song by the artist is
      // there; the title lookup's own rows, already pruned for these words, are never taken away.
      // The merge is cut to the row limits like any one answer (functionality AB).
      const merged =
        forPhrase && forTitle
          ? limitRows(
              mergeCatalogue(relevantRows(query, mergeCatalogue(forPhrase, forTitle)), forTitle),
            )
          : (forTitle ?? forPhrase);
      const cat: CatalogueSearch | undefined = merged
        ? { ...merged, exact: !merged.busy && isSongTyped(query, merged) }
        : undefined;
      const withCatalogue = cat ? { catalogue: cat } : {};
      if (cat) emit({ event: 'catalogue', data: cat });
      // Without a key (and no recorded answers) the model is off: the rows and hits stand alone.
      if (!deps.client || !budget.enabled())
        return {
          ...base,
          ...withCatalogue,
          model: 'off',
          reason: 'no_key',
          instant,
          actions: [],
          // The Ask answer says the assistant is off; the rows and the library hits still stand.
          why: t(language, 'answer.hub.why.off'),
        };
      const reservation = budget.reserve(input.profile.id);
      if (reservation === 'budget' || reservation === 'daily_limit')
        return {
          ...base,
          ...withCatalogue,
          model: 'off',
          reason: reservation,
          instant,
          actions: [],
          why: t(
            language,
            reservation === 'budget' ? 'answer.hub.why.budget' : 'answer.hub.why.dailyLimit',
          ),
        };

      const ctx: GroundingContext = {
        profile: input.profile,
        language,
        instant,
        catalogue: cat,
        rules: stores.rules.list(input.profile.id),
      };
      emit({ event: 'progress', data: 'thinking' });
      let message: Anthropic.Message;
      try {
        message = await deps.client.messages.create({
          model: deps.model,
          max_tokens: MAX_TOKENS,
          system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
          tools: toolDefinitions,
          tool_choice: { type: 'auto' },
          output_config: { effort: 'low' },
          messages: [{ role: 'user', content: userMessage(ctx, input.text) }],
        });
      } catch (error) {
        reservation.release();
        const notRecorded = error instanceof NotRecordedError;
        if (!notRecorded)
          log.error(
            { kind: 'ask', error: error instanceof Error ? error.message : String(error) },
            'model call failed',
          );
        return {
          ...base,
          ...withCatalogue,
          model: deps.model,
          reason: notRecorded ? 'not_recorded' : 'error',
          instant,
          actions: [],
          why: t(language, notRecorded ? 'answer.hub.why.notRecorded' : 'answer.hub.why.error'),
        };
      }
      const usage = budget.record(input.profile.id, message.usage, reservation);
      const usageOut = {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        costUsd: usage.costUsd,
      };
      if (message.stop_reason === 'refusal') {
        return {
          ...base,
          ...withCatalogue,
          model: deps.model,
          reason: 'refusal',
          instant,
          actions: [],
          why: t(language, 'answer.hub.why.refusal'),
          usage: usageOut,
        };
      }
      const actions: AskAction[] = [];
      let why = '';
      for (const block of message.content) {
        if (block.type === 'text') {
          const line =
            block.text
              .trim()
              .split('\n')
              .find((l) => l.trim().length > 0) ?? '';
          if (!why) why = line.slice(0, 200);
        } else if (block.type === 'tool_use') {
          if (actions.length >= MAX_ACTIONS) {
            base.rejected.push({ tool: block.name, reason: 'too_many' });
            continue;
          }
          const grounded = ground({ name: block.name, input: block.input }, ctx, input.text);
          if (!grounded.ok) {
            base.rejected.push({ tool: grounded.tool, reason: grounded.reason });
            log.warn({ tool: grounded.tool, reason: grounded.reason }, 'tool call rejected');
            continue;
          }
          if (actions.length === 0) emit({ event: 'progress', data: 'acting' });
          try {
            const action = await execute(grounded, ctx, input, language);
            actions.push(action);
            emit({ event: 'action', data: action });
          } catch (error) {
            base.rejected.push({
              tool: grounded.tool,
              reason: error instanceof TooManyRules ? 'too_many_rules' : 'failed',
            });
            log.error(
              {
                tool: grounded.tool,
                error: error instanceof Error ? error.message : String(error),
              },
              'action failed',
            );
          }
        }
      }
      why = hubLine(why, actions, base.rejected, { instant, catalogue: cat }, language);
      return {
        ...base,
        ...withCatalogue,
        model: deps.model,
        instant,
        actions,
        why,
        usage: usageOut,
      };
    },
  };
}
export type Engine = ReturnType<typeof createEngine>;

/** Results a search action found: library hits or catalogue rows. */
export function resultCount(action: AskAction): number | undefined {
  if (action.tool !== 'search_library' && action.tool !== 'lookup_catalogue') return undefined;
  const r = (action.result ?? {}) as Record<string, unknown>;
  const keys =
    action.tool === 'search_library'
      ? ['tracks', 'albums', 'artists']
      : ['songs', 'albums', 'artists'];
  return keys.reduce((n, k) => n + (Array.isArray(r[k]) ? (r[k] as unknown[]).length : 0), 0);
}

/**
 * The answer's line. The model's line speaks for its actions, so the hub's own line stands when
 * the model's could claim what did not happen: every call refused ("Playing last night's song"),
 * a request that was not written (already here, already on its way, nothing can fetch it), or a
 * search that found nothing ("Here are Lil Wayne's albums" over no rows). The hub's line says why,
 * by cause: a refused tool is not a misspelling, and a limit is not "nothing matches" (judge E, F).
 */
export function hubLine(
  modelLine: string,
  actions: AskAction[],
  rejected: AskResponse['rejected'],
  found: { instant: InstantResults; catalogue: CatalogueSearch | undefined },
  language: 'en' | 'gu',
): string {
  if (actions.length > 0) {
    // Some calls refused: the line may speak for them ("Playing last night's song"); the cards
    // and the "left out" line say what happened instead.
    if (rejected.length > 0) return '';
    const notWritten = (a: AskAction) => a.tool === 'request' && !a.undoable;
    if (actions.some(notWritten)) {
      if (!actions.every(notWritten)) return '';
      return actions.some((a) => (a.result as { notFetchable?: boolean }).notFetchable)
        ? t(language, 'answer.hub.why.cannotFetch')
        : '';
    }
    const searches = actions.map(resultCount);
    if (searches.every((n) => n === 0)) {
      const first = actions[0]!;
      const query = typeof first.input.query === 'string' ? first.input.query : '';
      const kind = typeof first.input.kind === 'string' ? first.input.kind : 'any';
      return first.tool === 'search_library'
        ? t(language, 'answer.hub.why.libraryEmpty', { query })
        : t(language, `answer.hub.why.catalogueEmpty.${kind}`, { query });
    }
    return modelLine;
  }
  if (modelLine && rejected.length === 0) return modelLine;
  const reasons = new Set(rejected.map((r) => r.reason));
  if (reasons.has('too_many_rules'))
    return t(language, 'answer.hub.why.tooManyRules', { count: MAX_RULES });
  if (reasons.has('failed')) return t(language, 'answer.hub.why.failed');
  if (reasons.has('unknown_tool')) return t(language, 'answer.hub.why.cannotDo');
  if (reasons.has('ungrounded_id') || reasons.has('ungrounded_name'))
    return t(language, 'answer.hub.why.notFound');
  if (reasons.has('invalid_input')) return t(language, 'answer.hub.why.unclear');
  const anything =
    found.instant.tracks.length + found.instant.albums.length + found.instant.artists.length > 0 ||
    (found.catalogue?.songs.length ?? 0) + (found.catalogue?.albums.length ?? 0) > 0;
  return t(language, anything ? 'answer.hub.why.matches' : 'answer.hub.why.nothing');
}

/** What the hub knows about an explain subject, from this call's context only (judge I). */
export interface ExplainFacts {
  kind: 'track' | 'album' | 'artist' | 'song';
  title: string;
  artist?: string;
  album?: string;
  year?: number;
  /** Seconds. */
  duration?: number;
  inLibrary: boolean;
}

export function factsAbout(ctx: GroundingContext, id: string): ExplainFacts | undefined {
  const hit = [...ctx.instant.tracks, ...ctx.instant.albums, ...ctx.instant.artists].find(
    (x) => x.id === id,
  );
  if (hit) {
    const facts: ExplainFacts = { kind: hit.kind, title: hit.title, inLibrary: true };
    if (hit.artist && hit.kind !== 'artist') facts.artist = hit.artist;
    if (hit.album) facts.album = hit.album;
    if (hit.duration !== undefined) facts.duration = hit.duration;
    return facts;
  }
  const song = ctx.catalogue?.songs.find((x) => x.id === id);
  if (song) {
    const facts: ExplainFacts = {
      kind: 'song',
      title: song.title,
      artist: song.artist,
      inLibrary: !!song.libraryId,
    };
    if (song.album) facts.album = song.album;
    if (song.year !== undefined) facts.year = song.year;
    if (song.duration !== undefined) facts.duration = song.duration;
    return facts;
  }
  const album = ctx.catalogue?.albums.find((x) => x.id === id);
  if (album) {
    const facts: ExplainFacts = {
      kind: 'album',
      title: album.title,
      artist: album.artist,
      inLibrary: !!album.libraryId,
    };
    if (album.year !== undefined) facts.year = album.year;
    return facts;
  }
  const artist = ctx.catalogue?.artists.find((x) => x.id === id);
  return artist ? { kind: 'artist', title: artist.name, inLibrary: false } : undefined;
}

class TooManyRules extends Error {}

/** Where a catalogue id comes from, for the explain card's link; library ids have none. */
export function sourceUrl(id: string): string | undefined {
  const [source, kind, key] = id.split(':');
  if (!kind || !key || !/^[A-Za-z0-9-]+$/.test(key)) return undefined;
  if (source === 'mb' && ['recording', 'release-group', 'artist'].includes(kind))
    return `https://musicbrainz.org/${kind}/${key}`;
  if (source === 'dz' && ['track', 'album', 'artist'].includes(kind))
    return `https://www.deezer.com/${kind}/${key}`;
  return undefined;
}
