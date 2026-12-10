import { orderedAccounts } from '@renaissance/core/accounts';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { accountId, accountsStore, startAccounts, switchAccount } from '../lib/accounts';
import { useSession } from '../lib/queries';
import { useStrings } from '../lib/i18n';
import { useStoreValue } from '../lib/useStore';
import { Initial, names } from './AccountMark';
import { Menu } from './Menu';
import type { MenuItem } from './Menu';

/**
 * The account switcher (F3): one tap opens the saved accounts, one tap picks one. Shown once a
 * second account is saved; the sidebar shows the name, the phone header (`compact`) the initial.
 * A signed-out entry opens the sign-in screen filled in for it. Its own chunk.
 */
export function AccountSwitcher({ compact = false }: { compact?: boolean }) {
  // `tracks` holds the menu's own words (`Menu`).
  useStrings(['accounts', 'tracks']);
  const { t } = useTranslation();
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
        label: t('accounts.switcher.item', names(account)),
        icon: 'check',
        hint: t('accounts.servers.inUse'),
        disabled: true,
        onSelect: () => undefined,
      };
    if (!account.token)
      return {
        key: id,
        label: t('accounts.switcher.signedOut', names(account)),
        icon: 'person',
        onSelect: () =>
          void navigate('/sign-in?add=1', {
            state: { server: account.server.url, userName: account.userName },
          }),
      };
    return {
      key: id,
      label: t('accounts.switcher.item', names(account)),
      icon: 'person',
      onSelect: () => void switchAccount(id),
    };
  });
  items.push({
    key: 'add',
    label: t('accounts.switcher.add'),
    icon: 'plus',
    onSelect: () => void navigate('/sign-in?add=1'),
  });
  return (
    <Menu
      label={t('accounts.switcher.label', names(current))}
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
