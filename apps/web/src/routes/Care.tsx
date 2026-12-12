import { GROUP_OF } from '@renaissance/core/care';
import type {
  CareAnswer,
  CareGroup,
  CareLogEntry,
  CareRecord,
  CareStatus,
  TagChange,
} from '@renaissance/core/care';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { SegmentedControl } from '../components/SegmentedControl';
import { CareCallError, careApi } from '../lib/care';
import type { CareAction } from '../lib/care';
import { usePageTitle } from '../lib/title';
import { toast } from '../lib/toast';

const GROUPS: readonly CareGroup[] = ['duplicates', 'albums', 'tags', 'covers'];
const GROUP_KEY: Record<CareGroup, string> = {
  duplicates: 'care.groupDuplicates',
  albums: 'care.groupAlbums',
  tags: 'care.groupTags',
  covers: 'care.groupCovers',
};
const FIELD_KEY: Record<TagChange['field'], string> = {
  albumArtist: 'care.fieldAlbumArtist',
  artist: 'care.fieldArtist',
  album: 'care.fieldAlbum',
  year: 'care.fieldYear',
  track: 'care.fieldTrack',
  disc: 'care.fieldDisc',
};
const SOURCE_KEY = {
  library: 'care.sourceLibrary',
  path: 'care.sourcePath',
  musicbrainz: 'care.sourceMusicbrainz',
  deezer: 'care.sourceDeezer',
} as const;
/** Rows a proposal shows before "and N more". */
const PREVIEW_ROWS = 6;
/** How often the screen asks again while a check runs. */
const POLL_MS = 2_000;
const CARE_KEY = ['care'] as const;

/** The words for a refusal, as a catalog key. */
export function careErrorKey(error: unknown): string {
  const code = error instanceof CareCallError ? error.code : 'failed';
  if (code === 'stale') return 'care.failedStale';
  if (code === 'changed') return 'care.failedChanged';
  if (code === 'upstream_error') return 'care.failedServer';
  if (code === 'admins') return 'care.adminsOnly';
  if (code === 'away') return 'care.hubAway';
  return 'care.failed';
}

/** What a finding is about, in one line. */
export function problemText(f: CareRecord, t: TFunction): string {
  const count = f.items.length;
  switch (f.kind) {
    case 'duplicate-song':
      return t('care.kindDuplicate', { count });
    case 'split-album':
      return f.differs?.length
        ? t('care.kindSplitDiffers', {
            count,
            fields: f.differs.map((d) => t(FIELD_KEY[d])).join(', '),
          })
        : t('care.kindSplit', { count });
    case 'missing-album-artist':
      return t('care.kindMissingAlbumArtist', { count });
    case 'missing-year':
      return t('care.kindMissingYear', { count });
    case 'missing-track':
      return t('care.kindMissingTrack', { count });
    case 'unknown-artist':
      return t('care.kindUnknownArtist');
    case 'artist-spelling':
      return t('care.kindSpelling', { names: (f.variants ?? []).join(' · ') });
    case 'missing-cover':
      return t('care.kindMissingCover');
  }
}

/** A tag proposal folded into rows: one per field, old and new value, with how many songs. */
export function changeRows(
  changes: readonly TagChange[],
): { field: TagChange['field']; from: TagChange['from']; to: TagChange['to']; count: number }[] {
  const rows = new Map<
    string,
    { field: TagChange['field']; from: TagChange['from']; to: TagChange['to']; count: number }
  >();
  for (const c of changes) {
    // Track numbers differ per song: one row says "track: none → 1, 2, 3".
    const key = c.field === 'track' ? 'track' : `${c.field}|${String(c.from)}|${String(c.to)}`;
    const row = rows.get(key);
    if (!row) rows.set(key, { field: c.field, from: c.from, to: c.to, count: 1 });
    else {
      row.count += 1;
      if (c.field === 'track') row.to = `${String(row.to)}, ${String(c.to)}`;
    }
  }
  return [...rows.values()];
}

/**
 * Library care (F83), admins only: what the weekly check found, grouped, each with its proposed fix
 * and a preview; Apply, Ignore, and Undo for every applied fix; the check's progress and the log.
 */
export function Care() {
  const { t, i18n } = useTranslation();
  usePageTitle(t('care.title'));
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<CareStatus>('open');
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [logOpen, setLogOpen] = useState(false);
  // Asked again every two seconds while a check runs, so the progress moves.
  const care = useQuery({
    queryKey: CARE_KEY,
    queryFn: () => careApi.load(),
    refetchInterval: (q) => (q.state.data?.scan.running ? POLL_MS : false),
  });
  const answer = care.data ?? null;
  const problem = care.error ? careErrorKey(care.error) : null;
  const running = answer?.scan.running ?? false;
  // An open log follows what happens: it is read again whenever the findings change.
  const logQuery = useQuery({
    queryKey: [...CARE_KEY, 'log', care.dataUpdatedAt],
    queryFn: () => careApi.log(100),
    enabled: logOpen,
  });
  const log = logOpen ? (logQuery.data ?? null) : null;
  const setAnswer = (update: (a: CareAnswer | undefined) => CareAnswer | undefined) =>
    queryClient.setQueryData<CareAnswer>(CARE_KEY, update);
  const load = () => void care.refetch();

  async function scan(): Promise<void> {
    try {
      const { scan } = await careApi.scan();
      setAnswer((a) => (a ? { ...a, scan } : { scan, findings: [] }));
    } catch (error) {
      const key = careErrorKey(error);
      if (error instanceof CareCallError && error.code === 'jellyfin_not_configured')
        toast(t('care.notConfigured'), { tone: 'danger' });
      else toast(t(key), { tone: 'danger' });
    }
  }

  const replace = (record: CareRecord) =>
    setAnswer((a) =>
      a ? { ...a, findings: a.findings.map((f) => (f.id === record.id ? record : f)) } : a,
    );

  async function act(f: CareRecord, action: CareAction, quiet = false): Promise<void> {
    setPending((p) => new Set(p).add(f.id));
    try {
      const record = await careApi.act(f.id, action);
      replace(record);
      if (quiet) return;
      const message = {
        apply: 'care.applied',
        undo: 'care.undone',
        ignore: 'care.ignoredToast',
        restore: 'care.restored',
      }[action];
      const back: Record<CareAction, CareAction> = {
        apply: 'undo',
        undo: 'apply',
        ignore: 'restore',
        restore: 'ignore',
      };
      toast(t(message, { title: f.title }), {
        undo: () => void act(record, back[action], true),
      });
    } catch (error) {
      toast(t(careErrorKey(error)), { tone: 'danger' });
      // The finding may have changed on the hub (applied elsewhere, gone): show what it says now.
      load();
    } finally {
      setPending((p) => {
        const next = new Set(p);
        next.delete(f.id);
        return next;
      });
    }
  }

  const when = (at: string | undefined): string => {
    const d = at ? new Date(at) : null;
    return d && !Number.isNaN(d.getTime())
      ? d.toLocaleString(i18n.language, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        })
      : '';
  };

  if (problem && !answer) {
    return (
      <div className="mx-auto flex max-w-3xl flex-col gap-3">
        <h1 className="text-heading font-semibold">{t('care.title')}</h1>
        <EmptyState title={t(problem)} />
      </div>
    );
  }

  const shown = (answer?.findings ?? []).filter((f) => f.status === filter);
  const scanState = answer?.scan;
  const progress = !scanState
    ? null
    : scanState.running
      ? scanState.phase === 'looking-up'
        ? t('care.phaseLookingUp', { done: scanState.done, total: scanState.total })
        : scanState.phase === 'checking'
          ? t('care.phaseChecking', { count: scanState.songs ?? 0 })
          : t('care.phaseReading')
      : scanState.failed
        ? t('care.checkFailed')
        : scanState.finishedAt
          ? t('care.lastChecked', {
              when: when(scanState.finishedAt),
              count: scanState.songs ?? 0,
            })
          : t('care.neverChecked');

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <h1 className="text-heading font-semibold">{t('care.title')}</h1>
      <p className="text-caption text-muted-foreground">{t('care.intro')}</p>
      <div className="flex flex-wrap items-center gap-3">
        <Button tone="primary" disabled={!answer || running} onClick={() => void scan()}>
          {t('care.checkNow')}
        </Button>
        {progress ? (
          <p className="text-caption text-muted-foreground" role="status">
            {progress}
          </p>
        ) : null}
      </div>
      {running && scanState && scanState.total > 0 ? (
        <progress
          className="h-1 w-full accent-primary"
          max={scanState.total}
          value={scanState.done}
          aria-label={progress ?? t('care.checkNow')}
        />
      ) : null}

      <SegmentedControl
        label={t('care.filter')}
        value={filter}
        options={[
          { value: 'open', label: t('care.filterOpen') },
          { value: 'ignored', label: t('care.filterIgnored') },
          { value: 'applied', label: t('care.filterApplied') },
        ]}
        onChange={(v: CareStatus) => setFilter(v)}
      />

      {answer && shown.length === 0 ? (
        <EmptyState
          title={t('care.empty')}
          {...(filter === 'open' && answer.scan.finishedAt
            ? { description: t('care.emptyOpen') }
            : {})}
        />
      ) : null}
      {shown.length ? (
        <p className="text-caption text-muted-foreground">
          {t('care.count', { count: shown.length })}
        </p>
      ) : null}

      {GROUPS.map((group) => {
        const list = shown.filter((f) => GROUP_OF[f.kind] === group);
        if (!list.length) return null;
        return (
          <section key={group} aria-label={t(GROUP_KEY[group])} className="flex flex-col gap-2">
            <h2 className="text-title font-semibold">{t(GROUP_KEY[group])}</h2>
            <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
              {list.map((f) => (
                <FindingRow
                  key={f.id}
                  finding={f}
                  busy={pending.has(f.id)}
                  onAct={(action) => void act(f, action)}
                />
              ))}
            </ul>
          </section>
        );
      })}

      <section aria-label={t('care.log')} className="flex flex-col gap-2">
        <div className="flex items-center gap-3">
          <h2 className="text-title font-semibold">{t('care.log')}</h2>
          <Button tone="ghost" aria-expanded={logOpen} onClick={() => setLogOpen((open) => !open)}>
            {logOpen ? t('care.logHide') : t('care.logShow')}
          </Button>
        </div>
        {log && !log.length ? (
          <p className="text-caption text-muted-foreground">{t('care.logEmpty')}</p>
        ) : null}
        {log?.length ? (
          <ul className="flex max-h-96 flex-col divide-y divide-border overflow-y-auto rounded-md border border-border">
            {log.map((entry) => (
              <li key={entry.id} className="flex flex-col gap-0.5 px-3 py-2">
                <span className="text-caption text-muted-foreground">
                  {[when(entry.at), entry.who].filter(Boolean).join(' · ')}
                </span>
                <span className="text-body">{logText(entry, t)}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </div>
  );
}

function logText(entry: CareLogEntry, t: TFunction): string {
  const title = entry.title ?? '';
  switch (entry.action) {
    case 'scan':
      return t('care.logScan', { count: entry.count ?? 0 });
    case 'failed':
      return t('care.logFailed');
    case 'apply':
      return t('care.logApply', { title });
    case 'undo':
      return t('care.logUndo', { title });
    case 'ignore':
      return t('care.logIgnore', { title });
    case 'restore':
      return t('care.logRestore', { title });
  }
}

function FindingRow({
  finding: f,
  busy,
  onAct,
}: {
  finding: CareRecord;
  busy: boolean;
  onAct: (action: CareAction) => void;
}) {
  const { t } = useTranslation();
  const heading = [f.title, f.artist].filter(Boolean).join(' · ');
  const applyLabel =
    f.fix?.kind === 'hide' ? t('care.applyHide', { count: f.fix.hide.length }) : t('care.apply');
  return (
    <li className="flex flex-col gap-2 px-3 py-3" aria-label={heading}>
      <div className="flex min-w-0 flex-col">
        <span className="truncate font-medium">{heading}</span>
        <span className="text-caption text-muted-foreground">{problemText(f, t)}</span>
      </div>
      <Preview finding={f} />
      {f.status === 'applied' && f.appliedBy ? (
        <p className="text-caption text-muted-foreground">
          {t('care.appliedBy', { name: f.appliedBy })}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {f.status === 'open' && f.fix ? (
          <Button tone="secondary" disabled={busy} onClick={() => onAct('apply')}>
            {busy ? t('care.working') : applyLabel}
          </Button>
        ) : null}
        {f.status === 'open' ? (
          <Button tone="ghost" disabled={busy} onClick={() => onAct('ignore')}>
            {t('care.ignore')}
          </Button>
        ) : null}
        {f.status === 'applied' ? (
          <Button tone="secondary" disabled={busy} onClick={() => onAct('undo')}>
            {busy ? t('care.working') : t('care.undo')}
          </Button>
        ) : null}
        {f.status === 'ignored' ? (
          <Button tone="secondary" disabled={busy} onClick={() => onAct('restore')}>
            {t('care.restore')}
          </Button>
        ) : null}
      </div>
    </li>
  );
}

function Preview({ finding: f }: { finding: CareRecord }) {
  const { t } = useTranslation();
  const source = f.source && f.fix ? t(SOURCE_KEY[f.source]) : null;
  const value = (v: string | number | null) =>
    v === null || v === '' ? t('care.noValue') : String(v);

  if (!f.fix) {
    return <p className="text-caption text-muted-foreground">{t('care.noFix')}</p>;
  }

  if (f.fix.kind === 'hide') {
    const fix = f.fix;
    const keep = f.items.find((i) => i.id === fix.keep);
    const extra = f.items.filter((i) => fix.hide.includes(i.id));
    const paths = extra.map((i) => i.path).filter((p): p is string => !!p);
    return (
      <div className="flex flex-col gap-2 text-caption">
        <ul className="flex flex-col gap-1">
          {keep ? (
            <li className="flex flex-col">
              <span>
                <span className="font-medium">{t('care.keep')}</span>
                {keep.quality ? ` · ${keep.quality}` : ''}
                {keep.album ? ` · ${keep.album}` : ''}
              </span>
              {keep.path ? (
                <span className="break-all font-mono text-muted-foreground">{keep.path}</span>
              ) : null}
            </li>
          ) : null}
          {extra.map((i) => (
            <li key={i.id} className="flex flex-col">
              <span>
                <span className="font-medium">{t('care.hide')}</span>
                {i.quality ? ` · ${i.quality}` : ''}
                {i.album ? ` · ${i.album}` : ''}
              </span>
              {i.path ? (
                <span className="break-all font-mono text-muted-foreground">{i.path}</span>
              ) : null}
            </li>
          ))}
        </ul>
        <p className="text-muted-foreground">{t('care.hideNote')}</p>
        {paths.length ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-muted-foreground">{t('care.filesToRemove')}</span>
            <Button
              tone="ghost"
              onClick={() =>
                void navigator.clipboard
                  ?.writeText(paths.join('\n'))
                  .then(() => toast(t('care.pathsCopied')))
                  .catch(() => undefined)
              }
            >
              {t('care.copyPaths')}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  if (f.fix.kind === 'cover') {
    return (
      <div className="flex items-center gap-3 text-caption">
        <img
          src={f.fix.imageUrl}
          alt={t('care.coverFrom', { title: f.title })}
          className="size-16 rounded-sm border border-border object-cover"
          loading="lazy"
          referrerPolicy="no-referrer"
        />
        {source ? <span className="text-muted-foreground">{source}</span> : null}
      </div>
    );
  }

  const rows = changeRows(f.fix.changes);
  return (
    <div className="flex flex-col gap-1 text-caption">
      <ul className="flex flex-col gap-0.5">
        {rows.slice(0, PREVIEW_ROWS).map((r, i) => (
          <li key={i}>
            {t('care.change', {
              field: t(FIELD_KEY[r.field]),
              from: value(r.from),
              to: value(r.to),
            })}{' '}
            <span className="text-muted-foreground">{t('care.onSongs', { count: r.count })}</span>
          </li>
        ))}
        {rows.length > PREVIEW_ROWS ? (
          <li className="text-muted-foreground">
            {t('care.more', { count: rows.length - PREVIEW_ROWS })}
          </li>
        ) : null}
      </ul>
      {source ? <span className="text-muted-foreground">{source}</span> : null}
    </div>
  );
}
