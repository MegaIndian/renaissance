import { HubClientError } from '@renaissance/core';
import { scrobbleClient } from '@renaissance/core/scrobble';
import type { ScrobbleAccount, ScrobbleService, ScrobbleStatus } from '@renaissance/core/scrobble';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router';

import { hubStore } from '../lib/hub';
import { noteScrobbleStatus } from '../lib/scrobble-feed';
import { toast } from '../lib/toast';
import { useStoreValue } from '../lib/useStore';
import { Button } from './Button';
import { focusRing } from './focus';

/** Where Last.fm sends the browser back: this screen, marked so the return is recognised. */
export function lastfmCallback(origin: string): string {
  return `${origin}/settings?scrobble=lastfm`;
}

/**
 * Settings, Scrobbling (F60): the profile's switch, Last.fm (web auth through the hub, which holds
 * the API secret) and ListenBrainz (a user token sent once and never shown again), with the last
 * scrobble, what waits in the queue and any trouble in plain words.
 */
export function ScrobbleSettings() {
  const { t, i18n } = useTranslation();
  const hub = useStoreValue(hubStore);
  const location = useLocation();
  const navigate = useNavigate();
  const [status, setStatus] = useState<ScrobbleStatus | null>(null);
  const [away, setAway] = useState(false);
  // Back from Last.fm (`?scrobble=lastfm&state=…&token=…`): read once, on the first render.
  const [lastfmReturn] = useState(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('scrobble') !== 'lastfm') return null;
    return { token: params.get('token'), state: params.get('state') };
  });
  const [busy, setBusy] = useState(Boolean(lastfmReturn?.token && lastfmReturn.state));
  const [token, setToken] = useState('');
  const returned = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const apply = (next: ScrobbleStatus): void => {
    setStatus(next);
    setAway(false);
    noteScrobbleStatus(next);
  };

  const name = (service: ScrobbleService): string => t(`scrobble.${service}`);

  /** A failed action says why in words, never a code. */
  const fail = (error: unknown, service?: ScrobbleService): void => {
    let message = t('scrobble.failed');
    if (error instanceof HubClientError) {
      if (error.code === 'lastfm_refused') message = t('scrobble.lastfmRefused');
      else if (error.code === 'lastfm_state') message = t('scrobble.lastfmStarted');
      else if (error.code === 'listenbrainz_token') message = t('scrobble.tokenRefused');
      else if (error.code === 'lastfm_not_configured') message = t('scrobble.lastfmUnavailable');
      else if (error.code === 'lastfm_hub_key')
        message = t('scrobble.error.hub_config', { service: name('lastfm') });
      else if (error.code.endsWith('_unreachable') && service)
        message = t('scrobble.serviceAway', { service: name(service) });
    }
    toast(message, { tone: 'danger' });
  };

  const client = hub.client ? scrobbleClient(hub.client) : null;
  useEffect(() => {
    if (!client) return;
    const load = () =>
      client
        .status()
        .then((next) => {
          if (mounted.current) apply(next);
        })
        .catch(() => {
          if (mounted.current) setAway(true);
        });
    if (lastfmReturn && !returned.current) {
      // Finish once, and take the token out of the address bar and the history at once.
      returned.current = true;
      void navigate('/settings', { replace: true });
      if (lastfmReturn.token && lastfmReturn.state) {
        void client
          .lastfmSession(lastfmReturn.token, lastfmReturn.state)
          .then(() => toast(t('scrobble.connected', { service: name('lastfm') })))
          .catch((error: unknown) => fail(error, 'lastfm'))
          .finally(() => {
            if (mounted.current) setBusy(false);
            void load();
          });
        return;
      }
    }
    void load();
    // The return from Last.fm is handled once per visit; only a new hub client loads again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hub.client]);

  async function run(
    action: () => Promise<ScrobbleStatus>,
    done: string,
    service?: ScrobbleService,
  ): Promise<boolean> {
    setBusy(true);
    try {
      apply(await action());
      toast(done);
      return true;
    } catch (error) {
      fail(error, service);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function connectLastfm(): Promise<void> {
    if (!client) return;
    setBusy(true);
    try {
      const { url } = await client.lastfmConnect(lastfmCallback(window.location.origin));
      window.location.assign(url);
    } catch (error) {
      fail(error, 'lastfm');
      setBusy(false);
    }
  }

  function connectListenBrainz(event: FormEvent): void {
    event.preventDefault();
    const value = token.trim();
    if (!client || !value) return;
    void run(
      () => client.listenBrainzConnect(value),
      t('scrobble.connected', { service: name('listenbrainz') }),
      'listenbrainz',
    ).then((ok) => {
      // A failed try keeps what was pasted, so it can be sent again.
      if (ok) setToken('');
    });
  }

  if (!client || away)
    return <p className="text-caption text-muted-foreground">{t('scrobble.needsHub')}</p>;
  if (!status) return <p className="text-caption text-muted-foreground">{t('scrobble.loading')}</p>;

  const when = (at: string): string => {
    const d = new Date(at);
    return Number.isNaN(d.getTime())
      ? at
      : d.toLocaleString(i18n.language, {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        });
  };

  const account = (service: ScrobbleService, info: ScrobbleAccount) => (
    <>
      <p className="text-body">
        {info.connected && info.user
          ? t('scrobble.connectedAs', { user: info.user })
          : t('scrobble.notConnected')}
      </p>
      {info.connected ? (
        <p className="text-caption text-muted-foreground">
          {info.lastScrobble && info.lastScrobbleAt
            ? t('scrobble.lastScrobble', {
                song: info.lastScrobble,
                when: when(info.lastScrobbleAt),
              })
            : t('scrobble.nothingYet')}
        </p>
      ) : null}
      {info.connected && info.error ? (
        <p className="text-caption text-danger" role="status">
          {t(`scrobble.error.${info.error}`, { service: name(service) })}
        </p>
      ) : null}
      {info.connected ? (
        <div className="flex flex-wrap gap-2">
          <Button
            tone="secondary"
            disabled={busy}
            onClick={() =>
              void run(
                () => client.disconnect(service),
                t('scrobble.disconnected', { service: name(service) }),
                service,
              )
            }
          >
            {t('scrobble.disconnect')}
          </Button>
        </div>
      ) : null}
    </>
  );

  return (
    <>
      <p className="text-caption text-muted-foreground">{t('scrobble.help')}</p>
      <label className="flex items-start gap-3 text-body" htmlFor="scrobble-enabled">
        <span className="grid size-6 shrink-0 place-items-center">
          <input
            id="scrobble-enabled"
            type="checkbox"
            checked={status.enabled}
            disabled={busy}
            onChange={(e) => {
              const enabled = e.target.checked;
              void run(
                () => client.setEnabled({ enabled }),
                enabled ? t('scrobble.turnedOn') : t('scrobble.turnedOff'),
              );
            }}
            className={`size-4 accent-primary ${focusRing}`}
          />
        </span>
        <span className="flex flex-col">
          <span className="font-medium">{t('scrobble.enabled')}</span>
          <span className="text-caption text-muted-foreground">{t('scrobble.enabledHelp')}</span>
        </span>
      </label>

      <div className="flex flex-col gap-2" role="group" aria-labelledby="scrobble-lastfm">
        <h3 id="scrobble-lastfm" className="text-label font-semibold">
          {name('lastfm')}
        </h3>
        {!status.lastfm.available && !status.lastfm.connected ? (
          <p className="text-caption text-muted-foreground">{t('scrobble.lastfmUnavailable')}</p>
        ) : (
          <>
            {account('lastfm', status.lastfm)}
            {!status.lastfm.connected ? (
              <div className="flex flex-wrap gap-2">
                <Button tone="secondary" disabled={busy} onClick={() => void connectLastfm()}>
                  {t('scrobble.connectLastfm')}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>

      <div className="flex flex-col gap-2" role="group" aria-labelledby="scrobble-listenbrainz">
        <h3 id="scrobble-listenbrainz" className="text-label font-semibold">
          {name('listenbrainz')}
        </h3>
        {account('listenbrainz', status.listenbrainz)}
        {!status.listenbrainz.connected ? (
          <form className="flex flex-col gap-2" onSubmit={connectListenBrainz}>
            <label className="flex flex-col gap-1 text-label font-medium" htmlFor="lb-token">
              {t('scrobble.token')}
              <input
                id="lb-token"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                className={`min-h-6 min-w-0 max-w-full rounded-sm border border-input-border bg-background px-2 py-1.5 text-body font-normal text-foreground ${focusRing}`}
              />
            </label>
            <p className="text-caption text-muted-foreground">{t('scrobble.tokenHelp')}</p>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" tone="secondary" disabled={busy || !token.trim()}>
                {t('scrobble.connect')}
              </Button>
            </div>
          </form>
        ) : null}
      </div>

      {status.queued > 0 ? (
        <p className="text-caption text-muted-foreground">
          {t('scrobble.queued', { count: status.queued })}
        </p>
      ) : null}
    </>
  );
}
