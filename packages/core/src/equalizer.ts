/**
 * The ten-band equalizer (F31): bands, built-in and custom presets, the clipping guard, and the
 * memory of one curve per output (the phone's speaker, wired headphones, each Bluetooth device).
 * Pure functions over a plain state object; the app keeps the state and hands the native player
 * `appliedCurve` for the output that is playing.
 *
 * Each band is an RBJ peaking filter, one octave wide, as in the native module, so `peakBoostDb`
 * predicts the curve the listener hears, including where neighbouring bands add up.
 */
import { z } from 'zod';

/** Centre frequencies in Hz, 31 Hz to 16 kHz, one octave apart. */
export const EQ_FREQUENCIES = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;
export const EQ_BAND_COUNT = EQ_FREQUENCIES.length;
/** Every band and the preamp move within ±12 dB, in whole dB. */
export const EQ_GAIN_LIMIT = 12;
/** One octave: the Q of each band's peaking filter (the native module uses the same). */
export const EQ_Q = Math.SQRT2;

const Gain = z.number().int().min(-EQ_GAIN_LIMIT).max(EQ_GAIN_LIMIT);
const Gains = z.array(Gain).length(EQ_BAND_COUNT);

export const EqCurve = z.object({ gains: Gains, preamp: Gain });
export type EqCurve = z.infer<typeof EqCurve>;

export const builtInPresetIds = [
  'flat',
  'bassBoost',
  'trebleBoost',
  'vocal',
  'loudness',
  'classical',
  'bollywood',
  'rock',
  'electronic',
  'acoustic',
] as const;
export type BuiltInPresetId = (typeof builtInPresetIds)[number];

/** Built-in curves, 31 Hz first. Names come from the `equalizer.preset.<id>` strings. */
export const builtInPresets: Record<BuiltInPresetId, EqCurve> = {
  flat: { gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], preamp: 0 },
  bassBoost: { gains: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0], preamp: 0 },
  trebleBoost: { gains: [0, 0, 0, 0, 0, 0, 2, 4, 5, 6], preamp: 0 },
  vocal: { gains: [-2, -2, -1, 1, 3, 4, 3, 1, 0, -1], preamp: 0 },
  loudness: { gains: [5, 4, 2, 0, -1, -1, 0, 2, 4, 5], preamp: 0 },
  classical: { gains: [0, 0, 0, 0, 0, 0, -3, -3, -3, -5], preamp: 0 },
  bollywood: { gains: [4, 3, 1, 0, 1, 2, 3, 2, 2, 1], preamp: 0 },
  rock: { gains: [4, 3, -1, -2, -1, 1, 3, 4, 4, 4], preamp: 0 },
  electronic: { gains: [5, 4, 1, 0, -2, 1, 0, 1, 4, 5], preamp: 0 },
  acoustic: { gains: [3, 3, 2, 1, 1, 1, 2, 2, 2, 1], preamp: 0 },
};

export function isBuiltInPreset(id: string): id is BuiltInPresetId {
  return (builtInPresetIds as readonly string[]).includes(id);
}

export const CustomPreset = EqCurve.extend({
  id: z.string().startsWith('custom:'),
  name: z.string().trim().min(1).max(40),
});
export type CustomPreset = z.infer<typeof CustomPreset>;

/** What kind of output a route is; speaker, receiver and wired each have one memory. */
export const OutputKind = z.enum([
  'speaker',
  'receiver',
  'wired',
  'bluetooth',
  'airplay',
  'car',
  'usb',
  'hdmi',
  'other',
]);
export type OutputKind = z.infer<typeof OutputKind>;

/** One output's remembered curve. `preset` is null once a band was moved by hand. */
export const RouteSetting = EqCurve.extend({
  enabled: z.boolean(),
  preset: z.string().nullable(),
  kind: OutputKind,
  name: z.string(),
});
export type RouteSetting = z.infer<typeof RouteSetting>;

export const EqState = z.object({
  /** Lower the preamp so the curve's loudest point stays at or under full scale. */
  guard: z.boolean().default(true),
  routes: z.record(z.string(), RouteSetting).default({}),
  custom: z.array(CustomPreset).default([]),
});
export type EqState = z.infer<typeof EqState>;

export const defaultEqState: EqState = { guard: true, routes: {}, custom: [] };

/** A stored state, part by part: a damaged output or preset is dropped, the rest is kept. */
export function parseEqState(raw: unknown): EqState {
  if (typeof raw !== 'object' || raw === null) return defaultEqState;
  const value = raw as Record<string, unknown>;
  const routes: Record<string, RouteSetting> = {};
  if (typeof value.routes === 'object' && value.routes !== null) {
    for (const [key, setting] of Object.entries(value.routes)) {
      const parsed = RouteSetting.safeParse(setting);
      if (parsed.success) routes[key] = parsed.data;
    }
  }
  const custom = Array.isArray(value.custom)
    ? value.custom.flatMap((p) => {
        const parsed = CustomPreset.safeParse(p);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  return { guard: typeof value.guard === 'boolean' ? value.guard : true, routes, custom };
}

/** The output the platform reports (iOS `AVAudioSessionPortDescription`). */
export interface OutputPort {
  portType: string;
  portName: string;
  uid: string;
}

export interface OutputRoute {
  /** The memory key: `speaker`, `wired`, `bluetooth:<device>`, … */
  key: string;
  kind: OutputKind;
  /** The device's own name for Bluetooth, AirPlay, car and USB; empty for built-in outputs. */
  name: string;
}

const portKinds: Record<string, OutputKind> = {
  Speaker: 'speaker',
  Receiver: 'receiver',
  Headphones: 'wired',
  LineOut: 'wired',
  BluetoothA2DPOutput: 'bluetooth',
  BluetoothHFP: 'bluetooth',
  BluetoothLE: 'bluetooth',
  AirPlay: 'airplay',
  CarAudio: 'car',
  USBAudio: 'usb',
  HDMI: 'hdmi',
};

/** Kinds that are one physical output, so every port of that kind shares one memory. */
const builtIn: ReadonlySet<OutputKind> = new Set(['speaker', 'receiver', 'wired', 'hdmi']);

/**
 * The route the equalizer remembers a port under. A Bluetooth headset reports a different UID for
 * music (`…-tacl`) and calls (`…-tsco`); both are the same device, so the suffix is dropped.
 */
export function outputRoute(port: OutputPort | null | undefined): OutputRoute {
  if (!port) return { key: 'speaker', kind: 'speaker', name: '' };
  const kind = portKinds[port.portType] ?? 'other';
  if (builtIn.has(kind)) return { key: kind, kind, name: '' };
  const device = port.uid.replace(/-(tacl|tsco)$/i, '') || port.portName;
  const prefix = kind === 'other' ? `other:${port.portType}` : kind;
  return { key: `${prefix}:${device}`, kind, name: port.portName };
}

function flat(route: OutputRoute): RouteSetting {
  return {
    ...builtInPresets.flat,
    gains: [...builtInPresets.flat.gains],
    enabled: false,
    preset: 'flat',
    kind: route.kind,
    name: route.name,
  };
}

/** The curve remembered for this output; a new output starts off and flat. */
export function routeSetting(state: EqState, route: OutputRoute): RouteSetting {
  return state.routes[route.key] ?? flat(route);
}

function withRoute(
  state: EqState,
  route: OutputRoute,
  change: (setting: RouteSetting) => RouteSetting,
): EqState {
  const current = routeSetting(state, route);
  // A device can be renamed; the newest name is the one shown.
  const next = { ...change(current), kind: route.kind, name: route.name || current.name };
  return { ...state, routes: { ...state.routes, [route.key]: next } };
}

/** A preset's curve, built-in or custom. */
export function presetCurve(state: EqState, id: string): EqCurve | undefined {
  if (isBuiltInPreset(id)) return builtInPresets[id];
  return state.custom.find((p) => p.id === id);
}

const clamp = (value: number) =>
  Math.max(-EQ_GAIN_LIMIT, Math.min(EQ_GAIN_LIMIT, Math.round(value)));

/** Switch to a preset; choosing one also turns the equalizer on for this output. */
export function choosePreset(state: EqState, route: OutputRoute, id: string): EqState {
  const curve = presetCurve(state, id);
  if (!curve) return state;
  return withRoute(state, route, (s) => ({
    ...s,
    gains: [...curve.gains],
    preamp: curve.preamp,
    preset: id,
    enabled: true,
  }));
}

/** Move one band; the curve is now the listener's own, so no preset is selected. */
export function setBand(state: EqState, route: OutputRoute, band: number, gain: number): EqState {
  if (band < 0 || band >= EQ_BAND_COUNT) return state;
  return withRoute(state, route, (s) => {
    const gains = [...s.gains];
    gains[band] = clamp(gain);
    return { ...s, gains, preset: null, enabled: true };
  });
}

export function setPreamp(state: EqState, route: OutputRoute, preamp: number): EqState {
  return withRoute(state, route, (s) => ({
    ...s,
    preamp: clamp(preamp),
    preset: null,
    enabled: true,
  }));
}

/** Put one output's remembered curve back as it was in `before` (the undo of a preset choice). */
export function restoreRoute(state: EqState, before: EqState, key: string): EqState {
  const routes = { ...state.routes };
  const previous = before.routes[key];
  if (previous) routes[key] = previous;
  else delete routes[key];
  return { ...state, routes };
}

/**
 * Undo one save: the preset goes back to what it was in `before` (gone, or its old curve), and the
 * output that saved it goes back to its old preset. Later changes stay.
 */
export function undoSave(state: EqState, before: EqState, id: string, key: string): EqState {
  const old = before.custom.find((p) => p.id === id);
  const custom = old
    ? state.custom.map((p) => (p.id === id ? old : p))
    : state.custom.filter((p) => p.id !== id);
  const routes = { ...state.routes };
  const route = routes[key];
  if (route && route.preset === id)
    routes[key] = { ...route, preset: before.routes[key]?.preset ?? null };
  return { ...state, custom, routes };
}

/**
 * Undo one delete: the preset comes back in its old place, and outputs that used it and have not
 * been changed since select it again. Later changes stay.
 */
export function undoDelete(state: EqState, before: EqState, id: string): EqState {
  const old = before.custom.find((p) => p.id === id);
  if (!old || state.custom.some((p) => p.id === id)) return state;
  const index = before.custom.indexOf(old);
  const custom = [...state.custom];
  custom.splice(Math.min(index, custom.length), 0, old);
  const routes: Record<string, RouteSetting> = {};
  for (const [key, setting] of Object.entries(state.routes)) {
    const was = before.routes[key];
    const untouched =
      was?.preset === id &&
      setting.preset === null &&
      setting.preamp === was.preamp &&
      setting.gains.every((g, i) => g === was.gains[i]);
    routes[key] = untouched ? { ...setting, preset: id } : setting;
  }
  return { ...state, custom, routes };
}

export function setEnabled(state: EqState, route: OutputRoute, enabled: boolean): EqState {
  return withRoute(state, route, (s) => ({ ...s, enabled }));
}

export function setGuard(state: EqState, guard: boolean): EqState {
  return { ...state, guard };
}

/**
 * Save this output's curve as a custom preset. A preset of the same name (any case) is replaced,
 * so "Save" on an edited custom preset updates it. Returns the new state and the preset's id.
 */
export function saveCustomPreset(
  state: EqState,
  route: OutputRoute,
  name: string,
): { state: EqState; id: string | null } {
  const trimmed = name.trim().slice(0, 40);
  if (!trimmed) return { state, id: null };
  const setting = routeSetting(state, route);
  const same = state.custom.find((p) => p.name.toLowerCase() === trimmed.toLowerCase());
  const id = same?.id ?? nextCustomId(state);
  const preset: CustomPreset = {
    id,
    name: trimmed,
    gains: [...setting.gains],
    preamp: setting.preamp,
  };
  const custom = same
    ? state.custom.map((p) => (p.id === id ? preset : p))
    : [...state.custom, preset];
  const next = withRoute({ ...state, custom }, route, (s) => ({ ...s, preset: id }));
  return { state: next, id };
}

function nextCustomId(state: EqState): string {
  let n = state.custom.length + 1;
  while (state.custom.some((p) => p.id === `custom:${n}`)) n++;
  return `custom:${n}`;
}

/** Delete a custom preset. Outputs using it keep their curve, now shown as their own. */
export function deleteCustomPreset(state: EqState, id: string): EqState {
  if (!state.custom.some((p) => p.id === id)) return state;
  const routes: Record<string, RouteSetting> = {};
  for (const [key, setting] of Object.entries(state.routes)) {
    routes[key] = setting.preset === id ? { ...setting, preset: null } : setting;
  }
  return { ...state, custom: state.custom.filter((p) => p.id !== id), routes };
}

/** Forget one output's curve; it starts flat and off the next time it plays. */
export function forgetRoute(state: EqState, key: string): EqState {
  if (!(key in state.routes)) return state;
  const routes = { ...state.routes };
  delete routes[key];
  return { ...state, routes };
}

/** The response of the whole curve at one frequency, in dB (without the preamp). */
export function responseDb(
  gains: readonly number[],
  frequency: number,
  sampleRate = 48_000,
): number {
  const w = (2 * Math.PI * frequency) / sampleRate;
  let total = 0;
  EQ_FREQUENCIES.forEach((centre, i) => {
    const gain = gains[i] ?? 0;
    if (gain === 0 || centre >= sampleRate / 2) return;
    const a = 10 ** (gain / 40);
    const w0 = (2 * Math.PI * centre) / sampleRate;
    const alpha = Math.sin(w0) / (2 * EQ_Q);
    const cos0 = Math.cos(w0);
    const b = [1 + alpha * a, -2 * cos0, 1 - alpha * a];
    const d = [1 + alpha / a, -2 * cos0, 1 - alpha / a];
    total += 20 * Math.log10(magnitude(b, w) / magnitude(d, w));
  });
  return total;
}

/** |c0 + c1 e^{-jw} + c2 e^{-2jw}| */
function magnitude(c: number[], w: number): number {
  const [c0 = 0, c1 = 0, c2 = 0] = c;
  const re = c0 + c1 * Math.cos(w) + c2 * Math.cos(2 * w);
  const im = -(c1 * Math.sin(w) + c2 * Math.sin(2 * w));
  return Math.hypot(re, im);
}

/** Sample points: every band centre and 24 points per octave from 20 Hz to 20 kHz. */
const probes: readonly number[] = [
  ...EQ_FREQUENCIES,
  ...Array.from({ length: 24 * 10 + 1 }, (_, i) => 20 * 2 ** (i / 24)).filter((f) => f <= 20_000),
];

/** The curve's highest point in dB, never below 0 (a cut-only curve cannot clip). */
export function peakBoostDb(gains: readonly number[]): number {
  if (gains.every((g) => g <= 0)) return 0;
  return Math.max(0, ...probes.map((f) => responseDb(gains, f)));
}

export interface AppliedCurve {
  enabled: boolean;
  gains: number[];
  /** The preamp the player uses, after the clipping guard, in dB rounded down to 0.1. */
  preamp: number;
  /** How far the guard lowered the preamp, in dB (0 when it did not). */
  guardDb: number;
}

/** What the player should do for this output now. */
export function appliedCurve(state: EqState, route: OutputRoute): AppliedCurve {
  const setting = routeSetting(state, route);
  if (!setting.enabled) {
    return { enabled: false, gains: [...builtInPresets.flat.gains], preamp: 0, guardDb: 0 };
  }
  const loudest = setting.preamp + peakBoostDb(setting.gains);
  const lowered = state.guard && loudest > 0 ? Math.ceil(loudest * 10) / 10 : 0;
  return {
    enabled: true,
    gains: [...setting.gains],
    preamp: Math.round((setting.preamp - lowered) * 10) / 10,
    guardDb: lowered,
  };
}
