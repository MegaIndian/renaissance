/**
 * "Because you listened to X" (F44) on web: the seeds come from this user's listening log (F47),
 * read again whenever a play is logged, and each seed's similar items from the server, cached per
 * seed so a new play only asks the server when it changes the seeds. The picking, weighting and
 * de-duplication are core's (`because-you-listened.ts`). Loaded with the rows, never with the shell.
 */
import {
  becauseWindow,
  buildBecauseRows,
  pickSeeds,
  recentPlays,
  seedKey,
} from '@renaissance/core';
import type { BecauseRow, BecauseSeed, SimilarItems } from '@renaissance/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { getListeningLog, useHistory } from './history';
import { sessionStore } from './session';

/** Seeds asked about beyond the rows shown, so a seed with too few new items can be replaced. */
const SPARE_SEEDS = 2;
const PER_ROW = 12;

export interface BecauseState {
  /** `loading` until the log and the server's answers are in. */
  status: 'loading' | 'ready' | 'failed';
  rows: BecauseRow[];
  /** Seeds found in the log; none means there is nothing to base rows on yet. */
  seeds: BecauseSeed[];
}

async function similarOf(seed: BecauseSeed): Promise<SimilarItems> {
  const { adapter, session } = sessionStore.get();
  if (!adapter || !session) throw new Error('signed out');
  const library = adapter.library(session);
  // More than a row holds: what was played recently and what another row shows are dropped.
  const limit = PER_ROW + 8;
  return seed.kind === 'artist'
    ? { artists: await library.similarArtists(seed.id, limit) }
    : { albums: await library.similarAlbums(seed.id, limit) };
}

/** Up to `rows` rows for the signed-in user, refreshed as plays come in. */
export function useBecause(rows: number): BecauseState {
  const { key, version, ready } = useHistory();
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['because', key, version, rows],
    queryFn: async (): Promise<Omit<BecauseState, 'status'>> => {
      const log = getListeningLog();
      if (!log) return { rows: [], seeds: [] };
      const now = new Date();
      const events = await log.events(becauseWindow(now));
      const seeds = pickSeeds(events, { now, limit: rows + SPARE_SEEDS });
      // Each seed's answer is cached on its own, so a new play asks only about new seeds.
      const answers = await Promise.allSettled(
        seeds.map((seed) =>
          client.fetchQuery({
            queryKey: ['becauseSimilar', key, seed.kind, seed.id],
            queryFn: () => similarOf(seed),
            staleTime: 30 * 60_000,
          }),
        ),
      );
      const similar = new Map<string, SimilarItems>();
      answers.forEach((answer, i) => {
        const seed = seeds[i];
        if (seed && answer.status === 'fulfilled') similar.set(seedKey(seed), answer.value);
      });
      // The server answered for no seed: fail, so the query retries and is asked again later
      // instead of keeping "could not load" as an answer.
      if (seeds.length && !similar.size) throw new Error('no similar items');
      return {
        seeds,
        rows: buildBecauseRows(seeds, similar, recentPlays(events, now), {
          limit: rows,
          perRow: PER_ROW,
        }),
      };
    },
    enabled: ready && key !== null,
    // A new play keeps the rows on screen while they are worked out again; another user's never.
    placeholderData: (previous, q) => (q?.queryKey[1] === key ? previous : undefined),
    // A new play changes the key; time alone moves the 14-day window, so the rows are read again
    // when Home is opened after a while.
    staleTime: 10 * 60_000,
  });
  if (query.data) return { status: 'ready', ...query.data };
  return { status: query.isError ? 'failed' : 'loading', rows: [], seeds: [] };
}
