/**
 * The next song, fetched ahead into the cache (finding A of the Q29 rework). RNTP's iOS player
 * swaps one AVPlayer's item when a song ends, so a stream queued behind the current one is not
 * requested until that moment. Downloading it while the current song plays, and handing RNTP the
 * local file, moves the request to the start of the song and the switch onto a file on disk.
 */
import { Directory, DownloadTask, File, Paths } from 'expo-file-system';

/** A download under way: its local file URI once done, and a way to drop it early. */
export interface Fetching {
  done: Promise<string>;
  cancel(): void;
}

export interface Prefetcher {
  fetch(url: string): Fetching;
  /** Delete a file `fetch` gave; a file already gone is fine. */
  discard(uri: string): void;
}

/** Bytes read from the start of a file: an ID3 tag's header plus the frame after it. */
export const HEAD_BYTES = 12;

/** The length of an ID3v2 tag the file starts with (header included), or 0. */
export function id3Length(head: Uint8Array): number {
  if (head.length < 10 || String.fromCharCode(...head.subarray(0, 3)) !== 'ID3') return 0;
  // A synchsafe size: seven bits a byte; a footer adds ten bytes.
  const size =
    ((head[6]! & 0x7f) << 21) |
    ((head[7]! & 0x7f) << 14) |
    ((head[8]! & 0x7f) << 7) |
    (head[9]! & 0x7f);
  return 10 + size + (head[5]! & 0x10 ? 10 : 0);
}

/**
 * The container a file starts with (after any ID3 tag), as the file extension AVPlayer needs to
 * open a local file (a stream URL ends in `/stream` or `/universal`, which names no format). Null
 * when unsure: the caller then keeps the streamed item.
 */
export function extensionFor(head: Uint8Array): string | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  if (ascii(0, 4) === 'fLaC') return 'flac';
  if (ascii(0, 4) === 'OggS') return 'ogg';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
  if (ascii(4, 8) === 'ftyp') return 'm4a';
  // A frame sync (eleven bits); the two layer bits are 00 for ADTS AAC and non-zero for MPEG audio.
  if (head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0) {
    return ((head[1] ?? 0) & 0x06) === 0 ? 'aac' : 'mp3';
  }
  return null;
}

const folder = () => new Directory(Paths.cache, 'next-songs');
let count = 0;

/** Clear what a previous run left behind; called once when the player starts. */
export function clearPrefetched(): void {
  try {
    const dir = folder();
    if (dir.exists) dir.delete();
  } catch {
    // An unreadable cache folder only means nothing is reused.
  }
}

export const filePrefetcher: Prefetcher = {
  fetch(url) {
    const dir = folder();
    dir.create({ intermediates: true, idempotent: true });
    const target = new File(dir, `${Date.now()}-${count++}`);
    const task = new DownloadTask(url, target);
    const done = (async () => {
      try {
        const file = await task.downloadAsync();
        if (!file) throw new Error('download paused');
        const handle = file.open();
        let extension: string | null;
        try {
          const head = await handle.readBytes(HEAD_BYTES);
          const tag = id3Length(head);
          if (tag) handle.offset = tag;
          extension = extensionFor(tag ? await handle.readBytes(HEAD_BYTES) : head);
        } finally {
          handle.close();
        }
        if (!extension) throw new Error('unknown container');
        file.rename(`${file.name}.${extension}`);
        return file.uri;
      } catch (error) {
        // Cancelled, failed or not a known container: nothing half-written stays in the cache.
        if (target.exists) target.delete();
        throw error;
      }
    })();
    return {
      done,
      cancel: () => {
        try {
          task.cancel();
        } catch {
          // Already finished: the caller discards the file instead.
        }
      },
    };
  },
  discard(uri) {
    try {
      const file = new File(uri);
      if (file.exists) file.delete();
    } catch {
      // Gone already.
    }
  },
};
