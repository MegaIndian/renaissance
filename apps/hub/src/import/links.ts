/**
 * Public playlist and album pages (F79, ADR 0038), read server-side with no account and no key:
 *
 * - Spotify: the embed page `https://open.spotify.com/embed/<playlist|album>/<id>`, whose
 *   `__NEXT_DATA__` JSON lists the tracks (title, artists, duration). oEmbed only gives the name,
 *   and the Web API needs a client token, so neither is used. The embed lists at most 100 songs.
 * - Apple Music: the public page `https://music.apple.com/<store>/<playlist|album>/<id>`, whose
 *   `serialized-server-data` JSON holds the track list (title, artist, duration); an album's
 *   schema.org JSON-LD is the fallback. The Apple Music API needs a developer token, so not that.
 *
 * Server-side request forgery: the address is built from the parsed id (`parseMusicLink`), never
 * taken from the pasted text; only `https://open.spotify.com` and `https://music.apple.com` are
 * ever fetched, a redirect is followed only to those hosts (at most twice), the answer must be
 * HTML and is read up to 4 MB, and the whole fetch gives up after 10 seconds.
 */
import type { ImportEntry, MusicLink } from '@renaissance/core/import-anything';
import { MAX_ENTRIES } from '@renaissance/core/import-anything';

import type { Fetch } from '../http.js';

export const LINK_HOSTS = new Set(['open.spotify.com', 'music.apple.com']);
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;
export const LINK_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 2;

export class LinkError extends Error {
  constructor(readonly reason: 'link_not_found' | 'link_failed') {
    super(reason);
    this.name = 'LinkError';
  }
}

/** The one address the hub fetches for a link. */
export function pageUrl(link: MusicLink): string {
  if (link.service === 'spotify') return `https://open.spotify.com/embed/${link.kind}/${link.id}`;
  return `https://music.apple.com/${link.storefront ?? 'us'}/${link.kind}/${link.id}`;
}

/** True for an address the hub may fetch: https, an allowed host, the default port, no login. */
export function allowedUrl(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    LINK_HOSTS.has(url.hostname) &&
    url.port === '' &&
    !url.username &&
    !url.password
  );
}

/** GET one allowed page as text, following same-host redirects only, with a size and time cap. */
export async function fetchPage(
  start: string,
  doFetch: Fetch,
  timeoutMs = LINK_TIMEOUT_MS,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let url = new URL(start);
    for (let hop = 0; ; hop++) {
      if (!allowedUrl(url)) throw new LinkError('link_failed');
      const res = await doFetch(url.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { accept: 'text/html', 'accept-language': 'en' },
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel();
        if (!location || hop >= MAX_REDIRECTS) throw new LinkError('link_failed');
        url = new URL(location, url);
        continue;
      }
      if (res.status === 404 || res.status === 410) {
        await res.body?.cancel();
        throw new LinkError('link_not_found');
      }
      if (!res.ok || !(res.headers.get('content-type') ?? '').includes('text/html')) {
        await res.body?.cancel();
        throw new LinkError('link_failed');
      }
      const declared = Number(res.headers.get('content-length') ?? '0');
      if (declared > MAX_PAGE_BYTES) {
        await res.body?.cancel();
        throw new LinkError('link_failed');
      }
      return await readCapped(res, MAX_PAGE_BYTES);
    }
  } catch (error) {
    if (error instanceof LinkError) throw error;
    throw new LinkError('link_failed');
  } finally {
    clearTimeout(timer);
  }
}

async function readCapped(res: Response, cap: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel();
      throw new LinkError('link_failed');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** The JSON inside `<script ... id="<id>" ...>`, or undefined. Attribute order does not matter. */
export function scriptJson(html: string, id: string): unknown {
  let from = 0;
  for (;;) {
    const open = html.indexOf('<script', from);
    if (open < 0) return undefined;
    const tagEnd = html.indexOf('>', open);
    if (tagEnd < 0) return undefined;
    const tag = html.slice(open, tagEnd);
    from = tagEnd + 1;
    const attrs = `${tag.replace(/\s+/g, ' ')}>`;
    if (![` id="${id}"`, ` id='${id}'`, ` id=${id} `, ` id=${id}>`].some((a) => attrs.includes(a)))
      continue;
    const close = html.indexOf('</script>', tagEnd);
    if (close < 0) return undefined;
    try {
      return JSON.parse(html.slice(tagEnd + 1, close)) as unknown;
    } catch {
      return undefined;
    }
  }
}

export interface PageList {
  name?: string;
  entries: ImportEntry[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;

function entry(title: string, artist: string, durationMs?: number, album?: string): ImportEntry {
  const e: ImportEntry = {
    kind: 'song',
    title: title.slice(0, 200),
    artist: artist.slice(0, 200),
    confidence: 1,
  };
  if (album) e.album = album.slice(0, 200);
  if (durationMs) e.durationMs = durationMs;
  return e;
}

/** Spotify's embed page: `props.pageProps.state.data.entity`. */
export function parseSpotifyEmbed(html: string): PageList | null {
  const data = scriptJson(html, '__NEXT_DATA__') as
    { props?: { pageProps?: { state?: { data?: { entity?: unknown } } } } } | undefined;
  const entity = data?.props?.pageProps?.state?.data?.entity as
    { type?: unknown; name?: unknown; title?: unknown; trackList?: unknown } | undefined;
  if (!entity || !Array.isArray(entity.trackList)) return null;
  const name = (str(entity.name) || str(entity.title)).slice(0, 200);
  const album = entity.type === 'album' ? name : undefined;
  const entries: ImportEntry[] = [];
  for (const item of entity.trackList.slice(0, MAX_ENTRIES) as Record<string, unknown>[]) {
    const title = str(item?.title);
    // Spotify joins several artists with ", " and a no-break space.
    const artist = str(item?.subtitle);
    if (title) entries.push(entry(title, artist, num(item?.duration), album));
  }
  return { ...(name ? { name } : {}), entries };
}

interface AppleSection {
  itemKind?: unknown;
  id?: unknown;
  items?: unknown;
}

/** Apple Music's page: the `track-list` section of `serialized-server-data`, else JSON-LD. */
export function parseAppleMusicPage(html: string): PageList | null {
  const data = scriptJson(html, 'serialized-server-data') as
    { data?: { data?: { sections?: AppleSection[] } }[] } | undefined;
  const sections = data?.data?.[0]?.data?.sections;
  const ld = jsonLd(html);
  const name = str(ld?.name).slice(0, 200);
  const album = ld?.['@type'] === 'MusicAlbum' ? name : undefined;
  if (Array.isArray(sections)) {
    const list = sections.find(
      (s) => s.itemKind === 'trackLockup' && str(s.id).startsWith('track-list'),
    );
    if (list && Array.isArray(list.items)) {
      const entries: ImportEntry[] = [];
      for (const item of list.items.slice(0, MAX_ENTRIES) as Record<string, unknown>[]) {
        const title = str(item?.title);
        if (title) entries.push(entry(title, str(item?.artistName), num(item?.duration), album));
      }
      return { ...(name ? { name } : {}), entries };
    }
  }
  // The fallback: an album's JSON-LD lists the songs, and the album's artist stands for each.
  if (ld && Array.isArray(ld.tracks)) {
    const artist = Array.isArray(ld.byArtist)
      ? ld.byArtist
          .map((a) => str((a as { name?: unknown })?.name))
          .filter(Boolean)
          .join(', ')
      : '';
    const entries = (ld.tracks as Record<string, unknown>[])
      .slice(0, MAX_ENTRIES)
      .map((t) => str(t?.name))
      .filter(Boolean)
      .map((title) => entry(title, artist, undefined, album));
    return { ...(name ? { name } : {}), entries };
  }
  return null;
}

function jsonLd(html: string): Record<string, unknown> | undefined {
  for (const id of ['schema:music-album', 'schema:music-playlist']) {
    const value = scriptJson(html, id);
    if (value && typeof value === 'object') return value as Record<string, unknown>;
  }
  return undefined;
}

/** Fetch and read one link; `LinkError` when the page is not there or not readable. */
export async function readLink(link: MusicLink, doFetch: Fetch): Promise<PageList> {
  const html = await fetchPage(pageUrl(link), doFetch);
  const list = link.service === 'spotify' ? parseSpotifyEmbed(html) : parseAppleMusicPage(html);
  if (!list || list.entries.length === 0) throw new LinkError('link_not_found');
  return list;
}
