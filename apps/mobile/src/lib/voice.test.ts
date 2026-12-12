import type { SpeechListener } from '@renaissance/core/voice';
import { ExpoSpeechRecognitionModule } from 'expo-speech-recognition';

import { askClientSource, hubUrlFor } from '@/lib/hub';
import { getItem } from '@/lib/kv';
import { getPlayer, resetPlayerForTests } from '@/lib/player';
import { createVoice, expoSpeechEngine, resetSpeechEngineForTests } from '@/lib/voice';
import { session, signIn, signOutForTests, track } from '@/test/fixtures';

type Mocked = typeof ExpoSpeechRecognitionModule & {
  __emit: (event: string, payload?: unknown) => void;
  __reset: () => void;
};
const speech = ExpoSpeechRecognitionModule as Mocked;

function listener(): jest.Mocked<SpeechListener> {
  return { partial: jest.fn(), final: jest.fn(), error: jest.fn(), end: jest.fn() };
}

beforeEach(() => {
  jest.clearAllMocks();
  speech.__reset();
  resetSpeechEngineForTests();
  resetPlayerForTests();
});

describe('expoSpeechEngine (iOS SFSpeechRecognizer through expo-speech-recognition)', () => {
  it('asks for both permissions, and says when there is no recognizer', async () => {
    const engine = expoSpeechEngine();
    await expect(engine.requestPermission()).resolves.toBe('granted');
    jest.mocked(speech.requestPermissionsAsync).mockResolvedValueOnce({ granted: false } as never);
    await expect(engine.requestPermission()).resolves.toBe('denied');
    jest.mocked(speech.isRecognitionAvailable).mockReturnValueOnce(false);
    await expect(engine.requestPermission()).resolves.toBe('unavailable');
  });

  it('listens on the device first, in the chosen language, with words as they come', () => {
    const engine = expoSpeechEngine();
    const l = listener();
    engine.start({ language: 'en-IN' }, l);
    expect(speech.start).toHaveBeenCalledWith(
      expect.objectContaining({
        lang: 'en-IN',
        interimResults: true,
        continuous: false,
        requiresOnDeviceRecognition: true,
      }),
    );
    speech.__emit('result', { isFinal: false, results: [{ transcript: 'play ' }] });
    speech.__emit('result', { isFinal: true, results: [{ transcript: 'play monkeys' }] });
    speech.__emit('end');
    expect(l.partial).toHaveBeenCalledWith('play');
    expect(l.final).toHaveBeenCalledWith('play monkeys');
    expect(l.end).toHaveBeenCalledTimes(1);
    // Listeners are gone after the end.
    speech.__emit('result', { isFinal: true, results: [{ transcript: 'late' }] });
    expect(l.final).toHaveBeenCalledTimes(1);
  });

  it("asks Apple's recognizer once when the language has no on-device model", () => {
    const engine = expoSpeechEngine();
    const l = listener();
    engine.start({ language: 'gu-IN' }, l);
    speech.__emit('error', { error: 'not-allowed', message: 'on-device unavailable' });
    speech.__emit('end');
    expect(l.error).not.toHaveBeenCalled();
    expect(l.end).not.toHaveBeenCalled();
    expect(speech.start).toHaveBeenLastCalledWith(
      expect.objectContaining({ lang: 'gu-IN', requiresOnDeviceRecognition: false }),
    );
    // A second refusal is a real one.
    speech.__emit('error', { error: 'not-allowed', message: 'denied' });
    speech.__emit('end');
    expect(l.error).toHaveBeenCalledWith('denied');
    expect(l.end).toHaveBeenCalledTimes(1);
  });

  it('a start while an aborted session is still ending waits for its end', () => {
    const engine = expoSpeechEngine();
    const first = listener();
    const second = listener();
    engine.start({ language: 'en-US' }, first);
    engine.abort();
    engine.start({ language: 'gu-IN' }, second);
    expect(speech.start).toHaveBeenCalledTimes(1);
    // The old session's last events reach no one.
    speech.__emit('error', { error: 'aborted', message: '' });
    speech.__emit('end');
    expect(first.end).not.toHaveBeenCalled();
    expect(second.error).not.toHaveBeenCalled();
    expect(second.end).not.toHaveBeenCalled();
    expect(speech.start).toHaveBeenLastCalledWith(expect.objectContaining({ lang: 'gu-IN' }));
    speech.__emit('result', { isFinal: true, results: [{ transcript: 'કેમ છો' }] });
    expect(second.final).toHaveBeenCalledWith('કેમ છો');
  });

  it('starts anyway when an aborted session never reports its end', () => {
    jest.useFakeTimers();
    try {
      const engine = expoSpeechEngine();
      engine.start({ language: 'en-US' }, listener());
      engine.abort();
      engine.start({ language: 'hi-IN' }, listener());
      expect(speech.start).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1000);
      expect(speech.start).toHaveBeenLastCalledWith(expect.objectContaining({ lang: 'hi-IN' }));
    } finally {
      jest.useRealTimers();
    }
  });

  it('a cancel during the on-device retry does not start the microphone again', () => {
    const engine = expoSpeechEngine();
    const l = listener();
    engine.start({ language: 'gu-IN' }, l);
    speech.__emit('error', { error: 'not-allowed', message: 'on-device unavailable' });
    engine.abort();
    speech.__emit('end');
    expect(speech.start).toHaveBeenCalledTimes(1);
    expect(l.end).not.toHaveBeenCalled();
  });

  it('puts the audio session back to playback after listening', () => {
    const engine = expoSpeechEngine();
    engine.start({ language: 'en-US' }, listener());
    speech.__emit('end');
    expect(speech.setCategoryIOS).toHaveBeenCalledWith(
      expect.objectContaining({ category: 'playback' }),
    );
  });

  it('maps errors and passes stop and abort through', () => {
    const engine = expoSpeechEngine();
    const l = listener();
    engine.start({ language: 'en-US' }, l);
    speech.__emit('error', { error: 'no-speech', message: '' });
    expect(l.error).toHaveBeenCalledWith('nothingHeard');
    engine.stop();
    engine.abort();
    expect(speech.stop).toHaveBeenCalled();
    expect(speech.abort).toHaveBeenCalled();
  });
});

describe('createVoice', () => {
  it('pauses the music while listening and remembers the language', async () => {
    signIn();
    const player = getPlayer();
    player.playTracks([track('1')]);
    const real = player.snapshot;
    let status: typeof real.status = 'playing';
    jest.spyOn(player, 'snapshot', 'get').mockImplementation(() => ({ ...real, status }));
    const pause = jest.spyOn(player, 'pause').mockImplementation(() => {
      status = 'paused';
    });
    const play = jest.spyOn(player, 'play').mockResolvedValue(undefined);
    const onText = jest.fn();
    const voice = createVoice(onText);
    voice.choose('hi-IN');
    expect(getItem('renaissance.voiceLanguage')).toBe('hi-IN');
    await voice.start();
    expect(pause).toHaveBeenCalled();
    expect(speech.start).toHaveBeenCalledWith(expect.objectContaining({ lang: 'hi-IN' }));
    speech.__emit('result', { isFinal: true, results: [{ transcript: 'गाना चलाओ' }] });
    speech.__emit('end');
    expect(onText).toHaveBeenCalledWith('गाना चलाओ');
    // The music that was paused for listening comes back.
    expect(play).toHaveBeenCalled();
    expect(createVoice(onText).language.get()).toBe('hi-IN');
  });
});

describe('the hub address', () => {
  it('is the build’s address, else the server’s host on port 8787', () => {
    expect(hubUrlFor(session, 'http://localhost:8787')).toBe('http://localhost:8787');
    expect(hubUrlFor(session, undefined)).toBe('https://demo.test:8787');
    expect(hubUrlFor({ server: { ...session.server, url: 'not a url' } }, undefined)).toBeNull();
  });

  it('makes a client only while signed in', () => {
    signOutForTests();
    expect(askClientSource.make()).toBeNull();
    signIn();
    expect(askClientSource.make()).not.toBeNull();
  });
});
