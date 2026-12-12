import { defaultSettings } from '@renaissance/core';
import { catalogs, hasCatalog, namespaces } from '@renaissance/core/i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  catalogSource,
  detectLanguage,
  fetchCatalog,
  hasStrings,
  i18n,
  loadStrings,
  setLanguage,
  settleStrings,
  STRINGS_WAIT_MS,
  withStrings,
} from './i18n';
import { offlineStore } from './offline';
import { applyDocumentAttributes, effectiveMode } from './settings';
import { toastStore } from './toast';

const realLoad = catalogSource.load;

describe('language detection', () => {
  it('prefers the URL, then storage, then the browser, and falls back to English', () => {
    expect(detectLanguage('?lang=gu', 'en', 'en-US')).toBe('gu');
    expect(detectLanguage('', 'gu', 'en-US')).toBe('gu');
    expect(detectLanguage('', null, 'gu-IN')).toBe('gu');
    expect(detectLanguage('', null, 'fr-FR')).toBe('en');
    expect(detectLanguage('?lang=xx', 'yy', 'zz')).toBe('en');
  });

  afterEach(async () => {
    catalogSource.load = realLoad;
    await setLanguage('en');
    toastStore.set(null);
  });

  it('html lang, the strings and the stored choice change together once the Gujarati chunk is in', async () => {
    expect(document.documentElement.lang).toBe(i18n.language);
    // Hold the strings back: nothing changes until they land, so no English is spoken under lang="gu".
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    catalogSource.load = (language, namespace) => held.then(() => realLoad(language, namespace));
    const switched = setLanguage('gu');
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem('renaissance.language')).not.toBe('gu');
    expect(i18n.t('nav.home')).toBe('Home');
    release();
    await expect(switched).resolves.toBe(true);
    expect(document.documentElement.lang).toBe('gu');
    expect(localStorage.getItem('renaissance.language')).toBe('gu');
    expect(i18n.t('nav.home')).toBe('હોમ');
    await setLanguage('en');
    expect(document.documentElement.lang).toBe('en');
    expect(i18n.t('nav.home')).toBe('Home');
    // Already loaded: switching back is immediate.
    void setLanguage('gu');
    expect(i18n.t('nav.home')).toBe('હોમ');
    expect(document.documentElement.lang).toBe('gu');
  });

  it('a chunk that cannot be fetched leaves lang, strings and the stored choice alone and says so once', async () => {
    catalogSource.load = () => Promise.reject(new TypeError('Failed to fetch'));
    // An earlier test fetched the catalog: drop it so this switch has to fetch and fails.
    for (const ns of namespaces) {
      if (hasCatalog(i18n, 'gu', ns)) i18n.removeResourceBundle('gu', ns);
    }
    await setLanguage('en');
    localStorage.setItem('renaissance.language', 'en');
    const result = setLanguage('gu');
    await expect(result).resolves.toBe(false);
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem('renaissance.language')).toBe('en');
    expect(i18n.t('nav.home')).toBe('Home');
    expect(toastStore.get()?.message).toBe('That did not work. Try again.');
    expect(toastStore.get()?.tone).toBe('danger');
  });
});

describe('strings per screen', () => {
  afterEach(async () => {
    await setLanguage('en');
  });

  it('a screen and its namespaces arrive together, and a switch brings every namespace in use', async () => {
    // The test setup loaded English for every namespace; drop one to load it as a screen would.
    i18n.removeResourceBundle('en', 'requests');
    expect(hasStrings(['requests'])).toBe(false);
    expect(i18n.t('requests.retry')).toBe('requests.retry');
    const screen = await withStrings(() => Promise.resolve({ name: 'Requests' }), ['requests'])();
    expect(screen.name).toBe('Requests');
    expect(hasStrings(['requests'])).toBe(true);
    expect(i18n.t('requests.retry')).not.toBe('requests.retry');
    // Gujarati for it (and the rest in use) arrives before the switch shows.
    await expect(setLanguage('gu')).resolves.toBe(true);
    expect(hasStrings(['requests', 'shell', 'settings'], 'gu')).toBe(true);
    expect(i18n.t('nav.home')).toBe('હોમ');
    // Loaded in Gujarati now: a screen asked for again resolves at once from what is there.
    await loadStrings(['requests']);
    expect(hasStrings(['requests'])).toBe(true);
  });
});

describe('strings that do not come', () => {
  afterEach(async () => {
    offlineStore.set({ manual: false, unreachable: false });
    vi.useRealTimers();
    catalogSource.load = realLoad;
    i18n.addResourceBundle('en', 'requests', catalogs.en.requests, true, true);
    i18n.addResourceBundle('gu', 'requests', catalogs.gu.requests, true, true);
    await setLanguage('en');
  });

  it('online, a catalog that fails fails the screen, as before', async () => {
    i18n.removeResourceBundle('en', 'requests');
    catalogSource.load = () => Promise.reject(new Error('en/requests: HTTP 404'));
    await expect(settleStrings(['requests'])).rejects.toThrow('HTTP 404');
  });

  it('offline, a catalog that never answers holds a screen only for a short wait, then it shows with the keys', async () => {
    offlineStore.set({ manual: true, unreachable: false });
    i18n.removeResourceBundle('en', 'requests');
    catalogSource.load = () => new Promise(() => undefined);
    vi.useFakeTimers();
    let shown = false;
    void withStrings(() => Promise.resolve({ name: 'Requests' }), ['requests'])().then(() => {
      shown = true;
    });
    await vi.advanceTimersByTimeAsync(STRINGS_WAIT_MS - 100);
    expect(shown).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(shown).toBe(true);
    expect(i18n.t('requests.retry')).toBe('requests.retry');
  });

  it('offline, Gujarati that cannot be fetched falls back to English', async () => {
    await setLanguage('gu');
    offlineStore.set({ manual: true, unreachable: false });
    i18n.removeResourceBundle('gu', 'requests');
    catalogSource.load = (language, namespace) =>
      language === 'gu'
        ? Promise.reject(new TypeError('Failed to fetch'))
        : realLoad(language, namespace);
    await expect(settleStrings(['requests'])).resolves.toBeUndefined();
    expect(i18n.t('requests.retry')).not.toBe('requests.retry');
    expect(i18n.t('requests.retry')).toBe(i18n.t('requests.retry', { lng: 'en' }));
  });
});

describe('catalog files', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches one JSON file per language and namespace from where the build put them', async () => {
    const fetchMock = vi.fn((url: string) =>
      Promise.resolve(
        url.endsWith('/gu/queue.json')
          ? new Response(JSON.stringify(catalogs.gu.queue), { status: 200 })
          : new Response('missing', { status: 404 }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchCatalog('gu', 'queue')).resolves.toEqual(catalogs.gu.queue);
    expect(fetchMock).toHaveBeenCalledWith('/i18n/gu/queue.json');
    await expect(fetchCatalog('en', 'queue')).rejects.toThrow('en/queue: HTTP 404');
  });
});

describe('document attributes', () => {
  it('defaults to simple mode and the system theme; the URL overrides for one visit', () => {
    expect(applyDocumentAttributes(defaultSettings, '')).toEqual({
      mode: 'simple',
      theme: 'system',
    });
    expect(document.documentElement.dataset['mode']).toBe('simple');
    expect(document.documentElement.dataset['theme']).toBeUndefined();
    expect(applyDocumentAttributes(defaultSettings, '?theme=light&mode=advanced')).toEqual({
      mode: 'advanced',
      theme: 'light',
    });
    expect(document.documentElement.dataset['theme']).toBe('light');
    expect(
      applyDocumentAttributes({ ...defaultSettings, mode: 'advanced', theme: 'dark' }, ''),
    ).toEqual({
      mode: 'advanced',
      theme: 'dark',
    });
    expect(effectiveMode({ ...defaultSettings, mode: 'advanced' }, '?mode=simple')).toBe('simple');
    expect(effectiveMode(defaultSettings, '?mode=bogus')).toBe('simple');
  });
});
