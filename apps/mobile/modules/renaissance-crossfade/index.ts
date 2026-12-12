/**
 * The crossfade's second player (F32, ADR 0021): iOS only. Where it is missing (Android, web, Jest)
 * `RenaissanceCrossfade` is null and the app fades the song out and the next one in without overlap.
 */
import { requireOptionalNativeModule } from 'expo';

export interface TailState {
  prepared: boolean;
  playing: boolean;
  volume: number;
  position: number;
}

export interface RenaissanceCrossfadeModule {
  prepare(url: string, position: number): Promise<boolean>;
  start(position: number, volume: number, seconds: number): Promise<boolean>;
  stop(): Promise<void>;
  state(): Promise<TailState>;
}

export const RenaissanceCrossfade =
  requireOptionalNativeModule<RenaissanceCrossfadeModule>('RenaissanceCrossfade');
