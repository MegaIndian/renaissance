import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  VoiceController,
  defaultVoiceLanguage,
  isVoiceLanguage,
  voiceLanguages,
  voiceProblemOf,
} from '../src/voice';
import type { PermissionAnswer, SpeechEngine, SpeechListener, SpeechStart } from '../src/voice';

/** A recognizer the test drives by hand: it records what was asked and exposes the listener. */
function fakeEngine(permission: PermissionAnswer | Promise<PermissionAnswer> = 'granted') {
  const engine = {
    starts: [] as SpeechStart[],
    listener: null as SpeechListener | null,
    stopped: 0,
    aborted: 0,
    requestPermission: vi.fn(() => Promise.resolve(permission)),
    start(options: SpeechStart, listener: SpeechListener) {
      engine.starts.push(options);
      engine.listener = listener;
    },
    stop() {
      engine.stopped++;
    },
    abort() {
      engine.aborted++;
    },
  };
  return engine satisfies SpeechEngine;
}

function setup(permission?: PermissionAnswer | Promise<PermissionAnswer>) {
  const engine = fakeEngine(permission);
  const onText = vi.fn();
  const voice = new VoiceController({
    engine,
    onText,
    silenceMs: 1000,
    firstWordMs: 5000,
    maxMs: 20_000,
    settleMs: 800,
  });
  return { engine, onText, voice };
}

describe('VoiceController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks for permission, listens in the chosen language and shows the words as they come', async () => {
    const { engine, voice } = setup();
    const started = voice.start('gu-IN');
    expect(voice.state.get()).toEqual({ kind: 'asking' });
    await started;
    expect(engine.requestPermission).toHaveBeenCalledOnce();
    expect(engine.starts).toEqual([{ language: 'gu-IN' }]);
    expect(voice.state.get()).toEqual({ kind: 'listening', text: '' });
    engine.listener?.partial('play');
    engine.listener?.partial('play monkeys');
    expect(voice.state.get()).toEqual({ kind: 'listening', text: 'play monkeys' });
  });

  it('hands the final words to the Ask bar once, then goes idle', async () => {
    const { engine, onText, voice } = setup();
    await voice.start('en-US');
    engine.listener?.partial('play monk');
    engine.listener?.final('play monkeys');
    engine.listener?.end();
    expect(onText).toHaveBeenCalledExactlyOnceWith('play monkeys');
    expect(voice.state.get()).toEqual({ kind: 'idle' });
    // A late event from the finished session changes nothing.
    engine.listener?.end();
    engine.listener?.partial('again');
    expect(onText).toHaveBeenCalledOnce();
    expect(voice.state.get()).toEqual({ kind: 'idle' });
  });

  it('stops by itself after a pause in speech', async () => {
    const { engine, onText, voice } = setup();
    await voice.start('en-IN');
    engine.listener?.partial('queue');
    vi.advanceTimersByTime(900);
    engine.listener?.partial('queue duck');
    vi.advanceTimersByTime(900);
    expect(engine.stopped).toBe(0);
    vi.advanceTimersByTime(100);
    expect(engine.stopped).toBe(1);
    engine.listener?.final('queue duck');
    engine.listener?.end();
    expect(onText).toHaveBeenCalledWith('queue duck');
  });

  it('uses what it heard when the engine never ends after a stop', async () => {
    const { engine, onText, voice } = setup();
    await voice.start('en-US');
    engine.listener?.partial('find monkeys');
    voice.stop();
    expect(engine.stopped).toBe(1);
    vi.advanceTimersByTime(800);
    expect(onText).toHaveBeenCalledExactlyOnceWith('find monkeys');
    expect(engine.aborted).toBe(1);
    expect(voice.state.get()).toEqual({ kind: 'idle' });
  });

  it('says nothing was heard when no words came before the first-word wait', async () => {
    const { engine, onText, voice } = setup();
    await voice.start('en-US');
    vi.advanceTimersByTime(5000);
    expect(engine.stopped).toBe(1);
    engine.listener?.end();
    expect(onText).not.toHaveBeenCalled();
    expect(voice.state.get()).toEqual({ kind: 'failed', problem: 'nothingHeard' });
    voice.dismiss();
    expect(voice.state.get()).toEqual({ kind: 'idle' });
  });

  it('never listens past the limit', async () => {
    const { engine, voice } = setup();
    await voice.start('en-US');
    for (let i = 0; i < 25; i++) {
      engine.listener?.partial(`word ${i}`);
      vi.advanceTimersByTime(900);
    }
    expect(engine.stopped).toBe(1);
  });

  it('fails with denied when permission is refused, and never starts the engine', async () => {
    const { engine, voice } = setup('denied');
    await voice.start('en-US');
    expect(engine.starts).toEqual([]);
    expect(voice.state.get()).toEqual({ kind: 'failed', problem: 'denied' });
  });

  it('fails with unavailable when there is no recognizer or the permission check throws', async () => {
    const { voice } = setup('unavailable');
    await voice.start('en-US');
    expect(voice.state.get()).toEqual({ kind: 'failed', problem: 'unavailable' });

    const broken = setup();
    broken.engine.requestPermission.mockRejectedValueOnce(new Error('no module'));
    await broken.voice.start('en-US');
    expect(broken.voice.state.get()).toEqual({ kind: 'failed', problem: 'unavailable' });
  });

  it('cancelling during the prompt leaves it idle and does not start once permission arrives', async () => {
    let grant: (answer: PermissionAnswer) => void = () => undefined;
    const { engine, voice } = setup(new Promise<PermissionAnswer>((r) => (grant = r)));
    const started = voice.start('en-US');
    voice.stop();
    expect(voice.state.get()).toEqual({ kind: 'idle' });
    grant('granted');
    await started;
    expect(engine.starts).toEqual([]);
    expect(voice.state.get()).toEqual({ kind: 'idle' });
  });

  it('cancel throws the words away', async () => {
    const { engine, onText, voice } = setup();
    await voice.start('en-US');
    engine.listener?.partial('delete my library');
    voice.cancel();
    expect(engine.aborted).toBe(1);
    engine.listener?.error('aborted');
    engine.listener?.end();
    expect(onText).not.toHaveBeenCalled();
    expect(voice.state.get()).toEqual({ kind: 'idle' });
  });

  it('keeps words heard before a no-speech error or an interruption', async () => {
    const { engine, onText, voice } = setup();
    await voice.start('hi-IN');
    engine.listener?.partial('गाना चलाओ');
    engine.listener?.error('nothingHeard');
    expect(onText).toHaveBeenCalledWith('गाना चलाओ');

    const second = setup();
    await second.voice.start('en-US');
    second.engine.listener?.partial('play');
    second.engine.listener?.error('aborted');
    expect(second.onText).toHaveBeenCalledWith('play');
  });

  it('reports a language the recognizer does not do', async () => {
    const { engine, voice } = setup();
    await voice.start('gu-IN');
    engine.listener?.error('language');
    expect(voice.state.get()).toEqual({ kind: 'failed', problem: 'language' });
  });

  it('a second start while listening is ignored; a new one after a failure starts fresh', async () => {
    const { engine, onText, voice } = setup();
    await voice.start('en-US');
    await voice.start('gu-IN');
    expect(engine.starts).toHaveLength(1);
    engine.listener?.error('network');
    expect(voice.state.get()).toEqual({ kind: 'failed', problem: 'network' });
    await voice.start('gu-IN');
    expect(engine.starts.at(-1)).toEqual({ language: 'gu-IN' });
    engine.listener?.final('કેમ છો');
    engine.listener?.end();
    expect(onText).toHaveBeenCalledWith('કેમ છો');
  });

  it('a throwing engine start reads as unavailable', async () => {
    const { engine, voice } = setup();
    engine.start = () => {
      throw new Error('no recognizer');
    };
    await voice.start('en-US');
    expect(voice.state.get()).toEqual({ kind: 'failed', problem: 'unavailable' });
  });

  it('starts in the given language and restarts in a newly chosen one', async () => {
    const engine = fakeEngine();
    const voice = new VoiceController({ engine, onText: vi.fn(), language: 'hi-IN' });
    expect(voice.language.get()).toBe('hi-IN');
    voice.choose('en-IN');
    expect(engine.starts).toEqual([]);
    await voice.start();
    expect(engine.starts).toEqual([{ language: 'en-IN' }]);
    engine.listener?.partial('play');
    voice.choose('gu-IN');
    expect(engine.aborted).toBe(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(engine.starts.at(-1)).toEqual({ language: 'gu-IN' });
    expect(voice.language.get()).toBe('gu-IN');
    expect(voice.state.get()).toEqual({ kind: 'listening', text: '' });
  });

  it('stop and cancel with nothing running do nothing', () => {
    const { engine, voice } = setup();
    voice.stop();
    voice.cancel();
    voice.dismiss();
    expect(engine.stopped + engine.aborted).toBe(0);
    expect(voice.busy).toBe(false);
  });

  it('runs on real timers when none are given', async () => {
    vi.useRealTimers();
    const engine = fakeEngine();
    const onText = vi.fn();
    const voice = new VoiceController({ engine, onText, settleMs: 1 });
    await voice.start('en-US');
    engine.listener?.partial('duck');
    voice.stop();
    await new Promise((r) => setTimeout(r, 5));
    expect(onText).toHaveBeenCalledWith('duck');
  });
});

describe('voice languages', () => {
  it('offers English (US, India), Gujarati and Hindi', () => {
    expect(voiceLanguages).toEqual(['en-US', 'en-IN', 'gu-IN', 'hi-IN']);
    expect(isVoiceLanguage('gu-IN')).toBe(true);
    expect(isVoiceLanguage('fr-FR')).toBe(false);
    expect(isVoiceLanguage(3)).toBe(false);
  });

  it('picks the stored choice, then Gujarati for the Gujarati app, then the device region', () => {
    expect(defaultVoiceLanguage('hi-IN', 'gu', ['en-US'])).toBe('hi-IN');
    expect(defaultVoiceLanguage('xx', 'gu', ['en-US'])).toBe('gu-IN');
    expect(defaultVoiceLanguage(null, 'en', ['en_IN'])).toBe('en-IN');
    expect(defaultVoiceLanguage(null, 'en', ['gu'])).toBe('gu-IN');
    expect(defaultVoiceLanguage(null, 'en', ['hi-IN'])).toBe('hi-IN');
    expect(defaultVoiceLanguage(null, 'en', ['hi'])).toBe('hi-IN');
    expect(defaultVoiceLanguage(null, 'en', ['ta-IN'])).toBe('en-IN');
    expect(defaultVoiceLanguage(undefined, 'en', ['fr-FR'])).toBe('en-US');
    expect(defaultVoiceLanguage(undefined, 'en')).toBe('en-US');
  });
});

describe('voiceProblemOf', () => {
  it('maps the recognizers’ error codes', () => {
    expect(voiceProblemOf('aborted')).toBe('aborted');
    expect(voiceProblemOf('not-allowed')).toBe('denied');
    expect(voiceProblemOf('service-not-allowed')).toBe('unavailable');
    expect(voiceProblemOf('audio-capture')).toBe('unavailable');
    expect(voiceProblemOf('no-speech')).toBe('nothingHeard');
    expect(voiceProblemOf('speech-timeout')).toBe('nothingHeard');
    expect(voiceProblemOf('language-not-supported')).toBe('language');
    expect(voiceProblemOf('network')).toBe('network');
    expect(voiceProblemOf('busy')).toBe('failed');
  });
});
