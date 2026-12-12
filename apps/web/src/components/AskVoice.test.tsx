import type { AskClient, AskResponse } from '@renaissance/core/ask';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { askClientSource } from '../lib/ask';
import { setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { recognitionConstructor, transcriptOf, webSpeechEngine } from '../lib/speech';
import type { Recognition } from '../lib/speech';
import { signInFake } from '../test/fakes';
import { answer as catalogueAnswer, useFakeHub } from '../test/hub';
import { renderWithI18n } from '../test/render';
import { AskBar, canListen } from './AskBar';

/** A browser recognizer the test speaks through. */
class FakeRecognition implements Recognition {
  static made: FakeRecognition[] = [];
  lang = '';
  interimResults = false;
  continuous = true;
  maxAlternatives = 0;
  onresult: Recognition['onresult'] = null;
  onerror: Recognition['onerror'] = null;
  onend: Recognition['onend'] = null;
  started = false;
  stopped = false;
  aborted = false;
  constructor() {
    FakeRecognition.made.push(this);
  }
  start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
  }
  abort() {
    this.aborted = true;
  }
  say(words: string, isFinal = false) {
    const result = Object.assign([{ transcript: words }], { isFinal });
    this.onresult?.({ results: [result] });
  }
  static last(): FakeRecognition {
    const last = FakeRecognition.made.at(-1);
    if (!last) throw new Error('nothing listening');
    return last;
  }
}

/** The Ask box itself (the language picker is a combobox too). */
const box = (): HTMLElement => document.getElementById('ask') as HTMLElement;

const scope = window as unknown as Record<string, unknown>;
const realMake = askClientSource.make;

beforeEach(() => {
  FakeRecognition.made = [];
  try {
    localStorage.removeItem('renaissance.voiceLanguage');
  } catch {
    /* no storage */
  }
});
afterEach(() => {
  delete scope['webkitSpeechRecognition'];
  delete scope['SpeechRecognition'];
  askClientSource.make = realMake;
  setHubForTests(null);
});

function reply(why: string): AskResponse {
  return {
    model: 'recorded',
    language: 'en',
    instant: { tracks: [], albums: [], artists: [] },
    actions: [],
    why,
    rejected: [],
    tools: [],
  };
}

function fakeAsk() {
  const asked: string[] = [];
  askClientSource.make = () =>
    ({
      ask: vi.fn(async (input: { text: string }) => {
        asked.push(input.text);
        return reply(`Heard: ${input.text}`);
      }),
      undo: vi.fn(),
      budget: vi.fn(),
    }) as unknown as AskClient;
  return asked;
}

describe('the web recognizer (Web Speech API)', () => {
  it('finds the prefixed or plain constructor, and none in Firefox', () => {
    expect(recognitionConstructor({})).toBeNull();
    expect(recognitionConstructor({ webkitSpeechRecognition: FakeRecognition })).toBe(
      FakeRecognition,
    );
    expect(recognitionConstructor({ SpeechRecognition: FakeRecognition })).toBe(FakeRecognition);
    expect(canListen({})).toBe(false);
    expect(canListen({ webkitSpeechRecognition: FakeRecognition })).toBe(true);
  });

  it('joins the results and says whether the last is final', () => {
    const first = Object.assign([{ transcript: 'play ' }], { isFinal: true });
    const second = Object.assign([{ transcript: 'monkeys ' }], { isFinal: false });
    expect(transcriptOf({ results: [first, second] })).toEqual({
      text: 'play monkeys',
      final: false,
    });
    expect(transcriptOf({ results: [first] })).toEqual({ text: 'play', final: true });
  });

  it('listens once, in the chosen language, with words as they come', async () => {
    const engine = webSpeechEngine(FakeRecognition);
    expect(await engine.requestPermission()).toBe('granted');
    const listener = { partial: vi.fn(), final: vi.fn(), error: vi.fn(), end: vi.fn() };
    engine.start({ language: 'gu-IN' }, listener);
    const r = FakeRecognition.last();
    expect(r).toMatchObject({ lang: 'gu-IN', interimResults: true, continuous: false });
    expect(r.started).toBe(true);
    r.say('કેમ');
    r.say('કેમ છો', true);
    r.onerror?.({ error: 'not-allowed' });
    r.onend?.();
    expect(listener.partial).toHaveBeenCalledWith('કેમ');
    expect(listener.final).toHaveBeenCalledWith('કેમ છો');
    expect(listener.error).toHaveBeenCalledWith('denied');
    expect(listener.end).toHaveBeenCalledOnce();
    engine.stop();
    engine.abort();
    expect(r.stopped).toBe(false);
  });

  it('has nothing to offer without a recognizer', async () => {
    const engine = webSpeechEngine(null);
    expect(await engine.requestPermission()).toBe('unavailable');
    expect(() =>
      engine.start(
        { language: 'en-US' },
        { partial: vi.fn(), final: vi.fn(), error: vi.fn(), end: vi.fn() },
      ),
    ).toThrow();
  });
});

describe('AskBar: the microphone (F75 voice)', () => {
  it('shows no mic where the browser cannot listen', async () => {
    setLanguage('en');
    signInFake();
    renderWithI18n(<AskBar />);
    await screen.findAllByRole('combobox');
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('button', { name: 'Speak' })).toBeNull();
  });

  it('puts the words in the box as they are heard, then asks the hub with them', async () => {
    scope['webkitSpeechRecognition'] = FakeRecognition;
    setLanguage('en');
    signInFake();
    useFakeHub({ search: (q) => catalogueAnswer(q) });
    const asked = fakeAsk();
    renderWithI18n(<AskBar />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Speak' }));
    const r = FakeRecognition.last();
    expect(r.lang).toBe('en-US');
    expect(await screen.findByText('Listening in English (US)…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stop listening' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    act(() => r.say('queue'));
    expect(box()).toHaveValue('queue');
    act(() => r.say('queue duck', true));
    act(() => r.onend?.());

    expect(box()).toHaveValue('queue duck');
    const region = await screen.findByRole('region', { name: 'Answer' });
    expect(await within(region).findByText('Heard: queue duck')).toBeInTheDocument();
    expect(asked).toEqual(['queue duck']);
    expect(screen.getByRole('button', { name: 'Speak' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('without a hub the spoken words search the library like typed ones', async () => {
    scope['SpeechRecognition'] = FakeRecognition;
    setLanguage('en');
    signInFake();
    const asked = fakeAsk();
    renderWithI18n(<AskBar />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Speak' }));
    act(() => FakeRecognition.last().say('duck', true));
    act(() => FakeRecognition.last().onend?.());
    expect(await screen.findByRole('option', { name: /Fluffing a Duck/ })).toBeInTheDocument();
    expect(asked).toEqual([]);
  });

  it('switches the language from the picker, starts again in it and remembers it', async () => {
    scope['webkitSpeechRecognition'] = FakeRecognition;
    setLanguage('en');
    signInFake();
    renderWithI18n(<AskBar />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Speak' }));
    const first = FakeRecognition.last();
    await user.selectOptions(screen.getByLabelText('Speech language'), 'gu-IN');
    expect(first.aborted).toBe(true);
    await waitFor(() => expect(FakeRecognition.last().lang).toBe('gu-IN'));
    expect(localStorage.getItem('renaissance.voiceLanguage')).toBe('gu-IN');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/Listening in/)).toBeNull();
  });

  it('starts in Gujarati for the Gujarati app', async () => {
    scope['webkitSpeechRecognition'] = FakeRecognition;
    setLanguage('gu');
    signInFake();
    renderWithI18n(<AskBar />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'બોલો' }));
    expect(FakeRecognition.last().lang).toBe('gu-IN');
    setLanguage('en');
  });

  it('says plainly when the microphone was refused, and the line goes on OK', async () => {
    scope['webkitSpeechRecognition'] = FakeRecognition;
    setLanguage('en');
    signInFake();
    renderWithI18n(<AskBar />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Speak' }));
    act(() => FakeRecognition.last().onerror?.({ error: 'not-allowed' }));
    expect(screen.getByRole('status')).toHaveTextContent(
      'The microphone or speech recognition is off for Renaissance',
    );
    await user.click(screen.getByRole('button', { name: 'OK' }));
    expect(screen.queryByText(/microphone or speech recognition is off/)).toBeNull();
  });

  it('a tap on the mic while listening stops and hands on what was heard', async () => {
    scope['webkitSpeechRecognition'] = FakeRecognition;
    setLanguage('en');
    signInFake();
    renderWithI18n(<AskBar />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Speak' }));
    act(() => FakeRecognition.last().say('duck'));
    await user.click(screen.getByRole('button', { name: 'Stop listening' }));
    expect(FakeRecognition.last().stopped).toBe(true);
    act(() => FakeRecognition.last().onend?.());
    expect(box()).toHaveValue('duck');
  });
});
