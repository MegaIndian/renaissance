import type { HubClient } from '@renaissance/core';
import { HubClientError } from '@renaissance/core';
import type { HouseRule, Rule, RulesClient } from '@renaissance/core/rules';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { setHubForTests } from '../lib/hub';
import { sessionStore } from '../lib/session';
import { setLanguage } from '../lib/i18n';
import { rulesClientSource } from '../lib/rules';
import { updateSettings } from '../lib/settings';
import { toastStore } from '../lib/toast';
import { signInFake } from '../test/fakes';
import { renderWithI18n } from '../test/render';
import { Rules } from './Rules';

const realMake = rulesClientSource.make;
afterEach(() => {
  rulesClientSource.make = realMake;
  setHubForTests(null);
  toastStore.set(null);
  updateSettings({ mode: 'simple' });
  sessionStore.set({ ...sessionStore.get(), status: 'signedOut', session: null });
});

const uses = (text: string): Rule['applies'] =>
  /live|remix/.test(text) ? ['fetch', 'mixes', 'assistant'] : ['assistant'];

/** A hub that keeps one person's rules, and the house's for an admin. */
function fakeRules(options: { admin?: boolean; house?: HouseRule[] } = {}) {
  let next = 1;
  const mine: Rule[] = [];
  const make = (text: string): Rule => ({
    id: next++,
    profile: 'u1',
    text,
    createdAt: '2026-12-12T10:00:00.000Z',
    applies: uses(text),
  });
  const client: RulesClient = {
    list: async () => mine.map((r) => ({ ...r })),
    house: async () => {
      if (!options.admin) throw new HubClientError(403, 'forbidden');
      return options.house ?? [];
    },
    add: async (text) => {
      const rule = make(text);
      mine.push(rule);
      return rule;
    },
    edit: async (id, text) => {
      const rule = mine.find((r) => r.id === id);
      if (!rule) throw new HubClientError(404, 'not_found');
      rule.text = text;
      rule.applies = uses(text);
      return rule;
    },
    remove: async (id) => {
      const index = mine.findIndex((r) => r.id === id);
      if (index === -1) throw new HubClientError(404, 'not_found');
      return mine.splice(index, 1)[0]!;
    },
  };
  signInFake();
  setHubForTests({ url: 'http://hub.test' } as unknown as HubClient);
  rulesClientSource.make = () => client;
  return { client, mine };
}

describe('Rules screen (F80)', () => {
  it('says so when there is no hub, and asks to sign in when signed out', () => {
    setLanguage('en');
    const { unmount } = renderWithI18n(<Rules />);
    expect(screen.getByText(/Sign in to see and change your rules/)).toBeInTheDocument();
    unmount();
    signInFake();
    renderWithI18n(<Rules />);
    expect(screen.getByText(/Rules need the hub/)).toBeInTheDocument();
  });

  it('shows the house view as nothing, not an error, on a hub without one (404)', async () => {
    setLanguage('en');
    const { client } = fakeRules();
    client.house = async () => {
      throw new HubClientError(404, 'not_found');
    };
    await client.add('no live versions');
    renderWithI18n(<Rules />);
    expect(await screen.findByText('no live versions')).toBeInTheDocument();
    expect(screen.queryByText(/couldn't load/)).toBeNull();
  });

  it('adds a rule as typed, says where it is used, and Undo deletes it', async () => {
    setLanguage('en');
    const { mine } = fakeRules();
    renderWithI18n(<Rules />);
    expect(await screen.findByText(/No rules yet/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('New rule'), 'no live versions');
    await userEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    expect(await screen.findByText('no live versions')).toBeInTheDocument();
    expect(screen.getByText('Used when fetching and in your mixes')).toBeInTheDocument();
    expect(screen.getByLabelText('New rule')).toHaveValue('');
    await userEvent.type(screen.getByLabelText('New rule'), 'Dad likes the 80s Bollywood ones');
    await userEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    expect(await screen.findByText('Remembered for the assistant')).toBeInTheDocument();
    expect(mine.map((r) => r.text)).toEqual([
      'no live versions',
      'Dad likes the 80s Bollywood ones',
    ]);
    const toast = toastStore.get()!;
    expect(toast.message).toBe('Rule saved');
    toast.undo!();
    await waitFor(() => expect(mine.map((r) => r.text)).toEqual(['no live versions']));
    await waitFor(() => expect(toastStore.get()?.message).toBe('Undone'));
  });

  it('edits a rule in place, and Undo puts the old words back', async () => {
    setLanguage('en');
    const { client, mine } = fakeRules();
    await client.add('no live versions');
    renderWithI18n(<Rules />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Edit the rule: no live versions' }),
    );
    const field = screen.getByRole('textbox', { name: 'Edit the rule: no live versions' });
    await userEvent.clear(field);
    await userEvent.type(field, 'no remixes{Enter}');
    expect(await screen.findByText('no remixes')).toBeInTheDocument();
    expect(toastStore.get()?.message).toBe('Rule changed');
    toastStore.get()!.undo!();
    await waitFor(() => expect(mine[0]?.text).toBe('no live versions'));
    expect(await screen.findByText('no live versions')).toBeInTheDocument();
  });

  it('deletes a rule, and Undo saves the same words again', async () => {
    setLanguage('en');
    const { client, mine } = fakeRules();
    await client.add('no live versions');
    renderWithI18n(<Rules />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'Delete the rule: no live versions' }),
    );
    await waitFor(() => expect(screen.queryByText('no live versions')).not.toBeInTheDocument());
    expect(toastStore.get()?.message).toBe('Rule deleted');
    toastStore.get()!.undo!();
    expect(await screen.findByText('no live versions')).toBeInTheDocument();
    expect(mine.map((r) => r.text)).toEqual(['no live versions']);
  });

  it('a member sees only their own rules; an admin also reads the house, with no way to change it', async () => {
    setLanguage('en');
    fakeRules();
    const { unmount } = renderWithI18n(<Rules />);
    await screen.findByText(/No rules yet/);
    expect(screen.queryByText("Everyone else's rules")).not.toBeInTheDocument();
    unmount();
    const house: HouseRule[] = [
      {
        id: 7,
        profile: 'u-mom',
        profileName: 'Mom',
        text: 'Dad likes the 80s Bollywood ones',
        createdAt: '2026-12-11T10:00:00.000Z',
        applies: ['assistant'],
      },
    ];
    fakeRules({ admin: true, house });
    renderWithI18n(<Rules />);
    const section = await screen.findByRole('region', { name: "Everyone else's rules" });
    expect(within(section).getByText('Mom')).toBeInTheDocument();
    expect(within(section).getByText('Dad likes the 80s Bollywood ones')).toBeInTheDocument();
    expect(within(section).queryByRole('button')).toBeNull();
    expect(within(section).queryByRole('textbox')).toBeNull();
  });

  it('names each use and the date in advanced mode', async () => {
    setLanguage('en');
    updateSettings({ mode: 'advanced' });
    const { client } = fakeRules();
    await client.add('no live versions');
    renderWithI18n(<Rules />);
    expect(
      await screen.findByText(/Used for: Fetching · Mixes · Assistant · Added/),
    ).toBeInTheDocument();
  });

  it('says why a rule was not saved when there are too many', async () => {
    setLanguage('en');
    const { client } = fakeRules();
    client.add = async () => {
      throw new HubClientError(409, 'too_many_rules');
    };
    renderWithI18n(<Rules />);
    await userEvent.type(await screen.findByLabelText('New rule'), 'one more');
    await userEvent.click(screen.getByRole('button', { name: 'Add rule' }));
    await waitFor(() => expect(toastStore.get()?.message).toMatch(/You have 50 rules/));
    expect(screen.getByLabelText('New rule')).toHaveValue('one more');
  });

  it('fits in Gujarati', async () => {
    setLanguage('gu');
    fakeRules();
    renderWithI18n(<Rules />);
    expect(await screen.findByRole('heading', { name: 'તમારા નિયમો' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'નિયમ ઉમેરો' })).toBeInTheDocument();
  });
});
