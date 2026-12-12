import type { Server } from '@renaissance/core';
import {
  isPlainHttp,
  parseAddress,
  resolveAddress,
  worstFailure,
} from '@renaissance/core/discovery';
import type { ProbeFailure } from '@renaissance/core/discovery';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useSearchParams } from 'react-router';

import {
  classifySignInError,
  createAdapter,
  signIn,
  signInWithQuickConnect,
  useLastServer,
} from '../lib/signin';
import { probeAddress } from '../lib/discovery';
import { useSession } from '../lib/queries';
import { Button } from '../components/Button';
import { AddressProblem, FindServer } from '../components/FindServer';
import { SavedAccounts } from '../components/SavedAccounts';
import { focusRing } from '../components/focus';

/**
 * Sign in (F1) and Quick Connect (F2). Each household member signs in as their own Jellyfin user
 * (F86). Errors are full sentences that say what to do; the one primary is Sign in. The address
 * field takes anything a person might paste (F4, core's `parseAddress`): a bare name or IP is tried
 * on `http://…:8096` and https together, the first in that order to answer wins, and the field is
 * rewritten to what answered. When that is plain http a notice says the password would travel in
 * clear text, before anything is sent. A Quick Connect code typed here, an address blocked for
 * being http on an https page, and an untrusted certificate each get their own sentence. "Find my
 * server" fills the field from the servers it can see. A revoked token lands here with a sentence.
 */
export function SignIn() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const session = useSession();
  const [lastServer, rememberServer] = useLastServer();
  // Adding an account (F3), or signing a saved one in again with its address and name filled in.
  const [params] = useSearchParams();
  const adding = params.get('add') === '1';
  const location = useLocation();
  const prefill = (location.state ?? null) as { server?: unknown; userName?: unknown } | null;
  const [address, setAddress] = useState(
    typeof prefill?.server === 'string' ? prefill.server : lastServer,
  );
  const [userName, setUserName] = useState(
    typeof prefill?.userName === 'string' ? prefill.userName : '',
  );
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<{
    failure: 'certificate' | 'needsHttps';
    url: string;
  } | null>(null);
  const expired = session.status === 'signedOut' && session.reason === 'expired';
  const typed = parseAddress(address);
  const plainHttp =
    typed.kind === 'address' && typed.explicit && isPlainHttp(typed.candidates[0] as Server);
  const [quick, setQuick] = useState<{ server: Server; code: string; secret: string } | null>(null);
  const [quickError, setQuickError] = useState<string | null>(null);
  const alive = useRef(true);

  // Picked from the switcher while this screen is already open: the fields follow the new pick
  // (state adjusted while rendering, React's pattern for a value derived from a changed input).
  const [seenKey, setSeenKey] = useState(location.key);
  if (seenKey !== location.key) {
    setSeenKey(location.key);
    if (typeof prefill?.server === 'string') setAddress(prefill.server);
    if (typeof prefill?.userName === 'string') setUserName(prefill.userName);
  }

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!quick) return;
    const adapter = createAdapter(quick.server);
    let cancelled = false;
    const poll = async (): Promise<void> => {
      while (!cancelled) {
        try {
          if (await adapter.quickConnect.state(quick.secret)) {
            await signInWithQuickConnect(quick.server, quick.secret);
            rememberServer(quick.server.url);
            if (!cancelled) void navigate('/');
            return;
          }
        } catch (err) {
          if (!cancelled) setQuickError(describe(classifySignInError(err), t));
          return;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    };
    void poll();
    return () => {
      cancelled = true;
    };
  }, [quick, navigate, rememberServer, t]);

  const clearMessages = (): void => {
    setError(null);
    setNotice(null);
    setProblem(null);
  };

  /**
   * The server the typed address names, or null with the reason on screen: not an address, a
   * Quick Connect code, or no candidate answering as Jellyfin (the most fixable reason is told:
   * a certificate, then https, then not Jellyfin, then unreachable). A scheme-less address is
   * rewritten to the one that answered; when that is plain http the notice shows and nothing is
   * sent until the next press.
   */
  const resolveServer = async (): Promise<Server | null> => {
    const parsed = parseAddress(address);
    if (parsed.kind === 'quickConnectCode') {
      setError(t('signIn.errorQuickConnectCode'));
      return null;
    }
    if (parsed.kind !== 'address') {
      setError(t('signIn.errorAddress'));
      return null;
    }
    const result = await resolveAddress(parsed.candidates, (server) =>
      probeAddress(server, parsed.explicit),
    );
    if (!alive.current) return null;
    if (!result.ok) {
      const worst = worstFailure(result.failures);
      if (worst && (worst.failure === 'certificate' || worst.failure === 'needsHttps')) {
        setProblem({ failure: worst.failure, url: worst.server.url });
      } else if (worst?.failure === 'serverError' && worst.status) {
        setError(t('signIn.errorServer', { status: worst.status }));
      } else {
        setError(t(failureKey(worst?.failure ?? 'unreachable')));
      }
      return null;
    }
    const server = result.found.server;
    if (parsed.explicit) return server;
    setAddress(server.url);
    if (isPlainHttp(server)) {
      setNotice(t('signIn.httpNotice'));
      return null;
    }
    return server;
  };

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    clearMessages();
    setBusy(true);
    try {
      const server = await resolveServer();
      if (!server) return;
      await signIn(server, { userName: userName.trim(), password });
      rememberServer(server.url);
      void navigate('/');
    } catch (err) {
      if (alive.current) setError(describe(classifySignInError(err), t));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const startQuickConnect = async (): Promise<void> => {
    clearMessages();
    setQuickError(null);
    setBusy(true);
    try {
      const server = await resolveServer();
      if (!server) return;
      const adapter = createAdapter(server);
      if (!(await adapter.quickConnect.enabled())) {
        setQuickError(t('signIn.quickConnectUnavailable'));
        setQuick({ server, code: '', secret: '' });
        return;
      }
      const start = await adapter.quickConnect.initiate();
      setQuick({ server, ...start });
    } catch (err) {
      setError(describe(classifySignInError(err), t));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  if (quick) {
    return (
      <div className="mx-auto flex max-w-sm flex-col gap-4">
        <h1 className="text-heading font-semibold">{t('signIn.quickConnectTitle')}</h1>
        <div className="flex flex-col gap-3 rounded-md border border-border bg-card p-4">
          {quickError ? (
            <p className="text-body text-danger" role="alert">
              {quickError}
            </p>
          ) : (
            <>
              <p className="text-body text-muted-foreground">{t('signIn.quickConnectBody')}</p>
              <p
                className="text-center font-mono text-display font-semibold tracking-widest"
                aria-live="polite"
              >
                {quick.code}
              </p>
              <p className="text-caption text-muted-foreground" aria-live="polite">
                {t('signIn.quickConnectWaiting')}
              </p>
            </>
          )}
          <Button tone="ghost" onClick={() => setQuick(null)}>
            {t('signIn.quickConnectCancel')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex max-w-sm flex-col gap-4">
      <h1 className="text-heading font-semibold">
        {adding ? t('accounts.signIn.addTitle') : t('signIn.title')}
      </h1>
      {adding && session.status === 'signedIn' ? (
        <p className="text-caption text-muted-foreground">{t('accounts.signIn.addHelp')}</p>
      ) : null}
      {session.status === 'signedIn' && session.session ? (
        <p className="text-caption text-muted-foreground">
          {t('signIn.signedInAs', { name: session.session.userName })}
        </p>
      ) : null}
      {expired ? (
        <p className="text-body text-danger" role="alert">
          {t('signIn.expired')}
        </p>
      ) : null}
      <form
        className="flex flex-col gap-3 rounded-md border border-border bg-card p-4"
        onSubmit={(e) => void submit(e)}
      >
        <Field
          id="server"
          label={t('signIn.serverUrl')}
          hint={t('signIn.serverUrlHint')}
          type="text"
          value={address}
          onChange={setAddress}
          autoComplete="url"
          inputMode="url"
        />
        <FindServer
          lastServer={lastServer}
          onPick={(url) => {
            setAddress(url);
            clearMessages();
            document.getElementById('user')?.focus();
          }}
        />
        <Field
          id="user"
          label={t('signIn.userName')}
          type="text"
          value={userName}
          onChange={setUserName}
          autoComplete="username"
        />
        <Field
          id="password"
          label={t('signIn.password')}
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="current-password"
        />
        {notice || plainHttp ? (
          <p className="text-caption text-muted-foreground" role="status">
            {notice ?? t('signIn.httpNotice')}
          </p>
        ) : null}
        {error ? (
          <p className="text-body text-danger" role="alert">
            {error}
          </p>
        ) : null}
        {problem ? <AddressProblem failure={problem.failure} url={problem.url} alert /> : null}
        <Button type="submit" tone="primary" disabled={busy || !address.trim() || !userName.trim()}>
          {busy ? t('signIn.signingIn') : t('signIn.submit')}
        </Button>
        <Button
          tone="ghost"
          className="text-caption"
          disabled={busy || !address.trim()}
          onClick={() => void startQuickConnect()}
        >
          {t('signIn.quickConnect')}
        </Button>
      </form>
      <SavedAccounts />
      <p className="text-caption text-muted-foreground">{t('signIn.perPerson')}</p>
    </div>
  );
}

function describe(
  failure: ReturnType<typeof classifySignInError>,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  if (failure === 'credentials') return t('signIn.errorCredentials');
  if (failure === 'unreachable') return t('signIn.errorUnreachable');
  if (failure === 'address') return t('signIn.errorAddress');
  return t('signIn.errorServer', { status: failure.status });
}

function failureKey(failure: ProbeFailure): 'signIn.errorNotJellyfin' | 'signIn.errorUnreachable' {
  return failure === 'notJellyfin' ? 'signIn.errorNotJellyfin' : 'signIn.errorUnreachable';
}

function Field({
  id,
  label,
  hint,
  type,
  value,
  onChange,
  autoComplete,
  inputMode,
}: {
  id: string;
  label: string;
  hint?: string;
  type: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
  inputMode?: 'url';
}) {
  return (
    <div className="flex flex-col gap-1 text-label font-medium">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={autoComplete}
        inputMode={inputMode}
        autoCapitalize="none"
        spellCheck={false}
        aria-describedby={hint ? `${id}-hint` : undefined}
        className={`min-h-6 rounded-sm border border-input-border bg-background px-2.5 py-1.5 text-body font-normal text-foreground ${focusRing}`}
      />
      {hint ? (
        <span id={`${id}-hint`} className="text-caption font-normal text-muted-foreground">
          {hint}
        </span>
      ) : null}
    </div>
  );
}
