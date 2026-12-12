import type { AskAction, AskClient, AskResponse } from '@renaissance/core/ask';
import { act, fireEvent, screen, within } from '@testing-library/react-native';
import { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';
import { Linking } from 'react-native';

import { AskBar } from '@/components/AskBar';
import { askClientSource } from '@/lib/hub';
import { getPlayer, resetPlayerForTests } from '@/lib/player';
import { removeItem } from '@/lib/kv';
import { resetSpeechEngineForTests } from '@/lib/voice';
import { setLibrary, signIn, signOutForTests, track } from '@/test/fixtures';
import { renderWithApp } from '@/test/render';

jest.mock('expo-router', () =>
  jest.requireActual<{ expoRouterMock: () => unknown }>('@/test/router').expoRouterMock(),
);

const speech = ExpoSpeechRecognitionModule as typeof ExpoSpeechRecognitionModule & {
  __emit: (event: string, payload?: unknown) => void;
  __reset: () => void;
};
const realMake = askClientSource.make;
const realReachable = askClientSource.reachable;

const queueDuck: AskAction = {
  tool: 'queue',
  input: { trackIds: ['2'] },
  ranBy: 'app',
  undoable: true,
  summary: 'Queue 1 song',
  doneSummary: 'Added 1 song to the queue',
};
const rule: AskAction = {
  tool: 'set_rule',
  input: { text: 'no live versions' },
  ranBy: 'hub',
  undoable: true,
  undo: { method: 'DELETE', path: '/rules/7' },
  summary: 'Rule saved: "no live versions"',
};

function reply(over: Partial<AskResponse>): AskResponse {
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

function fakeAsk(answer: AskResponse | Error) {
  const asked: string[] = [];
  const undone: string[] = [];
  askClientSource.make = () =>
    ({
      ask: jest.fn(async (input: { text: string }) => {
        asked.push(input.text);
        if (answer instanceof Error) throw answer;
        return answer;
      }),
      undo: jest.fn(async (action: AskAction) => {
        undone.push(action.undo?.path ?? '');
      }),
      budget: jest.fn(),
    }) as unknown as AskClient;
  return { asked, undone };
}

beforeEach(() => {
  jest.clearAllMocks();
  speech.__reset();
  resetSpeechEngineForTests();
  resetPlayerForTests();
  removeItem('renaissance.voiceLanguage');
  signIn();
  setLibrary([track('1', { title: 'Carefree' }), track('2', { title: 'Fluffing a Duck' })]);
  askClientSource.reachable = async () => true;
});
afterEach(() => {
  askClientSource.make = realMake;
  askClientSource.reachable = realReachable;
});

describe('Ask bar: asking the hub (F75)', () => {
  it('typed words: "Ask: …" after the hits, the answer cards, an app action and its Undo', async () => {
    const { asked } = fakeAsk(reply({ actions: [queueDuck], why: 'Queued it.' }));
    await renderWithApp(<AskBar />);
    const input = screen.getByTestId('ask-input');
    await fireEvent(input, 'focus');
    await fireEvent.changeText(input, 'queue duck');
    await fireEvent.press(await screen.findByTestId('ask-hit-ask-queue duck'));
    expect(asked).toEqual(['queue duck']);
    const answer = await screen.findByTestId('ask-answer');
    expect(await within(answer).findByText('Queued it.')).toBeTruthy();
    await fireEvent.press(within(answer).getByText('Queue'));
    expect(await within(answer).findByText('Added 1 song to the queue')).toBeTruthy();
    expect(getPlayer().snapshot.queue.items.map((t) => t.id)).toEqual(['2']);
    await fireEvent.press(within(answer).getByText('Undo'));
    expect(await within(answer).findByText('Undone')).toBeTruthy();
    expect(getPlayer().snapshot.queue.items).toEqual([]);
    await fireEvent.press(within(answer).getByLabelText('Close'));
    expect(screen.queryByTestId('ask-answer')).toBeNull();
  });

  it('Return with nothing matching asks; a hub action is undone through its route', async () => {
    const { asked, undone } = fakeAsk(reply({ actions: [rule] }));
    await renderWithApp(<AskBar />);
    const input = screen.getByTestId('ask-input');
    await fireEvent(input, 'focus');
    await fireEvent.changeText(input, 'no live versions please');
    await fireEvent(input, 'submitEditing');
    expect(asked).toEqual(['no live versions please']);
    const answer = await screen.findByTestId('ask-answer');
    expect(await within(answer).findByText('Rule saved: "no live versions"')).toBeTruthy();
    await fireEvent.press(within(answer).getByText('Undo'));
    expect(await within(answer).findByText('Undone')).toBeTruthy();
    expect(undone).toEqual(['/rules/7']);
  });

  it('offers no "Ask: …" when no hub answers at the phone\'s hub address', async () => {
    askClientSource.reachable = async () => false;
    const { asked } = fakeAsk(reply({}));
    await renderWithApp(<AskBar />);
    const input = screen.getByTestId('ask-input');
    await fireEvent(input, 'focus');
    await fireEvent.changeText(input, 'carefree');
    expect(await screen.findByTestId('ask-hit-track-1')).toBeTruthy();
    expect(screen.queryByTestId('ask-hit-ask-carefree')).toBeNull();
    await fireEvent(input, 'submitEditing');
    expect(asked).toEqual([]);
  });

  it('keeps the answer while the box is edited, so nothing is asked twice', async () => {
    const { asked } = fakeAsk(reply({ actions: [rule] }));
    await renderWithApp(<AskBar />);
    const input = screen.getByTestId('ask-input');
    await fireEvent(input, 'focus');
    await fireEvent.changeText(input, 'no live versions please');
    await fireEvent(input, 'submitEditing');
    await screen.findByText('Rule saved: "no live versions"');
    await fireEvent(input, 'focus');
    await fireEvent(input, 'blur');
    await fireEvent(input, 'focus');
    await fireEvent(input, 'blur');
    expect(asked).toEqual(['no live versions please']);
    expect(screen.getByText('Rule saved: "no live versions"')).toBeTruthy();
  });

  it('says when the hub did not answer', async () => {
    fakeAsk(new Error('offline'));
    await renderWithApp(<AskBar />);
    const input = screen.getByTestId('ask-input');
    await fireEvent(input, 'focus');
    await fireEvent.changeText(input, 'play monkeys');
    await fireEvent(input, 'submitEditing');
    expect(await screen.findByText("The hub didn't answer. Try again")).toBeTruthy();
  });
});

describe('Ask bar: the microphone (F75 voice)', () => {
  it('shows the words in the box as they come, then asks the hub with them', async () => {
    const { asked } = fakeAsk(reply({ why: 'Playing Monkeys Spinning Monkeys.' }));
    await renderWithApp(<AskBar />);
    await fireEvent.press(screen.getByLabelText('Speak'));
    expect(await screen.findByText('Listening in English (US)…')).toBeTruthy();
    expect(speech.start).toHaveBeenCalledWith(expect.objectContaining({ lang: 'en-US' }));
    await act(async () => {
      speech.__emit('result', { isFinal: false, results: [{ transcript: 'play monk' }] });
    });
    expect(screen.getByTestId('ask-input').props.value).toBe('play monk');
    await act(async () => {
      speech.__emit('result', { isFinal: true, results: [{ transcript: 'play monkeys' }] });
      speech.__emit('end');
    });
    expect(screen.getByTestId('ask-input').props.value).toBe('play monkeys');
    expect(asked).toEqual(['play monkeys']);
    expect(await screen.findByText('Playing Monkeys Spinning Monkeys.')).toBeTruthy();
    expect(screen.queryByTestId('ask-voice-status')).toBeNull();
  });

  it('spoken words show their answer even when the box had the keyboard', async () => {
    const { asked } = fakeAsk(reply({ why: 'Queued.' }));
    await renderWithApp(<AskBar />);
    await fireEvent(screen.getByTestId('ask-input'), 'focus');
    await fireEvent.press(screen.getByLabelText('Speak'));
    await screen.findByText('Listening in English (US)…');
    await act(async () => {
      speech.__emit('result', { isFinal: true, results: [{ transcript: 'queue duck' }] });
      speech.__emit('end');
    });
    expect(asked).toEqual(['queue duck']);
    expect(await screen.findByText('Queued.')).toBeTruthy();
    expect(screen.queryByTestId('ask-hit-ask-queue duck')).toBeNull();
  });

  it('signing out while listening stops the microphone', async () => {
    await renderWithApp(<AskBar />);
    await fireEvent.press(screen.getByLabelText('Speak'));
    await screen.findByText('Listening in English (US)…');
    await act(async () => {
      signOutForTests();
    });
    expect(speech.abort).toHaveBeenCalled();
  });

  it('picks another language from the sheet and listens again in it', async () => {
    await renderWithApp(<AskBar />);
    await fireEvent.press(screen.getByLabelText('Speak'));
    await screen.findByText('Listening in English (US)…');
    await fireEvent.press(screen.getByTestId('ask-voice-language'));
    await fireEvent.press(screen.getByTestId('ask-voice-language-gu-IN'));
    expect(speech.abort).toHaveBeenCalled();
    // The aborted English session ends; then listening starts again in Gujarati.
    await act(async () => {
      speech.__emit('error', { error: 'aborted', message: '' });
      speech.__emit('end');
    });
    expect(await screen.findByText('Listening in ગુજરાતી (Gujarati)…')).toBeTruthy();
    expect(speech.start).toHaveBeenLastCalledWith(expect.objectContaining({ lang: 'gu-IN' }));
    await fireEvent.press(screen.getByText('Cancel'));
    expect(screen.queryByTestId('ask-voice-status')).toBeNull();
  });

  it('a refused permission says so plainly and offers Settings', async () => {
    jest.mocked(speech.requestPermissionsAsync).mockResolvedValueOnce({ granted: false } as never);
    const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
    await renderWithApp(<AskBar />);
    await fireEvent.press(screen.getByLabelText('Speak'));
    expect(
      await screen.findByText(
        'The microphone or speech recognition is off for Renaissance. Turn it on in Settings, or type instead',
      ),
    ).toBeTruthy();
    expect(speech.start).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('Settings'));
    expect(openSettings).toHaveBeenCalled();
    await fireEvent.press(screen.getByText('OK'));
    expect(screen.queryByTestId('ask-voice-status')).toBeNull();
  });

  it('a second tap stops listening and hands on what was heard', async () => {
    const { asked } = fakeAsk(reply({}));
    await renderWithApp(<AskBar />);
    await fireEvent.press(screen.getByLabelText('Speak'));
    await screen.findByText('Listening in English (US)…');
    await act(async () => {
      speech.__emit('result', { isFinal: false, results: [{ transcript: 'find monkeys' }] });
    });
    await fireEvent.press(screen.getByLabelText('Stop listening'));
    expect(speech.stop).toHaveBeenCalled();
    await act(async () => {
      speech.__emit('end');
    });
    expect(asked).toEqual(['find monkeys']);
  });

  it('nothing heard says so', async () => {
    await renderWithApp(<AskBar />);
    await fireEvent.press(screen.getByLabelText('Speak'));
    await screen.findByText('Listening in English (US)…');
    await act(async () => {
      speech.__emit('error', { error: 'no-speech', message: '' });
    });
    expect(screen.getByText("Didn't catch that. Tap the mic and speak again")).toBeTruthy();
  });

  it('signed out, there is no mic', async () => {
    signOutForTests();
    await renderWithApp(<AskBar />);
    expect(screen.queryByLabelText('Speak')).toBeNull();
  });
});
