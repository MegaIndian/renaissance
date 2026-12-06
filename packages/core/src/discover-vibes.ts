/**
 * Each Discover vibe's Deezer genre stations (`radio/{id}/tracks`): read by the hub only, so the
 * web app's first load never carries them.
 */
import type { DiscoverVibeId } from './hub';

export const DISCOVER_VIBES: ReadonlyArray<{ id: DiscoverVibeId; radios: readonly number[] }> = [
  { id: 'rap', radios: [31021, 30991, 42302] },
  { id: 'edm', radios: [648, 30621, 38215] },
  { id: 'house', radios: [36891, 30851, 42162] },
  { id: 'rnb', radios: [30881, 42382, 30811] },
  { id: 'pop', radios: [37151, 31061] },
  { id: 'latin', radios: [30941, 36791] },
  { id: 'rock', radios: [37765, 42182, 37031] },
  { id: 'indie', radios: [30781, 30771] },
  { id: 'country', radios: [36801, 42282] },
  { id: 'throwback', radios: [38305, 37101, 30811] },
  { id: 'chill', radios: [38225, 38435] },
  { id: 'soul', radios: [30831, 30861, 30841] },
  { id: 'jazz', radios: [31031, 31051] },
  { id: 'reggae', radios: [31091, 31111] },
  { id: 'metal', radios: [42222, 30901] },
];
