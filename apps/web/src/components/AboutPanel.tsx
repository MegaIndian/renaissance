/**
 * The About note (F81, ADR 0021), loaded only when opened: the facts block from MusicBrainz, then
 * either the summary (each sentence followed by the sources it came from) or the Wikipedia intro,
 * then every source as a link. "Report a mistake" hides a bad summary for good and asks the hub to
 * read the sources again. Shown on the album and artist pages and in the Ask bar's explain card.
 */
import { HubClientError } from '@renaissance/core';
import type { AboutAnswer, AboutKind, AboutSourceId } from '@renaissance/core/about';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { aboutClientSource } from '../lib/about';
import { Button } from './Button';
import { focusRing } from './focus';

type State =
  | { kind: 'loading' }
  | { kind: 'failed'; why?: string }
  | { kind: 'answer'; answer: AboutAnswer; report?: 'sending' | 'done' | 'failed' };

const link = `rounded-sm underline hover:text-foreground ${focusRing}`;

export function AboutPanel({
  kind,
  id,
  name,
  compact = false,
}: {
  kind: AboutKind;
  id: string;
  name: string;
  /** In the Ask card: no facts grid, a smaller frame. */
  compact?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const language: 'en' | 'gu' = i18n.language === 'gu' ? 'gu' : 'en';
  const [attempt, setAttempt] = useState(0);
  // Made again on every try: a hub or a session that arrived after the panel opened is used.
  const client = useMemo(() => (attempt >= 0 ? aboutClientSource.make() : null), [attempt]);
  /** What the hub said, and for which item, language and attempt. */
  const key = `${kind}|${id}|${language}|${attempt}`;
  const [held, setHeld] = useState<State & { key: string }>({ key: '', kind: 'loading' });
  const state: State = !client ? { kind: 'failed' } : held.key === key ? held : { kind: 'loading' };
  const setState = (next: State) => setHeld({ ...next, key });

  useEffect(() => {
    if (!client) return;
    const controller = new AbortController();
    client.get(kind, id, language, controller.signal).then(
      (answer) => !controller.signal.aborted && setHeld({ key, kind: 'answer', answer }),
      (error: unknown) =>
        !controller.signal.aborted && setHeld({ key, kind: 'failed', why: failureKey(error) }),
    );
    return () => controller.abort();
  }, [client, kind, id, language, key]);

  async function report(answer: AboutAnswer, hash: string): Promise<void> {
    setState({ kind: 'answer', answer, report: 'sending' });
    try {
      const fresh = aboutClientSource.make();
      if (!fresh) throw new Error('signed out');
      const next = await fresh.report(kind, id, language, hash);
      setState({ kind: 'answer', answer: next, report: 'done' });
    } catch {
      setState({ kind: 'answer', answer, report: 'failed' });
    }
  }

  return (
    <section
      aria-label={t('about.region', { name })}
      aria-busy={state.kind === 'loading'}
      className={`flex flex-col gap-3 rounded-md border border-border bg-card ${compact ? 'p-2' : 'p-3'}`}
    >
      {state.kind === 'loading' ? (
        <p role="status" className="text-caption text-muted-foreground">
          {t('about.loading')}
        </p>
      ) : null}
      {state.kind === 'failed' ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status" className="text-caption text-muted-foreground">
            {t(state.why ?? 'about.failed')}
          </p>
          <Button onClick={() => setAttempt((n) => n + 1)}>{t('about.retry')}</Button>
        </div>
      ) : null}
      {state.kind === 'answer' ? (
        <Note
          answer={state.answer}
          compact={compact}
          reportState={state.report}
          onReport={(hash) => void report(state.answer, hash)}
        />
      ) : null}
    </section>
  );
}

/** The line for a failed read: too many this minute, the server, or MusicBrainz. */
export function failureKey(error: unknown): string {
  if (!(error instanceof HubClientError)) return 'about.failed';
  if (error.status === 429) return 'about.tooMany';
  if (error.code === 'jellyfin_unreachable' || error.status === 401 || error.status === 404)
    return 'about.failedServer';
  return 'about.failed';
}

function Note({
  answer,
  compact,
  reportState,
  onReport,
}: {
  answer: AboutAnswer;
  compact: boolean;
  reportState: 'sending' | 'done' | 'failed' | undefined;
  onReport: (hash: string) => void;
}) {
  const { t } = useTranslation();
  const urlOf = new Map(answer.sources.map((s) => [s.id, s.url]));
  const sourceName = (id: AboutSourceId) => t(`about.source.${id}`);
  const { summary, excerpt } = answer;

  return (
    <>
      {compact ? null : <Facts answer={answer} />}
      {summary ? (
        <div className="flex flex-col gap-1">
          <h3 className="text-label font-medium text-muted-foreground">{t('about.summary')}</h3>
          <p className="max-w-3xl text-body" lang={summary.language}>
            {summary.sentences.map((s, i) => (
              <span key={i}>
                {s.text}{' '}
                <span className="text-caption text-muted-foreground">
                  [
                  {s.sources.map((source, j) => {
                    const url = urlOf.get(source);
                    return (
                      <span key={source}>
                        {j > 0 ? ', ' : null}
                        {url ? (
                          <a
                            href={url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={link}
                            aria-label={`${t('about.cites', { names: sourceName(source) })} (${t('about.opensNew')})`}
                          >
                            {sourceName(source)}
                          </a>
                        ) : (
                          sourceName(source)
                        )}
                      </span>
                    );
                  })}
                  ]
                </span>{' '}
              </span>
            ))}
          </p>
          <p className="text-caption text-muted-foreground">{t('about.written')}</p>
        </div>
      ) : null}
      {!summary && excerpt ? (
        <div className="flex flex-col gap-1">
          <h3 className="text-label font-medium text-muted-foreground">
            {t('about.excerpt', { language: t(`about.language.${excerpt.language}`) })}
          </h3>
          <p className="max-w-3xl text-body" lang={excerpt.language}>
            {excerpt.text}
          </p>
        </div>
      ) : null}
      {answer.reason ? (
        <p className="text-caption text-muted-foreground">{t(`about.reason.${answer.reason}`)}</p>
      ) : null}
      {answer.sources.length ? (
        <div className="flex flex-col gap-1">
          <h3 className="text-label font-medium text-muted-foreground">{t('about.sources')}</h3>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-caption text-muted-foreground">
            {answer.sources.map((s) => (
              <li key={s.id}>
                <a
                  href={s.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={link}
                  aria-label={`${sourceName(s.id)}: ${s.title} (${t('about.opensNew')})`}
                >
                  {sourceName(s.id)}
                  {s.language ? ` (${t(`about.language.${s.language}`)})` : ''}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {summary || reportState ? (
        <div className="flex flex-wrap items-center gap-3">
          {summary && reportState !== 'sending' ? (
            <Button tone="ghost" className="px-0" onClick={() => onReport(summary.hash)}>
              {t('about.report')}
            </Button>
          ) : null}
          {reportState ? (
            <p role="status" className="text-caption text-muted-foreground">
              {t(
                reportState === 'sending'
                  ? 'about.reporting'
                  : reportState === 'done'
                    ? 'about.reported'
                    : 'about.reportFailed',
              )}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** The facts block: year (or active years), type, area, label, genres, tracklist notes. */
function Facts({ answer }: { answer: AboutAnswer }) {
  const { t } = useTranslation();
  const f = answer.facts;
  const rows: [string, string][] = [];
  if (answer.kind === 'album' && f.year) rows.push([t('about.facts.released'), String(f.year)]);
  if (answer.kind === 'artist' && f.year)
    rows.push([
      t('about.facts.active'),
      f.endYear
        ? t('about.facts.activeSpan', { start: f.year, end: f.endYear })
        : t('about.facts.activeFrom', { year: f.year }),
    ]);
  if (f.type) rows.push([t('about.facts.type'), f.type]);
  if (f.area) rows.push([t('about.facts.area'), f.area]);
  if (f.labels.length) rows.push([t('about.facts.label'), f.labels.join(', ')]);
  if (f.genres.length) rows.push([t('about.facts.genres'), f.genres.join(', ')]);
  const tracklist = [
    f.tracks ? t('about.facts.tracks', { count: f.tracks }) : null,
    f.format,
    f.editions ? t('about.facts.editions', { count: f.editions }) : null,
  ].filter(Boolean);
  if (tracklist.length) rows.push([t('about.facts.tracklist'), tracklist.join(' · ')]);
  if (!rows.length && !f.description) return null;
  return (
    <div className="flex flex-col gap-2">
      {f.description ? <p className="text-body text-muted-foreground">{f.description}</p> : null}
      {rows.length ? (
        <dl className="flex flex-col gap-1 text-caption">
          {rows.map(([term, value]) => (
            <div key={term} className="flex gap-3">
              <dt className="w-32 shrink-0 text-muted-foreground">{term}</dt>
              <dd className="min-w-0 break-words">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </div>
  );
}
