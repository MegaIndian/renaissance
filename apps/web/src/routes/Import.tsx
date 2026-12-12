import { formatDuration } from '@renaissance/core';
import type { Track } from '@renaissance/core';
import { MatchCancelledError, summarizeImport } from '@renaissance/core/playlist-import';
import type { ImportRow } from '@renaissance/core/playlist-import';
import { IMPORT_SOURCES } from '@renaissance/core/playlist-sources';
import type { ColumnMapping, SourceInspection } from '@renaissance/core/playlist-sources';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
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
  autoChoice,
  createImportedPlaylist,
  inspectImport,
  loadImport,
  matchImport,
  withChoices,
} from '../lib/playlist-import';
import type { ImportChoice, ImportError, ImportResult, LoadedImport } from '../lib/playlist-import';
import { useLibrary, useSession } from '../lib/queries';

type Group = 'matched' | 'uncertain' | 'missing';

type State =
  | { phase: 'idle'; error?: ImportError }
  | { phase: 'matching'; done: number; total: number }
  | { phase: 'prepare'; loaded: LoadedImport; choice: ImportChoice; error?: ImportError }
  | { phase: 'review'; result: ImportResult; loaded: LoadedImport; choice: ImportChoice };

/** Rows a group shows before "Show more", so a 5,000-row import stays a light page. */
const PAGE = 100;

/**
 * Import a playlist (F58, F64): drop or pick the export from Spotify (Exportify), Apple Music,
 * YouTube Music (Takeout), TuneMyMusic, Soundiiz or any CSV; the source is named from the file and
 * can be changed; a CSV the import does not know gets its columns named, and a file with several
 * playlists gets one picked. Then see what matched, check the uncertain ones, name the playlist and
 * make it. Missing songs stay listed for the request service (Q16, F62).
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

  const fail =
    (controller: AbortController, back: (error: ImportError) => State) =>
    (error: unknown): void => {
      if (error instanceof MatchCancelledError || controller.signal.aborted) return;
      if (error instanceof ImportFileError) setState(back(error.reason));
      else {
        swallow('playlist import failed')(error);
        setState(back('read'));
      }
    };
  const begin = (): AbortController => {
    run.current?.abort();
    const controller = new AbortController();
    run.current = controller;
    setState({ phase: 'matching', done: 0, total: 0 });
    return controller;
  };
  const match = (loaded: LoadedImport, choice: ImportChoice): void => {
    const controller = begin();
    matchImport(loaded, choice, {
      signal: controller.signal,
      onProgress: ({ done, total }) => {
        if (!controller.signal.aborted) setState({ phase: 'matching', done, total });
      },
    }).then(
      (result) => {
        if (!controller.signal.aborted) setState({ phase: 'review', result, loaded, choice });
      },
      fail(controller, (error) => ({ phase: 'prepare', loaded, choice, error })),
    );
  };
  const start = (files: File[]): void => {
    const controller = begin();
    loadImport(files)
      .then((loaded) => {
        if (controller.signal.aborted) return;
        const choice = autoChoice(loaded);
        if (choice) match(loaded, choice);
        else setState({ phase: 'prepare', loaded, choice: { source: loaded.detected } });
      })
      .catch(fail(controller, (error) => ({ phase: 'idle', error })));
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
        <Review
          result={state.result}
          onAnother={() => setState({ phase: 'idle' })}
          onChange={() =>
            setState({ phase: 'prepare', loaded: state.loaded, choice: state.choice })
          }
        />
      ) : state.phase === 'prepare' ? (
        <Prepare
          loaded={state.loaded}
          choice={state.choice}
          error={state.error}
          onChange={(choice) => setState({ phase: 'prepare', loaded: state.loaded, choice })}
          onMatch={() => match(state.loaded, state.choice)}
          onAnother={() => setState({ phase: 'idle' })}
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
        </>
      )}
    </div>
  );
}

function DropZone({
  onFile,
  error,
}: {
  onFile: (files: File[]) => void;
  error?: ImportError | undefined;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const errorId = useId();
  const drop = (event: DragEvent): void => {
    event.preventDefault();
    setOver(false);
    const files = [...event.dataTransfer.files];
    if (files.length) onFile(files);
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
          accept=".csv,.tsv,.txt,.xml,text/csv,text/plain,text/xml,application/xml"
          multiple
          aria-label={t('import.fileLabel')}
          aria-describedby={error ? errorId : undefined}
          className="sr-only"
          tabIndex={-1}
          onChange={(event) => {
            const files = [...(event.currentTarget.files ?? [])];
            event.currentTarget.value = '';
            if (files.length) onFile(files);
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
  onChange,
}: {
  result: ImportResult;
  onAnother: () => void;
  onChange: () => void;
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
      if (playlist) void navigate(`/playlist/${playlist.id}`);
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
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <p className="text-body text-muted-foreground">
          {t('import.readAs', { source: t(`import.source.${result.source}`) })}
        </p>
        <Button tone="ghost" onClick={onChange}>
          {t('import.change')}
        </Button>
      </div>
      <p className="text-body text-muted-foreground">
        {[
          t('import.summary', { matched: summary.matched, total: rows.length }),
          result.skipped ? t('import.skipped', { count: result.skipped }) : '',
          result.unnamed ? t('import.unnamed', { count: result.unnamed }) : '',
          result.ignored ? t('import.ignored', { count: result.ignored }) : '',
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
        {t('import.inFile', { title: row.source.title, artist: row.source.artists.join(', ') })}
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

const FIELDS = ['title', 'artist', 'album', 'duration'] as const;

const selectClass = `min-h-6 min-w-0 max-w-full rounded-sm border border-input-border bg-background px-2 py-1.5 text-body font-normal text-foreground ${focusRing}`;

/**
 * Before matching: the source the file looks like, to change; the columns of a CSV the import does
 * not know; the playlist, when the file holds several.
 */
function Prepare({
  loaded,
  choice,
  error,
  onChange,
  onMatch,
  onAnother,
}: {
  loaded: LoadedImport;
  choice: ImportChoice;
  error?: ImportError | undefined;
  onChange: (choice: ImportChoice) => void;
  onMatch: () => void;
  onAnother: () => void;
}) {
  const { t } = useTranslation();
  const sourceId = useId();
  const playlistId = useId();
  const errorId = useId();
  const inspection = useMemo((): SourceInspection | ImportError => {
    try {
      return inspectImport(loaded, choice.source);
    } catch (thrown) {
      if (thrown instanceof ImportFileError) return thrown.reason;
      throw thrown;
    }
  }, [loaded, choice.source]);
  const problem = typeof inspection === 'string' ? inspection : error;
  const info = typeof inspection === 'string' ? null : inspection;
  const mapping: ColumnMapping | undefined =
    choice.source === 'generic' && info ? (choice.mapping ?? info.mapping) : undefined;
  // A read that failed may work a second time; the other problems stay until the choice changes.
  const ready =
    (!problem || problem === 'read') && (!mapping || (mapping.title >= 0 && mapping.artist >= 0));
  return (
    <div className="flex flex-col gap-3">
      <p className="text-body">
        {t('import.detected', {
          file: loaded.fileName,
          source: t(`import.source.${loaded.detected}`),
        })}
      </p>
      <label className="flex flex-col gap-1 text-label font-medium" htmlFor={sourceId}>
        {t('import.readFileAs')}
        <select
          id={sourceId}
          value={choice.source}
          onChange={(event) =>
            onChange({ source: event.currentTarget.value as ImportChoice['source'] })
          }
          className={selectClass}
        >
          {IMPORT_SOURCES.map((source) => (
            <option key={source} value={source}>
              {t(`import.source.${source}`)}
            </option>
          ))}
        </select>
      </label>
      {info?.askPlaylist ? (
        <label className="flex flex-col gap-1 text-label font-medium" htmlFor={playlistId}>
          {t('import.playlist')}
          <select
            id={playlistId}
            value={choice.playlist ?? ''}
            onChange={(event) => {
              const value = event.currentTarget.value;
              onChange(
                value === ''
                  ? { source: choice.source }
                  : { source: choice.source, playlist: Number(value) },
              );
            }}
            className={selectClass}
          >
            <option value="">{t('import.everySong')}</option>
            {info.playlists.map((playlist, index) => (
              <option key={index} value={index}>
                {t('import.playlistOption', { name: playlist.name, count: playlist.count })}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {mapping && info ? (
        <Columns
          inspection={info}
          mapping={mapping}
          onChange={(next) => onChange({ ...choice, mapping: next })}
        />
      ) : null}
      {problem ? (
        <p id={errorId} role="alert" className="text-body text-danger">
          {t(`import.error.${problem}`)}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Button
          tone="primary"
          disabled={!ready}
          aria-describedby={problem ? errorId : undefined}
          onClick={onMatch}
        >
          {t('import.match')}
        </Button>
        <Button tone="ghost" onClick={onAnother}>
          {t('import.another')}
        </Button>
      </div>
    </div>
  );
}

/** The column step: which column holds each field, with the first rows to go by. */
function Columns({
  inspection,
  mapping,
  onChange,
}: {
  inspection: SourceInspection;
  mapping: ColumnMapping;
  onChange: (mapping: ColumnMapping) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const { header, sample } = inspection;
  return (
    <fieldset className="flex flex-col gap-2 rounded-md border border-border bg-card p-3">
      <legend className="px-1 text-label font-medium">{t('import.columns')}</legend>
      <p className="text-caption text-muted-foreground">{t('import.columnsBody')}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        {FIELDS.map((field) => (
          <label
            key={field}
            className="flex flex-col gap-1 text-label font-medium"
            htmlFor={`${id}-${field}`}
          >
            {t(`import.column.${field}`)}
            <select
              id={`${id}-${field}`}
              value={mapping[field]}
              onChange={(event) =>
                onChange({ ...mapping, [field]: Number(event.currentTarget.value) })
              }
              className={selectClass}
            >
              <option value={-1}>{t('import.column.none')}</option>
              {header.map((name, index) => (
                <option key={index} value={index}>
                  {name.trim() || t('import.column.unnamed', { number: index + 1 })}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      {sample.length ? (
        <>
          <h2 className="text-label font-medium text-muted-foreground">{t('import.sample')}</h2>
          <ul className="flex flex-col divide-y divide-border">
            {sample.map((row, index) => (
              <li key={index} className="py-1.5 text-caption">
                <span className="font-medium">{mapping.title >= 0 ? row[mapping.title] : '—'}</span>
                {' · '}
                <span className="text-muted-foreground">
                  {mapping.artist >= 0 ? row[mapping.artist] : '—'}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </fieldset>
  );
}
