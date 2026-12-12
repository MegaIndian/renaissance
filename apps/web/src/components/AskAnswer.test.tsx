import { HubClientError } from '@renaissance/core';
import type { AskAction, AskClient, AskResponse } from '@renaissance/core/ask';
import type { AskHandlers } from '@renaissance/core/ask';
import { act, screen, within } from '@testing-library/react';
import { StrictMode } from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { askClientSource } from '../lib/ask';
import { requestsStore, setHubForTests } from '../lib/hub';
import { updateSettings } from '../lib/settings';
import { setLanguage } from '../lib/i18n';
import { signInFake } from '../test/fakes';
import { answer as catalogueAnswer, fireman, request, useFakeHub } from '../test/hub';
import { renderWithI18n } from '../test/render';
import { AskBar } from './AskBar';
import type { LibraryIndex, SearchGroup } from '@renaissance/core';
import { addRows, invented, libraryHits, undoFailureKey } from './AskAnswer';
import { instantGroups } from './AskBar';

const realMake = askClientSource.make;
afterEach(() => {
  askClientSource.make = realMake;
  setHubForTests(null);
  updateSettings({ mode: 'simple' });
  requestsStore.set(new Map());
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
    // The title inside the command finds the song (judge A); asking follows it.
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringContaining('Fluffing a Duck'),
      'Ask: queue duck',
      'See all results',
    ]);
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

/**
 * A fake ask client that streams: `script` runs the handlers as the hub's events would, then the
 * answer resolves when the test says (`finish`), so a test can look at the card while it waits.
 */
function streamingAsk(answer: AskResponse, script: (on: AskHandlers) => void = () => undefined) {
  const calls: { text: string; requestId?: string }[] = [];
  let finish: () => void = () => undefined;
  const client = {
    ask: vi.fn(async (input: { text: string; requestId?: string }, on: AskHandlers = {}) => {
      calls.push(input);
      script(on);
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return answer;
    }),
    undo: vi.fn(async () => undefined),
    budget: vi.fn(),
  } as unknown as AskClient;
  askClientSource.make = () => client;
  return { calls, finish: () => act(() => finish()) };
}

const hubHit = (id: string, title: string) => ({
  id,
  kind: 'track' as const,
  title,
  artist: 'Kevin MacLeod',
});

describe('rework r1: what the judge found', () => {
  it("A: a command around a title finds your own song, and the hub's hits show too", async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const { finish } = streamingAsk(
      reply({
        instant: {
          tracks: [
            hubHit('t4', 'Monkeys Spinning Monkeys'),
            hubHit('jf-remix', 'Monkeys Spinning Monkeys (Remix)'),
          ],
          albums: [],
          artists: [],
        },
      }),
    );
    renderWithI18n(<AskBar />);
    const user = userEvent.setup();
    await user.type(screen.getByRole('combobox'), 'monkeys vagad');
    // This device's index, searched for the title inside the Gujarati command.
    expect(
      await screen.findByRole('option', { name: /Monkeys Spinning Monkeys/ }),
    ).toBeInTheDocument();
    await user.click(await screen.findByRole('option', { name: 'Ask: monkeys vagad' }));
    finish();
    const region = await screen.findByRole('region', { name: 'Answer' });
    // The hub's hit this device does not list yet shows under the answer; the one above does not.
    expect(await within(region).findByText('Monkeys Spinning Monkeys (Remix)')).toBeInTheDocument();
    expect(within(region).queryByText('Monkeys Spinning Monkeys')).toBeNull();
    expect(libraryHits(reply().instant, [], new Set())).toEqual([]);
  });

  it('A: the words as typed lead, so a title starting with a command word keeps its place', () => {
    const t = (id: string, title: string) => ({ id, title }) as never;
    const byWords: Record<string, SearchGroup[]> = {
      'get back': [{ kind: 'track', items: [t('gb', 'Get Back')] }],
      back: [
        {
          kind: 'track',
          items: [t('b1', 'Back in Black'), t('b2', 'Back to Black'), t('gb', 'Get Back')],
        },
      ],
    };
    const index = { groups: (w: string) => byWords[w] ?? [] } as unknown as LibraryIndex;
    const [tracks] = instantGroups(index, 'get back', 2);
    expect(tracks?.items.map((x) => x.id)).toEqual(['gb', 'b1']);
  });

  it('B: with the model off, the catalogue rows come with their + and add', async () => {
    setLanguage('en');
    signInFake();
    const hub = useFakeHub({ search: (q) => catalogueAnswer(q) });
    const { finish } = streamingAsk(
      reply({
        model: 'off',
        reason: 'no_key',
        why: 'The assistant is off on this hub. Library and catalogue results still work',
        catalogue: catalogueAnswer('fireman lil wayne', { songs: [fireman] }),
      }),
    );
    renderWithI18n(<AskBar />);
    const { user, region } = await askFor('get me fireman by lil wayne');
    finish();
    const add = await within(region).findByRole('button', {
      name: 'Add Fireman by Lil Wayne',
    });
    await user.click(add);
    expect(hub.created).toEqual([
      expect.objectContaining({ title: 'Fireman', artist: 'Lil Wayne' }),
    ]);
    // Rows from a busy catalogue are other versions: not offered.
    expect(
      addRows(
        reply({
          reason: 'no_key',
          catalogue: catalogueAnswer('x', { songs: [fireman], busy: true }),
        }),
        new Set(),
      ),
    ).toEqual([]);
    // When the model answered, its own actions stand: the grounding rows are not offered again.
    expect(
      addRows(
        reply({ actions: [requested], catalogue: catalogueAnswer('x', { songs: [fireman] }) }),
        new Set(),
      ),
    ).toEqual([]);
  });

  it('C: the request card follows the request, and Undo goes when it can no longer stop it', async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const live = request({ id: 'r-1' });
    const { finish } = streamingAsk(reply({ actions: [{ ...requested, result: live }] }));
    renderWithI18n(<AskBar />);
    const { region } = await askFor('get me fireman');
    finish();
    expect(await within(region).findByRole('button', { name: 'Undo' })).toBeInTheDocument();
    act(() =>
      requestsStore.set(
        new Map([['r-1', { ...live, status: 'failed', reason: 'not_configured' }]]),
      ),
    );
    expect(within(region).queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(within(region).getByText(/isn.t set up|not set up/i)).toBeInTheDocument();
  });

  it('D: a StrictMode double effect asks with one request id, so the hub runs it once', async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const { calls, finish } = streamingAsk(reply({ actions: [requested] }));
    renderWithI18n(
      <StrictMode>
        <AskBar />
      </StrictMode>,
    );
    await askFor('get me fireman');
    finish();
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const ids = new Set(calls.map((c) => c.requestId));
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(/^[0-9a-f]{32}$/);
  });

  it('G: a Gujarati answer is marked as Gujarati for the screen reader', async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const { finish } = streamingAsk(reply({ language: 'gu', why: 'નિયમ સાચવ્યો.' }));
    renderWithI18n(<AskBar />);
    const { region } = await askFor('live gaana nahi joie');
    finish();
    await within(region).findByText('નિયમ સાચવ્યો.');
    expect(region).toHaveAttribute('lang', 'gu');
  });

  it('H: says what the hub is doing, and shows an action before the whole answer', async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const { finish } = streamingAsk(reply({ actions: [requested] }), (on) => {
      on.onProgress?.('catalogue');
      on.onAction?.(requested);
    });
    renderWithI18n(<AskBar />);
    const { region } = await askFor('get me fireman');
    expect(await within(region).findByText('Looking in the catalogue…')).toBeInTheDocument();
    expect(within(region).getByText('Requested Fireman by Lil Wayne')).toBeInTheDocument();
    expect(within(region).getByRole('progressbar')).toHaveAttribute(
      'aria-valuetext',
      'Looking in the catalogue…',
    );
    finish();
    await screen.findByRole('region', { name: 'Answer' });
    expect(within(region).queryByRole('progressbar')).toBeNull();
    expect(within(region).getAllByText('Requested Fireman by Lil Wayne')).toHaveLength(1);
  });

  it('I: explain shows the facts the hub has, and that more needs the key', async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const { finish } = streamingAsk(
      reply({
        actions: [
          {
            tool: 'explain',
            input: { subjectId: 'jf-monkeys' },
            ranBy: 'hub',
            undoable: false,
            summary: 'About Monkeys Spinning Monkeys',
            result: {
              subject: { title: 'Monkeys Spinning Monkeys' },
              facts: {
                kind: 'track',
                title: 'Monkeys Spinning Monkeys',
                artist: 'Kevin MacLeod',
                album: 'Demo',
                duration: 120,
                inLibrary: true,
              },
            },
          },
        ],
      }),
    );
    renderWithI18n(<AskBar />);
    const { region } = await askFor('find monkeys');
    finish();
    expect(
      await within(region).findByText('Song in your library · Kevin MacLeod · Demo · 2:00'),
    ).toBeInTheDocument();
    expect(within(region).getByText(/A fuller note needs the assistant's key/)).toBeInTheDocument();
  });

  it('J: simple mode is one card with a big primary action; advanced adds the details', async () => {
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const playDuck: AskAction = { ...queueDuck, tool: 'play', summary: 'Play Fluffing a Duck' };
    const answer = reply({
      actions: [queueDuck, playDuck],
      rejected: [{ tool: 'play', reason: 'too_many' }],
      why: 'Queued it.',
      usage: { inputTokens: 300, outputTokens: 90, cacheReadTokens: 0, costUsd: 0.0123 },
    });
    let ask = streamingAsk(answer);
    const first = renderWithI18n(<AskBar />);
    let { region } = await askFor('queue duck');
    ask.finish();
    const queue = await within(region).findByRole('button', { name: 'Queue' });
    // One blue primary: the first thing to tap.
    expect(queue.className).toContain('bg-primary');
    expect(within(region).getByRole('button', { name: 'Play' }).className).not.toContain(
      'bg-primary',
    );
    expect(within(region).queryByText('Tool: queue')).toBeNull();
    expect(within(region).queryByText('Details')).toBeNull();
    first.unmount();

    updateSettings({ mode: 'advanced' });
    ask = streamingAsk(answer);
    renderWithI18n(<AskBar />);
    ({ region } = await askFor('queue duck'));
    ask.finish();
    expect(await within(region).findByText('Tool: queue')).toBeInTheDocument();
    expect(within(region).getByRole('button', { name: 'Queue' }).className).not.toContain(
      'bg-primary',
    );
    expect(within(region).getByText('Details')).toBeInTheDocument();
    expect(within(region).getByText('390 tokens, $0.0123')).toBeInTheDocument();
    expect(
      within(region).getByText('Left out: play (too many actions in one answer)'),
    ).toBeInTheDocument();
  });
});
