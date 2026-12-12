import { describe, expect, it } from 'vitest';

import { baseName, extensionOf, parentName, rank, score } from '../src/fetch/rank.js';
import type { Candidate } from '../src/fetch/rank.js';
import { emptyPolicy, parseRules } from '../src/fetch/rules.js';
import { toCandidates } from '../src/fetch/slskd.js';

const base: Candidate = {
  username: 'u',
  filename: '@@abc\\Music\\Lil Wayne\\Tha Carter II\\03 - Fireman.flac',
  size: 30_000_000,
  extension: 'flac',
  length: 183,
  hasFreeUploadSlot: true,
  queueLength: 0,
  uploadSpeed: 2_000_000,
};
const want = { title: 'Fireman', artist: 'Lil Wayne', duration: 183, policy: emptyPolicy() };

describe('path helpers', () => {
  it('splits slskd paths on backslashes and slashes', () => {
    expect(baseName(base.filename)).toBe('03 - Fireman.flac');
    expect(parentName(base.filename)).toBe('Tha Carter II');
    expect(parentName('solo.mp3')).toBe('');
    const { extension: _ext, ...noExtension } = base;
    expect(extensionOf({ ...noExtension, filename: 'a/b/x.MP3' })).toBe('mp3');
  });
});

describe('score', () => {
  it('rewards a matching lossless file with a free slot', () => {
    const r = score(base, want).scored!;
    expect(r.score).toBe(15 + 40 + 25 + 15 + 10 + 10);
    expect(r.reasons).toEqual([
      'title 100% in name',
      'duration matches',
      'flac',
      'free slot',
      'artist in path',
    ]);
  });

  it('prefers fast sharers and marks slow ones, since speed is the wait for Ready', () => {
    const fast = score({ ...base, uploadSpeed: 6_000_000 }, want).scored!;
    const slow = score({ ...base, uploadSpeed: 108_000 }, want).scored!;
    expect(fast.reasons).toContain('fast');
    expect(slow.reasons).toContain('slow');
    expect(fast.score - slow.score).toBe(26);
  });

  it('grades mp3 by bitrate and penalises queues', () => {
    expect(score({ ...base, extension: 'mp3', bitRate: 320 }, want).scored!.score).toBe(
      15 + 40 + 20 + 15 + 10 + 10,
    );
    expect(
      score(
        {
          ...base,
          extension: 'mp3',
          bitRate: 256,
          hasFreeUploadSlot: false,
          queueLength: 50,
          uploadSpeed: 0,
        },
        want,
      ).scored!.score,
    ).toBe(15 + 40 + 12 - 20 + 10);
    expect(score({ ...base, extension: 'mp3', bitRate: 192 }, want).scored!.score).toBe(
      15 + 40 + 5 + 15 + 10 + 10,
    );
    expect(score({ ...base, extension: 'mp3', bitRate: 128 }, want).scored!.score).toBe(
      15 + 40 - 10 + 15 + 10 + 10,
    );
    expect(score({ ...base, extension: 'mp3' }, want).scored!.reasons).toContain('mp3');
  });

  it('excludes locked, non-audio, wrong-title and far-off durations', () => {
    expect(score({ ...base, isLocked: true }, want).excluded).toBe('locked');
    expect(score({ ...base, extension: 'jpg' }, want).excluded).toMatch(/not audio/);
    expect(
      score({ ...base, filename: 'x\\Tha Carter II\\04 - Hustler Musik.flac' }, want).excluded,
    ).toBe('title not in file name');
    expect(score({ ...base, length: 200 }, want).excluded).toBe('duration off by 17 s');
    expect(score({ ...base, length: 190 }, want).scored!.reasons).toContain('duration off by 7 s');
    expect(score({ ...base, length: 0 }, want).scored!.reasons).not.toContain('duration matches');
  });

  it('penalises live, remix and sped up versions unless asked for, and excludes them under a rule', () => {
    const live = { ...base, filename: 'x\\Lil Wayne\\03 - Fireman (Live).flac' };
    expect(score(live, want).scored!.score).toBe(15 + 40 + 25 + 15 + 10 + 10 - 30);
    expect(score(live, { ...want, policy: parseRules(['no live versions']) }).excluded).toBe(
      'rule: no live',
    );
    expect(score(live, { ...want, title: 'Fireman Live' }).scored!.reasons).not.toContain(
      'live in name',
    );
    const explicit = { ...base, filename: 'x\\Lil Wayne\\03 - Fireman (Explicit).flac' };
    expect(score(explicit, want).scored!.score).toBe(15 + 40 + 25 + 15 + 10 + 10);
  });

  it('follows the lossless and small-file preferences', () => {
    expect(
      score(base, { ...want, policy: { ...emptyPolicy(), preferLossless: true } }).scored!.score,
    ).toBe(15 + 40 + 35 + 15 + 10 + 10);
    expect(
      score(base, { ...want, policy: { ...emptyPolicy(), preferSmall: true } }).scored!.score,
    ).toBe(15 + 40 + 5 + 15 + 10 + 10);
    expect(
      score(
        { ...base, extension: 'mp3', bitRate: 320 },
        { ...want, policy: { ...emptyPolicy(), preferSmall: true } },
      ).scored!.score,
    ).toBe(15 + 40 + 25 + 15 + 10 + 10);
  });
});

describe('rank', () => {
  it('orders by score, then size, then name, and reports exclusions', () => {
    const mp3 = { ...base, filename: 'x\\Lil Wayne\\Fireman.mp3', extension: 'mp3', bitRate: 320 };
    const bigger = { ...base, size: base.size + 1, filename: 'x\\Lil Wayne\\b - Fireman.flac' };
    const locked = { ...base, isLocked: true, filename: 'x\\Fireman.flac' };
    const { ranked, excluded } = rank([mp3, base, locked, bigger], want);
    expect(ranked.map((r) => r.candidate.filename)).toEqual([
      bigger.filename,
      base.filename,
      mp3.filename,
    ]);
    expect(excluded).toEqual([
      { username: locked.username, filename: locked.filename, reason: 'locked' },
    ]);
  });

  it('flattens slskd responses into candidates', () => {
    const c = toCandidates([
      {
        username: 'a',
        hasFreeUploadSlot: true,
        uploadSpeed: 1,
        queueLength: 0,
        files: [
          {
            filename: 'f.flac',
            size: 1,
            extension: 'flac',
            bitRate: 900,
            length: 10,
            isLocked: false,
          },
        ],
      },
      {
        username: 'b',
        hasFreeUploadSlot: false,
        uploadSpeed: 1,
        queueLength: 2,
        files: [{ filename: 'g.mp3', size: 2 }],
      },
    ]);
    expect(c).toHaveLength(2);
    expect(c[0]).toMatchObject({
      username: 'a',
      extension: 'flac',
      bitRate: 900,
      length: 10,
      isLocked: false,
    });
    expect(c[1]).toEqual({
      username: 'b',
      filename: 'g.mp3',
      size: 2,
      hasFreeUploadSlot: false,
      queueLength: 2,
      uploadSpeed: 1,
    });
  });
});

describe('dj folders and remixes', () => {
  it('penalises a DJ edit pack folder and a remix in the name more than other versions', () => {
    const pack = {
      ...base,
      filename: 'DJTools\\NETGATE - Edit Pack Vol. 3\\Lil Wayne x 4B - Fireman (NETGATE Edit).mp3',
      extension: 'mp3',
      bitRate: 320,
    };
    const r = score(pack, want).scored!;
    expect(r.reasons).toContain('remix in name');
    expect(r.reasons).toContain('dj folder');
    expect(r.reasons).toContain('2 other words in name'); // 4b, netgate
    expect(r.score).toBe(15 + 40 + 20 + 15 + 10 + 10 - 45 - 25 - 10);
    const plain = score({ ...base, extension: 'mp3', bitRate: 320 }, want).scored!;
    expect(plain.score).toBeGreaterThan(r.score + 60);
  });
});

describe('another song with the same word in its name', () => {
  const short = { title: 'TIME', artist: 'Citizen', duration: 200, policy: emptyPolicy() };
  const file = (filename: string) => ({ ...base, filename, length: 200 });

  it('turns down a film score that shares the title word and the artist word', () => {
    const r = score(
      file('Larsenv\\Bernard Herrmann - Citizen Kane - 08 - Xanadu Theme Passage of Time.flac'),
      short,
    );
    expect(r.excluded).toMatch(/^another song/);
  });

  it('turns down a name with other words when the artist is nowhere in the path', () => {
    const want = { ...short, title: 'Time', artist: 'Soul Citizen' };
    expect(score(file('x\\05 Next Time You See Me.flac'), want).excluded).toMatch(/^another song/);
    expect(score(file('y\\PIU 2019\\Prime Time [604901049].m4a'), want).excluded).toMatch(
      /^another song/,
    );
  });

  it('keeps the song with its album, track number and featured artists in the name', () => {
    const want = {
      title: 'Starboy',
      artist: 'The Weeknd',
      album: 'Starboy',
      duration: 230,
      policy: emptyPolicy(),
    };
    const r = score(
      { ...base, filename: 'm\\001-the_weeknd-starboy_(feat._daft_punk).flac', length: 230 },
      want,
    );
    expect(r.scored?.reasons).not.toContainEqual(expect.stringMatching(/other word/));
    const album = score(
      {
        ...base,
        filename: 'm\\The Weeknd\\The Weeknd - Starboy (Deluxe) - 01 - Starboy.flac',
        length: 230,
      },
      want,
    );
    expect(album.scored).toBeDefined();
  });
});
