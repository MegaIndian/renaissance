import { describe, expect, it } from 'vitest';

import { fetchReplayGainTags, readReplayGainTags } from '../src/replaygain-tags';

const bytes = (...parts: (number[] | Uint8Array | string)[]): Uint8Array =>
  Uint8Array.from(
    parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : [...p])),
  );
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le32 = (n: number) => be32(n).reverse();
const syncsafe = (n: number) => [(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127];

function id3Frame(id: string, body: Uint8Array, major: 3 | 4): Uint8Array {
  const size = major === 4 ? syncsafe(body.length) : be32(body.length);
  return bytes(id, size, [0, 0], body);
}

function txxx(key: string, value: string, major: 3 | 4 = 3, utf16 = false): Uint8Array {
  if (!utf16) return id3Frame('TXXX', bytes([0], key, [0], value), major);
  const wide = (s: string) => [0xff, 0xfe, ...[...s].flatMap((c) => [c.charCodeAt(0), 0])];
  return id3Frame('TXXX', bytes([1], wide(key), [0, 0], wide(value)), major);
}

function id3(major: 3 | 4, ...frames: Uint8Array[]): Uint8Array {
  const body = bytes(...frames);
  return bytes('ID3', [major, 0, 0], syncsafe(body.length), body, [0xff, 0xfb, 0x90, 0x00]);
}

function vorbisComment(...entries: string[]): Uint8Array {
  return bytes(
    le32(6),
    'vendor',
    le32(entries.length),
    ...entries.flatMap((e) => [le32(e.length), e] as const),
  );
}

describe('ReplayGain tags', () => {
  it('reads all four values from ID3v2.3 TXXX frames, in Latin-1 and UTF-16', () => {
    const file = id3(
      3,
      id3Frame('TIT2', bytes([0], 'Song'), 3),
      txxx('REPLAYGAIN_TRACK_GAIN', '-7.32 dB'),
      txxx('replaygain_track_peak', '0.988', 3, true),
      txxx('REPLAYGAIN_ALBUM_GAIN', '+1.50 dB', 3, true),
      txxx('REPLAYGAIN_ALBUM_PEAK', '1.021'),
    );
    expect(readReplayGainTags(file)).toEqual({
      done: true,
      tags: { trackGain: -7.32, trackPeak: 0.988, albumGain: 1.5, albumPeak: 1.021 },
    });
  });

  it('reads ID3v2.4 syncsafe frame sizes', () => {
    const file = id3(4, txxx('REPLAYGAIN_TRACK_GAIN', '-3 dB', 4));
    expect(readReplayGainTags(file)).toEqual({ done: true, tags: { trackGain: -3 } });
  });

  it('asks for the whole ID3 tag when cover art makes it longer than the bytes read', () => {
    const art = id3Frame('APIC', new Uint8Array(100_000), 3);
    const file = id3(3, art, txxx('REPLAYGAIN_TRACK_GAIN', '-5 dB'));
    const head = readReplayGainTags(file.subarray(0, 65_536));
    expect(head).toEqual({ done: false, need: file.length - 4 });
    expect(readReplayGainTags(file)).toEqual({ done: true, tags: { trackGain: -5 } });
  });

  it('reads the FLAC Vorbis comment past a picture block', () => {
    const streamInfo = bytes([0, 0, 0, 34], new Uint8Array(34));
    const picture = bytes([6, 0, 0, 200], new Uint8Array(200));
    const comment = vorbisComment(
      'TITLE=x',
      'REPLAYGAIN_ALBUM_GAIN=-9.10 dB',
      'REPLAYGAIN_ALBUM_PEAK=0.5',
    );
    const file = bytes('fLaC', streamInfo, picture, [0x84, 0, 0, comment.length], comment);
    expect(readReplayGainTags(file)).toEqual({
      done: true,
      tags: { albumGain: -9.1, albumPeak: 0.5 },
    });
    expect(readReplayGainTags(file.subarray(0, 100))).toEqual({
      done: false,
      need: 4 + 38 + 204 + 4,
    });
  });

  it('reads the FLAC Vorbis comment behind an ID3 tag some rippers put in front', () => {
    const comment = vorbisComment('REPLAYGAIN_TRACK_GAIN=-3.5 dB');
    const flac = bytes(
      'fLaC',
      [0, 0, 0, 34],
      new Uint8Array(34),
      [0x84, 0, 0, comment.length],
      comment,
    );
    const head = bytes(
      'ID3',
      [3, 0, 0],
      syncsafe(20),
      id3Frame('TIT2', bytes([0], 'Song'), 3),
      new Uint8Array(5),
    );
    expect(readReplayGainTags(bytes(head, flac))).toEqual({
      done: true,
      tags: { trackGain: -3.5 },
    });
  });

  it('finds nothing in a FLAC file without a comment block', () => {
    const file = bytes('fLaC', [0x80, 0, 0, 34], new Uint8Array(34));
    expect(readReplayGainTags(file)).toEqual({ done: true, tags: null });
  });

  function oggPage(packet: Uint8Array): Uint8Array {
    const segments: number[] = [];
    let left = packet.length;
    while (left >= 255) {
      segments.push(255);
      left -= 255;
    }
    segments.push(left);
    return bytes('OggS', new Uint8Array(22), [segments.length], segments, packet);
  }

  it('reads Opus R128 gains, moved to the ReplayGain reference level', () => {
    const head = bytes('OpusHead', new Uint8Array(11));
    const tags = bytes('OpusTags', vorbisComment('R128_TRACK_GAIN=-1280', 'R128_ALBUM_GAIN=256'));
    const file = bytes(oggPage(head), oggPage(tags));
    expect(readReplayGainTags(file)).toEqual({ done: true, tags: { trackGain: 0, albumGain: 6 } });
  });

  it('reads Ogg Vorbis ReplayGain comments spread over a long packet', () => {
    const head = bytes([1], 'vorbis', new Uint8Array(23));
    const tags = bytes(
      [3],
      'vorbis',
      vorbisComment('X=' + 'y'.repeat(600), 'REPLAYGAIN_TRACK_GAIN=-4.5 dB'),
    );
    const file = bytes(oggPage(head), oggPage(tags));
    expect(readReplayGainTags(file)).toEqual({ done: true, tags: { trackGain: -4.5 } });
  });

  function box(type: string, ...children: (number[] | Uint8Array | string)[]): Uint8Array {
    const body = bytes(...children);
    return bytes(be32(body.length + 8), type, body);
  }

  const freeform = (name: string, value: string) =>
    box(
      '----',
      box('mean', [0, 0, 0, 0], 'com.apple.iTunes'),
      box('name', [0, 0, 0, 0], name),
      box('data', [0, 0, 0, 1, 0, 0, 0, 0], value),
    );

  const moov = box(
    'moov',
    box('mvhd', new Uint8Array(20)),
    box(
      'udta',
      box(
        'meta',
        [0, 0, 0, 0],
        box('hdlr', new Uint8Array(25)),
        box(
          'ilst',
          freeform('replaygain_track_gain', '-6.20 dB'),
          freeform('replaygain_track_peak', '0.7'),
        ),
      ),
    ),
  );

  it('reads iTunes freeform atoms when moov comes before the audio', () => {
    const file = bytes(box('ftyp', 'M4A ', [0, 0, 0, 0]), moov, box('mdat', new Uint8Array(64)));
    expect(readReplayGainTags(file)).toEqual({
      done: true,
      tags: { trackGain: -6.2, trackPeak: 0.7 },
    });
  });

  it('asks for bytes past the audio when moov comes last, so the fetch gives up there', async () => {
    const file = bytes(
      box('ftyp', 'M4A ', [0, 0, 0, 0]),
      box('mdat', new Uint8Array(200_000)),
      moov,
    );
    const result = readReplayGainTags(file.subarray(0, 65_536));
    expect(result.done).toBe(false);
    const read = async (n: number) => file.subarray(0, n);
    await expect(fetchReplayGainTags(read, { max: 131_072 })).resolves.toBeNull();
  });

  it('ignores unknown files, odd values and empty input', () => {
    expect(readReplayGainTags(bytes('RIFF', new Uint8Array(40)))).toEqual({
      done: true,
      tags: null,
    });
    expect(readReplayGainTags(new Uint8Array(0))).toEqual({ done: true, tags: null });
    const odd = id3(3, txxx('REPLAYGAIN_TRACK_GAIN', 'loud'), txxx('REPLAYGAIN_TRACK_PEAK', '-1'));
    expect(readReplayGainTags(odd)).toEqual({ done: true, tags: null });
  });

  it('fetches more bytes while the parser asks, and stops at the limit', async () => {
    const art = id3Frame('APIC', new Uint8Array(150_000), 3);
    const file = id3(3, art, txxx('REPLAYGAIN_TRACK_GAIN', '-2 dB'));
    const asked: number[] = [];
    const read = async (n: number) => {
      asked.push(n);
      return file.subarray(0, n);
    };
    await expect(fetchReplayGainTags(read)).resolves.toEqual({ trackGain: -2 });
    expect(asked).toEqual([65_536, file.length - 4]);
    asked.length = 0;
    await expect(fetchReplayGainTags(read, { max: 100_000 })).resolves.toBeNull();
    expect(asked).toEqual([65_536]);
  });

  it('stops when the file is shorter than what was asked for', async () => {
    const file = bytes('fLaC', [0, 0, 0, 34], new Uint8Array(10));
    const read = async (n: number) => file.subarray(0, n);
    await expect(fetchReplayGainTags(read)).resolves.toBeNull();
  });
});
