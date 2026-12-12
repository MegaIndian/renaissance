import { HubClientError } from '@renaissance/core';
import type { AskAction, AskClient, AskResponse } from '@renaissance/core/ask';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { askClientSource } from '../lib/ask';
import { setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { signInFake } from '../test/fakes';
import { answer as catalogueAnswer, useFakeHub } from '../test/hub';
import { renderWithI18n } from '../test/render';
import { AskBar } from './AskBar';
import { invented, undoFailureKey } from './AskAnswer';

const realMake = askClientSource.make;
afterEach(() => {
  askClientSource.make = realMake;
  setHubForTests(null);
});

function reply(over: Partial<AskResponse> = {}): AskResponse {
  return {
    model: 'recorded',
    language: 'en',
    instant: { tracks: [], albums: [], artists: [] },
    actions: [],
    why: '',
    rejected: [],
    tools: [],
    ...over,
  };
}

const queueDuck: AskAction = {
  tool: 'queue',
  input: { trackIds: ['t3'] },
  ranBy: 'app',
  undoable: true,
  summary: 'Queue 1 song',
  doneSummary: 'Added 1 song to the queue',
};
const requested: AskAction = {
  tool: 'request',
  input: {},
  ranBy: 'hub',
  undoable: true,
  undo: { method: 'DELETE', path: '/requests/r-1' },
  summary: 'Requested Fireman by Lil Wayne',
};

/** A fake ask client; `undo` answers as the test says. */
function fakeAsk(answer: AskResponse | Error, undo: () => Promise<void> = async () => undefined) {
  const asked: string[] = [];
  const undone: AskAction[] = [];
  const client = {
    ask: vi.fn(async (input: { text: string }) => {
      asked.push(input.text);
      if (answer instanceof Error) throw answer;
      return answer;
    }),
    undo: vi.fn(async (action: AskAction) => {
      undone.push(action);
      await undo();
    }),
    budget: vi.fn(),
  } as unknown as AskClient;
  askClientSource.make = () => client;
  return { asked, undone };
}

async function askFor(words: string) {
  const user = userEvent.setup();
  await user.type(screen.getByRole('combobox'), words);
  const option = await screen.findByRole('option', { name: `Ask: ${words}` });
  await user.click(option);
  return { user, region: await screen.findByRole('region', { name: 'Answer' }) };
}

describe('AskBar: the answer under the hits (F75)', () => {
  it('offers to ask after the hits, before "See all", and only with a hub', async () => {
    setLanguage('en');
    signInFake();
    renderWithI18n(<AskBar />);
    const user = userEvent.setup();
    await user.type(screen.getByRole('combobox'), 'duck');
    await screen.findByRole('option', { name: /Fluffing a Duck/ });
    expect(screen.queryByRole('option', { name: /^Ask:/ })).toBeNull();
    // With a hub, the row sits after the hits and before "See all".
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    await user.type(screen.getByRole('combobox'), ' ');
    await screen.findByRole('option', { name: 'Ask: duck' });
    const options = screen.getAllByRole('option');
    expect(options.at(-1)).toHaveTextContent('See all results');
    expect(options.at(-2)).toHaveTextContent('Ask: duck');
  });

  it('asks with the words typed, even when nothing matched, and shows the cards', async () => {
    setLanguage('en');
    const { player } = signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const { asked } = fakeAsk(
      reply({ actions: [queueDuck, requested], why: 'Queued it and asked for Fireman.' }),
    );
    renderWithI18n(<AskBar />);
    const { user, region } = await askFor('queue duck');
    expect(asked).toEqual(['queue duck']);
    // Nothing in the library matches the whole phrase: asking is the one thing offered.
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Ask: queue duck']);
    expect(await within(region).findByText('Queued it and asked for Fireman.')).toBeInTheDocument();

    // The app's action: a button, then the past tense and an Undo that takes the song back out.
    await user.click(within(region).getByRole('button', { name: 'Queue' }));
    expect(within(region).getByText('Added 1 song to the queue')).toBeInTheDocument();
    expect(player.snapshot.queue.items.map((x) => x.id)).toEqual(['t3']);
    const [appUndo] = within(region).getAllByRole('button', { name: 'Undo' });
    await user.click(appUndo!);
    expect(await within(region).findAllByText('Undone')).toHaveLength(1);
    expect(player.snapshot.queue.items).toEqual([]);
  });

  it("undoes the hub's action through its route, and says when it is too late", async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const { undone } = fakeAsk(reply({ actions: [requested] }), async () => {
      throw new HubClientError(409, 'too_late');
    });
    renderWithI18n(<AskBar />);
    const { user, region } = await askFor('get me fireman');
    expect(within(region).getByText('Requested Fireman by Lil Wayne')).toBeInTheDocument();
    await user.click(within(region).getByRole('button', { name: 'Undo' }));
    expect(
      await within(region).findByText('Too late, it is already downloading. It stays in Requests'),
    ).toBeInTheDocument();
    expect(undone).toEqual([requested]);
  });

  it('says the assistant is off, how many suggestions were left out, and when the hub fails', async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    fakeAsk(
      reply({
        model: 'off',
        reason: 'no_key',
        why: 'The assistant is off on this hub. Library and catalogue results still work',
        rejected: [{ tool: 'play', reason: 'ungrounded_id' }],
      }),
    );
    renderWithI18n(<AskBar />);
    const { region } = await askFor('play something calm');
    expect(await within(region).findByText(/The assistant is off on this hub/)).toBeInTheDocument();
    expect(
      within(region).getByText('1 suggestion was left out: it named something no search returned'),
    ).toBeInTheDocument();
  });

  it('says the hub did not answer', async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    fakeAsk(new Error('down'));
    renderWithI18n(<AskBar />);
    const { region } = await askFor('anything at all');
    expect(await within(region).findByText("The hub didn't answer. Try again")).toBeInTheDocument();
  });

  it('a play the library does not hold yet says so; Show leads to the search page', async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    fakeAsk(
      reply({
        actions: [
          {
            tool: 'play',
            input: { itemId: 'not-synced', kind: 'track' },
            ranBy: 'app',
            undoable: true,
            summary: 'Play Something',
          },
          {
            tool: 'lookup_catalogue',
            input: { query: 'lil wayne', kind: 'album' },
            ranBy: 'hub',
            undoable: false,
            summary: 'Looked up "lil wayne" in the catalogue: 3 results',
          },
        ],
      }),
    );
    renderWithI18n(<AskBar />);
    const { user, region } = await askFor('albums by lil wayne');
    await user.click(within(region).getByRole('button', { name: 'Play' }));
    expect(
      await within(region).findByText("That song isn't in this device's library yet"),
    ).toBeInTheDocument();
    expect(within(region).getByRole('link', { name: 'Show' })).toHaveAttribute(
      'href',
      '/search?q=lil%20wayne',
    );
  });

  it('keeps the answer when the panel closes and opens: nothing is asked or done twice', async () => {
    setLanguage('en');
    const { player } = signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const { asked } = fakeAsk(reply({ actions: [queueDuck] }));
    renderWithI18n(<AskBar />);
    const { user, region } = await askFor('queue duck');
    await user.click(within(region).getByRole('button', { name: 'Queue' }));
    // A click elsewhere closes the panel; the answer is hidden, not dropped.
    await user.click(document.body);
    expect(screen.queryByRole('region', { name: 'Answer' })).toBeNull();
    await user.click(screen.getByRole('combobox'));
    const again = await screen.findByRole('region', { name: 'Answer' });
    expect(within(again).getByText('Added 1 song to the queue')).toBeInTheDocument();
    expect(asked).toEqual(['queue duck']);
    // The queue moved on since the tap: the Undo says it did not take, instead of "Undone".
    player.addToEnd([player.snapshot.queue.items[0]!]);
    await user.click(within(again).getByRole('button', { name: 'Undo' }));
    expect(await within(again).findByText("Couldn't undo that")).toBeInTheDocument();
  });

  it('counts only the suggestions that named what no search returned', () => {
    expect(
      invented(
        reply({
          rejected: [
            { tool: 'play', reason: 'ungrounded_id' },
            { tool: 'set_rule', reason: 'too_many_rules' },
            { tool: 'queue', reason: 'too_many' },
          ],
        }),
      ),
    ).toBe(1);
  });

  it('words an undo that failed by what it was', () => {
    expect(undoFailureKey(requested, 'too_late')).toBe('answer.undoTooLate');
    expect(undoFailureKey(requested, 'not_active')).toBe('answer.undoFailedRequest');
    expect(
      undoFailureKey({ ...requested, undo: { method: 'DELETE', path: '/rules/1' } }, undefined),
    ).toBe('answer.undoFailed');
  });
});
