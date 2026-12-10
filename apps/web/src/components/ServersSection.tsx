import { orderedAccounts } from '@renaissance/core/accounts';
import type { SavedAccount } from '@renaissance/core/accounts';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import {
  NS,
  accountId,
  accountsStore,
  refreshAccounts,
  removeSavedAccount,
  signOutOf,
  startAccounts,
  switchAccount,
} from '../lib/accounts';
import { useSession } from '../lib/queries';
import { useStoreValue } from '../lib/useStore';
import { Initial, names } from './AccountSwitcher';
import { Button } from './Button';
import { Icon } from './Icon';

/**
 * Servers and accounts in Settings (F3): every saved account, the one in use marked, with Switch,
 * Sign out this account and Remove (asked once more, since it deletes the account's library copy
 * and queue from this browser). Self-contained so it can sit on any Settings page.
 */
export function ServersSection() {
  const { t } = useTranslation(NS, { bindI18nStore: 'added' });
  const list = useStoreValue(accountsStore);
  const session = useSession();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void startAccounts().then(() => refreshAccounts());
  }, []);
  const currentId =
    session.status === 'signedIn' && session.session ? accountId(session.session) : null;
  const run = (work: () => Promise<unknown>, after?: () => void): void => {
    setBusy(true);
    void work().finally(() => {
      setBusy(false);
      setConfirming(null);
      after?.();
    });
  };
  const signInAgain = (account: SavedAccount): void =>
    void navigate('/sign-in?add=1', {
      state: { server: account.server.url, userName: account.userName },
    });

  return (
    <section
      aria-label={t('servers.title')}
      className="flex flex-col gap-3 rounded-md border border-border bg-card p-4"
    >
      <h2 className="text-title font-semibold">{t('servers.title')}</h2>
      <p className="text-caption text-muted-foreground">{t('servers.intro')}</p>
      {list.accounts.length ? (
        <ul className="flex flex-col gap-2">
          {orderedAccounts(list).map((account) => {
            const id = accountId(account);
            const inUse = id === currentId;
            return (
              <li
                key={id}
                aria-current={inUse ? 'true' : undefined}
                className="flex flex-col gap-2 rounded-sm border border-border p-3"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Initial name={account.userName} />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-body font-medium">{account.userName}</span>
                    <span className="truncate text-caption text-muted-foreground">
                      {account.server.url}
                    </span>
                  </div>
                  {inUse || !account.token ? (
                    <span className="shrink-0 rounded-pill border border-border px-2 py-0.5 text-caption text-muted-foreground">
                      {inUse ? t('servers.inUse') : t('servers.signedOut')}
                    </span>
                  ) : null}
                </div>
                {confirming === id ? (
                  <div className="flex flex-col gap-2" role="group">
                    <p className="text-caption">{t('servers.removeConfirm', names(account))}</p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        tone="danger"
                        disabled={busy}
                        onClick={() =>
                          run(
                            () => removeSavedAccount(id),
                            inUse ? () => void navigate('/sign-in') : undefined,
                          )
                        }
                      >
                        {t('servers.remove')}
                      </Button>
                      <Button tone="ghost" disabled={busy} onClick={() => setConfirming(null)}>
                        {t('servers.cancel')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div
                    role="group"
                    aria-label={t('servers.actions', names(account))}
                    className="flex flex-wrap gap-2"
                  >
                    {account.token && !inUse ? (
                      <Button disabled={busy} onClick={() => run(() => switchAccount(id))}>
                        {t('servers.switch')}
                      </Button>
                    ) : null}
                    {!account.token ? (
                      <Button disabled={busy} onClick={() => signInAgain(account)}>
                        {t('servers.signIn')}
                      </Button>
                    ) : null}
                    {account.token ? (
                      <Button
                        tone="ghost"
                        disabled={busy}
                        onClick={() =>
                          run(
                            () => signOutOf(id),
                            inUse ? () => void navigate('/sign-in') : undefined,
                          )
                        }
                      >
                        {t('servers.signOut')}
                      </Button>
                    ) : null}
                    <Button tone="ghost" disabled={busy} onClick={() => setConfirming(id)}>
                      {t('servers.remove')}
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void navigate('/sign-in?add=1')}>
          <Icon name="plus" />
          {t('servers.add')}
        </Button>
      </div>
      <p className="text-caption text-muted-foreground">{t('servers.removeHelp')}</p>
    </section>
  );
}
