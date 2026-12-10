import type { RequestStatus } from '@renaissance/core';
import { useTranslation } from 'react-i18next';

const TONES: Record<RequestStatus, string> = {
  requested: 'bg-muted text-foreground',
  finding: 'bg-muted text-foreground',
  downloading: 'bg-muted text-foreground',
  importing: 'bg-muted text-foreground',
  ready: 'bg-success text-success-foreground',
  failed: 'bg-danger text-danger-foreground',
  // The person stopped it: nothing failed, so nothing is coloured.
  cancelled: 'border border-border text-muted-foreground',
};

/**
 * One request status as a small pill (F63): green when it is on the server, red when it failed,
 * muted while it is on its way or after a cancel. Never the primary blue (DESIGN.md rules 1 and 3).
 */
export function StatusPill({ status }: { status: RequestStatus }) {
  const { t } = useTranslation();
  return (
    <span
      data-status={status}
      className={`inline-flex shrink-0 items-center rounded-pill px-2 py-0.5 text-caption ${TONES[status]}`}
    >
      {t(`requests.status.${status}`)}
    </span>
  );
}
