/**
 * Library care (F83): the scan (on demand and weekly), the lookups that turn a finding into a
 * proposal, and Apply, Undo, Ignore and Show again. Findings come from core (`detect`), proposals
 * from the library itself, file names, MusicBrainz (years, artists, track numbers) and Deezer
 * (covers). Every applied fix keeps what it replaced, so Undo puts it back. Nothing deletes a file:
 * an extra copy is hidden (a Jellyfin tag every user blocks) and its path is listed for the admin.
 */
import {
  artistFix,
  detect,
  isDeezerImage,
  pickAlbumYear,
  pickArtist,
  pickCover,
  pickTracks,
  yearFix,
} from '@renaissance/core/care';
import type {
  CareFinding,
  CareRecord,
  CareScan,
  CareSong,
  TagChange,
  TagField,
} from '@renaissance/core/care';

import type { DeezerClient } from '../catalogue/deezer.js';
import type { MusicBrainzClient } from '../catalogue/musicbrainz.js';
import { recordingQuery, releaseGroupQuery } from '../catalogue/musicbrainz.js';
import type { CacheStore } from '../db/cache.js';
import { HIDDEN_TAG } from './jellyfin.js';
import type { CareJellyfin, JellyfinDto } from './jellyfin.js';
import type { CareStore, CareUndo } from './store.js';

/** At most this many MusicBrainz and Deezer lookups per scan; the rest wait for the next one. */
export const MAX_LOOKUPS = 250;
export const WEEK_MS = 7 * 24 * 60 * 60_000;
export const LOOKUP_TTL_MS = 30 * 24 * 60 * 60_000;
export const LOOKUP_MISS_TTL_MS = 7 * 24 * 60 * 60_000;

/** Why an action was refused; the route turns each into a status and a code. */
export class CareError extends Error {
  readonly code:
    | 'not_found'
    | 'not_open'
    | 'not_applied'
    | 'not_ignored'
    | 'no_fix'
    | 'stale'
    | 'changed'
    | 'busy'
    | 'not_configured';
  constructor(code: CareError['code'], message?: string) {
    super(message ?? code);
    this.name = 'CareError';
    this.code = code;
  }
}

/** The Jellyfin fields each tag lives in; Undo puts exactly these back. */
const DTO_KEYS: Record<TagField, (keyof JellyfinDto)[]> = {
  albumArtist: ['AlbumArtist', 'AlbumArtists'],
  artist: ['Artists', 'ArtistItems'],
  album: ['Album'],
  year: ['ProductionYear'],
  track: ['IndexNumber'],
  disc: ['ParentIndexNumber'],
};

const names = (dto: JellyfinDto): string[] =>
  dto.Artists?.length ? dto.Artists : (dto.ArtistItems ?? []).map((a) => a.Name);

/** The value a tag has on the item now, the way a finding names it. */
export function currentValue(dto: JellyfinDto, field: TagField): string | number | null {
  switch (field) {
    case 'albumArtist':
      return dto.AlbumArtist ?? dto.AlbumArtists?.[0]?.Name ?? null;
    case 'album':
      return dto.Album ?? null;
    case 'year':
      return dto.ProductionYear ?? null;
    case 'track':
      return dto.IndexNumber ?? null;
    case 'disc':
      return dto.ParentIndexNumber ?? null;
    case 'artist':
      return names(dto)[0] ?? null;
  }
}

/** Does the item still read as the finding saw it (before) or as the fix left it (after)? */
function holds(dto: JellyfinDto, change: TagChange, side: 'from' | 'to'): boolean {
  const want = change[side];
  if (change.field === 'artist') {
    const list = names(dto);
    if (want === null) return list.every((n) => n.trim() === '');
    return list.includes(String(want));
  }
  const now = currentValue(dto, change.field);
  // "0" and nothing are the same missing number to Jellyfin.
  if (want === null) return now === null || now === '' || now === 0;
  return now === want;
}

/** The item with one tag changed, the way Jellyfin's update reads it. */
export function withChange(dto: JellyfinDto, change: TagChange): JellyfinDto {
  const next: JellyfinDto = { ...dto };
  const to = change.to;
  switch (change.field) {
    case 'albumArtist':
      next.AlbumArtist = String(to);
      next.AlbumArtists = [{ Name: String(to) }];
      break;
    case 'artist': {
      const list = names(dto);
      const at = change.from === null ? -1 : list.indexOf(String(change.from));
      const artists = at === -1 ? [String(to)] : list.map((n, i) => (i === at ? String(to) : n));
      next.Artists = artists;
      // Jellyfin's update reads the artists from ArtistItems; an existing id is kept.
      next.ArtistItems = artists.map((name) => {
        const known = (dto.ArtistItems ?? []).find((a) => a.Name === name);
        return known ?? { Name: name };
      });
      break;
    }
    case 'album':
      next.Album = String(to);
      break;
    case 'year':
      next.ProductionYear = Number(to);
      break;
    case 'track':
      next.IndexNumber = Number(to);
      break;
    case 'disc':
      next.ParentIndexNumber = Number(to);
      break;
  }
  return next;
}

function pick(dto: JellyfinDto, keys: readonly (keyof JellyfinDto)[]): Record<string, unknown> {
  // `null` for a field the item did not have, so Undo clears it again.
  return Object.fromEntries(keys.map((k) => [k, dto[k] ?? null]));
}

export function careService(deps: {
  store: CareStore;
  jellyfin: CareJellyfin;
  musicBrainz: Pick<MusicBrainzClient, 'searchReleaseGroups' | 'searchRecordings' | 'release'>;
  deezer: Pick<DeezerClient, 'searchAlbums'>;
  cache: CacheStore;
  log?: {
    info(obj: Record<string, unknown>, msg: string): void;
    warn(obj: Record<string, unknown>, msg: string): void;
  };
  now?: () => Date;
  /** Network lookups per scan; default MAX_LOOKUPS. */
  maxLookups?: number;
}) {
  const now = deps.now ?? (() => new Date());
  // After a restart the last scan's time comes from the log.
  const lastAt = deps.store.lastScanAt();
  let scan: CareScan = {
    running: false,
    done: 0,
    total: 0,
    ...(lastAt ? { finishedAt: lastAt.toISOString() } : {}),
  };
  let running: Promise<void> | null = null;
  /** Findings with an apply or undo in flight: a second tap waits its turn with 409. */
  const busy = new Set<string>();

  /** A lookup's answer, cached; a failed call throws and is not remembered. */
  /** Network lookups left in this scan; a cached answer costs nothing. */
  let budget = deps.maxLookups ?? MAX_LOOKUPS;
  async function cached<T>(
    key: string,
    call: () => Promise<T | undefined>,
  ): Promise<T | undefined> {
    const hit = deps.cache.get<{ value: T | null }>(`care:${key}`);
    if (hit) return hit.value ?? undefined;
    if (budget <= 0) return undefined;
    budget -= 1;
    const value = await call();
    deps.cache.set(
      `care:${key}`,
      { value: value ?? null },
      value === undefined ? LOOKUP_MISS_TTL_MS : LOOKUP_TTL_MS,
    );
    return value;
  }

  async function lookUp(finding: CareFinding, songs: Map<string, CareSong>): Promise<CareFinding> {
    const missing = finding.items
      .map((i) => songs.get(i.id))
      .filter((s): s is CareSong => s !== undefined);
    switch (finding.need) {
      case 'year': {
        const year = await cached(`year:${finding.title}|${finding.artist ?? ''}`, async () => {
          const groups = await deps.musicBrainz.searchReleaseGroups(
            releaseGroupQuery(finding.title, finding.artist),
            5,
          );
          return pickAlbumYear(
            finding,
            groups.map((g) => ({
              title: g.title,
              artists: (g['artist-credit'] ?? []).map((c) => c.artist.name || c.name),
              date: g['first-release-date'],
            })),
          );
        });
        if (!year || !missing.length) return finding;
        const { need: _need, ...rest } = finding;
        return { ...rest, fix: yearFix(missing, year), source: 'musicbrainz' };
      }
      case 'artist': {
        if (finding.kind !== 'unknown-artist') return finding;
        const song = missing[0];
        if (!song) return finding;
        const artist = await cached(
          `artist:${song.title}|${Math.round(song.duration ?? -1)}`,
          async () => {
            const recordings = await deps.musicBrainz.searchRecordings(
              recordingQuery(song.title),
              10,
            );
            return pickArtist(
              song,
              recordings.map((r) => ({
                title: r.title,
                artist: r['artist-credit']?.[0]?.name,
                length: r.length,
              })),
            );
          },
        );
        if (!artist) return finding;
        const { need: _need, ...rest } = finding;
        return { ...rest, artist, fix: artistFix(song, artist), source: 'musicbrainz' };
      }
      case 'track': {
        const done = new Set(
          finding.fix?.kind === 'tags' ? finding.fix.changes.map((c) => c.itemId) : [],
        );
        const left = missing.filter((s) => !done.has(s.id));
        const releaseId = left.find((s) => s.releaseId)?.releaseId;
        if (!releaseId || !/^[0-9a-f-]{36}$/.test(releaseId)) return finding;
        const media = await cached(`release:${releaseId}`, async () => {
          const release = await deps.musicBrainz.release(releaseId, {});
          return (release.media ?? []).map((m) => ({
            tracks: (m.tracks ?? []).map((t, i) => ({
              title: t.title,
              recordingId: t.recording?.id,
              number: Number.parseInt(t.number, 10) || i + 1,
            })),
          }));
        });
        if (!media?.length) return finding;
        const album = left[0]?.albumId;
        const taken = [...songs.values()]
          .filter((s) => s.albumId === album && s.track)
          .map((s) => `${s.disc ?? 1}:${s.track}`);
        for (const c of finding.fix?.kind === 'tags' ? finding.fix.changes : [])
          if (c.field === 'track') {
            const disc =
              finding.fix?.kind === 'tags'
                ? finding.fix.changes.find((d) => d.itemId === c.itemId && d.field === 'disc')?.to
                : undefined;
            taken.push(`${disc ?? songs.get(c.itemId)?.disc ?? 1}:${c.to}`);
          }
        const found = pickTracks(left, media, taken);
        if (!found.length) return finding;
        const before = finding.fix?.kind === 'tags' ? finding.fix.changes : [];
        const changes = [...before, ...found];
        const { need: _need, ...rest } = finding;
        const all = new Set(changes.filter((c) => c.field === 'track').map((c) => c.itemId));
        return {
          ...rest,
          fix: { kind: 'tags', changes },
          source: 'musicbrainz',
          ...(all.size < missing.length ? { need: 'track' as const } : {}),
        };
      }
      case 'cover': {
        if (!finding.artist) return finding;
        const cover = await cached(`cover:${finding.title}|${finding.artist}`, async () => {
          const hits = await deps.deezer.searchAlbums(`${finding.artist} ${finding.title}`, 5);
          // Deezer failing is not "no cover": throw so nothing is cached.
          if (!hits) throw new Error('deezer did not answer');
          return pickCover(
            finding,
            hits.map((h) => ({
              title: h.title,
              artist: h.artist.name,
              cover: h.cover_big ?? h.cover_medium,
            })),
          );
        });
        const albumId = finding.items[0]?.id;
        if (!cover || !albumId) return finding;
        const { need: _need, ...rest } = finding;
        return { ...rest, fix: { kind: 'cover', albumId, imageUrl: cover }, source: 'deezer' };
      }
      default:
        return finding;
    }
  }

  async function pass(who: string | undefined): Promise<void> {
    scan = { running: true, phase: 'reading', done: 0, total: 0, startedAt: now().toISOString() };
    try {
      const [all, albums] = await Promise.all([deps.jellyfin.songs(), deps.jellyfin.albums()]);
      // A copy the admin hid is settled: it is not counted again.
      const songs = all.filter((s) => !s.hidden);
      scan = { ...scan, phase: 'checking', songs: songs.length };
      // Users added since a hide do not block the tag yet: every scan with hidden copies makes sure.
      if (all.some((s) => s.hidden)) await deps.jellyfin.blockHiddenTag();
      let findings = detect(songs, albums);
      const bySong = new Map(songs.map((s) => [s.id, s]));
      // Lookups only for findings still waiting on one, and not for those already settled.
      const settled = new Set(
        deps.store
          .list()
          .filter((r) => r.status !== 'open')
          .map((r) => r.id),
      );
      const askable = (f: CareFinding) =>
        f.need !== undefined && (f.need !== 'artist' || f.kind === 'unknown-artist');
      // Every finding waiting on one is tried; only lookups not yet cached count against the budget,
      // so the findings past it get theirs on a later scan.
      const todo = findings.filter((f) => askable(f) && !settled.has(f.id));
      budget = deps.maxLookups ?? MAX_LOOKUPS;
      scan = { ...scan, phase: 'looking-up', total: todo.length };
      const improved = new Map<string, CareFinding>();
      for (const f of todo) {
        try {
          improved.set(f.id, await lookUp(f, bySong));
        } catch (error) {
          // MusicBrainz or Deezer busy: the finding keeps what the library gave; the next scan asks again.
          deps.log?.info(
            { kind: 'care', finding: f.kind, error: (error as Error).message },
            'library care lookup failed',
          );
        }
        scan = { ...scan, done: scan.done + 1 };
      }
      findings = findings.map((f) => improved.get(f.id) ?? f);
      const { open } = deps.store.merge(findings);
      deps.store.log({ at: now().toISOString(), who, action: 'scan', count: open });
      scan = { ...scan, running: false, finishedAt: now().toISOString() };
      delete scan.phase;
      deps.log?.info(
        { songs: songs.length, findings: findings.length, open },
        'library care scan finished',
      );
    } catch (error) {
      deps.log?.warn({ kind: 'care', error: (error as Error).message }, 'library care scan failed');
      deps.store.log({ at: now().toISOString(), who, action: 'failed' });
      scan = { ...scan, running: false, failed: true, finishedAt: now().toISOString() };
      delete scan.phase;
    }
  }

  function take(id: string): { record: CareRecord; undo: CareUndo | null } {
    const got = deps.store.get(id);
    if (!got) throw new CareError('not_found');
    if (busy.has(id)) throw new CareError('busy');
    return got;
  }

  async function guarded<T>(id: string, run: () => Promise<T>): Promise<T> {
    busy.add(id);
    try {
      return await run();
    } finally {
      busy.delete(id);
    }
  }

  async function readAll(ids: readonly string[]): Promise<Map<string, JellyfinDto>> {
    const out = new Map<string, JellyfinDto>();
    for (const id of ids) {
      const dto = await deps.jellyfin.item(id);
      if (!dto) throw new CareError('stale', 'an item is no longer on the server');
      out.set(id, dto);
    }
    return out;
  }

  /** Writes each item; on a failure the ones already written are put back, then it throws. */
  async function writeAll(
    planned: { dto: JellyfinDto; before: Record<string, unknown> }[],
    originals: Map<string, JellyfinDto>,
  ): Promise<void> {
    const written: string[] = [];
    try {
      for (const p of planned) {
        await deps.jellyfin.update(p.dto);
        written.push(p.dto.Id);
      }
    } catch (error) {
      for (const id of written.reverse()) {
        const original = originals.get(id);
        if (original) await deps.jellyfin.update(original).catch(() => undefined);
      }
      throw error;
    }
  }

  async function applyTags(changes: readonly TagChange[]): Promise<CareUndo> {
    const ids = [...new Set(changes.map((c) => c.itemId))];
    const items = await readAll(ids);
    // Refuse before any write if the server no longer reads as the scan saw it.
    for (const c of changes)
      if (!holds(items.get(c.itemId)!, c, 'from')) throw new CareError('stale');
    const planned = ids.map((id) => {
      const original = items.get(id)!;
      const mine = changes.filter((c) => c.itemId === id);
      const keys = [...new Set(mine.flatMap((c) => DTO_KEYS[c.field]))];
      return { dto: mine.reduce(withChange, original), before: pick(original, keys) };
    });
    await writeAll(planned, items);
    return { items: planned.map((p) => ({ id: p.dto.Id, before: p.before })) };
  }

  async function undoTags(record: CareRecord, undo: CareUndo): Promise<void> {
    const changes = record.fix?.kind === 'tags' ? record.fix.changes : [];
    const items = await readAll(undo.items.map((i) => i.id));
    // Someone changed these tags since: Undo would overwrite their edit.
    for (const c of changes) {
      const dto = items.get(c.itemId);
      if (dto && !holds(dto, c, 'to')) throw new CareError('changed');
    }
    const planned = undo.items.map((u) => ({
      dto: { ...items.get(u.id)!, ...u.before } as JellyfinDto,
      before: {},
    }));
    await writeAll(planned, items);
  }

  /** Start a scan unless one is running; resolves when it ends. */
  function run(who?: string): Promise<void> {
    if (!deps.jellyfin.configured) return Promise.reject(new CareError('not_configured'));
    running ??= pass(who).finally(() => {
      running = null;
    });
    return running;
  }

  return {
    status: (): CareScan => ({ ...scan }),
    run,
    /** The weekly scan: runs when the last one finished a week ago or there was none. */
    async tick(): Promise<void> {
      if (!deps.jellyfin.configured || running) return;
      const last = deps.store.lastScanAt();
      if (last && now().getTime() - last.getTime() < WEEK_MS) return;
      await run();
    },
    list: (): CareRecord[] => deps.store.list(),
    log: (limit?: number) => deps.store.recentLog(limit),
    openCount: () => deps.store.openCount(),

    async apply(id: string, who: string): Promise<CareRecord> {
      const { record } = take(id);
      if (record.status !== 'open') throw new CareError('not_open');
      const fix = record.fix;
      if (!fix) throw new CareError('no_fix');
      return guarded(id, async () => {
        let undo: CareUndo;
        let count: number;
        if (fix.kind === 'tags') {
          undo = await applyTags(fix.changes);
          count = undo.items.length;
        } else if (fix.kind === 'cover') {
          const album = await deps.jellyfin.item(fix.albumId);
          if (!album) throw new CareError('stale');
          if (album.ImageTags?.['Primary'])
            throw new CareError('stale', 'the album has a cover now');
          // A stored or cached proposal from before the host check is refused too.
          if (!isDeezerImage(fix.imageUrl)) throw new CareError('no_fix');
          await deps.jellyfin.downloadCover(fix.albumId, fix.imageUrl);
          const after = await deps.jellyfin.item(fix.albumId);
          const tag = after?.ImageTags?.['Primary'];
          undo = { items: [], cover: fix.albumId, ...(tag ? { coverTag: tag } : {}) };
          count = 1;
        } else {
          const items = await readAll(fix.hide);
          const planned = fix.hide.map((hid) => {
            const dto = items.get(hid)!;
            const tags = dto.Tags ?? [];
            return {
              dto: { ...dto, Tags: tags.includes(HIDDEN_TAG) ? tags : [...tags, HIDDEN_TAG] },
              before: pick(dto, ['Tags']),
            };
          });
          // Blocking the tag for every user is what hides the copy; an already-blocked user is
          // skipped. First, so a failure here leaves no copy tagged without an Undo.
          await deps.jellyfin.blockHiddenTag();
          await writeAll(planned, items);
          undo = { items: [], hidden: [...fix.hide] };
          count = fix.hide.length;
        }
        deps.store.setStatus(id, 'applied', { undo, by: who });
        deps.store.log({
          at: now().toISOString(),
          who,
          action: 'apply',
          finding: id,
          kind: record.kind,
          title: record.title,
          count,
        });
        return deps.store.get(id)!.record;
      });
    },

    async undo(id: string, who: string): Promise<CareRecord> {
      const { record, undo } = take(id);
      if (record.status !== 'applied' || !undo) throw new CareError('not_applied');
      return guarded(id, async () => {
        if (undo.cover) {
          // A cover someone set since is theirs: Undo leaves it.
          const album = await deps.jellyfin.item(undo.cover);
          const now = album?.ImageTags?.['Primary'];
          if (undo.coverTag && now && now !== undo.coverTag) throw new CareError('changed');
          await deps.jellyfin.deleteCover(undo.cover);
        } else if (undo.hidden) {
          const items = await readAll(undo.hidden);
          const planned = undo.hidden.map((hid) => {
            const dto = items.get(hid)!;
            return {
              dto: { ...dto, Tags: (dto.Tags ?? []).filter((t) => t !== HIDDEN_TAG) },
              before: {},
            };
          });
          await writeAll(planned, items);
        } else {
          await undoTags(record, undo);
        }
        deps.store.setStatus(id, 'open');
        deps.store.log({
          at: now().toISOString(),
          who,
          action: 'undo',
          finding: id,
          kind: record.kind,
          title: record.title,
          count: undo.cover ? 1 : (undo.hidden?.length ?? undo.items.length),
        });
        return deps.store.get(id)!.record;
      });
    },

    ignore(id: string, who: string): CareRecord {
      const { record } = take(id);
      if (record.status !== 'open') throw new CareError('not_open');
      deps.store.setStatus(id, 'ignored');
      deps.store.log({
        at: now().toISOString(),
        who,
        action: 'ignore',
        finding: id,
        kind: record.kind,
        title: record.title,
      });
      return deps.store.get(id)!.record;
    },

    restore(id: string, who: string): CareRecord {
      const { record } = take(id);
      if (record.status !== 'ignored') throw new CareError('not_ignored');
      deps.store.setStatus(id, 'open');
      deps.store.log({
        at: now().toISOString(),
        who,
        action: 'restore',
        finding: id,
        kind: record.kind,
        title: record.title,
      });
      return deps.store.get(id)!.record;
    },
  };
}
export type CareService = ReturnType<typeof careService>;
