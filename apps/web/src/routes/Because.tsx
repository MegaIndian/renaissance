import { useTranslation } from 'react-i18next';

import { useMode, useSettings } from '../lib/mode';
import { useSession } from '../lib/queries';
import { BecauseRows } from '../components/BecauseRows';
import { SignedOut } from '../components/SignedOut';

/**
 * "Because you listened" (F44): every row Home has room for one or three of, seeded from this
 * device's listening log and filled from the server's Similar items. Advanced mode says how the
 * rows are picked.
 */
export function Because() {
  const { t } = useTranslation();
  const session = useSession();
  const mode = useMode();
  const { listeningLog } = useSettings();
  if (session.status === 'signedOut') return <SignedOut title={t('because.title')} />;
  return (
    <div className="mx-auto flex max-w-5xl flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-heading font-semibold">{t('because.title')}</h1>
        {mode === 'advanced' ? (
          <p className="text-caption text-muted-foreground">{t('because.about')}</p>
        ) : null}
      </div>
      <BecauseRows variant="page" mode={mode} logging={listeningLog} />
    </div>
  );
}
