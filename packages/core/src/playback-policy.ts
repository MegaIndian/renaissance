/**
 * PlaybackPolicy: decides direct play or transcode and the bitrate cap for the network class.
 * Pure; the audio engines only call this.
 */
import type { Track } from './models';
import type { StreamQuality } from './server-adapter';

/**
 * `unknown` (the platform could not say) is treated as cellular, the cautious choice. `offline`
 * means the caller plays from the cache only; the policy then decides for a file on disk, so no
 * network cap applies and a supported codec direct-plays.
 */
export type NetworkClass = 'wifi' | 'cellular' | 'offline' | 'unknown';

export interface PlaybackSettings {
  /** Codecs the current device can play directly, lower case, for example ["flac", "mp3", "aac"]. */
  directPlayCodecs: string[];
  /** Bitrate cap in bits per second on cellular; 0 means no cap. */
  cellularMaxBitrate: number;
  /** Bitrate cap on Wi-Fi; 0 means lossless, no cap. */
  wifiMaxBitrate: number;
}

export const defaultPlaybackSettings: PlaybackSettings = {
  directPlayCodecs: ['flac', 'mp3', 'aac', 'alac', 'opus', 'vorbis', 'm4a', 'ogg'],
  cellularMaxBitrate: 320_000,
  wifiMaxBitrate: 0,
};

export interface PlaybackDecision {
  method: 'direct' | 'transcode';
  quality: StreamQuality;
}

const MAYBE_LOSSLESS = new Set(['flac', 'alac', 'wav', 'aiff', 'ape', 'wv', 'm4a', 'mp4', 'caf']);

export function decidePlayback(
  track: Track,
  network: NetworkClass,
  settings: PlaybackSettings = defaultPlaybackSettings,
): PlaybackDecision {
  const metered = network === 'cellular' || network === 'unknown';
  const cap = metered ? settings.cellularMaxBitrate : settings.wifiMaxBitrate;
  const codec = track.codec?.toLowerCase();
  const codecOk = codec !== undefined && settings.directPlayCodecs.includes(codec);
  // A song from a whole-library list may carry no bitrate until its details are fetched: a lossless
  // codec, or a container that can hold one (ALAC in m4a), is over any cap; a lossy one is within a
  // cap of 320 kbps or more (the most an MP3 is made at; Vorbis, Opus and AAC can go a little
  // higher, a small overshoot until the details arrive) and over a lower one.
  const bitrateOk =
    cap === 0 ||
    (track.bitrate === undefined
      ? !MAYBE_LOSSLESS.has(codec ?? '') && cap >= 320_000
      : track.bitrate <= cap);
  if (codecOk && bitrateOk) return { method: 'direct', quality: 'original' };
  return { method: 'transcode', quality: cap === 0 ? 'original' : { maxBitrate: cap } };
}
