import { orderedAccounts } from '@renaissance/core/accounts';
import type { SavedAccount } from '@renaissance/core/accounts';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { NS, accountId, accountsStore, startAccounts, switchAccount } from '../lib/accounts';
import { useSession } from '../lib/queries';
import { useStoreValue } from '../lib/useStore';
import { Menu } from './Menu';
import type { MenuItem } from './Menu';

/** The names an entry is spoken and shown by: the user and the server's host. */
export function names(account: Pick<SavedAccount, 'userName' | 'server'>): {
  name: string;
  server: string;
} {
  return { name: account.userName, server: account.server.name };
}

/** The first letter of a name, as the account's mark. */
export function Initial({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="grid size-6 shrink-0 place-items-center rounded-pill border border-border bg-muted text-caption font-semibold text-foreground"
    >
      {Array.from(name.trim())[0]?.toUpperCase() ?? '?'}
    </span>
  );
}

/**
 * The account switcher (F3): one tap opens the saved accounts, one tap picks one. Shown once a
 * second account is saved; the sidebar shows the name, the phone header (`compact`) the initial.
 * A signed-out entry opens the sign-in screen filled in for it. Its own chunk.
 */
export function AccountSwitcher({ compact = false }: { compact?: boolean }) {
  const { t } = useTranslation(NS, { bindI18nStore: 'added' });
  const list = useStoreValue(accountsStore);
  const session = useSession();
  const navigate = useNavigate();
  useEffect(() => {
    void startAccounts();
  }, []);
  const current = session.status === 'signedIn' ? session.session : null;
  if (!current || list.accounts.length < 2) return null;
  const currentId = accountId(current);
  const items: MenuItem[] = orderedAccounts(list).map((account) => {
    const id = accountId(account);
    if (id === currentId)
      return {
        key: id,
        label: t('switcher.item', names(account)),
        icon: 'check',
        hint: t('servers.inUse'),
        disabled: true,
        onSelect: () => undefined,
      };
    if (!account.token)
      return {
        key: id,
        label: t('switcher.signedOut', names(account)),
        icon: 'person',
        onSelect: () =>
          void navigate('/sign-in?add=1', {
            state: { server: account.server.url, userName: account.userName },
          }),
      };
    return {
      key: id,
      label: t('switcher.item', names(account)),
      icon: 'person',
      onSelect: () => void switchAccount(id),
    };
  });
  items.push({
    key: 'add',
    label: t('switcher.add'),
    icon: 'plus',
    onSelect: () => void navigate('/sign-in?add=1'),
  });
  return (
    <Menu
      label={t('switcher.label', names(current))}
      items={items}
      align={compact ? 'end' : 'start'}
      className={compact ? '' : 'w-full'}
      trigger={
        compact ? (
          <Initial name={current.userName} />
        ) : (
          <span className="flex min-w-0 items-center gap-2 py-1 text-left">
            <Initial name={current.userName} />
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-caption font-medium text-foreground">
                {current.userName}
              </span>
              <span className="truncate text-caption text-muted-foreground">
                {current.server.name}
              </span>
            </span>
          </span>
        )
      }
    />
  );
}
