/**
 * The "About this album" / "About this artist" disclosure on the album and artist pages (F81). Shut
 * by default: the panel's code, its strings and the hub's MusicBrainz and Wikipedia reads (and any
 * model call) happen only when someone opens it.
 */
import type { AboutKind } from '@renaissance/core/about';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { withStrings } from '../lib/i18n';
import { Icon } from './Icon';
import { focusRing } from './focus';

const loadPanel = withStrings(() => import('./AboutPanel'), ['about']);
type PanelModule = Awaited<ReturnType<typeof loadPanel>>;

export function AboutSection({
  kind,
  id,
  name,
  label,
}: {
  kind: AboutKind;
  id: string;
  name: string;
  /** "About this album" or "About this artist", in the page's own namespace. */
  label: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<PanelModule | null>(null);
  const [failed, setFailed] = useState(false);
  const region = useId();
  useEffect(() => {
    if (!open || panel) return;
    let live = true;
    loadPanel().then(
      (module) => live && setPanel(module),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [open, panel]);

  return (
    <section className="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={region}
        onClick={() => {
          setFailed(false);
          setOpen((o) => !o);
        }}
        className={`inline-flex min-h-6 w-fit items-center gap-2 rounded-sm text-label font-medium text-muted-foreground hover:text-foreground ${focusRing}`}
      >
        <Icon name={open ? 'chevronUp' : 'chevronDown'} className="size-4" />
        {label}
      </button>
      <div id={region} hidden={!open}>
        {open && panel ? <panel.AboutPanel kind={kind} id={id} name={name} /> : null}
        {open && !panel && failed ? (
          <p role="status" className="text-caption text-muted-foreground">
            {t('error.unreachable')}
          </p>
        ) : null}
      </div>
    </section>
  );
}
