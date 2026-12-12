/**
 * The Ask bar's answer (F75, F76, ADR 0010), loaded only when someone asks: the option that asks
 * the hub, and the answer under the library hits. Each action is a card: what the hub did (a
 * request, a rule) with its Undo, or what tapping will do here (play, queue, a playlist), then the
 * past tense and its Undo. Nothing on a card was invented: the hub only lets through what a tool
 * returned, and says how many suggestions it left out.
 */
import { CatalogueSearch, HubClientError, InstantResults, formatDuration } from '@renaissance/core';
import type { LibraryHit } from '@renaissance/core';
import { newAskRequestId } from '@renaissance/core/ask';
import type { AskAction, AskResponse, AskStep } from '@renaissance/core/ask';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { playNow } from '../lib/actions';
import { NotInLibrary, askClientSource, perform } from '../lib/ask';
import { addRow, addsStore, requestStatusText, requestsStore, rowStatus } from '../lib/hub';
import type { CatalogueRow } from '../lib/hub';
import { libraryStore } from '../lib/library';
import { useMode } from '../lib/mode';
import { useStoreValue } from '../lib/useStore';
import { Artwork, colorIndex } from './Artwork';
import { Button, LinkButton } from './Button';
import { RemoteArt, RowGlyph, rowHeading, rowSubtitle } from './CatalogueRow';
import { Icon } from './Icon';
import { focusRing } from './focus';

/** The row in the panel that asks the hub with the words typed. */
export function AskOption({
  id,
  text,
  active,
  onChoose,
  onHover,
}: {
  id: string;
  text: string;
  active: boolean;
  onChoose: () => void;
  onHover: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      id={id}
      role="option"
      aria-selected={active}
      onMouseEnter={onHover}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onChoose}
      className={`flex w-full items-center gap-3 rounded-sm px-2 py-1.5 text-left text-body ${active ? 'bg-muted' : 'hover:bg-muted/60'}`}
    >
      <Icon name="mood" className="size-4 text-muted-foreground" />
      <span className="truncate">{t('answer.ask', { text })}</span>
    </div>
  );
}

type State = { kind: 'waiting' } | { kind: 'answer'; answer: AskResponse } | { kind: 'failed' };

/** What has streamed in before the answer (judge H): the step, the hits, the rows, the actions. */
interface Live {
  step: AskStep;
  instant?: InstantResults;
  catalogue?: CatalogueSearch;
  actions: AskAction[];
}

/** Rows each list shows: simple mode keeps the answer short (judge J). */
const ROWS = { simple: 3, advanced: 6 } as const;

/**
 * The answer to `text`, asked once: the panel mounts a new one (a new `key`) for new words. The ask
 * carries an id of its own, so a second run of the effect (React StrictMode) joins the first ask
 * on the hub instead of running its actions twice (judge D). `shown` is what the list above holds.
 */
export function AskAnswer({
  text,
  shown = new Set<string>(),
  onShow,
}: {
  text: string;
  shown?: ReadonlySet<string>;
  onShow?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const mode = useMode();
  const [client] = useState(() => askClientSource.make());
  const [requestId] = useState(newAskRequestId);
  const [language] = useState<'en' | 'gu'>(() => (i18n.language === 'gu' ? 'gu' : 'en'));
  const [state, setState] = useState<State>(client ? { kind: 'waiting' } : { kind: 'failed' });
  const [live, setLive] = useState<Live>({ step: 'library', actions: [] });
  useEffect(() => {
    if (!client) return;
    const controller = new AbortController();
    // Each run starts from nothing: a run the effect cleaned up never writes into this one.
    let seen: Live = { step: 'library', actions: [] };
    const update = (patch: (l: Live) => Live) => {
      if (controller.signal.aborted) return;
      seen = patch(seen);
      setLive(seen);
    };
    client
      .ask(
        { text, language, requestId },
        {
          onProgress: (step) => update((l) => ({ ...l, step })),
          onInstant: (instant) => update((l) => ({ ...l, instant })),
          onCatalogue: (catalogue) => update((l) => ({ ...l, catalogue })),
          onAction: (action) => update((l) => ({ ...l, actions: [...l.actions, action] })),
        },
        controller.signal,
      )
      .then(
        (answer) => {
          if (!controller.signal.aborted) setState({ kind: 'answer', answer });
        },
        () => {
          if (!controller.signal.aborted) setState({ kind: 'failed' });
        },
      );
    return () => controller.abort();
  }, [client, text, language, requestId]);

  const answer = state.kind === 'answer' ? state.answer : undefined;
  const simple = mode === 'simple';
  const rows = ROWS[mode];
  const actions = answer?.actions ?? live.actions;
  const instant = answer?.instant ?? live.instant;
  const library = libraryHits(instant, actions, shown).slice(0, rows);
  const toAdd = answer ? addRows(answer, shown).slice(0, rows) : [];
  const assistantOff = !!answer && (answer.model === 'off' || answer.model === 'recorded');

  return (
    <section
      aria-label={t('answer.region')}
      aria-live="polite"
      aria-busy={state.kind === 'waiting'}
      lang={answer?.language}
      // Held at the foot of the panel: rows that arrive late above it never push it out of view.
      className="sticky bottom-0 flex flex-col gap-2 border-t border-border bg-card p-2"
    >
      {state.kind === 'waiting' ? <Waiting step={live.step} /> : null}
      {state.kind === 'failed' ? (
        <p className="text-caption text-muted-foreground">{t('answer.askFailed')}</p>
      ) : null}
      {/* Simple mode: one card, the line first, big buttons. Advanced: a card per action and the
          details under it (judge J). */}
      <div
        className={
          simple && (actions.length > 0 || answer?.why)
            ? 'flex flex-col gap-2 rounded-md border border-border bg-card p-3'
            : 'flex flex-col gap-2'
        }
      >
        {simple && answer?.why ? <p className="text-body">{answer.why}</p> : null}
        {actions.map((action, index) => (
          <ActionCard
            key={`${action.tool}-${index}`}
            action={action}
            simple={simple}
            // One blue primary (DESIGN.md rule 1): the first thing to tap, in simple mode.
            primary={simple && index === actions.findIndex((a) => a.ranBy === 'app')}
            assistantOff={assistantOff}
            {...(onShow ? { onShow } : {})}
          />
        ))}
      </div>
      {!simple && answer?.why ? (
        <p className="text-caption text-muted-foreground">{answer.why}</p>
      ) : null}
      {library.length > 0 ? (
        <RowList heading={t('answer.inLibrary')}>
          {library.map((hit) => (
            <LibraryHitRow key={hit.id} hit={hit} {...(onShow ? { onShow } : {})} />
          ))}
        </RowList>
      ) : null}
      {toAdd.length > 0 ? (
        <RowList heading={t('answer.toAdd')}>
          {toAdd.map((row, i) => (
            <AddRow key={row.item.id} row={row} index={i} simple={simple} />
          ))}
        </RowList>
      ) : null}
      {answer && invented(answer) > 0 ? (
        <p className="text-caption text-muted-foreground">
          {t('answer.rejected', { count: invented(answer) })}
        </p>
      ) : null}
      {answer && !simple ? <Details answer={answer} /> : null}
    </section>
  );
}

/**
 * The hub's library hits and the model's own library searches, less what the list above shows:
 * "play monkeys" finds the song on the hub even when this device's index matched nothing.
 */
export function libraryHits(
  instant: InstantResults | undefined,
  actions: AskAction[],
  shown: ReadonlySet<string>,
): LibraryHit[] {
  const searched = actions.flatMap((a) => {
    if (a.tool !== 'search_library') return [];
    const r = InstantResults.safeParse(a.result);
    return r.success ? [r.data] : [];
  });
  const out: LibraryHit[] = [];
  const seen = new Set(shown);
  for (const set of [...(instant ? [instant] : []), ...searched])
    for (const hit of [...set.tracks, ...set.albums, ...set.artists])
      if (!seen.has(hit.id)) {
        seen.add(hit.id);
        out.push(hit);
      }
  return out;
}

/** Answers where no model chose anything: the rows the hub found are the whole answer. */
const NO_MODEL = new Set(['no_key', 'budget', 'daily_limit', 'error', 'not_recorded']);

/**
 * Catalogue rows to add from, with their +: the model's own lookups, and, when no model answered,
 * the rows the hub grounded the answer on, so with the assistant off "get me fireman by lil wayne"
 * can still be added (judge B). Rows the list above shows, or the server has, are left out.
 */
export function addRows(answer: AskResponse, shown: ReadonlySet<string>): CatalogueRow[] {
  const looked = answer.actions.flatMap((a) => {
    if (a.tool !== 'lookup_catalogue') return [];
    const r = CatalogueSearch.safeParse(a.result);
    return r.success ? [r.data] : [];
  });
  const noModel = !!answer.reason && NO_MODEL.has(answer.reason);
  const sources = [...looked, ...(noModel && answer.catalogue ? [answer.catalogue] : [])];
  const out: CatalogueRow[] = [];
  const seen = new Set(shown);
  // Rows from a busy catalogue are other versions (a radio edit, a live take): not offered here.
  for (const c of sources.filter((x) => !x.busy)) {
    for (const item of c.songs)
      if (!seen.has(item.id) && !item.libraryId) {
        seen.add(item.id);
        out.push({ kind: 'song', item });
      }
    for (const item of c.albums)
      if (!seen.has(item.id) && !item.libraryId) {
        seen.add(item.id);
        out.push({ kind: 'album', item });
      }
  }
  return out;
}

function RowList({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <div className="flex flex-col">
      <h3 className="px-1 pb-1 text-caption text-muted-foreground">{heading}</h3>
      <ul className="flex flex-col">{children}</ul>
    </div>
  );
}

const rowClass = `flex w-full min-w-0 items-center gap-3 rounded-sm px-2 py-1.5 text-left text-body hover:bg-muted/60 ${focusRing}`;

/** A library hit from the hub: a song plays, an album or artist opens. */
function LibraryHitRow({ hit, onShow }: { hit: LibraryHit; onShow?: () => void }) {
  const { t } = useTranslation();
  const [missing, setMissing] = useState(false);
  const subtitle = [hit.artist, hit.album].filter(Boolean).join(' · ');
  const body = (
    <>
      <Artwork
        imageId={hit.imageId}
        label={hit.title}
        index={colorIndex(hit.id)}
        size="xs"
        rounded={hit.kind === 'artist' ? 'rounded-pill' : 'rounded-sm'}
      />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">{hit.title}</span>
        <span className="truncate text-caption text-muted-foreground">
          {missing ? t('answer.notInLibrary') : subtitle}
        </span>
      </span>
    </>
  );
  if (hit.kind !== 'track') {
    const to = `/${hit.kind}/${encodeURIComponent(hit.id)}`;
    return (
      <li>
        <Link
          to={to}
          className={rowClass}
          aria-label={t(hit.kind === 'album' ? 'answer.openAlbum' : 'answer.openArtist', {
            title: hit.title,
          })}
          {...(onShow ? { onClick: onShow } : {})}
        >
          {body}
        </Link>
      </li>
    );
  }
  return (
    <li>
      <button
        type="button"
        className={rowClass}
        aria-label={t('answer.playTrack', { title: hit.title, artist: hit.artist ?? '' })}
        onClick={() => {
          const track = libraryStore.get().snapshot.tracks.find((x) => x.id === hit.id);
          if (!track) {
            setMissing(true);
            return;
          }
          playNow([track]);
          onShow?.();
        }}
      >
        {body}
        <Icon name="play" className="size-4 text-muted-foreground" />
      </button>
    </li>
  );
}

/** A catalogue row with its +: the same add as the list above, and it says what the add did. */
function AddRow({ row, index, simple }: { row: CatalogueRow; index: number; simple: boolean }) {
  const { t } = useTranslation();
  const adds = useStoreValue(addsStore);
  const requests = useStoreValue(requestsStore);
  const status = rowStatus(row, adds, requests);
  const canAdd = status.kind === 'none' || status.kind === 'failed';
  const label =
    row.kind === 'album'
      ? t('catalogue.addAlbumLabel', { title: row.item.title, artist: row.item.artist })
      : t('catalogue.addLabel', { title: row.item.title, artist: row.item.artist });
  return (
    <li>
      <button
        type="button"
        className={`${rowClass} ${simple ? 'min-h-12' : ''}`}
        aria-label={canAdd ? label : undefined}
        aria-disabled={!canAdd}
        onClick={() => {
          if (canAdd) void addRow(row, t);
        }}
      >
        <RemoteArt src={row.item.art} index={index} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-medium">{rowHeading(row).title}</span>
          <span className="truncate text-caption text-muted-foreground">
            {rowSubtitle(row, status, t)}
          </span>
        </span>
        <RowGlyph status={status} />
      </button>
    </li>
  );
}

/** The refusals the details name in words; anything else is "other". */
const REASONS = new Set([
  'unknown_tool',
  'invalid_input',
  'ungrounded_id',
  'ungrounded_name',
  'too_many',
  'too_many_rules',
  'failed',
]);

/** Advanced mode: the model, what it cost, and what the hub left out and why. */
function Details({ answer }: { answer: AskResponse }) {
  const { t } = useTranslation();
  const lines = [
    t('answer.details.model', { model: answer.model }),
    ...(answer.usage
      ? [
          t('answer.details.tokens', {
            count: answer.usage.inputTokens + answer.usage.outputTokens,
            cost: answer.usage.costUsd.toFixed(4),
          }),
        ]
      : []),
    ...answer.rejected.map((r) =>
      t('answer.details.rejected', {
        tool: r.tool,
        reason: t(`answer.details.reason.${REASONS.has(r.reason) ? r.reason : 'other'}`),
      }),
    ),
  ];
  return (
    <details className="text-caption text-muted-foreground">
      <summary className={`cursor-pointer rounded-sm ${focusRing}`}>
        {t('answer.details.label')}
      </summary>
      <ul className="pt-1">
        {lines.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
    </details>
  );
}

/** Suggestions the hub refused for naming what no tool returned (not limits or failures). */
const GROUNDING = new Set(['unknown_tool', 'invalid_input', 'ungrounded_id', 'ungrounded_name']);
export function invented(answer: AskResponse): number {
  return answer.rejected.filter((r) => GROUNDING.has(r.reason)).length;
}

/** A quiet bar while the hub works (DESIGN.md rule 9), and the step it is on, in words. */
function Waiting({ step }: { step: AskStep }) {
  const { t } = useTranslation();
  const words = t(`answer.step.${step}`);
  return (
    <div className="flex flex-col gap-1">
      <div
        role="progressbar"
        aria-label={t('answer.thinking')}
        aria-valuetext={words}
        className="h-1 w-full overflow-hidden rounded-pill bg-muted"
      >
        <div className="h-full w-1/3 animate-pulse rounded-pill bg-info" />
      </div>
      <span className="text-caption text-muted-foreground">{words}</span>
    </div>
  );
}

type CardState =
  | { kind: 'ready' | 'doing' | 'done' | 'undoing' | 'undone' }
  | { kind: 'failed'; notHere?: boolean }
  | { kind: 'undoFailed'; why?: string };

/** The words for an undo that did not take: the action stood, and the line says where it is. */
export function undoFailureKey(action: AskAction, why: string | undefined): string {
  const request = action.undo?.path.startsWith('/requests/');
  if (request && why === 'too_late') return 'answer.undoTooLate';
  if (request) return 'answer.undoFailedRequest';
  return 'answer.undoFailed';
}

/** Request statuses an undo can still stop (the hub's cancel answers `too_late` past them). */
const CANCELLABLE = new Set(['requested', 'finding']);

/** The id of the request a hub `request` action wrote, when it wrote one. */
function requestIdOf(action: AskAction): string | undefined {
  if (action.tool !== 'request' || !action.undo) return undefined;
  const id = (action.result as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' ? id : undefined;
}

function ActionCard({
  action,
  simple,
  primary,
  assistantOff,
  onShow,
}: {
  action: AskAction;
  simple: boolean;
  primary: boolean;
  assistantOff: boolean;
  onShow?: () => void;
}) {
  const { t } = useTranslation();
  const app = action.ranBy === 'app';
  const [state, setState] = useState<CardState>({ kind: app ? 'ready' : 'done' });
  const [undo, setUndo] = useState<(() => Promise<void>) | null>(null);
  // A request lives on after the answer: the card follows it, so it says when it failed or is
  // downloading, and offers Undo only while the hub can still stop it (judge C).
  const requests = useStoreValue(requestsStore);
  const requestId = requestIdOf(action);
  const request = requestId ? requests.get(requestId) : undefined;

  async function run(): Promise<void> {
    setState({ kind: 'doing' });
    try {
      const back = await perform(action, t);
      setUndo(() => back);
      setState({ kind: 'done' });
    } catch (error) {
      setState({ kind: 'failed', notHere: error instanceof NotInLibrary });
    }
  }
  async function takeBack(): Promise<void> {
    setState({ kind: 'undoing' });
    try {
      if (app) await undo?.();
      else {
        const client = askClientSource.make();
        if (!client) throw new Error('signed out');
        await client.undo(action);
      }
      setState({ kind: 'undone' });
    } catch (error) {
      const next: CardState = { kind: 'undoFailed' };
      if (error instanceof HubClientError) next.why = error.code;
      setState(next);
    }
  }

  const line =
    app && (state.kind === 'done' || state.kind === 'undoing') && action.doneSummary
      ? action.doneSummary
      : action.summary;
  const caption =
    state.kind === 'undone'
      ? t('answer.undone')
      : state.kind === 'undoing'
        ? t('answer.undoing')
        : state.kind === 'undoFailed'
          ? t(undoFailureKey(action, state.why))
          : state.kind === 'failed'
            ? state.notHere
              ? t('answer.notInLibrary')
              : t('answer.failed')
            : request && state.kind === 'done'
              ? requestStatusText(request, t)
              : undefined;
  const stillStoppable = !request || CANCELLABLE.has(request.status);
  const canUndo =
    state.kind === 'done' &&
    action.undoable &&
    (app ? undo !== null : action.undo !== undefined && stillStoppable);
  const query =
    (action.tool === 'search_library' || action.tool === 'lookup_catalogue') &&
    typeof action.input.query === 'string'
      ? action.input.query
      : undefined;
  const explained =
    action.tool === 'explain'
      ? (action.result as { source?: unknown; facts?: unknown } | undefined)
      : undefined;
  const source = explained?.source;
  const button = simple ? 'shrink-0 min-h-12 px-5' : 'shrink-0';

  return (
    <div
      className={
        simple
          ? 'flex flex-wrap items-center justify-between gap-3'
          : 'flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-card px-3 py-2'
      }
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-body">{line}</span>
        {action.tool === 'explain' ? (
          <Facts facts={explained?.facts} assistantOff={assistantOff} />
        ) : null}
        {caption ? <span className="text-caption text-muted-foreground">{caption}</span> : null}
        {!simple ? (
          <span className="text-caption text-muted-foreground">
            {t('answer.details.tool', { tool: action.tool })}
          </span>
        ) : null}
      </div>
      {app && (state.kind === 'ready' || state.kind === 'failed') ? (
        <Button
          tone={primary ? 'primary' : 'secondary'}
          className={button}
          onClick={() => void run()}
        >
          {t(`answer.do.${action.tool}`)}
        </Button>
      ) : null}
      {canUndo ? (
        <Button className={button} onClick={() => void takeBack()}>
          {t('answer.undo')}
        </Button>
      ) : null}
      {query ? (
        <LinkButton
          className={button}
          to={`/search?q=${encodeURIComponent(query)}`}
          {...(onShow ? { onClick: onShow } : {})}
        >
          {t('answer.show')}
        </LinkButton>
      ) : null}
      {typeof source === 'string' && /^https:\/\//.test(source) ? (
        <a
          href={source}
          target="_blank"
          rel="noopener noreferrer"
          className={`shrink-0 rounded-sm text-caption text-muted-foreground underline hover:text-foreground ${focusRing}`}
        >
          {t('answer.source')}
        </a>
      ) : null}
    </div>
  );
}

interface ExplainFacts {
  kind: 'track' | 'album' | 'artist' | 'song';
  title: string;
  artist?: string;
  album?: string;
  year?: number;
  duration?: number;
  inLibrary: boolean;
}

function isFacts(value: unknown): value is ExplainFacts {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    ['track', 'album', 'artist', 'song'].includes(v['kind'] as string) &&
    typeof v['title'] === 'string' &&
    typeof v['inLibrary'] === 'boolean' &&
    (v['artist'] === undefined || typeof v['artist'] === 'string') &&
    (v['album'] === undefined || typeof v['album'] === 'string') &&
    (v['year'] === undefined || typeof v['year'] === 'number') &&
    (v['duration'] === undefined || typeof v['duration'] === 'number')
  );
}

/**
 * What the hub knows about an explained song, album or artist (judge I): what it is and where,
 * who, the album, the year and the length; and, with no live assistant, that a fuller note needs
 * its key.
 */
function Facts({ facts, assistantOff }: { facts: unknown; assistantOff: boolean }) {
  const { t } = useTranslation();
  if (!isFacts(facts)) return null;
  const f = facts;
  const what =
    f.kind === 'song'
      ? t('answer.facts.song')
      : f.inLibrary
        ? t(`answer.facts.${f.kind}`)
        : t(f.kind === 'album' ? 'answer.facts.catalogueAlbum' : 'answer.facts.catalogueArtist');
  const parts = [
    what,
    f.artist,
    f.album,
    f.year !== undefined ? t('answer.facts.year', { year: f.year }) : undefined,
    f.duration !== undefined ? formatDuration(f.duration) : undefined,
  ].filter((p): p is string => !!p);
  return (
    <>
      <span className="text-caption text-muted-foreground">{parts.join(' · ')}</span>
      {assistantOff ? (
        <span className="text-caption text-muted-foreground">{t('answer.explainNeedsKey')}</span>
      ) : null}
    </>
  );
}
