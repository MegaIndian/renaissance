import { describe, expect, it } from 'vitest';

import {
  EQ_BAND_COUNT,
  EQ_FREQUENCIES,
  appliedCurve,
  builtInPresetIds,
  builtInPresets,
  choosePreset,
  defaultEqState,
  deleteCustomPreset,
  forgetRoute,
  outputRoute,
  parseEqState,
  peakBoostDb,
  presetCurve,
  responseDb,
  restoreRoute,
  routeSetting,
  saveCustomPreset,
  setBand,
  setEnabled,
  setGuard,
  setPreamp,
  undoDelete,
  undoSave,
} from '../src/equalizer';
import type { EqState, OutputRoute } from '../src/equalizer';

const speaker = outputRoute({ portType: 'Speaker', portName: 'Speaker', uid: 'Built-In Speaker' });
const airpods = outputRoute({
  portType: 'BluetoothA2DPOutput',
  portName: 'Asha’s AirPods',
  uid: '00:11:22:33:44:55-tacl',
});
const sony = outputRoute({
  portType: 'BluetoothA2DPOutput',
  portName: 'WH-1000XM6',
  uid: 'AA:BB:CC:DD:EE:FF-tacl',
});

describe('equalizer bands and presets', () => {
  it('has ten bands from 31 Hz to 16 kHz', () => {
    expect(EQ_BAND_COUNT).toBe(10);
    expect(EQ_FREQUENCIES[0]).toBe(31);
    expect(EQ_FREQUENCIES[9]).toBe(16000);
  });

  it('ships the named presets, each ten whole-dB gains within ±12 dB', () => {
    expect(builtInPresetIds).toEqual(
      expect.arrayContaining([
        'flat',
        'bassBoost',
        'trebleBoost',
        'vocal',
        'loudness',
        'classical',
        'bollywood',
      ]),
    );
    for (const id of builtInPresetIds) {
      const { gains, preamp } = builtInPresets[id];
      expect(gains).toHaveLength(10);
      for (const g of [...gains, preamp]) {
        expect(Number.isInteger(g)).toBe(true);
        expect(Math.abs(g)).toBeLessThanOrEqual(12);
      }
    }
    expect(builtInPresets.flat.gains.every((g) => g === 0)).toBe(true);
  });
});

describe('output routes', () => {
  it('gives the speaker, earpiece and wired headphones one memory each', () => {
    expect(speaker).toEqual({ key: 'speaker', kind: 'speaker', name: '' });
    expect(outputRoute(null).key).toBe('speaker');
    expect(outputRoute({ portType: 'Receiver', portName: 'Receiver', uid: 'x' }).key).toBe(
      'receiver',
    );
    expect(outputRoute({ portType: 'Headphones', portName: 'Headphones', uid: 'a' }).key).toBe(
      'wired',
    );
    expect(outputRoute({ portType: 'LineOut', portName: 'Line out', uid: 'b' }).key).toBe('wired');
  });

  it('remembers each Bluetooth device by its UID, the same for music and calls', () => {
    expect(airpods).toEqual({
      key: 'bluetooth:00:11:22:33:44:55',
      kind: 'bluetooth',
      name: 'Asha’s AirPods',
    });
    const call = outputRoute({
      portType: 'BluetoothHFP',
      portName: 'Asha’s AirPods',
      uid: '00:11:22:33:44:55-tsco',
    });
    expect(call.key).toBe(airpods.key);
    expect(sony.key).not.toBe(airpods.key);
  });

  it('falls back to the name when a device has no UID, and keeps unknown kinds apart', () => {
    expect(outputRoute({ portType: 'CarAudio', portName: 'My Car', uid: '' }).key).toBe(
      'car:My Car',
    );
    expect(outputRoute({ portType: 'AirPlay', portName: 'Kitchen', uid: 'ap-1' }).key).toBe(
      'airplay:ap-1',
    );
    expect(outputRoute({ portType: 'Thunderbolt', portName: 'Dock', uid: 't1' })).toEqual({
      key: 'other:Thunderbolt:t1',
      kind: 'other',
      name: 'Dock',
    });
  });
});

describe('per-output memory', () => {
  it('starts every new output off and flat', () => {
    const s = routeSetting(defaultEqState, airpods);
    expect(s.enabled).toBe(false);
    expect(s.preset).toBe('flat');
    expect(appliedCurve(defaultEqState, airpods)).toEqual({
      enabled: false,
      gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      preamp: 0,
      guardDb: 0,
    });
  });

  it('keeps a curve per output and switches with the route', () => {
    let state = choosePreset(defaultEqState, airpods, 'bassBoost');
    state = choosePreset(state, speaker, 'trebleBoost');
    state = setEnabled(state, sony, false);
    expect(routeSetting(state, airpods).preset).toBe('bassBoost');
    expect(routeSetting(state, airpods).enabled).toBe(true);
    expect(routeSetting(state, airpods).name).toBe('Asha’s AirPods');
    expect(routeSetting(state, speaker).gains).toEqual(builtInPresets.trebleBoost.gains);
    expect(appliedCurve(state, sony).enabled).toBe(false);
    expect(Object.keys(state.routes).sort()).toEqual([airpods.key, sony.key, speaker.key].sort());
  });

  it('moving a band clamps to ±12 dB, rounds to whole dB and clears the preset', () => {
    let state = choosePreset(defaultEqState, speaker, 'vocal');
    state = setBand(state, speaker, 0, 20);
    state = setBand(state, speaker, 9, -12.6);
    state = setBand(state, speaker, 3, 2.4);
    const s = routeSetting(state, speaker);
    expect(s.gains[0]).toBe(12);
    expect(s.gains[9]).toBe(-12);
    expect(s.gains[3]).toBe(2);
    expect(s.preset).toBeNull();
    expect(setBand(state, speaker, 10, 3)).toBe(state);
    expect(setBand(state, speaker, -1, 3)).toBe(state);
  });

  it('moving a band on an output that was off turns it on', () => {
    const state = setBand(defaultEqState, speaker, 2, 3);
    expect(routeSetting(state, speaker).enabled).toBe(true);
  });

  it('keeps the newest device name when a device is renamed', () => {
    let state = choosePreset(defaultEqState, airpods, 'rock');
    state = setPreamp(state, { ...airpods, name: 'Pods' }, -3);
    expect(routeSetting(state, airpods).name).toBe('Pods');
    expect(routeSetting(state, airpods).preamp).toBe(-3);
    expect(routeSetting(state, airpods).preset).toBeNull();
  });

  it('ignores an unknown preset id', () => {
    expect(choosePreset(defaultEqState, speaker, 'custom:99')).toBe(defaultEqState);
  });

  it('forgets one output', () => {
    const state = choosePreset(defaultEqState, airpods, 'rock');
    expect(forgetRoute(state, airpods.key).routes).toEqual({});
    expect(forgetRoute(state, 'speaker')).toBe(state);
  });
});

describe('custom presets', () => {
  const edited = (route: OutputRoute): EqState =>
    setBand(choosePreset(defaultEqState, route, 'bollywood'), route, 5, 6);

  it('saves this output’s curve under a name and selects it', () => {
    const { state, id } = saveCustomPreset(edited(speaker), speaker, '  Car mix ');
    expect(id).toBe('custom:1');
    expect(state.custom).toEqual([
      {
        id: 'custom:1',
        name: 'Car mix',
        gains: routeSetting(state, speaker).gains,
        preamp: 0,
      },
    ]);
    expect(routeSetting(state, speaker).preset).toBe('custom:1');
    expect(presetCurve(state, 'custom:1')?.gains[5]).toBe(6);
  });

  it('replaces a preset of the same name and refuses an empty one', () => {
    let { state } = saveCustomPreset(edited(speaker), speaker, 'Mine');
    state = setBand(state, speaker, 0, -4);
    const again = saveCustomPreset(state, speaker, 'MINE');
    expect(again.id).toBe('custom:1');
    expect(again.state.custom).toHaveLength(1);
    expect(again.state.custom[0]?.gains[0]).toBe(-4);
    expect(saveCustomPreset(state, speaker, '   ')).toEqual({ state, id: null });
  });

  it('gives a new preset an id no other preset has', () => {
    let { state } = saveCustomPreset(edited(speaker), speaker, 'A');
    state = saveCustomPreset(state, speaker, 'B').state;
    state = deleteCustomPreset(state, 'custom:1');
    const c = saveCustomPreset(state, speaker, 'C');
    expect(c.id).toBe('custom:3');
  });

  it('a custom preset can be chosen on another output', () => {
    const { state } = saveCustomPreset(edited(speaker), speaker, 'Mine');
    const next = choosePreset(state, airpods, 'custom:1');
    expect(routeSetting(next, airpods).gains).toEqual(routeSetting(state, speaker).gains);
  });

  it('deleting one keeps the curve on outputs that used it', () => {
    let { state } = saveCustomPreset(edited(speaker), speaker, 'Mine');
    state = choosePreset(state, airpods, 'custom:1');
    state = choosePreset(state, sony, 'flat');
    const after = deleteCustomPreset(state, 'custom:1');
    expect(after.custom).toEqual([]);
    expect(routeSetting(after, speaker).preset).toBeNull();
    expect(routeSetting(after, airpods).preset).toBeNull();
    expect(routeSetting(after, airpods).gains).toEqual(routeSetting(state, airpods).gains);
    expect(routeSetting(after, sony).preset).toBe('flat');
    expect(deleteCustomPreset(after, 'custom:1')).toBe(after);
  });
});

describe('clipping guard', () => {
  it('measures the curve as the filters shape it', () => {
    const one = [0, 0, 0, 0, 0, 6, 0, 0, 0, 0];
    expect(responseDb(one, 1000)).toBeCloseTo(6, 1);
    expect(responseDb(one, 20)).toBeCloseTo(0, 1);
    // Neighbouring bands add up: two +6 dB bands peak higher than 6 dB between them.
    expect(peakBoostDb([0, 0, 0, 0, 6, 6, 0, 0, 0, 0])).toBeGreaterThan(6);
    expect(peakBoostDb([0, 0, 0, 0, 0, 0, 0, 0, 0, 0])).toBe(0);
    expect(peakBoostDb([-6, -3, 0, 0, 0, 0, 0, 0, 0, -12])).toBe(0);
  });

  it('lowers the preamp so the loudest point stays at full scale', () => {
    const state = choosePreset(defaultEqState, speaker, 'bassBoost');
    const applied = appliedCurve(state, speaker);
    const peak = peakBoostDb(builtInPresets.bassBoost.gains);
    expect(applied.enabled).toBe(true);
    expect(applied.guardDb).toBeGreaterThanOrEqual(peak);
    expect(applied.guardDb).toBeLessThan(peak + 0.1);
    expect(applied.preamp + peak).toBeLessThanOrEqual(0);
  });

  it('leaves a preamp alone when it already keeps the curve under full scale', () => {
    let state = choosePreset(defaultEqState, speaker, 'bassBoost');
    state = setPreamp(state, speaker, -12);
    expect(appliedCurve(state, speaker)).toMatchObject({ preamp: -12, guardDb: 0 });
  });

  it('can be turned off, and then the preamp is used as set', () => {
    let state = choosePreset(defaultEqState, speaker, 'loudness');
    state = setPreamp(setGuard(state, false), speaker, 2);
    expect(appliedCurve(state, speaker)).toMatchObject({ preamp: 2, guardDb: 0 });
  });

  it('a curve that only cuts is never lowered', () => {
    const state = choosePreset(defaultEqState, speaker, 'classical');
    expect(appliedCurve(state, speaker)).toMatchObject({ preamp: 0, guardDb: 0 });
  });
});

describe('stored state', () => {
  it('reads back what was stored', () => {
    let state = choosePreset(defaultEqState, airpods, 'vocal');
    state = saveCustomPreset(state, airpods, 'Mine').state;
    state = setGuard(state, false);
    expect(parseEqState(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it('drops a damaged output or preset and keeps the rest', () => {
    const state = choosePreset(defaultEqState, airpods, 'vocal');
    const parsed = parseEqState({
      guard: 'yes',
      routes: { ...state.routes, broken: { gains: [99] } },
      custom: [{ id: 'nope', name: 'x', gains: [], preamp: 0 }],
    });
    expect(parsed).toEqual({ guard: true, routes: state.routes, custom: [] });
    expect(parseEqState(null)).toEqual(defaultEqState);
    expect(parseEqState('x')).toEqual(defaultEqState);
    expect(parseEqState({ routes: null, custom: 'x' })).toEqual(defaultEqState);
  });
});

describe('undo', () => {
  it('a preset choice undoes to the output’s own curve and leaves other outputs alone', () => {
    let before = setBand(choosePreset(defaultEqState, speaker, 'rock'), speaker, 0, -7);
    before = choosePreset(before, airpods, 'vocal');
    let state = choosePreset(before, speaker, 'flat');
    state = choosePreset(state, airpods, 'classical');
    const undone = restoreRoute(state, before, speaker.key);
    expect(routeSetting(undone, speaker)).toEqual(routeSetting(before, speaker));
    expect(routeSetting(undone, airpods).preset).toBe('classical');
    // An output that had no memory before loses it again.
    const fresh = choosePreset(defaultEqState, sony, 'rock');
    expect(restoreRoute(fresh, defaultEqState, sony.key).routes).toEqual({});
  });

  it('a save undoes only the save', () => {
    const before = setBand(choosePreset(defaultEqState, speaker, 'vocal'), speaker, 2, 4);
    let { state } = saveCustomPreset(before, speaker, 'Mine');
    state = setGuard(choosePreset(state, airpods, 'custom:1'), false);
    const undone = undoSave(state, before, 'custom:1', speaker.key);
    expect(undone.custom).toEqual([]);
    expect(routeSetting(undone, speaker).preset).toBeNull();
    expect(undone.guard).toBe(false);
    expect(routeSetting(undone, airpods).gains).toEqual(routeSetting(state, airpods).gains);
  });

  it('a save over an existing preset undoes to the old curve', () => {
    const first = saveCustomPreset(choosePreset(defaultEqState, speaker, 'rock'), speaker, 'Mine');
    const before = setBand(first.state, speaker, 0, -9);
    const { state } = saveCustomPreset(before, speaker, 'Mine');
    const undone = undoSave(state, before, 'custom:1', speaker.key);
    expect(undone.custom[0]?.gains[0]).toBe(builtInPresets.rock.gains[0]);
  });

  it('a delete undoes only the delete', () => {
    let before = saveCustomPreset(
      choosePreset(defaultEqState, speaker, 'rock'),
      speaker,
      'A',
    ).state;
    before = saveCustomPreset(setBand(before, speaker, 1, 1), speaker, 'B').state;
    before = choosePreset(before, airpods, 'custom:1');
    before = choosePreset(before, sony, 'custom:1');
    let state = deleteCustomPreset(before, 'custom:1');
    state = setBand(state, sony, 9, 3);
    const undone = undoDelete(state, before, 'custom:1');
    expect(undone.custom.map((p) => p.id)).toEqual(['custom:1', 'custom:2']);
    expect(routeSetting(undone, airpods).preset).toBe('custom:1');
    expect(routeSetting(undone, sony).preset).toBeNull();
    expect(routeSetting(undone, sony).gains[9]).toBe(3);
    expect(undoDelete(undone, before, 'custom:1')).toBe(undone);
    expect(undoDelete(state, before, 'custom:9')).toBe(state);
  });

  it('moving the preamp turns the equalizer on', () => {
    expect(routeSetting(setPreamp(defaultEqState, speaker, 2), speaker).enabled).toBe(true);
  });
});
