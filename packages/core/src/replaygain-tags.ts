/**
 * ReplayGain tags read from the start of an audio file (F30). Jellyfin keeps no album gain or peaks
 * from the tags, so the player reads them from the file's first bytes: ID3v2 `TXXX` frames (MP3),
 * FLAC and Ogg Vorbis comments (Opus `R128_*` gains too) and iTunes freeform atoms (M4A, when the
 * `moov` box comes before the audio). Tags at the end of a file (APEv2, a trailing `moov`) are not
 * read; the server's gain stands in for those.
 */
import type { Loudness } from './loudness';

export type ReplayGainTags = Pick<Loudness, 'trackGain' | 'trackPeak' | 'albumGain' | 'albumPeak'>;

/** A parse either finishes (with or without tags) or asks for the first `need` bytes of the file. */
export type TagRead = { done: true; tags: ReplayGainTags | null } | { done: false; need: number };

const done = (tags: ReplayGainTags | null): TagRead => ({ done: true, tags });
const need = (bytes: number): TagRead => ({ done: false, need: bytes });

/** Opus gains are Q7.8 dB against -23 LUFS; ReplayGain 2.0 is against -18 LUFS. */
const R128_TO_REPLAYGAIN_DB = 5;

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end && i < bytes.length; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

function u32be(b: Uint8Array, at: number): number {
  return ((b[at]! << 24) >>> 0) + (b[at + 1]! << 16) + (b[at + 2]! << 8) + b[at + 3]!;
}

function u32le(b: Uint8Array, at: number): number {
  return b[at]! + (b[at + 1]! << 8) + (b[at + 2]! << 16) + ((b[at + 3]! << 24) >>> 0);
}

function syncsafe(b: Uint8Array, at: number): number {
  return (b[at]! << 21) | (b[at + 1]! << 14) | (b[at + 2]! << 7) | b[at + 3]!;
}

/** "-7.32 dB" or "+1.5" in dB; anything else is undefined. */
function parseGain(value: string): number | undefined {
  const match = /^\s*([+-]?\d+(?:[.,]\d+)?)\s*(?:db)?\s*$/i.exec(value);
  if (!match) return undefined;
  const n = Number(match[1]!.replace(',', '.'));
  return Number.isFinite(n) && Math.abs(n) <= 64 ? n : undefined;
}

function parsePeak(value: string): number | undefined {
  const n = Number(value.trim().replace(',', '.'));
  return Number.isFinite(n) && n > 0 && n < 100 ? n : undefined;
}

/** Fold `KEY=value` pairs (any case) into tags; null when none of the four is there. */
function fromPairs(pairs: [string, string][]): ReplayGainTags | null {
  const tags: ReplayGainTags = {};
  for (const [rawKey, value] of pairs) {
    const key = rawKey.trim().toUpperCase();
    if (key === 'REPLAYGAIN_TRACK_GAIN') tags.trackGain = parseGain(value);
    else if (key === 'REPLAYGAIN_ALBUM_GAIN') tags.albumGain = parseGain(value);
    else if (key === 'REPLAYGAIN_TRACK_PEAK') tags.trackPeak = parsePeak(value);
    else if (key === 'REPLAYGAIN_ALBUM_PEAK') tags.albumPeak = parsePeak(value);
    else if (key === 'R128_TRACK_GAIN' && tags.trackGain === undefined) {
      const q = Number(value.trim());
      if (Number.isInteger(q)) tags.trackGain = q / 256 + R128_TO_REPLAYGAIN_DB;
    } else if (key === 'R128_ALBUM_GAIN' && tags.albumGain === undefined) {
      const q = Number(value.trim());
      if (Number.isInteger(q)) tags.albumGain = q / 256 + R128_TO_REPLAYGAIN_DB;
    }
  }
  for (const key of Object.keys(tags) as (keyof ReplayGainTags)[]) {
    if (tags[key] === undefined) delete tags[key];
  }
  return Object.keys(tags).length ? tags : null;
}

function utf8(bytes: Uint8Array): string {
  // The values are ASCII numbers; other text only has to survive as far as the key comparison.
  let out = '';
  for (const byte of bytes) out += byte < 0x80 ? String.fromCharCode(byte) : '?';
  return out;
}

/** A Vorbis comment block (FLAC, Ogg): vendor string, then `KEY=value` entries, little-endian lengths. */
function vorbisComment(b: Uint8Array): ReplayGainTags | null {
  if (b.length < 8) return null;
  let at = 4 + u32le(b, 0);
  if (at + 4 > b.length) return null;
  const count = u32le(b, at);
  at += 4;
  const pairs: [string, string][] = [];
  for (let i = 0; i < count && at + 4 <= b.length; i++) {
    const length = u32le(b, at);
    at += 4;
    const text = utf8(b.subarray(at, at + length));
    at += length;
    const eq = text.indexOf('=');
    if (eq > 0) pairs.push([text.slice(0, eq), text.slice(eq + 1)]);
  }
  return fromPairs(pairs);
}

/** ID3v2 text in one of its four encodings; null-separated parts. */
function id3Text(b: Uint8Array): string[] {
  const encoding = b[0];
  const body = b.subarray(1);
  let text = '';
  if (encoding === 1 || encoding === 2) {
    let i = 0;
    let bigEndian = encoding === 2;
    for (; i + 1 < body.length; i += 2) {
      const a = body[i]!;
      const c = body[i + 1]!;
      if (a === 0xff && c === 0xfe) bigEndian = false;
      else if (a === 0xfe && c === 0xff) bigEndian = true;
      else {
        const code = bigEndian ? (a << 8) | c : (c << 8) | a;
        text += code === 0 ? '\0' : code < 0x80 ? String.fromCharCode(code) : '?';
      }
    }
  } else {
    text = utf8(body);
  }
  return text.split('\0');
}

function readId3(b: Uint8Array): TagRead {
  const major = b[3]!;
  const flags = b[5]!;
  const total = 10 + syncsafe(b, 6) + (flags & 0x10 ? 10 : 0);
  if (b.length < total) return need(total);
  // Version 2.2 uses three-letter frames and unsynchronised tags are rare: neither is read.
  if ((major !== 3 && major !== 4) || flags & 0x80) return done(null);
  let at = 10;
  if (flags & 0x40) at += major === 4 ? syncsafe(b, 10) : 4 + u32be(b, 10);
  const pairs: [string, string][] = [];
  while (at + 10 <= total) {
    const id = ascii(b, at, at + 4);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const size = major === 4 ? syncsafe(b, at + 4) : u32be(b, at + 4);
    const body = b.subarray(at + 10, at + 10 + size);
    if (id === 'TXXX' && size > 1) {
      const [description = '', value = ''] = id3Text(body);
      pairs.push([description, value]);
    }
    at += 10 + size;
  }
  const tags = fromPairs(pairs);
  // Some rippers put an ID3 tag in front of a FLAC file; its Vorbis comment follows the tag.
  if (!tags && b.length >= total + 4 && ascii(b, total, total + 4) === 'fLaC') {
    return readFlac(b, total);
  }
  if (!tags && b.length < total + 4) return need(total + 4);
  return done(tags);
}

function readFlac(b: Uint8Array, start = 0): TagRead {
  let at = start + 4;
  for (;;) {
    if (at + 4 > b.length) return need(at + 4);
    const header = b[at]!;
    const length = (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!;
    const end = at + 4 + length;
    if ((header & 0x7f) === 4) {
      if (end > b.length) return need(end);
      return done(vorbisComment(b.subarray(at + 4, end)));
    }
    if (header & 0x80) return done(null);
    at = end;
  }
}

/** The second packet of an Ogg stream is its comment header (Vorbis or Opus). */
function readOgg(b: Uint8Array): TagRead {
  const packets: number[][] = [];
  let packet: number[] = [];
  let at = 0;
  while (packets.length < 2) {
    if (at + 27 > b.length) return need(Math.max(b.length * 2, at + 65_536));
    if (ascii(b, at, at + 4) !== 'OggS') return done(null);
    const segments = b[at + 26]!;
    const table = at + 27;
    if (table + segments > b.length) return need(Math.max(b.length * 2, table + segments));
    let data = table + segments;
    for (let i = 0; i < segments; i++) {
      const size = b[table + i]!;
      if (data + size > b.length) return need(Math.max(b.length * 2, data + size));
      for (let j = 0; j < size; j++) packet.push(b[data + j]!);
      data += size;
      if (size < 255) {
        packets.push(packet);
        packet = [];
        if (packets.length === 2) break;
      }
    }
    at = data;
  }
  const comment = Uint8Array.from(packets[1]!);
  if (ascii(comment, 0, 7) === '\x03vorbis') return done(vorbisComment(comment.subarray(7)));
  if (ascii(comment, 0, 8) === 'OpusTags') return done(vorbisComment(comment.subarray(8)));
  return done(null);
}

/** Walk MP4 boxes in [start, end); call `visit` with each box's type and body range. */
function boxes(
  b: Uint8Array,
  start: number,
  end: number,
  visit: (type: string, bodyStart: number, bodyEnd: number) => void,
): void {
  let at = start;
  while (at + 8 <= end) {
    const size = u32be(b, at);
    const type = ascii(b, at + 4, at + 8);
    if (size < 8 || at + size > end) return;
    visit(type, at + 8, at + size);
    at += size;
  }
}

function readMp4(b: Uint8Array): TagRead {
  let at = 0;
  for (;;) {
    if (at + 8 > b.length) return need(at + 8);
    const size = u32be(b, at);
    const type = ascii(b, at + 4, at + 8);
    if (size < 8) return done(null);
    if (type === 'moov') {
      if (at + size > b.length) return need(at + size);
      const pairs: [string, string][] = [];
      const ilst = (s: number, e: number) =>
        boxes(b, s, e, (t, fs, fe) => {
          if (t !== '----') return;
          let name = '';
          let value = '';
          boxes(b, fs, fe, (inner, is, ie) => {
            if (inner === 'name') name = ascii(b, is + 4, ie);
            else if (inner === 'data') value = utf8(b.subarray(is + 8, ie));
          });
          if (name) pairs.push([name, value]);
        });
      boxes(b, at + 8, at + size, (t, s, e) => {
        if (t !== 'udta') return;
        boxes(b, s, e, (u, us, ue) => {
          if (u !== 'meta') return;
          // `meta` is a full box: four bytes of version and flags before its children.
          boxes(b, us + 4, ue, (m, ms, me) => {
            if (m === 'ilst') ilst(ms, me);
          });
        });
      });
      return done(fromPairs(pairs));
    }
    // Any other top-level box (ftyp, free, mdat) is skipped; a `moov` after the audio is out of reach.
    at += size;
  }
}

/** Read ReplayGain tags from a file's first bytes, or say how many bytes are needed. */
export function readReplayGainTags(bytes: Uint8Array): TagRead {
  if (bytes.length < 12) return bytes.length === 0 ? done(null) : need(65_536);
  const magic = ascii(bytes, 0, 4);
  if (magic.startsWith('ID3')) return readId3(bytes);
  if (magic === 'fLaC') return readFlac(bytes);
  if (magic === 'OggS') return readOgg(bytes);
  if (ascii(bytes, 4, 8) === 'ftyp') return readMp4(bytes);
  return done(null);
}

export interface FetchTagsOptions {
  /** Bytes asked for first. */
  first?: number;
  /** Never ask for more than this (cover art can sit before the tags). */
  max?: number;
}

/**
 * Read the tags through `read(n)`, which returns the file's first `n` bytes (fewer when the file is
 * shorter). Asks again with a larger `n` while the parser needs it, up to `max`.
 */
export async function fetchReplayGainTags(
  read: (bytes: number) => Promise<Uint8Array>,
  { first = 65_536, max = 4 * 1024 * 1024 }: FetchTagsOptions = {},
): Promise<ReplayGainTags | null> {
  let size = first;
  for (;;) {
    const bytes = await read(size);
    const result = readReplayGainTags(bytes);
    if (result.done) return result.tags;
    if (bytes.length < size || result.need > max || size >= max) return null;
    size = Math.min(max, Math.max(result.need, size * 2));
  }
}
