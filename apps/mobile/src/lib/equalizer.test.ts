import { choosePreset, setBand } from '@renaissance/core/equalizer';

import type { NativePort, RenaissanceEqModule } from '../../modules/renaissance-eq';
import {
  bandName,
  equalizerAvailable,
  equalizerStore,
  outputStore,
  resetEqualizerForTests,
  startEqualizer,
  updateEqualizer,
} from './equalizer';
import { getItem, resetKvForTests, setItem } from './kv';

const speaker: NativePort = { portType: 'Speaker', portName: 'Speaker', uid: 'Built-In Speaker' };
const buds: NativePort = {
  portType: 'BluetoothA2DPOutput',
  portName: 'Buds',
  uid: '00:11:22:33:44:55-tacl',
};

function fakeNative(port: NativePort = speaker) {
  let listener: ((port: NativePort) => void) | null = null;
  const remove = jest.fn();
  const module = {
    setCurve: jest.fn(),
    currentRoute: jest.fn(() => port),
    stats: jest.fn(),
    addListener: jest.fn((_event: string, fn: (port: NativePort) => void) => {
      listener = fn;
      return { remove };
    }),
  };
  return {
    module: module as unknown as RenaissanceEqModule & typeof module,
    remove,
    connect: (next: NativePort) => listener?.(next),
  };
}

beforeEach(() => {
  resetKvForTests();
  resetEqualizerForTests(null);
});

describe('equalizer on the phone', () => {
  it('is unavailable without the native module and still keeps its state', () => {
    startEqualizer();
    expect(equalizerAvailable()).toBe(false);
    updateEqualizer((s, r) => choosePreset(s, r, 'vocal'));
    expect(JSON.parse(getItem('renaissance.equalizer') ?? '{}').routes.speaker.preset).toBe(
      'vocal',
    );
  });

  it('sends the curve for the output playing now, and switches when the route changes', () => {
    const native = fakeNative();
    resetEqualizerForTests(native.module);
    startEqualizer();
    expect(equalizerAvailable()).toBe(true);
    expect(native.module.setCurve).toHaveBeenLastCalledWith(false, Array(10).fill(0), 0);

    updateEqualizer((s, r) => choosePreset(s, r, 'trebleBoost'));
    const [on, gains, preamp] = native.module.setCurve.mock.calls.at(-1) as [
      boolean,
      number[],
      number,
    ];
    expect(on).toBe(true);
    expect(gains).toEqual([0, 0, 0, 0, 0, 0, 2, 4, 5, 6]);
    expect(preamp).toBeLessThan(-6);

    // Headphones connect: their own (new, flat and off) curve takes over.
    native.connect(buds);
    expect(outputStore.get()).toEqual({
      key: 'bluetooth:00:11:22:33:44:55',
      kind: 'bluetooth',
      name: 'Buds',
    });
    expect(native.module.setCurve).toHaveBeenLastCalledWith(false, Array(10).fill(0), 0);
    updateEqualizer((s, r) => setBand(s, r, 0, -3));
    expect(native.module.setCurve).toHaveBeenLastCalledWith(
      true,
      [-3, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      0,
    );

    // Back on the speaker, its treble boost returns.
    native.connect(speaker);
    expect(native.module.setCurve.mock.calls.at(-1)?.[1]).toEqual([0, 0, 0, 0, 0, 0, 2, 4, 5, 6]);
  });

  it('does not resend a curve that did not change', () => {
    const native = fakeNative();
    resetEqualizerForTests(native.module);
    startEqualizer();
    const calls = native.module.setCurve.mock.calls.length;
    native.connect({ ...speaker, uid: 'another speaker uid' });
    equalizerStore.set((s) => ({ ...s }));
    expect(native.module.setCurve.mock.calls.length).toBe(calls);
  });

  it('starts on the stored curves and the route the phone reports', () => {
    setItem(
      'renaissance.equalizer',
      JSON.stringify(choosePreset(equalizerStore.get(), outputStoreFor(buds), 'bassBoost')),
    );
    const native = fakeNative(buds);
    resetEqualizerForTests(native.module);
    startEqualizer();
    expect(native.module.setCurve.mock.calls.at(-1)?.[1]).toEqual([6, 5, 4, 2, 0, 0, 0, 0, 0, 0]);
    startEqualizer();
    expect(native.module.addListener).toHaveBeenCalledTimes(1);
    resetEqualizerForTests(null);
    expect(native.remove).toHaveBeenCalled();
  });

  it('carries on when the native module throws', () => {
    const native = fakeNative();
    native.module.currentRoute.mockImplementation(() => {
      throw new Error('no session');
    });
    native.module.setCurve.mockImplementation(() => {
      throw new Error('busy');
    });
    resetEqualizerForTests(native.module);
    expect(() => startEqualizer()).not.toThrow();
    expect(() => updateEqualizer((s, r) => choosePreset(s, r, 'rock'))).not.toThrow();
    expect(outputStore.get().key).toBe('speaker');
  });

  it('reads back a damaged store as the defaults', () => {
    setItem('renaissance.equalizer', '{not json');
    startEqualizer();
    expect(equalizerStore.get().routes).toEqual({});
  });

  it('names bands in Hz and kHz', () => {
    expect(bandName(31)).toBe('31 Hz');
    expect(bandName(1000)).toBe('1 kHz');
    expect(bandName(16000)).toBe('16 kHz');
  });
});

function outputStoreFor(port: NativePort) {
  return {
    key: `bluetooth:${port.uid.replace(/-tacl$/, '')}`,
    kind: 'bluetooth' as const,
    name: port.portName,
  };
}
