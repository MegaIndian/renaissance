/**
 * Household rules (F80) for the rules screen: the hub client for `/rules`, built from the
 * signed-in session, and the actions the screen takes, each saying what it did with an Undo.
 * Loaded with the rules screen only, never with the shell.
 */
import { HubClientError as HubError } from '@renaissance/core';
import { createRulesClient } from '@renaissance/core/rules';
import type { HouseRule, Rule, RulesClient } from '@renaissance/core/rules';
import type { TFunction } from 'i18next';

import { hubStore } from './hub';
import { sessionStore } from './session';
import { toast } from './toast';

/** Where the client comes from; tests swap `make`. Null while signed out or with no hub. */
export const rulesClientSource = {
  make(): RulesClient | null {
    const { client } = hubStore.get();
    const { session } = sessionStore.get();
    return client && session ? createRulesClient({ url: client.url, token: session.token }) : null;
  },
};

export interface RulesData {
  mine: Rule[];
  /**
   * Everyone else's rules for an admin; null for a member (the hub answers 403) and for a hub older
   * than the house view (404).
   */
  house: HouseRule[] | null;
}

/** The caller's own rules and, when the hub lets them, the house's. */
export async function loadRules(client: RulesClient): Promise<RulesData> {
  const [mine, house] = await Promise.all([
    client.list(),
    client.house().catch((error: unknown) => {
      if (error instanceof HubError && (error.status === 403 || error.status === 404)) return null;
      throw error;
    }),
  ]);
  return { mine, house };
}

function failed(error: unknown, t: TFunction): void {
  toast(
    error instanceof HubError && error.code === 'too_many_rules'
      ? t('rules.tooMany')
      : t('rules.failedSave'),
    { tone: 'danger' },
  );
}

/** Adds a rule in the words typed; Undo deletes it. Resolves true when it was saved. */
export async function addRule(
  client: RulesClient,
  text: string,
  t: TFunction,
  changed: () => void,
): Promise<boolean> {
  try {
    const rule = await client.add(text);
    changed();
    toast(t('rules.saved'), {
      undo: () =>
        void client.remove(rule.id).then(
          () => (changed(), toast(t('rules.undone'))),
          (error: unknown) => failed(error, t),
        ),
    });
    return true;
  } catch (error) {
    failed(error, t);
    return false;
  }
}

/** Rewords a rule; Undo puts the old words back. */
export async function editRule(
  client: RulesClient,
  rule: Rule,
  text: string,
  t: TFunction,
  changed: () => void,
): Promise<boolean> {
  if (text === rule.text) return true;
  try {
    await client.edit(rule.id, text);
    changed();
    toast(t('rules.changed'), {
      undo: () =>
        void client.edit(rule.id, rule.text).then(
          () => (changed(), toast(t('rules.undone'))),
          (error: unknown) => failed(error, t),
        ),
    });
    return true;
  } catch (error) {
    failed(error, t);
    return false;
  }
}

/** Deletes a rule; Undo saves the same words again. */
export async function deleteRule(
  client: RulesClient,
  rule: Rule,
  t: TFunction,
  changed: () => void,
): Promise<void> {
  try {
    await client.remove(rule.id);
    changed();
    toast(t('rules.deleted'), {
      undo: () =>
        void client.add(rule.text).then(
          () => (changed(), toast(t('rules.undone'))),
          (error: unknown) => failed(error, t),
        ),
    });
  } catch (error) {
    failed(error, t);
  }
}
