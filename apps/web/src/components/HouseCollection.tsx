import type { CollectionItem, HubClient } from '@renaissance/core';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

import { collectionStore } from '../lib/hub';
import { swallow } from '../lib/log';
import { useStoreSlice } from '../lib/useStore';
import { EmptyState } from './EmptyState';
import { focusRing } from './focus';

type State =
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; items: readonly CollectionItem[] };

/** One person's part of the house, in the order the hub listed them. */
interface Person {
  id: string;
  name: string;
  items: CollectionItem[];
}

function byPerson(items: readonly CollectionItem[], someone: string): Person[] {
  const people = new Map<string, Person>();
  for (const item of items) {
    const person = people.get(item.profile) ?? {
      id: item.profile,
      name: item.profileName ?? someone,
      items: [],
    };
    person.items.push(item);
    people.set(item.profile, person);
  }
  return [...people.values()];
}

const pathOf: Record<CollectionItem['kind'], string> = {
  track: '',
  album: '/album/',
  artist: '/artist/',
};

/**
 * The Library's "Whole house" (F86), for an admin in advanced mode: every profile's collection, by
 * name, read once from `GET /collection?scope=house` (the hub checks the role). Albums and artists
 * the server lists open their page; a song, or an item Jellyfin has not listed yet, is a line.
 */
export function HouseCollection({ client }: { client: HubClient }) {
  const { t } = useTranslation();
  // Kept with the client it came from: another hub's answer is never shown for this one.
  const [answer, setAnswer] = useState<{ client: HubClient; state: State } | null>(null);
  const state: State = answer?.client === client ? answer.state : { status: 'loading' };
  // Read again when this profile's own collection changes (an add, an Undo), keeping the last list.
  const mine = useStoreSlice(collectionStore, (s) => s.items);

  useEffect(() => {
    let live = true;
    client
      .collection('house')
      .then((items) => {
        if (live) setAnswer({ client, state: { status: 'ready', items } });
      })
      .catch((error: unknown) => {
        if (live) setAnswer({ client, state: { status: 'failed' } });
        swallow('house collection')(error);
      });
    return () => {
      live = false;
    };
  }, [client, mine]);

  if (state.status === 'loading')
    return (
      <p className="text-caption text-muted-foreground" role="status">
        {t('library.houseLoading')}
      </p>
    );
  if (state.status === 'failed') return <EmptyState title={t('library.houseFailed')} quiet />;
  if (!state.items.length) return <EmptyState title={t('library.houseEmpty')} quiet />;
  return (
    <div className="flex flex-col gap-4">
      {byPerson(state.items, t('library.houseSomeone')).map((person) => (
        <section key={person.id} aria-label={person.name} className="flex flex-col gap-2">
          <h2 className="text-label font-medium text-muted-foreground">
            {person.name} · {t('library.houseCount', { count: person.items.length })}
          </h2>
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
            {person.items.map((item) => {
              const listed = !item.item.startsWith('mb:') && item.kind !== 'track';
              const words = (
                <>
                  <span className="truncate text-body font-medium">{item.title}</span>
                  <span className="truncate text-caption text-muted-foreground">
                    {[
                      t(`library.houseKind.${item.kind}`),
                      item.kind === 'artist' ? '' : item.artist,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </>
              );
              return (
                <li key={item.id} className="flex flex-col px-3 py-2">
                  {listed ? (
                    <Link
                      to={`${pathOf[item.kind]}${encodeURIComponent(item.item)}`}
                      className={`flex min-w-0 flex-col rounded-sm ${focusRing}`}
                    >
                      {words}
                    </Link>
                  ) : (
                    words
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
