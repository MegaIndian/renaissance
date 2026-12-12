import { formatDuration } from '@renaissance/core';
import type { Track } from '@renaissance/core';
import { MatchCancelledError, summarizeImport } from '@renaissance/core/playlist-import';
import type { ImportRow } from '@renaissance/core/playlist-import';
import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { SignedOut } from '../components/SignedOut';
import { Icon } from '../components/Icon';
import { SegmentedControl } from '../components/SegmentedControl';
import { focusRing } from '../components/focus';
import { swallow } from '../lib/log';
import {
  ImportFileError,
  createImportedPlaylist,
  importFile,
  withChoices,
} from '../lib/playlist-import';
import type { ImportError, ImportResult } from '../lib/playlist-import';
import { useLibrary, useSession } from '../lib/queries';
import type { SpotifyImportResult } from '../lib/spotify-import';

// Sign in with Spotify (F59) is its own chunk: the CSV import does not load the OAuth and API code.
// A plain import, not `withStrings`: it renders inside this screen, whose namespaces are in by then,
// and importing `lib/i18n` here splits it out of the shell's chunk (+0.3 kB first load).
const spotifyChunk = () => import('../components/SpotifyImport');
const SpotifyImport = lazy(() => spotifyChunk().then((m) => ({ default: m.SpotifyImport })));
const SpotifyArtists = lazy(() => spotifyChunk().then((m) => ({ default: m.SpotifyArtists })));

type Group = 'matched' | 'uncertain' | 'missing';

type State =
  | { phase: 'idle'; error?: ImportError }
  | { phase: 'matching'; done: number; total: number }
  | { phase: 'review'; result: ImportResult }
  /** What Spotify sign-in read: each playlist reviewed in turn, then the followed artists. */
  | { phase: 'spotify'; result: SpotifyImportResult; at: number };

/** In a batch from Spotify: where this playlist sits, and what comes after it. */
interface Batch {
  position: string;
  /** No playlist or artist list follows: creating goes to the playlist, as for a CSV. */
  last: boolean;
  onNext: () => void;
}

/** Rows a group shows before "Show more", so a 5,000-row import stays a light page. */
const PAGE = 100;

/**
 * Import a Spotify playlist from an Exportify CSV (F58): drop or pick the file, see what matched,
 * check the uncertain ones, name the playlist and make it. Missing songs stay listed for the
 * request service (Q16, F62).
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
      ) : state.phase === 'spotify' ? (
        <SpotifyBatch
          result={state.result}
          at={state.at}
          onNext={() => setState({ ...state, at: state.at + 1 })}
          onDone={() => setState({ phase: 'idle' })}
        />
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
          {state.phase === 'idle' ? (
            <Suspense fallback={null}>
              <SpotifyImport
                libraryReady={!firstSync}
                onDone={(result) => setState({ phase: 'spotify', result, at: 0 })}
              />
            </Suspense>
          ) : null}
        </>
      )}
    </div>
  );
}

function SpotifyBatch({
  result,
  at,
  onNext,
  onDone,
}: {
  result: SpotifyImportResult;
  at: number;
  onNext: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const { playlists, unreadable, artists } = result;
  const playlist = playlists[at];
  const notice = unreadable.length ? (
    <p className="text-caption text-muted-foreground">
      {t('import.spotifySignIn.unreadable', {
        count: unreadable.length,
        names: unreadable.join(', '),
      })}
    </p>
  ) : null;
  if (playlist) {
    return (
      <div className="flex flex-col gap-3">
        {at === 0 ? notice : null}
        <Review
          key={at}
          result={playlist}
          onAnother={onDone}
          batch={{
            position: t('import.spotifySignIn.position', {
              n: at + 1,
              total: playlists.length,
              name: playlist.name,
            }),
            last: at === playlists.length - 1 && !artists,
            onNext,
          }}
        />
      </div>
    );
  }
  if (artists) {
    return (
      <div className="flex flex-col gap-3">
        {playlists.length ? null : notice}
        <Suspense fallback={null}>
          <SpotifyArtists artists={artists} onDone={onDone} />
        </Suspense>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {notice}
      <EmptyState title={t('import.spotifySignIn.nothingRead')} quiet />
      <div>
        <Button tone="ghost" onClick={onDone}>
          {t('import.spotifySignIn.back')}
        </Button>
      </div>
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

function Review({
  result,
  onAnother,
  batch,
}: {
  result: ImportResult;
  onAnother: () => void;
  batch?: Batch;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const nameId = useId();
  const [name, setName] = useState(result.name);
  const [choices, setChoices] = useState<ReadonlyMap<number, string | null>>(new Map());
  const [creating, setCreating] = useState(false);
  const rows = useMemo(() => withChoices(result.rows, choices), [result.rows, choices]);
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
  const create = (): void => {
    setCreating(true);
    void createImportedPlaylist(name, rows, t).then((playlist) => {
      setCreating(false);
      if (!playlist) return;
      if (batch && !batch.last) batch.onNext();
      else void navigate(`/playlist/${playlist.id}`);
    });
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
      {batch ? <h2 className="text-body font-semibold">{batch.position}</h2> : null}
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
              {t('import.missingBody')}
            </p>
            <span className="flex items-center gap-2">
              <Button tone="secondary" disabled aria-describedby="import-coming-next">
                {t('import.requestMissing')}
              </Button>
              <span id="import-coming-next" className="text-caption text-muted-foreground">
                {t('import.comingNext')}
              </span>
            </span>
          </div>
          <RowList rows={groupRows.missing} render={(row) => <SourceLine row={row} />} />
        </>
      )}
      <div className="flex flex-col gap-2 border-t border-border pt-3">
        {summary.uncertain ? (
          <p className="text-caption text-muted-foreground">
            {t('import.toCheck', { count: summary.uncertain })}
          </p>
        ) : null}
        {matchedCount === 0 ? (
          <p className="text-caption text-muted-foreground">{t('import.nothingToCreate')}</p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            tone="primary"
            disabled={creating || matchedCount === 0 || !name.trim()}
            onClick={create}
          >
            {t('import.create', { count: matchedCount })}
          </Button>
          {batch && !batch.last ? (
            <>
              <Button tone="ghost" onClick={batch.onNext}>
                {t('import.spotifySignIn.skip')}
              </Button>
              <Button tone="ghost" onClick={onAnother}>
                {t('import.spotifySignIn.back')}
              </Button>
            </>
          ) : (
            <Button tone="ghost" onClick={onAnother}>
              {batch ? t('import.spotifySignIn.back') : t('import.another')}
            </Button>
          )}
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
