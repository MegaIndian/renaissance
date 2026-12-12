import type { FindResult, ProbeFailure } from '@renaissance/core/discovery';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { findMyServer } from '../lib/discovery';
import { Button } from './Button';
import { focusRing } from './focus';

/**
 * "Find my server" on the sign-in screen (F4). A browser cannot send Jellyfin's UDP broadcast, so
 * this tries the addresses it can guess (ADR 0016) at once, for three seconds at most, and shows
 * each Jellyfin that answered as a card: its name, version and address, one tap to use. A saved or
 * hub address that failed only for https or a certificate says so, with the address to open.
 */
export function FindServer({
  lastServer,
  onPick,
}: {
  lastServer: string;
  onPick: (url: string) => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<FindResult | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const find = async (): Promise<void> => {
    setBusy(true);
    setResult(null);
    try {
      const found = await findMyServer(lastServer);
      if (alive.current) setResult(found);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  // Only for addresses known to be a Jellyfin (saved, or the hub's): a guess that failed is noise.
  const hints = (result?.failures ?? []).filter(
    (f): f is typeof f & { failure: Extract<ProbeFailure, 'certificate' | 'needsHttps'> } =>
      (f.source === 'saved' || f.source === 'hub') &&
      (f.failure === 'certificate' || f.failure === 'needsHttps'),
  );

  return (
    <div className="flex flex-col gap-2">
      <Button className="self-start text-caption" disabled={busy} onClick={() => void find()}>
        {busy ? t('signIn.find.searching') : t('signIn.find.button')}
      </Button>
      <div aria-live="polite" className="flex flex-col gap-2">
        {result && !result.found.length ? (
          <p className="text-caption text-muted-foreground">{t('signIn.find.none')}</p>
        ) : null}
        {result?.found.length ? (
          <section aria-label={t('signIn.find.title')} className="flex flex-col gap-2">
            <h2 className="text-caption font-medium text-muted-foreground">
              {t('signIn.find.title')}
            </h2>
            <ul className="flex flex-col gap-2">
              {result.found.map((found) => (
                <li key={found.server.url}>
                  <button
                    type="button"
                    aria-label={t('signIn.find.use', {
                      name: found.name,
                      address: found.server.url,
                    })}
                    onClick={() => {
                      onPick(found.server.url);
                      setResult(null);
                    }}
                    className={`flex w-full flex-col items-start gap-0.5 rounded-md border border-border bg-background p-3 text-left hover:bg-muted ${focusRing}`}
                  >
                    <span className="text-body font-medium text-foreground">{found.name}</span>
                    <span className="text-caption text-muted-foreground">
                      {found.version
                        ? t('signIn.find.version', { version: found.version })
                        : t('signIn.find.versionUnknown')}
                    </span>
                    <span className="break-all text-caption text-muted-foreground">
                      {found.server.url}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {hints.map((hint) => (
          <AddressProblem key={hint.server.url} failure={hint.failure} url={hint.server.url} />
        ))}
      </div>
    </div>
  );
}

/** "This address needs https" or "The certificate is not trusted", with the address to open. */
export function AddressProblem({
  failure,
  url,
  alert = false,
}: {
  failure: 'certificate' | 'needsHttps';
  url: string;
  alert?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <p
      className={alert ? 'text-body text-danger' : 'text-caption text-muted-foreground'}
      {...(alert ? { role: 'alert' } : {})}
    >
      {failure === 'certificate' ? t('signIn.errorCertificate') : t('signIn.errorNeedsHttps')}{' '}
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className={`break-all text-foreground underline ${focusRing}`}
      >
        {url}
      </a>
    </p>
  );
}
