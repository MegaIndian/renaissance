import { NEW_WEEKS, newByWeek } from '@renaissance/core';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { useLibrary, useSession } from '../lib/queries';
import { browserLocale, browserWeekStart, weekHeading } from '../lib/weeks';
import { EmptyState } from '../components/EmptyState';
import { NewCard } from '../components/NewCard';
import { SignedOut } from '../components/SignedOut';
import { focusRing } from '../components/focus';

/**
 * Cards per week. A library imported or rebuilt inside the window makes every album new at once;
 * past this many, the week links to the whole library by date added instead of drawing them all.
 */
export const WEEK_CARDS = 48;

/**
 * New in your library (F46): albums and singles added in the last eight weeks, one heading per
 * week, newest first. Everything comes from the library cache the delta refresh keeps, so the page
 * opens with the server down. Reached from the Home row "New this week".
 */
export function NewInLibrary({
  now: fixedNow,
  locale: fixedLocale,
}: {
  /** Tests pin the clock and the browser locale; the app uses the real ones. */
  now?: Date;
  locale?: string;
} = {}) {
  const { t, i18n } = useTranslation();
  const session = useSession();
  const { snapshot, ready } = useLibrary();
  const locale = fixedLocale ?? browserLocale();
  const now = useMemo(() => fixedNow ?? new Date(), [fixedNow]);
  const weeks = useMemo(
    () => newByWeek(snapshot, { now, weekStart: browserWeekStart(locale) }),
    [snapshot, now, locale],
  );

  if (session.status === 'signedOut') return <SignedOut title={t('nav.new')} />;
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <h1 className="text-heading font-semibold">{t('nav.new')}</h1>
      {!weeks.length && ready ? (
        <EmptyState
          title={t('newInLibrary.empty', { weeks: NEW_WEEKS })}
          description={t('newInLibrary.emptyBody')}
        />
      ) : null}
      {weeks.map((week) => {
        const heading = weekHeading(week, t, i18n.language, now, locale);
        return (
          <section key={week.start.getTime()} className="flex flex-col gap-2" aria-label={heading}>
            <div className="flex items-baseline justify-between gap-3">
              <h2 className="text-title font-semibold">{heading}</h2>
              {week.entries.length > WEEK_CARDS ? (
                <Link
                  to="/library?section=albums&sort=dateAdded"
                  className={`inline-flex min-h-6 items-center rounded-sm px-2 text-caption text-muted-foreground hover:text-foreground ${focusRing}`}
                >
                  {t('newInLibrary.seeAll')}
                </Link>
              ) : null}
            </div>
            <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
              {week.entries.slice(0, WEEK_CARDS).map((entry) => (
                <li key={`${entry.kind}:${entry.id}`} className="min-w-0">
                  <NewCard entry={entry} />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
