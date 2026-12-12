/**
 * The Ask bar's answer on the phone (F75, F76, ADR 0010), as on web: each action is a card, what
 * the hub did (a request, a rule) with its Undo, or what a tap will do here (play, queue, a
 * playlist), then the past tense and its Undo. Nothing on a card was invented: the hub only lets
 * through what a tool returned, and says how many suggestions it left out.
 */
import { HubClientError } from '@renaissance/core';
import type { AskAction, AskResponse } from '@renaissance/core/ask';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import { NotInLibrary, askClientSource, perform } from '@/lib/ask';
import { useTheme } from '@/lib/theme';

import { Button } from './Button';
import { Icon } from './Icon';

type State = { kind: 'waiting' } | { kind: 'answer'; answer: AskResponse } | { kind: 'failed' };

/** The answer to `text`, asked once: the bar mounts a new one (a new `key`) for new words. */
export function AskAnswer({
  text,
  onShow,
  onClose,
}: {
  text: string;
  /** A search card's Show: the bar takes the words and lists the library hits for them. */
  onShow: (query: string) => void;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { colors, radius, space, type, scale } = useTheme();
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

  const caption = { color: colors.mutedForeground, fontSize: type.caption.size * scale };
  return (
    <View
      testID="ask-answer"
      accessibilityLabel={t('answer.region')}
      accessibilityLiveRegion="polite"
      accessibilityState={{ busy: state.kind === 'waiting' }}
      style={[
        styles.panel,
        {
          backgroundColor: colors.card,
          borderColor: colors.border,
          borderRadius: radius.md,
          padding: space[2],
          gap: space[2],
          marginBottom: space[2],
        },
      ]}
    >
      <View style={[styles.line, { gap: space[2] }]}>
        <Text numberOfLines={1} style={[caption, { flex: 1 }]}>
          {t('answer.ask', { text })}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('actions.close')}
          onPress={onClose}
          hitSlop={space[2]}
        >
          <Icon name="close" />
        </Pressable>
      </View>
      {state.kind === 'waiting' ? (
        <View
          accessibilityRole="progressbar"
          accessibilityLabel={t('answer.thinking')}
          style={{ height: space[1], borderRadius: radius.pill, backgroundColor: colors.muted }}
        >
          <View
            style={{
              height: space[1],
              width: '33%',
              borderRadius: radius.pill,
              backgroundColor: colors.info,
            }}
          />
        </View>
      ) : null}
      {state.kind === 'failed' ? <Text style={caption}>{t('answer.askFailed')}</Text> : null}
      {state.kind === 'answer' ? (
        <>
          {state.answer.actions.map((action, index) => (
            <ActionCard key={`${action.tool}-${index}`} action={action} onShow={onShow} />
          ))}
          {state.answer.why ? <Text style={caption}>{state.answer.why}</Text> : null}
          {invented(state.answer) > 0 ? (
            <Text style={caption}>{t('answer.rejected', { count: invented(state.answer) })}</Text>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

/** Suggestions the hub refused for naming what no tool returned (not limits or failures). */
const GROUNDING = new Set(['unknown_tool', 'invalid_input', 'ungrounded_id', 'ungrounded_name']);
export function invented(answer: AskResponse): number {
  return answer.rejected.filter((r) => GROUNDING.has(r.reason)).length;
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

function ActionCard({ action, onShow }: { action: AskAction; onShow: (query: string) => void }) {
  const { t } = useTranslation();
  const { colors, radius, space, type, scale } = useTheme();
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
  const source =
    action.tool === 'explain' ? (action.result as { source?: unknown } | undefined)?.source : null;

  return (
    <View
      testID={`ask-card-${action.tool}`}
      style={[
        styles.card,
        {
          borderColor: colors.border,
          borderRadius: radius.md,
          paddingHorizontal: space[3],
          paddingVertical: space[2],
          gap: space[2],
        },
      ]}
    >
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: colors.foreground, fontSize: type.body.size * scale }}>{line}</Text>
        {caption ? (
          <Text style={{ color: colors.mutedForeground, fontSize: type.caption.size * scale }}>
            {caption}
          </Text>
        ) : null}
      </View>
      {app && (state.kind === 'ready' || state.kind === 'failed') ? (
        <Button title={t(`answer.do.${action.tool}`)} onPress={() => void run()} />
      ) : null}
      {canUndo ? <Button title={t('answer.undo')} onPress={() => void takeBack()} /> : null}
      {query ? <Button title={t('answer.show')} onPress={() => onShow(query)} /> : null}
      {typeof source === 'string' && /^https:\/\//.test(source) ? (
        <Button
          tone="ghost"
          title={t('answer.source')}
          onPress={() => void Linking.openURL(source)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { borderWidth: 1 },
  line: { flexDirection: 'row', alignItems: 'center' },
  card: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', borderWidth: 1 },
});
