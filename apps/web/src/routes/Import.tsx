import { formatDuration } from '@renaissance/core';
import type { MusicRequest, Playlist, Track } from '@renaissance/core';
import {
  MatchCancelledError,
  missingTracks,
  summarizeImport,
} from '@renaissance/core/playlist-import';
import type { ImportRow } from '@renaissance/core/playlist-import';
import { missingRequests } from '@renaissance/core/request-batch';
import type { MissingRequest } from '@renaissance/core/request-batch';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { Button, LinkButton } from '../components/Button';
import { Dialog } from '../components/Dialog';
import { EmptyState } from '../components/EmptyState';
import { SignedOut } from '../components/SignedOut';
import { Icon } from '../components/Icon';
import { SegmentedControl } from '../components/SegmentedControl';
import { StatusPill } from '../components/StatusPill';
import { focusRing } from '../components/focus';
import { hubStore, requestsStore } from '../lib/hub';
import { missingRowView, requestMissing } from '../lib/import-requests';
import type { MadeHere, MissingStates } from '../lib/import-requests';
import { swallow } from '../lib/log';
import { deletePlaylist } from '../lib/playlist-actions';
import { useMode } from '../lib/mode';
import {
  ImportFileError,
  createImportedPlaylist,
  importFile,
  withChoices,
} from '../lib/playlist-import';
import type { ImportError, ImportResult } from '../lib/playlist-import';
import { useLibrary, useSession } from '../lib/queries';
import { useStoreValue } from '../lib/useStore';

type Group = 'matched' | 'uncertain' | 'missing';

type State =
  | { phase: 'idle'; error?: ImportError }
  | { phase: 'matching'; done: number; total: number }
  | { phase: 'review'; result: ImportResult };

/** Rows a group shows before "Show more", so a 5,000-row import stays a light page. */
const PAGE = 100;

/**
 * Import a Spotify playlist from an Exportify CSV (F58): drop or pick the file, see what matched,
 * check the uncertain ones, name the playlist and make it. The missing songs are requested in one
 * tap (F62) and go into the playlist as they arrive.
 */
export function ImportPage() {
  const { t } = useTranslation();
  // The tab's name, as `lib/title` writes it. Not through that module: importing it from this chunk
  // splits the i18n module out of the shell's chunk into one of its own, and the shell grows.
  const title = t('import.title');
  useEffect(() => {
    document.title = `${title} · ${t('app.name')}`;
  }, [title, t]);

  const session = useSession();
  const { ready, sync, snapshot } = useLibrary();
  const firstSync =
    !ready || sync.status === 'loading' || (sync.status === 'syncing' && !snapshot.syncedAt);
  const [state, setState] = useState<State>({ phase: 'idle' });
  const run = useRef<AbortController | null>(null);
  useEffect(() => () => run.current?.abort(), []);

  const start = (file: File): void => {
    run.current?.abort();
    const controller = new AbortController();
    run.current = controller;
    setState({ phase: 'matching', done: 0, total: 0 });
    importFile(file, {
      signal: controller.signal,
      onProgress: ({ done, total }) => {
        if (!controller.signal.aborted) setState({ phase: 'matching', done, total });
      },
    }).then(
      (result) => {
        if (!controller.signal.aborted) setState({ phase: 'review', result });
      },
      (error: unknown) => {
        if (error instanceof MatchCancelledError || controller.signal.aborted) return;
        if (error instanceof ImportFileError) setState({ phase: 'idle', error: error.reason });
        else {
          swallow('playlist import failed')(error);
          setState({ phase: 'idle', error: 'read' });
        }
      },
    );
  };
  const cancel = (): void => {
    run.current?.abort();
    setState({ phase: 'idle' });
  };

  if (session.status === 'signedOut') return <SignedOut title={title} />;
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-3">
      <h1 className="text-heading font-semibold">{title}</h1>
      {state.phase === 'review' ? (
        <Review result={state.result} onAnother={() => setState({ phase: 'idle' })} />
      ) : (
        <>
          <p className="text-body text-muted-foreground">{t('import.intro')}</p>
          {state.phase === 'matching' ? (
            <Progress done={state.done} total={state.total} onCancel={cancel} />
          ) : firstSync ? (
            <EmptyState title={t('import.waitLibrary')} quiet />
          ) : (
            <DropZone onFile={start} error={state.error} />
          )}
        </>
      )}
    </div>
  );
}

function DropZone({
  onFile,
  error,
}: {
  onFile: (file: File) => void;
  error?: ImportError | undefined;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const errorId = useId();
  const drop = (event: DragEvent): void => {
    event.preventDefault();
    setOver(false);
    const file = event.dataTransfer.files[0];
    if (file) onFile(file);
  };
  return (
    <div className="flex flex-col gap-2">
      <div
        onDragOver={(event) => {
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={drop}
        data-testid="import-drop"
        className={`flex flex-col items-center gap-3 rounded-md border bg-card px-4 py-8 text-center ${
          over ? 'border-info' : 'border-border'
        }`}
      >
        <Icon name="playlist" className="size-6 text-muted-foreground" />
        <p className="text-body font-medium">{over ? t('import.dropActive') : t('import.drop')}</p>
        <Button tone="secondary" onClick={() => input.current?.click()}>
          {t('import.choose')}
        </Button>
        <input
          ref={input}
          type="file"
          accept=".csv,text/csv"
          aria-label={t('import.fileLabel')}
          aria-describedby={error ? errorId : undefined}
          className="sr-only"
          tabIndex={-1}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) onFile(file);
          }}
        />
      </div>
      {error ? (
        <p id={errorId} role="alert" className="text-body text-danger">
          {t(`import.error.${error}`)}
        </p>
      ) : null}
    </div>
  );
}

function Progress({
  done,
  total,
  onCancel,
}: {
  done: number;
  total: number;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border bg-card p-4">
      <p className="text-body" aria-live="polite">
        {t('import.matching', { done, total })}
      </p>
      <div
        role="progressbar"
        aria-label={t('import.progress')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        className="h-0.75 w-full overflow-hidden rounded-pill bg-muted"
      >
        <div className="h-full bg-info" style={{ width: `${pct}%` }} />
      </div>
      <div>
        <Button tone="ghost" onClick={onCancel}>
          {t('import.cancel')}
        </Button>
      </div>
    </div>
  );
}

function Review({ result, onAnother }: { result: ImportResult; onAnother: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const nameId = useId();
  const [name, setName] = useState(result.name);
  const [choices, setChoices] = useState<ReadonlyMap<number, string | null>>(new Map());
  const [creating, setCreating] = useState(false);
  /** The playlist once it is made: the missing songs go into it as they arrive. */
  const [made, setMade] = useState<Playlist | null>(null);
  const [asking, setAsking] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<MissingStates>(new Map());
  const requests = useStoreValue(requestsStore);
  const hub = useStoreValue(hubStore);
  /** Requests need a hub that answers; without one, Create opens the playlist as before. */
  const hasHub = hub.client !== null && hub.status === 'ready';
  const simple = useMode() === 'simple';
  const rows = useMemo(() => withChoices(result.rows, choices), [result.rows, choices]);
  const missing = useMemo(() => missingTracks(rows), [rows]);
  const askable = useMemo(() => missingRequests(missing), [missing]);
  /** Missing rows that cannot be requested: the file names no artist for them. */
  const noArtist = useMemo(() => {
    const covered = new Set(askable.flatMap((r) => [r.index, ...(r.also ?? [])]));
    return new Set(missing.flatMap((m) => (covered.has(m.index) ? [] : [m.index])));
  }, [askable, missing]);
  // A row the hub did not take, or whose request was cancelled or failed, can be asked for again;
  // the rest are on their way.
  const toSend = askable.filter((r) => {
    const state = sent.get(r.index);
    if (!state || state.kind === 'notSent') return true;
    if (state.kind !== 'requested' && state.kind !== 'onItsWay') return false;
    const status = requests.get(state.requestId)?.status;
    return status === 'cancelled' || status === 'failed';
  });
  const closeSheet = useCallback(() => setAsking(false), []);
  const summary = summarizeImport(rows);
  const toCheck = useMemo(() => result.rows.filter((r) => r.status === 'uncertain'), [result.rows]);
  const [group, setGroup] = useState<Group>(toCheck.length ? 'uncertain' : 'matched');
  const matchedCount = useMemo(
    () => new Set(rows.flatMap((r) => (r.status === 'matched' ? [r.track.id] : []))).size,
    [rows],
  );

  const choose = (index: number, trackId: string | null): void =>
    setChoices((current) => new Map(current).set(index, trackId));
  const pickClosest = (): void =>
    setChoices((current) => {
      const next = new Map(current);
      for (const row of toCheck) {
        const best = row.status === 'uncertain' ? row.candidates[0] : undefined;
        if (best && !next.has(row.source.index)) next.set(row.source.index, best.track.id);
      }
      return next;
    });
  /**
   * The playlist's Undo deleted it: the page forgets it and every row's state, so Create is offered
   * again and the next Request points every song (joined, already here, or new) at the new one.
   */
  const forget = (playlist: Playlist): void => {
    setMade((current) => (current?.id === playlist.id ? null : current));
    setSent(new Map());
  };
  const create = (): void => {
    setCreating(true);
    void createImportedPlaylist(name, rows, t, { onUndo: forget }).then((playlist) => {
      setCreating(false);
      if (!playlist) return;
      // With songs still to request, the page stays on them; otherwise the playlist opens.
      if (!hasHub || toSend.length === 0) void navigate(`/playlist/${playlist.id}`);
      else {
        setMade(playlist);
        setGroup('missing');
      }
    });
  };
  /** The sheet's Request: the playlist is made first when it is not yet, then the songs go. */
  const send = async (picked: MissingRequest[]): Promise<void> => {
    setAsking(false);
    setSending(true);
    let playlist = made;
    let madeHere: MadeHere | undefined;
    if (!playlist) {
      // Made in the same tap: the one toast names it, and its Undo deletes it with the requests.
      const fresh = await createImportedPlaylist(name, rows, t, { quiet: true });
      if (!fresh) {
        setSending(false);
        return;
      }
      playlist = fresh;
      setMade(fresh);
      madeHere = {
        name: fresh.name,
        undo: () =>
          void deletePlaylist(fresh, t, { quiet: true }).then((deleted) => {
            if (deleted) forget(fresh);
          }),
      };
    }
    const source = { kind: 'import' as const, name: playlist.name, playlistId: playlist.id };
    await requestMissing(
      picked,
      source,
      t,
      (states) => setSent((current) => new Map([...current, ...states])),
      madeHere,
    );
    setSending(false);
  };

  // To check lists the rows still waiting first; the ones answered follow, so an answer can change.
  const checked = toCheck.filter((r) => choices.has(r.source.index));
  const groupRows: Record<Group, ImportRow[]> = {
    matched: rows.filter((r) => r.status === 'matched'),
    uncertain: toCheck.filter((r) => !choices.has(r.source.index)),
    missing: rows.filter((r) => r.status === 'missing'),
  };
  const uncertainRow = (row: ImportRow): ReactNode =>
    row.status === 'uncertain' ? (
      <UncertainRow
        row={row}
        choice={choices.get(row.source.index)}
        onChoose={(id) => choose(row.source.index, id)}
      />
    ) : null;

  return (
    <div className="flex flex-col gap-3">
      <p className="text-body text-muted-foreground">
        {[
          t('import.summary', { matched: summary.matched, total: rows.length }),
          result.skipped ? t('import.skipped', { count: result.skipped }) : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      <div className="flex flex-col gap-1">
        <label htmlFor={nameId} className="text-label font-medium">
          {t('import.name')}
        </label>
        <input
          id={nameId}
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
          className={`min-h-6 rounded-sm border border-input-border bg-background px-2.5 py-1.5 text-body text-foreground ${focusRing}`}
        />
      </div>
      <div className="flex flex-wrap">
        <SegmentedControl
          label={t('import.groups')}
          value={group}
          options={(['matched', 'uncertain', 'missing'] as const).map((g) => ({
            value: g,
            label: t(`import.group.${g}`, { count: summary[g] }),
          }))}
          onChange={setGroup}
        />
      </div>
      {group === 'matched' ? (
        <RowList
          rows={groupRows.matched}
          render={(row) => (row.status === 'matched' ? <MatchedRow row={row} /> : null)}
        />
      ) : group === 'uncertain' ? (
        <>
          {groupRows.uncertain.length ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <p className="min-w-0 flex-1 text-caption text-muted-foreground">
                {t('import.uncertainBody')}
              </p>
              <Button tone="secondary" onClick={pickClosest}>
                {t('import.useBest')}
              </Button>
            </div>
          ) : null}
          <RowList rows={groupRows.uncertain} render={uncertainRow} />
          {checked.length ? (
            <>
              <h2 className="text-label font-medium text-muted-foreground">
                {t('import.checked', { count: checked.length })}
              </h2>
              <RowList rows={checked} render={uncertainRow} />
            </>
          ) : null}
        </>
      ) : (
        <>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <p className="min-w-0 flex-1 text-caption text-muted-foreground">
              {!hasHub
                ? t('import.request.noHub')
                : askable.length > 0 && toSend.length === 0 && noArtist.size === 0
                  ? t('import.request.allSent')
                  : t('import.missingBody')}
            </p>
            {hasHub && toSend.length > 0 ? (
              <Button
                tone="secondary"
                className={simple ? 'w-full sm:w-auto' : ''}
                disabled={sending || !name.trim()}
                onClick={() => setAsking(true)}
              >
                {t('import.request.button', { count: toSend.length })}
              </Button>
            ) : null}
          </div>
          <RowList
            rows={groupRows.missing}
            render={(row) => (
              <MissingRow
                row={row}
                state={sent.get(row.source.index)}
                noArtist={noArtist.has(row.source.index)}
                requests={requests}
              />
            )}
          />
        </>
      )}
      {asking ? (
        <RequestSheet
          rows={toSend}
          name={made?.name ?? name.trim()}
          made={made !== null}
          onClose={closeSheet}
          onSend={(picked) => void send(picked)}
        />
      ) : null}
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        {made ? (
          <p className="text-caption text-muted-foreground">
            {t('import.made', { name: made.name })}
          </p>
        ) : null}
        {summary.uncertain && !made ? (
          <p className="text-caption text-muted-foreground">
            {t('import.toCheck', { count: summary.uncertain })}
          </p>
        ) : null}
        {matchedCount === 0 && !made ? (
          <p className="text-caption text-muted-foreground">{t('import.nothingToCreate')}</p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {made ? (
            <LinkButton tone="primary" to={`/playlist/${made.id}`}>
              {t('import.openPlaylist')}
            </LinkButton>
          ) : (
            <Button
              tone="primary"
              disabled={creating || sending || matchedCount === 0 || !name.trim()}
              onClick={create}
            >
              {t('import.create', { count: matchedCount })}
            </Button>
          )}
          <Button tone="ghost" onClick={onAnother}>
            {t('import.another')}
          </Button>
        </div>
      </div>
    </div>
  );
}

function RowList({ rows, render }: { rows: ImportRow[]; render: (row: ImportRow) => ReactNode }) {
  const { t } = useTranslation();
  const [shown, setShown] = useState(PAGE);
  if (!rows.length) return <EmptyState title={t('import.empty')} quiet />;
  const rest = rows.length - shown;
  return (
    <>
      <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
        {rows.slice(0, shown).map((row) => (
          <li key={row.source.index} className="px-3 py-2">
            {render(row)}
          </li>
        ))}
      </ul>
      {rest > 0 ? (
        <div>
          <Button tone="ghost" onClick={() => setShown((n) => n + PAGE * 5)}>
            {t('import.more', { count: Math.min(rest, PAGE * 5) })}
          </Button>
        </div>
      ) : null}
    </>
  );
}

function trackLine(track: Track): string {
  return [
    track.artistName,
    track.albumTitle,
    track.duration > 0 ? formatDuration(track.duration) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function MatchedRow({ row }: { row: Extract<ImportRow, { status: 'matched' }> }) {
  const { t } = useTranslation();
  const via =
    row.via === 'fuzzy'
      ? t('import.via.fuzzy', { percent: Math.round(row.confidence * 100) })
      : t(`import.via.${row.via}`);
  return (
    <div className="flex min-w-0 flex-col">
      <span className="truncate font-medium">{row.track.title}</span>
      <span className="truncate text-caption text-muted-foreground">
        {[trackLine(row.track), via].join(' · ')}
      </span>
    </div>
  );
}

function SourceLine({ row }: { row: ImportRow }) {
  const { source } = row;
  return (
    <div className="flex min-w-0 flex-col">
      <span className="truncate font-medium">{source.title}</span>
      <span className="truncate text-caption text-muted-foreground">
        {[
          source.artists.join(', '),
          source.album,
          source.durationMs ? formatDuration(source.durationMs / 1000) : '',
        ]
          .filter(Boolean)
          .join(' · ')}
      </span>
    </div>
  );
}

/** A missing song, and after the tap where its request is: a status pill and a short line. */
function MissingRow({
  row,
  state,
  noArtist,
  requests,
}: {
  row: ImportRow;
  state: Parameters<typeof missingRowView>[0];
  noArtist: boolean;
  requests: ReadonlyMap<string, MusicRequest>;
}) {
  const { t } = useTranslation();
  const view = noArtist
    ? { line: t('import.request.noArtist'), tone: 'muted' as const, status: undefined }
    : missingRowView(state, requests, t);
  return (
    <div className="flex items-center gap-3" data-testid="import-missing-row">
      <div className="flex min-w-0 flex-1 flex-col">
        <SourceLine row={row} />
        {view.line ? (
          <span
            className={`truncate text-caption ${view.tone === 'danger' ? 'text-danger' : 'text-muted-foreground'}`}
          >
            {view.line}
          </span>
        ) : null}
      </div>
      {view.status ? <StatusPill status={view.status} /> : null}
    </div>
  );
}

/**
 * The confirmation before anything is fetched (F62): how many songs, how long they take, where they
 * go, and a tick per song so one can be left out.
 */
function RequestSheet({
  rows,
  name,
  made,
  onClose,
  onSend,
}: {
  rows: MissingRequest[];
  name: string;
  made: boolean;
  onClose: () => void;
  onSend: (picked: MissingRequest[]) => void;
}) {
  const { t } = useTranslation();
  const [left, setLeft] = useState<ReadonlySet<number>>(new Set());
  const picked = rows.filter((r) => !left.has(r.index));
  const toggle = (index: number): void =>
    setLeft((current) => {
      const next = new Set(current);
      if (!next.delete(index)) next.add(index);
      return next;
    });
  return (
    <Dialog
      title={t('import.request.title', { count: picked.length })}
      description={t('import.request.body')}
      onClose={onClose}
    >
      <p className="text-caption text-muted-foreground">
        {made ? t('import.request.intoMade', { name }) : t('import.request.intoNew', { name })}
      </p>
      <fieldset className="min-w-0">
        <legend className="sr-only">{t('import.request.pick')}</legend>
        <ul className="flex max-h-64 flex-col divide-y divide-border overflow-y-auto rounded-sm border border-border">
          {rows.map((row) => (
            <li key={row.index}>
              <label className="flex min-h-6 cursor-pointer items-center gap-2 px-2 py-1.5">
                <input
                  type="checkbox"
                  checked={!left.has(row.index)}
                  onChange={() => toggle(row.index)}
                  className={`size-4 shrink-0 accent-foreground ${focusRing}`}
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-body">{row.request.title}</span>
                  <span className="truncate text-caption text-muted-foreground">
                    {row.request.artist}
                  </span>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <div className="flex flex-wrap justify-end gap-2">
        <Button tone="ghost" onClick={onClose}>
          {t('import.cancel')}
        </Button>
        <Button tone="primary" disabled={picked.length === 0} onClick={() => onSend(picked)}>
          {t('import.request.confirm', { count: picked.length })}
        </Button>
      </div>
    </Dialog>
  );
}

function UncertainRow({
  row,
  choice,
  onChoose,
}: {
  row: Extract<ImportRow, { status: 'uncertain' }>;
  choice: string | null | undefined;
  onChoose: (trackId: string | null) => void;
}) {
  const { t } = useTranslation();
  const name = `import-choice-${row.source.index}`;
  const option = (value: string | null, label: ReactNode, key: string) => (
    <label key={key} className="flex min-h-6 cursor-pointer items-start gap-2 py-0.5">
      <input
        type="radio"
        name={name}
        checked={choice === value}
        onChange={() => onChoose(value)}
        className={`mt-0.5 size-4 shrink-0 appearance-none rounded-pill border border-input-border bg-background checked:border-4 checked:border-foreground ${focusRing}`}
      />
      <span className="min-w-0 flex-1">{label}</span>
    </label>
  );
  return (
    <fieldset className="flex min-w-0 flex-col gap-1">
      <legend className="sr-only">{t('import.choices', { title: row.source.title })}</legend>
      <p className="truncate text-caption text-muted-foreground">
        {t('import.spotify', { title: row.source.title, artist: row.source.artists.join(', ') })}
        {row.source.durationMs ? ` · ${formatDuration(row.source.durationMs / 1000)}` : ''}
      </p>
      {row.candidates.map((candidate) =>
        option(
          candidate.track.id,
          <span className="flex min-w-0 flex-col">
            <span className="truncate font-medium">{candidate.track.title}</span>
            <span className="truncate text-caption text-muted-foreground">
              {[
                t('import.alike', { percent: Math.round(candidate.confidence * 100) }),
                trackLine(candidate.track),
              ].join(' · ')}
            </span>
          </span>,
          candidate.track.id,
        ),
      )}
      {option(null, <span className="text-body">{t('import.none')}</span>, 'none')}
    </fieldset>
  );
}
