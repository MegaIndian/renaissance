/**
 * Year in review on the web (F48): the whole listening log of the signed-in user, read once per
 * change of the log, with the library's Jellyfin play counts and the hub's mood tags, summed by
 * core's `year-review`. Loaded with the year screen only.
 */
import type { ListenEvent } from '@renaissance/core';
import { reviewYears, yearReview } from '@renaissance/core/year-review';
import type { YearReview } from '@renaissance/core/year-review';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { getListeningLog, useHistory } from './history';
import { moodTagsStore } from './mood';
import { useSnapshot } from './queries';
import { useStoreValue } from './useStore';

/** The year in the URL when it is a sensible one, else this year. */
export function yearFromParam(param: string | undefined, now: Date = new Date()): number {
  const year = Number(param);
  return Number.isInteger(year) && year >= 1900 && year <= now.getFullYear() + 1
    ? year
    : now.getFullYear();
}

/** Every play of the signed-in user, read again whenever the log changes. */
function useAllListens() {
  const { key, version, ready } = useHistory();
  return useQuery({
    queryKey: ['history', key, version, 'all'],
    queryFn: (): Promise<ListenEvent[]> =>
      getListeningLog()?.events() ?? Promise.resolve([] as ListenEvent[]),
    enabled: ready && key !== null,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export interface YearData {
  /** False until the log has been read. */
  ready: boolean;
  review: YearReview | null;
  /** Years with something to show, newest first. */
  years: number[];
  events: readonly ListenEvent[];
}

export function useYearReview(year: number, now: Date = new Date()): YearData {
  const { data: events, isSuccess, isError } = useAllListens();
  const { tracks, artists } = useSnapshot();
  const { tags } = useStoreValue(moodTagsStore);
  const thisYear = now.getFullYear();
  // A log that cannot be read is an empty one: the year still shows Jellyfin's estimate.
  const ready = isSuccess || isError;
  return useMemo(() => {
    const list = events ?? [];
    return {
      ready,
      events: list,
      years: reviewYears(list, tracks, { now: new Date(thisYear, 6, 1) }),
      review: ready ? yearReview({ year, events: list, library: tracks, artists, tags }) : null,
    };
  }, [events, ready, tracks, artists, tags, year, thisYear]);
}
