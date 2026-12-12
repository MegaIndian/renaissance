import { MatchCancelledError } from '@renaissance/core/playlist-import';
import { SpotifyError, isSpotifyClientId, spotifyAcceptsRedirect } from '@renaissance/core/spotify';
import type { FollowedArtists, SpotifySources } from '@renaissance/core/spotify';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router';

import { swallow } from '../lib/log';
import { useLibrary } from '../lib/queries';
import {
  favoriteArtists,
  finishSignIn,
  forgetClientId,
  loadSources,
  runSpotifyImport,
  saveClientId,
  savedClientId,
  signOutSpotify,
  spotifyRedirectUri,
  spotifyToken,
  startSignIn,
} from '../lib/spotify-import';
import type {
  FinishResult,
  RunProgress,
  SignInFailure,
  SpotifyImportResult,
} from '../lib/spotify-import';
import { Button } from './Button';
import { EmptyState } from './EmptyState';
import { focusRing } from './focus';

type Notice = SignInFailure | 'expiredToken' | 'rateLimited' | 'network' | 'server' | 'start';

type Panel =
  | { step: 'setup' }
  | { step: 'ready'; notice?: Notice | undefined }
  | { step: 'finishing' }
  | { step: 'loading'; waitSeconds?: number }
  | { step: 'failed'; notice: Notice; retryAfter?: number | undefined }
  | {
      step: 'pick';
      sources: SpotifySources;
      /** What was ticked before a cancel or a failed run, so it need not be ticked again. */
      selection?: Selection | undefined;
      notice?: Notice | undefined;
      retryAfter?: number | undefined;
    }
  | { step: 'running'; sources: SpotifySources; selection: Selection; progress: RunProgress };

/**
 * The answer from Spotify is read once per page load: React runs effects twice in development, and
 * a second read would find the one-use state already spent.
 */
let finishing: { search: string; result: Promise<FinishResult> } | null = null;
function finishOnce(search: string): Promise<FinishResult> {
  if (finishing?.search !== search) finishing = { search, result: finishSignIn(search) };
  return finishing.result;
}

function hasCallback(search: string): boolean {
  return new URLSearchParams(search).has('state');
}

function firstPanel(search: string): Panel {
  if (hasCallback(search)) return { step: 'finishing' };
  if (spotifyToken()) return { step: 'loading' };
  return idOrSetup();
}

/** 'ready' with a notice needs a saved client id to sign in with; without one (storage blocked), the setup. */
function idOrSetup(notice?: Notice): Panel {
  return savedClientId() ? { step: 'ready', notice } : { step: 'setup' };
}

function noticeOf(error: unknown): { notice: Notice; retryAfter?: number | undefined } | null {
  if (error instanceof MatchCancelledError) return null;
  if (!(error instanceof SpotifyError)) {
    swallow('spotify import failed')(error);
    return { notice: 'server' };
  }
  switch (error.reason) {
    case 'cancelled':
      return null;
    case 'unauthorized':
      return { notice: 'expiredToken' };
    case 'forbidden':
      // Most often an account not yet added under User Management in a development-mode app.
      return { notice: 'refused' };
    case 'rateLimited':
      return { notice: 'rateLimited', retryAfter: error.retryAfter };
    case 'network':
      return { notice: 'network' };
    default:
      return { notice: 'server' };
  }
}

/**
 * "Sign in with Spotify" on the import screen (F59): the person's own Spotify app client id, the
 * sign-in, the pick of playlists, Liked Songs and followed artists, and the read with its progress.
 * What it found goes to the import screen's review, one playlist at a time.
 */
export function SpotifyImport({
  libraryReady,
  onDone,
}: {
  libraryReady: boolean;
  onDone: (result: SpotifyImportResult) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { search } = useLocation();
  const [panel, setPanel] = useState<Panel>(() => firstPanel(search));
  const run = useRef<AbortController | null>(null);
  useEffect(() => () => run.current?.abort(), []);

  const step = panel.step;
  useEffect(() => {
    if (step !== 'finishing') return;
    let live = true;
    void finishOnce(search).then((result) => {
      // Gone to another screen meanwhile: that screen's address already holds no code.
      if (!live) return;
      // The code and state leave the address bar and the history at once.
      void navigate('/import', { replace: true });
      if (result.kind === 'signedIn') setPanel({ step: 'loading' });
      else if (result.kind === 'failed') setPanel(idOrSetup(result.reason));
      else setPanel(idOrSetup());
    });
    return () => {
      live = false;
    };
    // The answer is read once, from the address the page opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, navigate]);

  useEffect(() => {
    if (step !== 'loading') return;
    const controller = new AbortController();
    loadSources(controller.signal, (waitSeconds) =>
      setPanel({ step: 'loading', waitSeconds }),
    ).then(
      (sources) => {
        if (!controller.signal.aborted) setPanel({ step: 'pick', sources });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        const notice = noticeOf(error);
        if (!notice) return;
        setPanel(
          notice.notice === 'expiredToken'
            ? idOrSetup('expiredToken')
            : { step: 'failed', ...notice },
        );
      },
    );
    return () => controller.abort();
  }, [step]);

  const signOut = (): void => {
    run.current?.abort();
    signOutSpotify();
    setPanel(idOrSetup());
  };

  const start = (sources: SpotifySources, selection: Selection): void => {
    run.current?.abort();
    const controller = new AbortController();
    run.current = controller;
    const picked = {
      playlists: sources.playlists.filter((p) => selection.playlists.has(p.id)),
      liked: selection.liked,
      artists: selection.artists,
    };
    setPanel({
      step: 'running',
      sources,
      selection,
      progress: { phase: 'reading', name: '', done: 0, total: 0 },
    });
    runSpotifyImport(picked, sources, {
      signal: controller.signal,
      likedName: t('import.spotifySignIn.likedName'),
      onProgress: (progress) => {
        if (!controller.signal.aborted) {
          setPanel({ step: 'running', sources, selection, progress });
        }
      },
    }).then(
      (result) => {
        if (!controller.signal.aborted) onDone(result);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        const notice = noticeOf(error);
        if (!notice) return;
        setPanel(
          notice.notice === 'expiredToken'
            ? idOrSetup('expiredToken')
            : { step: 'pick', sources, selection, ...notice },
        );
      },
    );
  };

  const signIn = (clientId: string): Promise<void> =>
    startSignIn(clientId).catch((error: unknown) => {
      // No Web Crypto (an http address other than 127.0.0.1) or no sessionStorage.
      swallow('spotify sign-in could not start')(error);
      setPanel({ step: 'ready', notice: 'start' });
    });

  return (
    <section
      aria-labelledby="spotify-heading"
      className="flex flex-col gap-3 rounded-md border border-border bg-card p-4"
    >
      <h2 id="spotify-heading" className="text-body font-semibold">
        {t('import.spotifySignIn.heading')}
      </h2>
      {panel.step === 'setup' ? (
        <Setup
          onSaved={(id) => {
            saveClientId(id);
            return signIn(id);
          }}
        />
      ) : panel.step === 'ready' ? (
        <Ready
          notice={panel.notice}
          onSignIn={() => signIn(savedClientId())}
          onChange={() => {
            forgetClientId();
            setPanel({ step: 'setup' });
          }}
        />
      ) : panel.step === 'finishing' ? (
        <p className="text-body text-muted-foreground" role="status">
          {t('import.spotifySignIn.finishing')}
        </p>
      ) : panel.step === 'loading' ? (
        <p className="text-body text-muted-foreground" role="status">
          {panel.waitSeconds
            ? t('import.spotifySignIn.waiting', { seconds: panel.waitSeconds })
            : t('import.spotifySignIn.loading')}
        </p>
      ) : panel.step === 'failed' ? (
        <div className="flex flex-col gap-2">
          <NoticeLine notice={panel.notice} retryAfter={panel.retryAfter} />
          <div className="flex flex-wrap gap-2">
            <Button tone="secondary" onClick={() => setPanel({ step: 'loading' })}>
              {t('import.spotifySignIn.retry')}
            </Button>
            <Button tone="ghost" onClick={signOut}>
              {t('import.spotifySignIn.signOut')}
            </Button>
          </div>
        </div>
      ) : panel.step === 'pick' ? (
        <Picker
          sources={panel.sources}
          notice={panel.notice}
          retryAfter={panel.retryAfter}
          libraryReady={libraryReady}
          initial={panel.selection}
          onStart={(selection) => start(panel.sources, selection)}
          onSignOut={signOut}
        />
      ) : (
        <Running
          progress={panel.progress}
          onCancel={() => {
            run.current?.abort();
            setPanel({ step: 'pick', sources: panel.sources, selection: panel.selection });
          }}
        />
      )}
    </section>
  );
}

function NoticeLine({ notice, retryAfter }: { notice: Notice; retryAfter?: number | undefined }) {
  const { t } = useTranslation();
  return (
    <p role="alert" className="text-body text-danger">
      {notice === 'rateLimited'
        ? t('import.spotifySignIn.notice.rateLimited', {
            minutes: Math.max(1, Math.ceil((retryAfter ?? 60) / 60)),
          })
        : t(`import.spotifySignIn.notice.${notice}`)}
    </p>
  );
}

function Setup({ onSaved }: { onSaved: (clientId: string) => Promise<void> }) {
  const { t } = useTranslation();
  const inputId = useId();
  const helpId = useId();
  const errorId = useId();
  const [value, setValue] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [copied, setCopied] = useState(false);
  const [going, setGoing] = useState(false);
  const redirect = spotifyRedirectUri();
  const accepted = spotifyAcceptsRedirect(redirect);
  const submit = (): void => {
    if (!isSpotifyClientId(value)) {
      setInvalid(true);
      return;
    }
    setGoing(true);
    void onSaved(value.trim()).finally(() => setGoing(false));
  };
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <p className="text-body text-muted-foreground">{t('import.spotifySignIn.intro')}</p>
      <ol id={helpId} className="flex list-decimal flex-col gap-1 ps-5 text-body">
        <li>{t('import.spotifySignIn.step.dashboard')}</li>
        <li>{t('import.spotifySignIn.step.create')}</li>
        <li className="flex flex-col gap-1">
          <span>{t('import.spotifySignIn.step.redirect')}</span>
          <span className="flex flex-wrap items-center gap-2">
            <code
              data-testid="spotify-redirect"
              className="rounded-sm border border-border bg-background px-2 py-1 text-caption break-all"
            >
              {redirect}
            </code>
            <Button
              tone="ghost"
              onClick={() => {
                void navigator.clipboard?.writeText(redirect).then(
                  () => setCopied(true),
                  () => undefined,
                );
              }}
            >
              {copied ? t('import.spotifySignIn.copied') : t('import.spotifySignIn.copy')}
            </Button>
          </span>
        </li>
        <li>{t('import.spotifySignIn.step.users')}</li>
        <li>{t('import.spotifySignIn.step.paste')}</li>
      </ol>
      {accepted ? null : (
        <p className="text-caption text-danger">{t('import.spotifySignIn.redirectRefused')}</p>
      )}
      <div className="flex flex-col gap-1">
        <label htmlFor={inputId} className="text-label font-medium">
          {t('import.spotifySignIn.clientId')}
        </label>
        <input
          id={inputId}
          value={value}
          autoComplete="off"
          spellCheck={false}
          inputMode="text"
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${helpId} ${errorId}` : helpId}
          onChange={(event) => {
            setValue(event.currentTarget.value);
            setInvalid(false);
          }}
          className={`min-h-6 rounded-sm border border-input-border bg-background px-2.5 py-1.5 font-mono text-body text-foreground ${focusRing}`}
        />
        {invalid ? (
          <p id={errorId} role="alert" className="text-caption text-danger">
            {t('import.spotifySignIn.clientIdInvalid')}
          </p>
        ) : null}
      </div>
      <div>
        <Button type="submit" tone="primary" disabled={!accepted || going}>
          {t('import.spotifySignIn.saveAndSignIn')}
        </Button>
      </div>
      <p className="text-caption text-muted-foreground">{t('import.spotifySignIn.privacy')}</p>
    </form>
  );
}

function Ready({
  notice,
  onSignIn,
  onChange,
}: {
  notice?: Notice | undefined;
  onSignIn: () => Promise<void>;
  onChange: () => void;
}) {
  const { t } = useTranslation();
  const [going, setGoing] = useState(false);
  const accepted = spotifyAcceptsRedirect(spotifyRedirectUri());
  return (
    <div className="flex flex-col gap-2">
      {notice ? <NoticeLine notice={notice} /> : null}
      <p className="text-body text-muted-foreground">{t('import.spotifySignIn.readyBody')}</p>
      {accepted ? null : (
        <p className="text-caption text-danger">{t('import.spotifySignIn.redirectRefused')}</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          tone="primary"
          disabled={going || !accepted}
          onClick={() => {
            setGoing(true);
            void onSignIn().finally(() => setGoing(false));
          }}
        >
          {t('import.spotifySignIn.signIn')}
        </Button>
        <Button tone="ghost" onClick={onChange}>
          {t('import.spotifySignIn.changeClientId')}
        </Button>
      </div>
      <p className="text-caption text-muted-foreground">{t('import.spotifySignIn.privacy')}</p>
    </div>
  );
}

interface Selection {
  playlists: ReadonlySet<string>;
  liked: boolean;
  artists: boolean;
}

function Check({
  checked,
  disabled,
  onChange,
  label,
  detail,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  detail: string;
}) {
  return (
    <label
      className={`flex min-h-6 items-start gap-3 px-3 py-2 text-body ${disabled ? 'opacity-60' : 'cursor-pointer'}`}
    >
      <span className="grid size-6 shrink-0 place-items-center">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.currentTarget.checked)}
          className={`size-4 accent-primary ${focusRing}`}
        />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-medium">{label}</span>
        <span className="text-caption text-muted-foreground">{detail}</span>
      </span>
    </label>
  );
}

function Picker({
  sources,
  notice,
  retryAfter,
  libraryReady,
  initial,
  onStart,
  onSignOut,
}: {
  sources: SpotifySources;
  initial?: Selection | undefined;
  notice?: Notice | undefined;
  retryAfter?: number | undefined;
  libraryReady: boolean;
  onStart: (selection: Selection) => void;
  onSignOut: () => void;
}) {
  const { t } = useTranslation();
  const [picked, setPicked] = useState<ReadonlySet<string>>(initial?.playlists ?? new Set());
  const [liked, setLiked] = useState(initial?.liked ?? false);
  const [artists, setArtists] = useState(initial?.artists ?? false);
  const readable = sources.playlists.filter((p) => p.readable);
  const others = sources.playlists.filter((p) => !p.readable);
  const allPicked = readable.length > 0 && readable.every((p) => picked.has(p.id));
  const count = picked.size + (liked ? 1 : 0) + (artists ? 1 : 0);
  const toggle = (id: string, on: boolean): void =>
    setPicked((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  return (
    <div className="flex flex-col gap-3">
      {notice ? <NoticeLine notice={notice} retryAfter={retryAfter} /> : null}
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 text-label font-medium">{t('import.spotifySignIn.library')}</legend>
        <div className="flex flex-col divide-y divide-border rounded-md border border-border">
          <Check
            checked={liked}
            onChange={setLiked}
            label={t('import.spotifySignIn.likedName')}
            detail={t('import.spotifySignIn.songs', { count: sources.likedTotal })}
          />
          <Check
            checked={artists}
            onChange={setArtists}
            label={t('import.spotifySignIn.followed')}
            detail={t('import.spotifySignIn.followedDetail', { count: sources.artists.length })}
          />
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 flex w-full items-center gap-2 text-label font-medium">
          {t('import.spotifySignIn.playlists', { count: readable.length })}
        </legend>
        {readable.length ? (
          <>
            <div>
              <Button
                tone="ghost"
                onClick={() =>
                  setPicked(allPicked ? new Set() : new Set(readable.map((p) => p.id)))
                }
              >
                {allPicked
                  ? t('import.spotifySignIn.selectNone')
                  : t('import.spotifySignIn.selectAll')}
              </Button>
            </div>
            <div className="flex max-h-96 flex-col divide-y divide-border overflow-y-auto rounded-md border border-border">
              {readable.map((p) => (
                <Check
                  key={p.id}
                  checked={picked.has(p.id)}
                  onChange={(on) => toggle(p.id, on)}
                  label={p.name}
                  detail={t('import.spotifySignIn.songs', { count: p.total })}
                />
              ))}
            </div>
          </>
        ) : (
          <EmptyState title={t('import.spotifySignIn.noPlaylists')} quiet />
        )}
      </fieldset>
      {others.length ? (
        <details className="text-body">
          <summary className={`cursor-pointer rounded-sm text-muted-foreground ${focusRing}`}>
            {t('import.spotifySignIn.othersSummary', { count: others.length })}
          </summary>
          <p className="mt-1 text-caption text-muted-foreground">
            {t('import.spotifySignIn.othersBody')}
          </p>
          <ul className="mt-1 flex flex-col gap-0.5 text-caption">
            {others.map((p) => (
              <li key={p.id} className="truncate">
                {p.name}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {libraryReady ? null : (
        <p className="text-caption text-muted-foreground">{t('import.waitLibrary')}</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          tone="primary"
          disabled={!count || !libraryReady}
          onClick={() => onStart({ playlists: picked, liked, artists })}
        >
          {t('import.spotifySignIn.start', { count })}
        </Button>
        <Button tone="ghost" onClick={onSignOut}>
          {t('import.spotifySignIn.signOut')}
        </Button>
      </div>
    </div>
  );
}

function Running({ progress, onCancel }: { progress: RunProgress; onCancel: () => void }) {
  const { t } = useTranslation();
  const { done, total } = progress;
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const line =
    progress.phase === 'matching'
      ? t('import.matching', { done, total })
      : progress.waitSeconds
        ? t('import.spotifySignIn.waiting', { seconds: progress.waitSeconds })
        : progress.name
          ? t('import.spotifySignIn.reading', { name: progress.name, done, total })
          : t('import.spotifySignIn.loading');
  return (
    <div className="flex flex-col gap-2">
      <p className="text-body" aria-live="polite">
        {line}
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

/**
 * Followed artists after an import: those in the library, to favourite in one go, and those that
 * are not, listed so they can be requested.
 */
export function SpotifyArtists({
  artists,
  onDone,
}: {
  artists: FollowedArtists;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  // The hearts as the library has them now, so a favourite (or its undo) shows at once.
  const { snapshot } = useLibrary();
  const live = useMemo(() => new Map(snapshot.artists.map((a) => [a.id, a])), [snapshot.artists]);
  const inLibrary = artists.inLibrary.map((m) => ({
    ...m,
    artist: live.get(m.artist.id) ?? m.artist,
  }));
  const toFavorite = inLibrary.filter((m) => !m.artist.isFavorite);
  const already = inLibrary.length - toFavorite.length;
  return (
    <div className="flex flex-col gap-3">
      <h2 className="text-body font-semibold">{t('import.spotifySignIn.followed')}</h2>
      <p className="text-body text-muted-foreground">
        {t('import.spotifySignIn.artistsSummary', {
          found: artists.inLibrary.length,
          total: artists.inLibrary.length + artists.missing.length,
        })}
      </p>
      <h3 className="text-label font-medium">
        {t('import.spotifySignIn.inLibrary', { count: artists.inLibrary.length })}
      </h3>
      {artists.inLibrary.length ? (
        <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
          {inLibrary.map(({ spotify, artist }) => (
            <li key={spotify.id} className="flex items-center gap-2 px-3 py-2">
              <span className="min-w-0 flex-1 truncate font-medium">{artist.name}</span>
              {artist.isFavorite ? (
                <span className="text-caption text-muted-foreground">
                  {t('import.spotifySignIn.isFavorite')}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState title={t('import.empty')} quiet />
      )}
      {toFavorite.length ? (
        <div className="flex flex-col gap-1">
          {already ? (
            <p className="text-caption text-muted-foreground">
              {t('import.spotifySignIn.already', { count: already })}
            </p>
          ) : null}
          <div>
            <Button
              tone="primary"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void favoriteArtists(
                  toFavorite.map((m) => m.artist),
                  t,
                ).finally(() => setBusy(false));
              }}
            >
              {t('import.spotifySignIn.favorite', { count: toFavorite.length })}
            </Button>
          </div>
        </div>
      ) : null}
      <h3 className="text-label font-medium">
        {t('import.spotifySignIn.notInLibrary', { count: artists.missing.length })}
      </h3>
      {artists.missing.length ? (
        <>
          <p className="text-caption text-muted-foreground">
            {t('import.spotifySignIn.missingArtists')}
          </p>
          <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
            {artists.missing.map((a) => (
              <li key={a.id} className="truncate px-3 py-2">
                {a.name}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <EmptyState title={t('import.empty')} quiet />
      )}
      <div className="border-t border-border pt-3">
        <Button tone="ghost" onClick={onDone}>
          {t('import.spotifySignIn.back')}
        </Button>
      </div>
    </div>
  );
}
