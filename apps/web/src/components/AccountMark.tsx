import type { SavedAccount } from '@renaissance/core/accounts';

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
