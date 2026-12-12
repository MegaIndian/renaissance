/**
 * The equalizer on the phone (F31): core's state kept in the key-value store, the output that is
 * playing now, and the native module told the curve for that output whenever either changes. When
 * headphones are plugged in or a Bluetooth device connects, its own curve takes over.
 */
import { createStore } from '@renaissance/core';
import {
  appliedCurve,
  defaultEqState,
  isBuiltInPreset,
  outputRoute,
  parseEqState,
} from '@renaissance/core/equalizer';
import type { EqState, OutputRoute } from '@renaissance/core/equalizer';
import type { TFunction } from 'i18next';

import { RenaissanceEq } from '../../modules/renaissance-eq';
import type { RenaissanceEqModule } from '../../modules/renaissance-eq';
import { getItem, setItem } from './kv';
import { debug } from './log';

const STORAGE_KEY = 'renaissance.equalizer';

export const equalizerStore = createStore<EqState>(defaultEqState);
export const outputStore = createStore<OutputRoute>(outputRoute(null));

let native: RenaissanceEqModule | null = RenaissanceEq;
let stop: (() => void) | null = null;

/** Whether this phone can run the equalizer (the native module is iOS only for now). */
export function equalizerAvailable(): boolean {
  return native !== null;
}

/**
 * Read the stored curves, follow the output, and keep the native curve in step. Called once
 * the key-value store is hydrated; a second call is ignored.
 */
export function startEqualizer(): void {
  if (stop) return;
  equalizerStore.set(read());
  const unsubscribers = [
    equalizerStore.subscribe((state) => setItem(STORAGE_KEY, JSON.stringify(state))),
    equalizerStore.subscribe(push),
    outputStore.subscribe(push),
  ];
  let routeSub: { remove(): void } | null = null;
  if (native) {
    try {
      outputStore.set(outputRoute(native.currentRoute()));
      routeSub = native.addListener('onRouteChange', (port) => {
        const route = outputRoute(port);
        if (route.key !== outputStore.get().key || route.name !== outputStore.get().name) {
          outputStore.set(route);
        }
      });
    } catch (error) {
      debug('equalizer route unavailable', error);
    }
  }
  push();
  stop = () => {
    for (const unsubscribe of unsubscribers) unsubscribe();
    routeSub?.remove();
  };
}

function read(): EqState {
  try {
    const raw = getItem(STORAGE_KEY);
    return raw ? parseEqState(JSON.parse(raw)) : defaultEqState;
  } catch {
    return defaultEqState;
  }
}

let lastSent = '';

/** Tell the native player the curve for the output playing now, when it differs from the last. */
function push(): void {
  if (!native) return;
  const curve = appliedCurve(equalizerStore.get(), outputStore.get());
  const key = JSON.stringify(curve);
  if (key === lastSent) return;
  lastSent = key;
  try {
    native.setCurve(curve.enabled, curve.gains, curve.preamp);
  } catch (error) {
    debug('equalizer curve not applied', error);
  }
}

/** Change the state for the output playing now. */
export function updateEqualizer(change: (state: EqState, route: OutputRoute) => EqState): void {
  equalizerStore.set((state) => change(state, outputStore.get()));
}

/** For tests: a stand-in native module, and a clean start. */
export function resetEqualizerForTests(module: RenaissanceEqModule | null = null): void {
  stop?.();
  stop = null;
  native = module;
  lastSent = '';
  equalizerStore.set(defaultEqState);
  outputStore.set(outputRoute(null));
}

type Translate = TFunction;

/** A preset's name as shown: built-in from the strings, custom as saved, null as "Your own". */
export function presetLabel(t: Translate, state: EqState, id: string | null): string {
  if (id === null) return t('equalizer.custom');
  if (isBuiltInPreset(id)) return t(`equalizer.preset.${id}`);
  return state.custom.find((p) => p.id === id)?.name ?? t('equalizer.custom');
}

/** An output as shown: the device's own name, or what kind of output it is. */
export function outputLabel(t: Translate, route: OutputRoute): string {
  return route.name || t(`equalizer.output.${route.kind}`);
}

/** "31 Hz", "1 kHz", "16 kHz": figures stay in Latin letters in both languages. */
export function bandName(frequency: number): string {
  return frequency >= 1000 ? `${frequency / 1000} kHz` : `${frequency} Hz`;
}
