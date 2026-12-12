import type { ReactNode } from 'react';

/** One card of the Settings screen: a titled, labelled section. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section
      className="flex flex-col gap-3 rounded-md border border-border bg-card p-4"
      aria-label={title}
    >
      <h2 className="text-title font-semibold">{title}</h2>
      {children}
    </section>
  );
}
