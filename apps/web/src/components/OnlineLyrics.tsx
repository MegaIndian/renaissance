import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ServerError } from '@renaissance/core';
import type { Track } from '@renaissance/core';
import { lyricsFileName, matchToLyrics } from '@renaissance/core/lrclib';
import type { LyricsMatch } from '@renaissance/core/lrclib';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { hubStore } from '../lib/hub';
import { swallow } from '../lib/log';
import { useSettings } from '../lib/mode';
import {
  FIRST,
  HIDDEN,
  OnlineLyricsError,
  chosenIndex,
  fetchOnlineLyrics,
  setLyricsChoice,
  useLyricsChoice,
  useOnline,
} from '../lib/online-lyrics';
import { queryKeys } from '../lib/queries';
import { sessionStore } from '../lib/session';
import { toast } from '../lib/toast';
import { useStoreValue } from '../lib/useStore';
import { Button } from './Button';
import { EmptyState } from './EmptyState';
import { PlainLyrics, SyncedLyrics } from './LyricsView';

/**
 * Lyrics from LrcLib (F41) when the server has none: asked through the hub, which keeps one cache
 * for the house. Only with the setting on, a hub to ask and a connection. The view says where they
 * came from; "Wrong lyrics?" shows the next match or hides them for this song on this device; an
 * admin can save them to the server for every app, and undo that. Every action toasts with an undo.
 */
export function OnlineLyrics({
  track,
  labelledBy,
  advanced,
}: {
  track: Track;
  labelledBy: string;
  advanced: boolean;
}) {
  const { t } = useTranslation();
  const settings = useSettings();
  const hub = useStoreValue(hubStore);
  const online = useOnline();
  const session = sessionStore.get().session;
  const enabled =
    settings.onlineLyrics && online && !!hub.client && hub.status !== 'unauthorized' && !!session;
  const query = useQuery({
    queryKey: queryKeys.onlineLyrics(track.id),
    queryFn: ({ signal }) =>
      fetchOnlineLyrics(hub.client?.url ?? '', session?.token ?? '', track.id, signal),
    enabled,
    staleTime: 30 * 60_000,
    retry: 1,
  });
  const choice = useLyricsChoice(track.id);

  const none = (
    <EmptyState
      title={t('lyrics.none')}
      {...(advanced
        ? { description: t(settings.onlineLyrics ? 'lyrics.source' : 'lyrics.onlineOff') }
        : {})}
    />
  );
  if (!enabled) return none;
  if (query.isPending) {
    return (
      <p role="status" className="text-body text-muted-foreground">
        {t('lyrics.looking')}
      </p>
    );
  }
  if (query.isError) {
    return (
      <EmptyState
        title={t('lyrics.none')}
        description={t(
          query.error instanceof OnlineLyricsError && query.error.service === 'jellyfin'
            ? 'lyrics.failed'
            : 'lyrics.onlineFailed',
        )}
        action={<Button onClick={() => void query.refetch()}>{t('actions.retry')}</Button>}
      />
    );
  }
  const { matches, canSave } = query.data;
  if (!matches.length) return none;
  if (choice === HIDDEN) {
    return (
      <EmptyState
        title={t('lyrics.hidden')}
        action={
          <Button onClick={() => setLyricsChoice(track.id, FIRST)}>{t('lyrics.showAgain')}</Button>
        }
      />
    );
  }
  const index = chosenIndex(matches, choice);
  const match = matches[index] as LyricsMatch;
  return (
    <Found
      key={`${track.id}:${match.id}`}
      track={track}
      match={match}
      index={index}
      total={matches.length}
      choice={choice}
      nextId={matches[index + 1]?.id}
      canSave={canSave}
      labelledBy={labelledBy}
    />
  );
}

function Found({
  track,
  match,
  index,
  total,
  choice,
  nextId,
  canSave,
  labelledBy,
}: {
  track: Track;
  match: LyricsMatch;
  index: number;
  total: number;
  /** What is stored for the song now, restored by an undo. */
  choice: number;
  /** The next match's LrcLib id, when there is one. */
  nextId: number | undefined;
  canSave: boolean;
  labelledBy: string;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);
  const choices = useId();
  const lyrics = matchToLyrics(track.id, match);
  if (!lyrics) return <EmptyState title={t('lyrics.none')} />;

  const choose = (next: number, message: string) => {
    setLyricsChoice(track.id, next);
    toast(message, { undo: () => setLyricsChoice(track.id, choice) });
  };

  const serverLyrics = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.lyrics(track.id) });

  const remove = async () => {
    const { adapter, session } = sessionStore.get();
    if (!adapter || !session) return;
    try {
      await adapter.deleteLyrics(session, track.id);
      toast(t('lyrics.removed'));
    } catch (error) {
      swallow('lyrics: remove from the server')(error);
      toast(t('lyrics.removeFailed'), { tone: 'danger' });
    }
    await serverLyrics();
  };

  const save = async () => {
    const { adapter, session } = sessionStore.get();
    if (!adapter || !session) return;
    setSaving(true);
    try {
      await adapter.saveLyrics(session, track.id, match.text, lyricsFileName(match));
      toast(t('lyrics.saved'), { undo: () => void remove() });
      // The screen now shows the server's copy, as every other app will.
      await serverLyrics();
    } catch (error) {
      const refused =
        error instanceof ServerError && (error.status === 401 || error.status === 403);
      if (!refused) swallow('lyrics: save to the server')(error);
      toast(t(refused ? 'lyrics.saveForbidden' : 'lyrics.saveFailed'), { tone: 'danger' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p className="text-caption text-muted-foreground">
            {t('lyrics.fromLrclib')}
            {index > 0 ? ` · ${t('lyrics.showingMatch', { n: index + 1, total })}` : ''}
          </p>
          <Button
            tone="ghost"
            className="px-0 py-1 text-caption"
            aria-expanded={asking}
            aria-controls={choices}
            onClick={() => setAsking((v) => !v)}
          >
            {t('lyrics.wrong')}
          </Button>
          {canSave ? (
            <Button
              className="ml-auto py-1 text-caption"
              disabled={saving}
              title={t('lyrics.saveHelp')}
              onClick={() => void save()}
            >
              {t('lyrics.save')}
            </Button>
          ) : null}
        </div>
        <div id={choices} hidden={!asking} className="flex flex-wrap gap-2">
          {nextId !== undefined ? (
            <Button
              onClick={() => choose(nextId, t('lyrics.showingMatch', { n: index + 2, total }))}
            >
              {t('lyrics.tryAnother')}
            </Button>
          ) : null}
          <Button onClick={() => choose(HIDDEN, t('lyrics.hidden'))}>{t('lyrics.hide')}</Button>
        </div>
      </div>
      {lyrics.synced ? (
        <SyncedLyrics lyrics={lyrics} labelledBy={labelledBy} />
      ) : (
        <PlainLyrics lyrics={lyrics} labelledBy={labelledBy} />
      )}
    </>
  );
}
