/**
 * The equalizer's native module (F31): iOS only for now. On a platform without it (Android, web,
 * Jest) `RenaissanceEq` is null and the app shows the equalizer as unavailable.
 */
import { requireOptionalNativeModule } from 'expo';

export interface NativePort {
  portType: string;
  portName: string;
  uid: string;
}

export interface EqStats {
  attached: number;
  frames: number;
  sampleRate: number;
  enabled: boolean;
  inRmsDb: number;
  outRmsDb: number;
}

export interface RenaissanceEqModule {
  setCurve(enabled: boolean, gains: number[], preamp: number): void;
  currentRoute(): NativePort;
  stats(): EqStats;
  addListener(event: 'onRouteChange', listener: (port: NativePort) => void): { remove(): void };
}

export const RenaissanceEq = requireOptionalNativeModule<RenaissanceEqModule>('RenaissanceEq');
