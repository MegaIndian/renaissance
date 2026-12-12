import type { ReactNode } from 'react';

/**
 * A card with a full sentence instead of fake content. `quiet` is the one-line form for a row that
 * is empty while another card on the screen already carries the primary action. `heading` is `h1`
 * when the card is the whole page (the not-found page), `h2` under a page heading; a quiet card is
 * plain text unless a heading is asked for (an album, artist or playlist that is not there).
 */
export function EmptyState({
  title,
  description,
  action,
  art,
  quiet = false,
  heading,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  art?: ReactNode;
  quiet?: boolean;
  heading?: 'h1' | 'h2';
}) {
  if (quiet) {
    const Quiet = heading ?? 'div';
    return (
      <Quiet className="rounded-md border border-border bg-card px-4 py-3 text-body font-normal text-muted-foreground">
        {title}
      </Quiet>
    );
  }
  const Heading = heading ?? 'h2';
  return (
    <div className="flex flex-col gap-4 rounded-md border border-border bg-card p-4 sm:flex-row sm:items-center">
      {art}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <Heading className="text-title font-semibold">{title}</Heading>
        {description ? <p className="text-body text-muted-foreground">{description}</p> : null}
      </div>
      {action}
    </div>
  );
}
