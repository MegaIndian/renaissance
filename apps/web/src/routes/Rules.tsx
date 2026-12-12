import type { HouseRule, Rule, RulesClient } from '@renaissance/core/rules';
import { RULE_MAX_TEXT } from '@renaissance/core/rules';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '../components/Button';
import { EmptyState } from '../components/EmptyState';
import { focusRing } from '../components/focus';
import { hubStore } from '../lib/hub';
import { useMode } from '../lib/mode';
import { addRule, deleteRule, editRule, loadRules, rulesClientSource } from '../lib/rules';
import type { RulesData } from '../lib/rules';
import { swallow } from '../lib/log';
import { sessionStore } from '../lib/session';
import { useStoreValue } from '../lib/useStore';

type State = { status: 'loading' } | { status: 'failed' } | { status: 'ready'; data: RulesData };

const input = `min-h-6 w-full min-w-0 rounded-sm border border-input-border bg-background px-2 py-1.5 text-body text-foreground ${focusRing}`;

/**
 * Rules and memory (F80): the person's own rules in their own words, added as typed, edited and
 * deleted with an Undo. The hub keeps to a rule it recognises when it fetches and builds mixes,
 * and keeps every rule for the assistant. An admin also reads everyone else's rules, read-only.
 * Simple mode says where each rule is used in one line; advanced mode names each use and the date.
 */
export function Rules() {
  const { t } = useTranslation();
  const hub = useStoreValue(hubStore);
  const { session } = useStoreValue(sessionStore);
  const token = session?.token;
  // A sign-in or a switch of person makes a new client: nothing goes out with the old token.
  const client = useMemo(
    () => (hub.client && token ? rulesClientSource.make() : null),
    [hub.client, token],
  );
  if (!client) {
    return (
      <Page>
        <EmptyState title={token ? t('rules.noHub') : t('rules.signedOut')} />
      </Page>
    );
  }
  // A sign-in or a switch of person starts from nothing, never from the last one's list.
  return <RulesFor key={token} client={client} />;
}

function RulesFor({ client }: { client: RulesClient }) {
  const { t } = useTranslation();
  const [state, setState] = useState<State>({ status: 'loading' });
  const reload = useCallback(() => {
    void loadRules(client).then(
      (data) => setState({ status: 'ready', data }),
      (error: unknown) => {
        swallow('rules load')(error);
        setState({ status: 'failed' });
      },
    );
  }, [client]);
  useEffect(reload, [reload]);
  return (
    <Page>
      <AddRule client={client} changed={reload} />
      {state.status === 'loading' ? (
        <div
          role="progressbar"
          aria-label={t('rules.loading')}
          className="h-1 w-full overflow-hidden rounded-pill bg-muted"
        >
          <div className="h-full w-1/3 animate-pulse rounded-pill bg-info" />
        </div>
      ) : state.status === 'failed' ? (
        <EmptyState
          title={t('rules.failed')}
          action={<Button onClick={reload}>{t('rules.retry')}</Button>}
        />
      ) : (
        <>
          {state.data.mine.length === 0 ? (
            <EmptyState quiet title={t('rules.empty')} />
          ) : (
            <ul className="flex flex-col divide-y divide-border rounded-md border border-border bg-card">
              {state.data.mine.map((rule) => (
                <RuleRow key={rule.id} rule={rule} client={client} changed={reload} />
              ))}
            </ul>
          )}
          {state.data.house ? <House rules={state.data.house} /> : null}
        </>
      )}
    </Page>
  );
}

function Page({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-3">
      <h1 className="text-heading font-semibold">{t('rules.title')}</h1>
      <p className="text-caption text-muted-foreground">{t('rules.intro')}</p>
      {children}
    </div>
  );
}

function AddRule({ client, changed }: { client: RulesClient; changed: () => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    const words = text.trim();
    if (!words || busy) return;
    setBusy(true);
    void addRule(client, words, t, changed).then((ok) => {
      setBusy(false);
      if (ok) setText('');
    });
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-2 sm:flex-row sm:items-end">
      <label
        className="flex min-w-0 flex-1 flex-col gap-1 text-label font-medium"
        htmlFor="new-rule"
      >
        {t('rules.addLabel')}
        <input
          id="new-rule"
          value={text}
          maxLength={RULE_MAX_TEXT}
          placeholder={t('rules.placeholder')}
          onChange={(e) => setText(e.target.value)}
          className={`${input} font-normal`}
        />
      </label>
      <Button type="submit" tone="primary" disabled={!text.trim() || busy}>
        {t('rules.add')}
      </Button>
    </form>
  );
}

/** Where a rule is used, in one line (simple) or by name (advanced). */
function Uses({ rule }: { rule: Rule }) {
  const { t, i18n } = useTranslation();
  const mode = useMode();
  const applies = rule.applies ?? ['assistant'];
  if (mode === 'advanced') {
    const date = new Date(rule.createdAt).toLocaleDateString(i18n.language, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
    return (
      <span className="text-caption text-muted-foreground">
        {`${t('rules.uses')}: ${applies.map((use) => t(`rules.use.${use}`)).join(' · ')} · ${t('rules.added', { date })}`}
      </span>
    );
  }
  return (
    <span className="text-caption text-muted-foreground">
      {applies.includes('mixes')
        ? t('rules.usedFor')
        : applies.includes('fetch')
          ? t('rules.usedForFetch')
          : t('rules.remembered')}
    </span>
  );
}

function RuleRow({
  rule,
  client,
  changed,
}: {
  rule: Rule;
  client: RulesClient;
  changed: () => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(rule.text);
  const [busy, setBusy] = useState(false);
  const save = (event: FormEvent): void => {
    event.preventDefault();
    const words = text.trim();
    if (!words || busy) return;
    setBusy(true);
    void editRule(client, rule, words, t, changed).then((ok) => {
      setBusy(false);
      if (ok) setEditing(false);
    });
  };
  if (editing) {
    return (
      <li className="px-3 py-2">
        <form onSubmit={save} className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <input
            aria-label={t('rules.editLabel', { text: rule.text })}
            value={text}
            maxLength={RULE_MAX_TEXT}
            autoFocus
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setText(rule.text);
                setEditing(false);
              }
            }}
            className={`${input} flex-1`}
          />
          <div className="flex gap-2">
            <Button type="submit" disabled={!text.trim() || busy}>
              {t('rules.save')}
            </Button>
            <Button
              tone="ghost"
              onClick={() => {
                setText(rule.text);
                setEditing(false);
              }}
            >
              {t('rules.cancel')}
            </Button>
          </div>
        </form>
      </li>
    );
  }
  return (
    <li className="flex items-center gap-3 px-3 py-2">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="break-words">{rule.text}</span>
        <Uses rule={rule} />
      </span>
      <Button
        tone="ghost"
        aria-label={t('rules.editLabel', { text: rule.text })}
        onClick={() => {
          setText(rule.text);
          setEditing(true);
        }}
      >
        {t('rules.edit')}
      </Button>
      <Button
        tone="ghost"
        aria-label={t('rules.deleteLabel', { text: rule.text })}
        onClick={() => void deleteRule(client, rule, t, changed)}
      >
        {t('rules.delete')}
      </Button>
    </li>
  );
}

/** The admin's read-only view of every member's rules, by person. */
function House({ rules }: { rules: HouseRule[] }) {
  const { t } = useTranslation();
  const people = new Map<string, HouseRule[]>();
  for (const rule of rules) {
    const list = people.get(rule.profile) ?? [];
    list.push(rule);
    people.set(rule.profile, list);
  }
  return (
    <section aria-label={t('rules.house')} className="mt-3 flex flex-col gap-3">
      <h2 className="text-title font-semibold">{t('rules.house')}</h2>
      <p className="text-caption text-muted-foreground">{t('rules.houseIntro')}</p>
      {people.size === 0 ? (
        <EmptyState quiet title={t('rules.houseEmpty')} />
      ) : (
        [...people.values()].map((list) => (
          <div
            key={list[0]!.profile}
            className="flex flex-col gap-1 rounded-md border border-border bg-card p-3"
          >
            <h3 className="font-medium">
              {list[0]!.profileName}{' '}
              <span className="text-caption font-normal text-muted-foreground">
                {t('rules.houseCount', { count: list.length })}
              </span>
            </h3>
            <ul className="flex flex-col gap-1">
              {list.map((rule) => (
                <li key={rule.id} className="flex flex-col">
                  <span className="break-words">{rule.text}</span>
                  <Uses rule={rule} />
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
    </section>
  );
}
