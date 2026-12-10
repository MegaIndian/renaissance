import { describe, expect, it } from 'vitest';

import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  addCatalog,
  catalogs,
  createI18n,
  hasCatalog,
  isNamespace,
  namespaces,
  supportedLanguages,
} from '../src/i18n/index';

function keysOf(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null
      ? keysOf(v as Record<string, unknown>, `${prefix}${k}.`)
      : [`${prefix}${k}`],
  );
}

describe('i18n catalogs', () => {
  it('gu has every key en has, in the same namespace', () => {
    for (const ns of namespaces) {
      expect(keysOf(catalogs.gu[ns]).sort(), ns).toEqual(keysOf(catalogs.en[ns]).sort());
    }
  });

  it('each key lives in one namespace, and every file on disk is a namespace', () => {
    const seen = new Map<string, string>();
    for (const ns of namespaces) {
      for (const key of keysOf(catalogs.en[ns])) {
        expect(seen.get(key), `${key} is in ${seen.get(key)} and ${ns}`).toBeUndefined();
        seen.set(key, ns);
      }
    }
    for (const lng of supportedLanguages) {
      const dir = fileURLToPath(new URL(`../src/i18n/locales/${lng}/`, import.meta.url));
      const files = readdirSync(dir).map((f) => f.replace(/\.json$/, ''));
      expect(files.sort()).toEqual([...namespaces].sort());
      expect(files.every(isNamespace)).toBe(true);
    }
    expect(isNamespace('translation')).toBe(false);
  });

  it('translates in both languages; a catalog can also arrive after the instance exists', () => {
    expect(createI18n('en').t('nav.home')).toBe('Home');
    expect(createI18n('gu', { catalogs }).t('nav.home')).toBe('હોમ');
    // English only until Gujarati is added: the fallback shows English, then the real strings.
    const late = createI18n('gu');
    expect(hasCatalog(late, 'gu', 'shell')).toBe(false);
    expect(late.t('nav.home')).toBe('Home');
    addCatalog(late, 'gu', 'shell', catalogs.gu.shell);
    expect(hasCatalog(late, 'gu', 'shell')).toBe(true);
    expect(late.t('nav.home')).toBe('હોમ');
  });

  it('builds English shell in; a screen namespace resolves with its full key once added', () => {
    const late = createI18n('en');
    expect(hasCatalog(late, 'en', 'shell')).toBe(true);
    expect(hasCatalog(late, 'en', 'settings')).toBe(false);
    expect(late.t('settings.title')).toBe('settings.title');
    addCatalog(late, 'en', 'settings', catalogs.en.settings);
    expect(late.t('settings.title')).toBe('Settings');
    // A namespace can also be passed at creation, as mobile does with every one.
    expect(
      createI18n('en', { catalogs: { en: { home: catalogs.en.home } } }).t('home.recent'),
    ).toBe('Recently played');
  });

  it('interpolates names in Latin letters', () => {
    const gu = createI18n('gu', { catalogs });
    expect(
      gu.t('home.greetingWithName', { greeting: gu.t('home.greetingEvening'), name: 'Sahil' }),
    ).toBe('શુભ સાંજ, Sahil');
  });

  it('groups counts for the language, Latin digits in both, and still picks the plural form', () => {
    const en = createI18n('en', { catalogs });
    expect(en.t('library.tracksCount', { count: 20000 })).toBe('20,000 songs');
    expect(en.t('library.tracksCount', { count: 1 })).toBe('1 song');
    expect(en.t('library.syncing', { done: 12000, total: 20000, kind: 'songs' })).toContain(
      '12,000',
    );
    const gu = createI18n('gu', { catalogs });
    expect(gu.t('library.albumsCount', { count: 2000000 })).toContain('20,00,000');
    expect(gu.t('library.artistsCount', { count: 1 })).toContain('1 ');
    expect(en.t('library.yearTracks', { year: 2014 })).not.toContain('2,014');
  });
});
