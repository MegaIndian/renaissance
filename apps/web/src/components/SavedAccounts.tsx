import { orderedAccounts } from '@renaissance/core/accounts';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';

import { accountId, accountsStore, startAccounts, switchAccount } from '../lib/accounts';
import { useSession } from '../lib/queries';
import { useStrings } from '../lib/i18n';
import { useStoreValue } from '../lib/useStore';
import { Initial, names } from './AccountMark';
import { Button } from './Button';

/**
 * On the sign-in screen (F3): the other saved accounts that are still signed in, one tap each, so
 * signing one person out never strands the others behind a password.
 */
export function SavedAccounts() {
  useStrings(['accounts']);
  const { t } = useTranslation();
  const list = useStoreValue(accountsStore);
  const session = useSession();
  const navigate = useNavigate();
  useEffect(() => {
    void startAccounts();
  }, []);
  const currentId =
    session.status === 'signedIn' && session.session ? accountId(session.session) : null;
  const others = orderedAccounts(list).filter((a) => a.token && accountId(a) !== currentId);
  if (!others.length) return null;
  return (
    <section
      aria-label={t('accounts.signIn.saved')}
      className="flex flex-col gap-2 rounded-md border border-border bg-card p-4"
    >
      <h2 className="text-label font-medium">{t('accounts.signIn.saved')}</h2>
      {others.map((account) => (
        <Button
          key={accountId(account)}
          className="justify-start"
          onClick={() =>
            void switchAccount(accountId(account)).then((ok) => {
              if (ok) void navigate('/');
            })
          }
        >
          <Initial name={account.userName} />
          <span className="truncate">{t('accounts.signIn.continueAs', names(account))}</span>
        </Button>
      ))}
    </section>
  );
}
