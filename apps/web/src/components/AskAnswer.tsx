/**
 * The Ask bar's answer (F75, F76, ADR 0010), loaded only when someone asks: the option that asks
 * the hub, and the answer under the library hits. Each action is a card: what the hub did (a
 * request, a rule) with its Undo, or what tapping will do here (play, queue, a playlist), then the
 * past tense and its Undo. Nothing on a card was invented: the hub only lets through what a tool
 * returned, and says how many suggestions it left out.
 */
import { HubClientError } from '@renaissance/core';
import { AboutTarget } from '@renaissance/core/about';
import type { AskAction, AskResponse } from '@renaissance/core/ask';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { NotInLibrary, askClientSource, perform } from '../lib/ask';
import { AboutPanel } from './AboutPanel';
import { Button, LinkButton } from './Button';
import { Icon } from './Icon';
import { focusRing } from './focus';

/** The row in the panel that asks the hub with the words typed. */
export function AskOption({
  id,
  text,
  active,
  onChoose,
  onHover,
}: {
  id: string;
  text: string;
  active: boolean;
  onChoose: () => void;
  onHover: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      id={id}
      role="option"
      aria-selected={active}
      onMouseEnter={onHover}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onChoose}
      className={`flex w-full items-center gap-3 rounded-sm px-2 py-1.5 text-left text-body ${active ? 'bg-muted' : 'hover:bg-muted/60'}`}
    >
      <Icon name="mood" className="size-4 text-muted-foreground" />
      <span className="truncate">{t('answer.ask', { text })}</span>
    </div>
  );
}

type State = { kind: 'waiting' } | { kind: 'answer'; answer: AskResponse } | { kind: 'failed' };

/** The answer to `text`, asked once: the panel mounts a new one (a new `key`) for new words. */
export function AskAnswer({ text, onShow }: { text: string; onShow?: () => void }) {
  const { t, i18n } = useTranslation();
  const [client] = useState(() => askClientSource.make());
  const [language] = useState<'en' | 'gu'>(() => (i18n.language === 'gu' ? 'gu' : 'en'));
  const [state, setState] = useState<State>(client ? { kind: 'waiting' } : { kind: 'failed' });
  useEffect(() => {
    if (!client) return;
    const controller = new AbortController();
    client.ask({ text, language }, undefined, controller.signal).then(
      (answer) => {
        if (!controller.signal.aborted) setState({ kind: 'answer', answer });
      },
      () => {
        if (!controller.signal.aborted) setState({ kind: 'failed' });
      },
    );
    return () => controller.abort();
  }, [client, text, language]);

  return (
    <section
      aria-label={t('answer.region')}
      aria-live="polite"
      aria-busy={state.kind === 'waiting'}
      // Held at the foot of the panel: rows that arrive late above it never push it out of view.
      className="sticky bottom-0 flex flex-col gap-2 border-t border-border bg-card p-2"
    >
      {state.kind === 'waiting' ? <Waiting /> : null}
      {state.kind === 'failed' ? (
        <p className="text-caption text-muted-foreground">{t('answer.askFailed')}</p>
      ) : null}
      {state.kind === 'answer' ? (
        <>
          {state.answer.actions.map((action, index) => (
            <ActionCard
              key={`${action.tool}-${index}`}
              action={action}
              {...(onShow ? { onShow } : {})}
            />
          ))}
          {state.answer.why ? (
            <p className="text-caption text-muted-foreground">{state.answer.why}</p>
          ) : null}
          {invented(state.answer) > 0 ? (
            <p className="text-caption text-muted-foreground">
              {t('answer.rejected', { count: invented(state.answer) })}
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/** Suggestions the hub refused for naming what no tool returned (not limits or failures). */
const GROUNDING = new Set(['unknown_tool', 'invalid_input', 'ungrounded_id', 'ungrounded_name']);
export function invented(answer: AskResponse): number {
  return answer.rejected.filter((r) => GROUNDING.has(r.reason)).length;
}

/** A quiet bar while the hub thinks (DESIGN.md rule 9), and the word for screen readers. */
function Waiting() {
  const { t } = useTranslation();
  return (
    <div
      role="progressbar"
      aria-label={t('answer.thinking')}
      aria-valuetext={t('answer.thinking')}
      className="h-1 w-full overflow-hidden rounded-pill bg-muted"
    >
      <div className="h-full w-1/3 animate-pulse rounded-pill bg-info" />
    </div>
  );
}

type CardState =
  | { kind: 'ready' | 'doing' | 'done' | 'undoing' | 'undone' }
  | { kind: 'failed'; notHere?: boolean }
  | { kind: 'undoFailed'; why?: string };

/** The words for an undo that did not take: the action stood, and the line says where it is. */
export function undoFailureKey(action: AskAction, why: string | undefined): string {
  const request = action.undo?.path.startsWith('/requests/');
  if (request && why === 'too_late') return 'answer.undoTooLate';
  if (request) return 'answer.undoFailedRequest';
  return 'answer.undoFailed';
}

function ActionCard({ action, onShow }: { action: AskAction; onShow?: () => void }) {
  const { t } = useTranslation();
  const app = action.ranBy === 'app';
  const [state, setState] = useState<CardState>({ kind: app ? 'ready' : 'done' });
  const [undo, setUndo] = useState<(() => Promise<void>) | null>(null);

  async function run(): Promise<void> {
    setState({ kind: 'doing' });
    try {
      const back = await perform(action, t);
      setUndo(() => back);
      setState({ kind: 'done' });
    } catch (error) {
      setState({ kind: 'failed', notHere: error instanceof NotInLibrary });
    }
  }
  async function takeBack(): Promise<void> {
    setState({ kind: 'undoing' });
    try {
      if (app) await undo?.();
      else {
        const client = askClientSource.make();
        if (!client) throw new Error('signed out');
        await client.undo(action);
      }
      setState({ kind: 'undone' });
    } catch (error) {
      const next: CardState = { kind: 'undoFailed' };
      if (error instanceof HubClientError) next.why = error.code;
      setState(next);
    }
  }

  const line =
    app && (state.kind === 'done' || state.kind === 'undoing') && action.doneSummary
      ? action.doneSummary
      : action.summary;
  const caption =
    state.kind === 'undone'
      ? t('answer.undone')
      : state.kind === 'undoing'
        ? t('answer.undoing')
        : state.kind === 'undoFailed'
          ? t(undoFailureKey(action, state.why))
          : state.kind === 'failed'
            ? state.notHere
              ? t('answer.notInLibrary')
              : t('answer.failed')
            : undefined;
  const canUndo =
    state.kind === 'done' && action.undoable && (app ? undo !== null : action.undo !== undefined);
  const query =
    (action.tool === 'search_library' || action.tool === 'lookup_catalogue') &&
    typeof action.input.query === 'string'
      ? action.input.query
      : undefined;
  const explained =
    action.tool === 'explain'
      ? (action.result as { source?: unknown; about?: unknown; subject?: { title?: unknown } })
      : undefined;
  const source = explained?.source;
  // The same About note as the album and artist pages (F81), fetched by the panel itself.
  const about = AboutTarget.safeParse(explained?.about);
  const aboutName =
    typeof explained?.subject?.title === 'string' ? explained.subject.title : action.summary;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-card px-3 py-2">
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-body">{line}</span>
        {caption ? <span className="text-caption text-muted-foreground">{caption}</span> : null}
      </div>
      {app && (state.kind === 'ready' || state.kind === 'failed') ? (
        <Button className="shrink-0" onClick={() => void run()}>
          {t(`answer.do.${action.tool}`)}
        </Button>
      ) : null}
      {canUndo ? (
        <Button className="shrink-0" onClick={() => void takeBack()}>
          {t('answer.undo')}
        </Button>
      ) : null}
      {query ? (
        <LinkButton
          className="shrink-0"
          to={`/search?q=${encodeURIComponent(query)}`}
          {...(onShow ? { onClick: onShow } : {})}
        >
          {t('answer.show')}
        </LinkButton>
      ) : null}
      {typeof source === 'string' && /^https:\/\//.test(source) ? (
        <a
          href={source}
          target="_blank"
          rel="noopener noreferrer"
          className={`shrink-0 rounded-sm text-caption text-muted-foreground underline hover:text-foreground ${focusRing}`}
        >
          {t('answer.source')}
        </a>
      ) : null}
      {about.success ? (
        <div className="w-full">
          <AboutPanel kind={about.data.kind} id={about.data.id} name={aboutName} compact />
        </div>
      ) : null}
    </div>
  );
}
