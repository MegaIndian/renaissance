import { newByWeek, newThisWeek, startOfWeek } from '@renaissance/core';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { useMode } from '../lib/mode';
import { useLibrary } from '../lib/queries';
import { browserWeekStart } from '../lib/weeks';
import { NewCard } from './NewCard';
import { Row, RowItem } from './Row';

/**
 * Home's New this week row (F46), its own chunk so the first load stays in budget. Simple mode keeps
 * to its three rows unless something arrived this week; advanced always shows the row and its link,
 * since earlier weeks may hold something. "See all" opens New in your library.
 */
export function NewThisWeekRow({ now, locale }: { now: Date; locale?: string | undefined }) {
  const { t } = useTranslation();
  const mode = useMode();
  const { snapshot, ready } = useLibrary();
  // Only this week is read, from its first day, so the row is worked out again when the week turns
  // or the cache changes, not on every render.
  const weekStart = browserWeekStart(locale);
  const weekBegan = startOfWeek(now, weekStart).getTime();
  const entries = useMemo(
    () =>
      newThisWeek(newByWeek(snapshot, { now: new Date(weekBegan), weekStart, weeks: 1 })).slice(
        0,
        12,
      ),
    [snapshot, weekBegan, weekStart],
  );
  if (mode !== 'advanced' && !entries.length) return null;
  return (
    <Row
      title={t('newInLibrary.row')}
      to="/new"
      toLabel={t('newInLibrary.seeAll')}
      linkWhenEmpty
      empty={t('newInLibrary.rowEmpty')}
      count={entries.length}
      pending={!ready}
    >
      {entries.map((entry) => (
        <RowItem key={`${entry.kind}:${entry.id}`}>
          <NewCard entry={entry} />
        </RowItem>
      ))}
    </Row>
  );
}
