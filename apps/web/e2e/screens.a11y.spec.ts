import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

import { signInFake } from './lib/fake-jellyfin';

/**
 * Accessibility across every screen on main (F68), signed out and signed in against the Jellyfin
 * stand-in (`lib/fake-jellyfin.ts`) with the e2e hub behind Discover and Requests: axe in both
 * themes and with the browser's text at 200 %, reflow at 320 px, 44 px touch targets on a phone,
 * the keyboard (skip link, focus on a new screen, player shortcuts, the shortcuts list) and reduced
 * motion. The checklist for new screens is docs/accessibility.md.
 */

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];

const SIGNED_OUT = [
  '/',
  '/library',
  '/album/al1',
  '/artist/ar1',
  '/playlist/pl1',
  '/favorites',
  '/search',
  '/queue',
  '/now-playing',
  '/discover',
  '/requests',
  '/settings',
  '/sign-in',
  '/nope',
];

const SIGNED_IN = [
  '/',
  '/library',
  '/library?section=albums',
  '/album/al1',
  '/artist/ar1',
  '/playlist/pl1',
  '/favorites',
  '/search?q=monk',
  '/queue',
  '/now-playing',
  '/discover',
  '/requests',
  '/settings',
];

/** Move inside the app without a reload, so the queue and the player stay as they are. */
async function visit(page: Page, path: string): Promise<void> {
  await page.evaluate((to) => {
    history.pushState({}, '', to);
    dispatchEvent(new PopStateEvent('popstate'));
  }, path);
  await expect(page.locator('main h1').first()).toBeVisible();
  // Lazy screens fetch their data after the heading: let the rows arrive before measuring.
  await expect(page.getByRole('main').getByText('Loading…')).toHaveCount(0);
  await page.waitForTimeout(400);
}

/**
 * The path with the mode override kept: the override is read from the URL on every render, so a
 * path without it would show simple mode's screens at advanced mode's text size.
 */
function inMode(path: string, mode: 'simple' | 'advanced'): string {
  return `${path}${path.includes('?') ? '&' : '?'}mode=${mode}`;
}

async function axe(page: Page, where: string): Promise<string[]> {
  const result = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  return result.violations.map(
    (v) =>
      `${where}: ${v.id} (${v.impact}) ${v.nodes
        .slice(0, 3)
        .map((n) => n.target.join(' '))
        .join(' | ')}`,
  );
}

/** Sign in, then start the second song of the album so the bar, the queue and now playing have one. */
async function signInPlaying(page: Page, query = ''): Promise<void> {
  await signInFake(page, query);
  await visit(page, '/album/al1');
  await page.getByRole('button', { name: 'Play Fluffing a Duck' }).click();
  await expect(page.getByRole('contentinfo', { name: 'Player' })).toContainText('Fluffing a Duck');
}

/** The browser's own text size (Settings › Appearance › Font size), which rem and media queries follow. */
async function textSize(page: Page, percent: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Page.setFontSizes', {
    fontSizes: { standard: (16 * percent) / 100, fixed: (13 * percent) / 100 },
  });
}

/**
 * Content past the viewport's left or right edge: the page, `main`, and every visible box, inside
 * `main` and inside an open menu too. Only a row built to scroll sideways (`data-scroll-x`) may hold
 * boxes past the edge, and only while the row itself stays inside it.
 */
async function overflow(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const root = document.documentElement;
    const width = root.clientWidth;
    const main = document.querySelector('main');
    const out: string[] = [];
    if (root.scrollWidth > width)
      out.push(`page scrolls sideways (${root.scrollWidth} > ${width})`);
    if (main && main.scrollWidth > main.clientWidth)
      out.push(`main is clipped (${main.scrollWidth} > ${main.clientWidth})`);
    for (const el of document.querySelectorAll<HTMLElement>('body *')) {
      const box = el.getBoundingClientRect();
      if (!box.width || (box.right <= width + 1 && box.left >= -1)) continue;
      if (el.closest('.sr-only')) continue;
      if (el.parentElement?.closest('[data-scroll-x]')) continue;
      out.push(
        `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 30)}" spans ${Math.round(box.left)} to ${Math.round(box.right)}`,
      );
    }
    return out.slice(0, 5);
  });
}

/**
 * Words cut off: a visible element holding text of its own (a title, a name, a label, a menu item)
 * whose text is wider than its box, so the end is clipped or an ellipsis. A box squeezed to 0 px
 * counts too.
 */
async function clipped(page: Page, within = 'body'): Promise<string[]> {
  return page.evaluate((scope) => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(`${scope} *`)) {
      if (el.closest('.sr-only, [aria-hidden="true"]')) continue;
      const own = [...el.childNodes]
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent ?? '')
        .join('')
        .trim();
      if (!own || el.getClientRects().length === 0) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || style.overflowX === 'visible') continue;
      // Visually hidden on purpose (the sr-only pattern: clipped to nothing, read by screen readers).
      if (style.clipPath !== 'none' || (style.position === 'absolute' && el.clientWidth <= 1))
        continue;
      if (el.scrollWidth > el.clientWidth + 1)
        out.push(`"${own.slice(0, 30)}" shows ${el.clientWidth} of ${el.scrollWidth} px`);
    }
    return out.slice(0, 12);
  }, within);
}

for (const theme of ['dark', 'light'] as const) {
  test(`${theme}: axe finds nothing on any screen, signed out`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/?theme=${theme}&lang=en`);
    const found: string[] = [];
    for (const path of SIGNED_OUT) {
      await visit(page, path);
      found.push(...(await axe(page, path)));
    }
    expect(found).toEqual([]);
  });

  test(`${theme}: axe finds nothing on any screen, signed in and playing, with a menu, a toast and a dialog open`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await signInPlaying(page, `theme=${theme}`);
    const found: string[] = [];
    for (const path of SIGNED_IN) {
      await visit(page, path);
      found.push(...(await axe(page, path)));
    }
    await visit(page, '/album/al1');
    await page.getByRole('button', { name: 'More options for Sneaky Snitch' }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    found.push(...(await axe(page, 'song menu')));
    await page.keyboard.press('Escape');
    await page.getByRole('main').getByRole('button', { name: 'Add to favourites' }).first().click();
    await expect(page.getByRole('status').filter({ hasText: 'favourites' })).toBeVisible();
    found.push(...(await axe(page, 'toast')));
    await page.keyboard.press('?');
    await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
    found.push(...(await axe(page, 'shortcuts dialog')));
    expect(found).toEqual([]);
  });
}

for (const mode of ['simple', 'advanced'] as const) {
  test(`${mode}: on a phone with the text at 200 %, axe finds nothing, nothing spills sideways and no word is cut off`, async ({
    page,
  }) => {
    await textSize(page, 200);
    await page.setViewportSize({ width: 390, height: 844 });
    await signInPlaying(page, `mode=${mode}&theme=${mode === 'simple' ? 'light' : 'dark'}`);
    const found: string[] = [];
    for (const path of SIGNED_IN) {
      await visit(page, inMode(path, mode));
      found.push(
        ...(await axe(page, path)),
        ...(await overflow(page)).map((o) => `${path}: ${o}`),
        ...(await clipped(page)).map((o) => `${path}: ${o}`),
      );
    }
    // An open song menu is measured too: its items are inside the screen and whole.
    await visit(page, inMode('/album/al1', mode));
    await page.getByRole('button', { name: 'More options for Sneaky Snitch' }).click();
    await expect(page.getByRole('menu')).toBeVisible();
    found.push(
      ...(await axe(page, 'song menu')),
      ...(await overflow(page)).map((o) => `song menu: ${o}`),
      ...(await clipped(page)).map((o) => `song menu: ${o}`),
    );
    await page.keyboard.press('Escape');
    expect(found).toEqual([]);
    // The header and the Ask bar scroll with the screen, so the screen keeps room for itself.
    await expect(page.getByRole('main').getByRole('search')).toHaveCount(1);
  });

  test(`${mode}: at 320 px wide (400 % zoom) and on a desktop at 200 % text, every screen reflows`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await signInPlaying(page, `mode=${mode}`);
    const found: string[] = [];
    for (const path of SIGNED_IN) {
      await visit(page, inMode(path, mode));
      found.push(...(await overflow(page)).map((o) => `320 ${path}: ${o}`));
    }
    // 320 px with the text at 200 % as well: the narrowest phone a reader zooms on.
    await textSize(page, 200);
    for (const path of SIGNED_IN) {
      await visit(page, inMode(path, mode));
      found.push(
        ...(await overflow(page)).map((o) => `320 at 200 % ${path}: ${o}`),
        ...(await clipped(page)).map((o) => `320 at 200 % ${path}: ${o}`),
      );
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const path of SIGNED_IN) {
      await visit(page, inMode(path, mode));
      found.push(...(await overflow(page)).map((o) => `1280 at 200 % ${path}: ${o}`));
    }
    expect(found).toEqual([]);
  });
}

test.describe('on a touch phone', () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const mode of ['simple', 'advanced'] as const) {
    test(`${mode}: every control on every screen is at least 44 × 44 px`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await signInPlaying(page, `mode=${mode}`);
      const small: string[] = [];
      for (const path of [...SIGNED_IN, '/sign-in']) {
        if (path === '/sign-in') await page.goto('/sign-in?lang=en');
        else await visit(page, path);
        const found = await page.evaluate(() =>
          [
            ...document.querySelectorAll<HTMLElement>(
              'a[href], button, select, summary, input:not([type="hidden"]), [role="button"], [role="radio"], [role="tab"]',
            ),
          ]
            .filter((el) => !el.closest('.sr-only') && el.getBoundingClientRect().width > 0)
            .map((el) => {
              // A checkbox's target is the label row around it.
              const target =
                el.matches('input[type="checkbox"]') && el.closest('label')
                  ? (el.closest('label') as HTMLElement)
                  : el;
              const box = target.getBoundingClientRect();
              const inline = getComputedStyle(target).display === 'inline';
              return {
                inline,
                w: Math.round(box.width),
                h: Math.round(box.height),
                name: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30),
              };
            })
            .filter((t) => !t.inline && (t.w < 44 || t.h < 44))
            .map((t) => `${t.name} ${t.w}×${t.h}`),
        );
        small.push(...found.map((f) => `${path}: ${f}`));
      }
      expect(small).toEqual([]);
    });
  }
});

test('the keyboard: skip link, focus on the new screen, player shortcuts, and the shortcuts list', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInPlaying(page);
  const bar = page.getByRole('contentinfo', { name: 'Player' });
  // The first Tab on a page is the skip link; it takes focus to the screen's heading.
  await page.goto('/library?lang=en');
  await expect(page.getByRole('heading', { level: 1, name: 'Library' })).toBeVisible();
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to content' });
  await expect(skip).toBeFocused();
  await expect(skip).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1, name: 'Library' })).toBeFocused();
  // A route change moves focus to the new screen's heading.
  await page.getByRole('complementary').getByRole('link', { name: 'Kitchen' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Kitchen' })).toBeFocused();

  await page.getByRole('button', { name: 'Play Monkeys Spinning Monkeys' }).click();
  await expect(bar).toContainText('Monkeys Spinning Monkeys');
  await expect(bar.getByRole('button', { name: 'Pause' })).toBeVisible();
  // The click left focus on the row's button: Space is the button's, so the song restarts there;
  // from the page itself Space plays and pauses.
  await page.locator('main h1').focus();
  await page.keyboard.press(' ');
  await expect(bar.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  await page.keyboard.press(' ');
  await expect(bar.getByRole('button', { name: 'Pause' })).toBeVisible();
  await page.keyboard.press('n');
  await expect(bar).toContainText('Fluffing a Duck');
  await expect(page.locator('[aria-live="polite"][aria-atomic="true"]')).toHaveText(
    'Now playing Fluffing a Duck by Kevin MacLeod',
  );
  await page.keyboard.press('p');
  await expect(bar).toContainText('Monkeys Spinning Monkeys');
  const volume = bar.getByRole('slider', { name: 'Volume' });
  await page.keyboard.press('m');
  await expect(volume).toHaveValue('0');
  await page.keyboard.press('m');
  await expect(volume).not.toHaveValue('0');
  const position = bar.getByRole('slider', { name: 'Position' });
  await page.keyboard.press('ArrowRight');
  await expect
    .poll(async () => Number(await position.inputValue()), { timeout: 5000 })
    .toBeGreaterThanOrEqual(10);

  // Typing in the Ask bar is typing.
  await page.keyboard.press('Control+k');
  await page.keyboard.type('n m');
  await expect(page.getByRole('combobox')).toHaveValue('n m');
  await expect(bar).toContainText('Monkeys Spinning Monkeys');
  await page.keyboard.press('Escape');

  // ? lists them; Tab stays in the dialog; Escape closes it and focus goes back.
  await page.locator('main h1').focus();
  await page.keyboard.press('?');
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
  }
  // Shortcuts rest while a dialog is open.
  await page.keyboard.press('n');
  await expect(bar).toContainText('Monkeys Spinning Monkeys');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.locator('main h1')).toBeFocused();
});

test('every Tab stop on every screen draws a visible focus indicator', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInPlaying(page);
  const missing: string[] = [];
  for (const path of SIGNED_IN) {
    await visit(page, path);
    await page.locator('main h1').first().focus();
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      const stop = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return null;
        const drawn = (node: Element): boolean => {
          const style = getComputedStyle(node);
          return style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0;
        };
        // The Ask bar draws its ring on the box around the input.
        const visible = drawn(el) || (!!el.parentElement && drawn(el.parentElement));
        const name = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40);
        return { visible, name, inMain: !!el.closest('main') };
      });
      if (!stop || !stop.inMain) break;
      if (!stop.visible) missing.push(`${path}: ${stop.name}`);
    }
  }
  expect(missing).toEqual([]);
});

test('arrow keys move through a long list, one Tab stop for the whole list', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInFake(page);
  await visit(page, '/artist/ar1');
  const songs = page
    .getByRole('main')
    .getByRole('listitem')
    .getByRole('button', { name: /^Play / });
  await songs.first().focus();
  await page.keyboard.press('ArrowDown');
  await expect(songs.nth(1)).toBeFocused();
  await page.keyboard.press('End');
  await expect(songs.last()).toBeFocused();
  await page.keyboard.press('Home');
  await expect(songs.first()).toBeFocused();
  // Every other row's controls are out of the Tab order.
  expect(await songs.evaluateAll((els) => els.filter((el) => el.tabIndex === 0).length)).toBe(1);
});

test('reduced motion: nothing pulses or spins when the system asks for less motion', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/?lang=en');
  const probe = async () =>
    page.evaluate(() => {
      const el = document.createElement('div');
      el.className = 'animate-pulse animate-spin';
      document.body.append(el);
      const style = getComputedStyle(el);
      const out = {
        duration: parseFloat(style.animationDuration),
        count: style.animationIterationCount,
      };
      el.remove();
      return out;
    });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  expect((await probe()).count).toBe('infinite');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await probe();
  expect(reduced.count).toBe('1');
  expect(reduced.duration).toBeLessThan(0.001);
});

/** The visible text of an element is all there: no ellipsis, no clipped end, not squeezed to 0. */
async function whole(locator: Locator): Promise<{ text: string; shown: number; needs: number }> {
  return locator.evaluate((el) => {
    // An inline box has no clientWidth and cannot clip its own text: measure the box it draws.
    const inline = getComputedStyle(el).display === 'inline';
    const drawn = Math.round(el.getBoundingClientRect().width);
    return {
      text: (el.textContent ?? '').trim(),
      shown: inline ? drawn : el.clientWidth,
      needs: inline ? drawn : el.scrollWidth,
    };
  });
}

for (const width of [390, 320] as const) {
  for (const mode of ['simple', 'advanced'] as const) {
    test(`${mode}, ${width} px, text at 200 %: song titles, the player bar and the tabs show every word, with complete names`, async ({
      page,
    }) => {
      await textSize(page, 200);
      await page.setViewportSize({ width, height: 844 });
      await signInPlaying(page, `mode=${mode}`);
      const cut: string[] = [];
      // Song rows, on an album (numbers) and an artist (art, artist line): every line of every
      // row's Play button is whole, and the name still says every word the row shows.
      for (const path of ['/artist/ar1', '/album/al1']) {
        await visit(page, inMode(path, mode));
        const rows = page
          .getByRole('main')
          .getByRole('listitem')
          .getByRole('button', { name: /^(Play|Pause) / });
        await expect(rows).toHaveCount(3);
        for (const row of await rows.all()) {
          for (const line of await row.locator('span').all()) {
            const w = await whole(line);
            if (w.shown < w.needs || w.shown === 0)
              cut.push(`${path} row "${w.text}" ${w.shown}/${w.needs}`);
          }
        }
        if (path === '/artist/ar1')
          await expect(
            page.getByRole('button', {
              name: 'Play Sneaky Snitch, Kevin MacLeod · Monkeys and Other Things',
            }),
          ).toBeVisible();
      }
      // The player bar: the title and the artist are whole and at least a few words wide.
      const bar = page.getByRole('contentinfo', { name: 'Player' });
      for (const name of ['Fluffing a Duck', 'Kevin MacLeod']) {
        const w = await whole(bar.getByText(name, { exact: true }));
        if (w.shown < w.needs || w.shown < 80) cut.push(`bar "${w.text}" ${w.shown}/${w.needs}`);
      }
      await expect(
        bar.getByRole('link', { name: /^Fluffing a Duck, Kevin MacLeod/ }),
      ).toBeVisible();
      // The tabs: every label shown is whole, and every tab's name is its full label.
      const nav = page.getByRole('navigation', { name: 'Navigation' });
      const labels =
        mode === 'advanced'
          ? ['Home', 'Search', 'Library', 'Discover', 'Requests']
          : ['Home', 'Library', 'Discover', 'Requests'];
      for (const label of labels)
        await expect(nav.getByRole('link', { name: label })).toHaveCount(1);
      for (const label of labels) {
        const shown = nav.getByRole('link', { name: label }).getByText(label, { exact: true });
        // A compact bar names its icons with visually hidden labels; the sheet shows the words.
        if (await shown.evaluate((el) => el.classList.contains('sr-only'))) continue;
        const w = await whole(shown);
        if (w.shown < w.needs) cut.push(`tab "${w.text}" ${w.shown}/${w.needs}`);
      }
      expect(await overflow(page)).toEqual([]);
      // At this size the labels do not fit their tabs: More lists every place, in whole words.
      await nav.getByRole('button', { name: 'More places' }).click();
      const sheet = page.getByRole('dialog', { name: 'Go to' });
      for (const label of labels) {
        const w = await whole(sheet.getByRole('link', { name: label }).getByText(label));
        if (w.shown < w.needs || w.shown === 0) cut.push(`sheet "${w.text}" ${w.shown}/${w.needs}`);
      }
      expect(await overflow(page)).toEqual([]);
      expect(cut).toEqual([]);
      await sheet.getByRole('link', { name: 'Library' }).click();
      await expect(sheet).toBeHidden();
      await expect(page.getByRole('heading', { level: 1, name: 'Library' })).toBeVisible();
    });

    test(`${mode}, ${width} px, text at 200 %: a song menu opens inside the screen with every item whole and reachable`, async ({
      page,
    }) => {
      await textSize(page, 200);
      await page.setViewportSize({ width, height: 844 });
      await signInPlaying(page, `mode=${mode}`);
      await visit(page, inMode('/album/al1', mode));
      await page.getByRole('button', { name: 'More options for Sneaky Snitch' }).click();
      const menu = page.getByRole('menu', { name: 'More options for Sneaky Snitch' });
      await expect(menu).toBeVisible();
      const box = await menu.boundingBox();
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(width);
      const items = menu.getByRole('menuitem');
      const names = await items.allInnerTexts();
      expect(names.map((n) => n.trim())).toEqual([
        'Play next',
        'Add to queue',
        'Add to playlist',
        'Add to favourites',
        'Go to artist',
      ]);
      for (const item of await items.all()) {
        await item.scrollIntoViewIfNeeded();
        const b = await item.boundingBox();
        expect(b?.x ?? -1, await item.innerText()).toBeGreaterThanOrEqual(0);
        expect((b?.x ?? 0) + (b?.width ?? 0)).toBeLessThanOrEqual(width);
        // The icon is drawn inside the item.
        expect(await item.locator('svg').boundingBox()).not.toBeNull();
      }
      expect(await clipped(page)).toEqual([]);
      // The last item is reachable and does its job.
      await items.last().click();
      await expect(page.getByRole('heading', { level: 1, name: 'Kevin MacLeod' })).toBeVisible();
    });
  }
}

test('no single-key player shortcut fires while a song menu is open', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInPlaying(page);
  const bar = page.getByRole('contentinfo', { name: 'Player' });
  const volume = bar.getByRole('slider', { name: 'Volume' });
  const before = await volume.inputValue();
  await visit(page, '/album/al1');
  await page.getByRole('button', { name: 'More options for Sneaky Snitch' }).click();
  await expect(page.getByRole('menu')).toBeVisible();
  for (const key of ['n', 'p', 'm', 'ArrowRight', 'ArrowLeft', '?']) {
    await page.keyboard.press(key);
    await expect(page.getByRole('menu')).toBeVisible();
  }
  await expect(bar).toContainText('Fluffing a Duck');
  await expect(volume).toHaveValue(before);
  await expect(bar.getByRole('button', { name: 'Pause' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  // With the menu closed they work again.
  await page.keyboard.press('n');
  await expect(bar).toContainText('Sneaky Snitch');
});

test('a song menu paints over the rows below it, and every item takes its own click', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInPlaying(page);
  await visit(page, '/album/al1');
  await page.getByRole('button', { name: 'More options for Monkeys Spinning Monkeys' }).click();
  const menu = page.getByRole('menu');
  await expect(menu).toBeVisible();
  for (const item of await menu.getByRole('menuitem').all()) {
    const hit = await item.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return !!top && el.contains(top);
    });
    expect(hit, await item.innerText()).toBe(true);
  }
});

test.describe('on a touch phone with the text at 200 %', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('a tap on the dimmed screen behind a menu sheet closes it and reaches nothing underneath', async ({
    page,
  }) => {
    await textSize(page, 200);
    await page.setViewportSize({ width: 390, height: 844 });
    await signInPlaying(page);
    await visit(page, '/album/al1');
    const bar = page.getByRole('contentinfo', { name: 'Player' });
    const under = page.getByRole('button', { name: 'Play Monkeys Spinning Monkeys' });
    const box = await under.boundingBox();
    await page.getByRole('button', { name: 'More options for Sneaky Snitch' }).tap();
    const menu = page.getByRole('menu');
    await expect(menu).toHaveAttribute('data-placement', 'sheet');
    const sheet = await menu.boundingBox();
    // The row's middle is above the sheet, behind the dimmed screen.
    expect((box?.y ?? 0) + (box?.height ?? 0) / 2).toBeLessThan(sheet?.y ?? 0);
    await page.touchscreen.tap((box?.x ?? 0) + 20, (box?.y ?? 0) + (box?.height ?? 0) / 2);
    await expect(menu).toHaveCount(0);
    await page.waitForTimeout(500);
    await expect(bar).toContainText('Fluffing a Duck');
  });
});

/**
 * Words broken inside themselves within `scope`: a word whose letters sit on two lines. A word
 * wider than the whole scope on its own may break (the last resort); any other break is a finding.
 */
async function brokenWords(scope: Locator): Promise<string[]> {
  return scope.evaluate((root) => {
    const out: string[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest('.sr-only, [aria-hidden="true"]')) continue;
      for (const match of (node.textContent ?? '').matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const parts = [...range.getClientRects()].filter((r) => r.width > 0);
        if (new Set(parts.map((r) => Math.round(r.top))).size < 2) continue;
        // The room a word may claim is the whole dialog or list, not a column squeezed beside art.
        const style = getComputedStyle(root);
        const room =
          root.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const needs = parts.reduce((sum, r) => sum + r.width, 0);
        if (needs > room + 1) continue;
        out.push(`"${match[0]}" breaks across lines (needs ${Math.round(needs)} of ${room} px)`);
      }
    }
    return out.slice(0, 8);
  });
}

/**
 * A dialog or sheet fits the screen and every control in it can be reached: scrolled to, it sits
 * inside the screen and takes a click there. Its words are whole, and none breaks inside itself.
 */
async function dialogFits(page: Page, dialog: Locator, where: string): Promise<string[]> {
  await expect(dialog).toBeVisible();
  const out: string[] = [];
  const view = page.viewportSize() ?? { width: 0, height: 0 };
  const box = await dialog.boundingBox();
  if (
    !box ||
    box.x < -1 ||
    box.y < -1 ||
    box.x + box.width > view.width + 1 ||
    box.y + box.height > view.height + 1
  )
    out.push(
      `${where}: the dialog spans ${Math.round(box?.x ?? 0)}–${Math.round((box?.x ?? 0) + (box?.width ?? 0))} × ${Math.round(box?.y ?? 0)}–${Math.round((box?.y ?? 0) + (box?.height ?? 0))} in ${view.width} × ${view.height}`,
    );
  for (const control of await dialog
    .locator('button, a[href], input, textarea, select, [role="radio"]')
    .all()) {
    await control.scrollIntoViewIfNeeded();
    const reached = await control.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
      const top = document.elementFromPoint(x, y);
      return (
        !!top && (el.contains(top) || (el as HTMLElement & { labels?: NodeList }).labels?.length)
      );
    });
    if (!reached) {
      const name = (await control.getAttribute('aria-label')) ?? (await control.innerText());
      out.push(`${where}: "${name.trim().slice(0, 30)}" cannot be reached`);
    }
  }
  out.push(
    ...(await overflow(page)).map((o) => `${where}: ${o}`),
    ...(await clipped(page, '[role="dialog"]')).map((o) => `${where}: ${o}`),
    ...(await brokenWords(dialog)).map((o) => `${where}: ${o}`),
  );
  return out;
}

const SIZES = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
  { width: 320, height: 640 },
] as const;

for (const size of SIZES) {
  for (const mode of ['simple', 'advanced'] as const) {
    test(`${mode}, ${size.width} × ${size.height}, text at 200 %: every dialog and sheet fits the screen, and every control in it can be reached`, async ({
      page,
    }) => {
      await textSize(page, 200);
      await page.setViewportSize(size);
      await signInPlaying(page, `mode=${mode}`);
      const found: string[] = [];
      const close = async (dialog: Locator): Promise<void> => {
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
      };

      await visit(page, inMode('/settings', mode));
      await page.locator('main h1').focus();
      await page.keyboard.press('?');
      const shortcuts = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
      found.push(...(await dialogFits(page, shortcuts, 'shortcuts')));
      await close(shortcuts);

      await visit(page, inMode('/now-playing', mode));
      await page.getByRole('main').getByRole('button', { name: /^Mood/ }).click();
      const mood = page.getByRole('dialog', { name: 'Your mood right now' });
      found.push(...(await dialogFits(page, mood, 'mood')));
      await close(mood);

      await visit(page, inMode('/album/al1', mode));
      await page.getByRole('button', { name: 'More options for Sneaky Snitch' }).click();
      await page.getByRole('menuitem', { name: 'Add to playlist' }).click();
      const addTo = page.getByRole('dialog', { name: 'Add to playlist' });
      found.push(...(await dialogFits(page, addTo, 'add to playlist')));
      await addTo.getByRole('button', { name: 'New playlist' }).click();
      const create = page.getByRole('dialog', { name: 'Create playlist' });
      found.push(...(await dialogFits(page, create, 'new playlist')));
      await close(create);

      await visit(page, inMode('/playlist/pl1', mode));
      for (const [item, name] of [
        ['Rename', 'Rename'],
        ['Delete playlist', 'Delete playlist'],
      ] as const) {
        await page.getByRole('main').getByRole('button', { name: 'More', exact: true }).click();
        await page.getByRole('menuitem', { name: item }).click();
        const dialog = page.getByRole('dialog', { name });
        found.push(...(await dialogFits(page, dialog, item)));
        await close(dialog);
      }

      const more = page
        .getByRole('navigation', { name: 'Navigation' })
        .getByRole('button', { name: 'More places' });
      if (await more.isVisible()) {
        await more.click();
        const places = page.getByRole('dialog', { name: 'Go to' });
        found.push(...(await dialogFits(page, places, 'places')));
        await close(places);
      }
      expect(found).toEqual([]);
    });

    test(`${mode}, ${size.width} × ${size.height}, text at 200 %: the Ask results open inside the visible screen, clear of the player bar, in whole words`, async ({
      page,
    }) => {
      await textSize(page, 200);
      await page.setViewportSize(size);
      await signInPlaying(page, `mode=${mode}`);
      await visit(page, inMode('/library', mode));
      const box = page.getByRole('combobox');
      await box.click();
      await box.fill('Monkeys');
      const list = page.getByRole('listbox');
      await expect(list.getByRole('option').first()).toBeVisible();
      const found: string[] = [];
      const view = page.viewportSize() ?? { width: 0, height: 0 };
      const shape = await list.boundingBox();
      if (!shape) throw new Error('no list');
      if (shape.y < 0) found.push(`the list starts ${Math.round(-shape.y)} px above the top`);
      if (shape.y + shape.height > view.height + 1)
        found.push(
          `the list runs ${Math.round(shape.y + shape.height - view.height)} px past the bottom`,
        );
      if (shape.x < 0 || shape.x + shape.width > view.width)
        found.push(`the list spans ${Math.round(shape.x)} to ${Math.round(shape.x + shape.width)}`);
      // Every option, scrolled to, is on the screen and on top: not under the player bar or the tabs.
      for (const option of await list.getByRole('option').all()) {
        await option.scrollIntoViewIfNeeded();
        const reached = await option.evaluate((el) => {
          const b = el.getBoundingClientRect();
          const x = b.left + b.width / 2;
          const y = b.top + Math.min(b.height / 2, 12);
          if (y < 0 || y > innerHeight) return false;
          const top = document.elementFromPoint(x, y);
          return !!top && el.contains(top);
        });
        if (!reached)
          found.push(`option "${(await option.innerText()).slice(0, 30)}" cannot be reached`);
      }
      found.push(...(await brokenWords(list)), ...(await clipped(page, '[role="listbox"]')));
      expect(found).toEqual([]);
    });
  }
}

test('a radio group is one Tab stop; the arrows, Home and End move and choose', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInFake(page);
  for (const [path, name] of [
    ['/settings', 'Language'],
    ['/library', 'Library section'],
  ] as const) {
    await visit(page, path);
    // Held by a mark, not its name: the language group renames itself as it switches.
    await page
      .getByRole('radiogroup', { name })
      .first()
      .evaluate((el) => el.setAttribute('data-e2e', 'group'));
    const group = page.locator('[data-e2e="group"]');
    const radios = group.getByRole('radio');
    const count = await radios.count();
    expect(count).toBeGreaterThan(1);
    // One Tab stop per group, the chosen option.
    expect(await radios.evaluateAll((els) => els.filter((el) => el.tabIndex === 0).length)).toBe(1);
    const checked = group.getByRole('radio', { checked: true });
    await checked.focus();
    const start = await radios.evaluateAll((els) =>
      els.findIndex((el) => el.getAttribute('aria-checked') === 'true'),
    );
    await page.keyboard.press('ArrowRight');
    const next = radios.nth((start + 1) % count);
    await expect(next).toBeFocused();
    await expect(next).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('ArrowLeft');
    await expect(radios.nth(start)).toBeFocused();
    await expect(radios.nth(start)).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('End');
    await expect(radios.last()).toBeFocused();
    await expect(radios.last()).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('ArrowRight');
    await expect(radios.first()).toBeFocused();
    await expect(radios.first()).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('End');
    await page.keyboard.press('Home');
    await expect(radios.first()).toBeFocused();
    await expect(radios.first()).toHaveAttribute('aria-checked', 'true');
    // Tab leaves the group: the next stop is not another option of it.
    await page.keyboard.press('Tab');
    expect(await group.evaluate((el) => el.contains(document.activeElement))).toBe(false);
  }
});

test('arrow keys move through the album song list, one Tab stop for the whole list', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInFake(page);
  await visit(page, '/album/al1');
  const songs = page
    .getByRole('main')
    .getByRole('listitem')
    .getByRole('button', { name: /^Play / });
  await expect(songs).toHaveCount(3);
  expect(await songs.evaluateAll((els) => els.filter((el) => el.tabIndex === 0).length)).toBe(1);
  await songs.first().focus();
  await page.keyboard.press('ArrowDown');
  await expect(songs.nth(1)).toBeFocused();
  await page.keyboard.press('End');
  await expect(songs.last()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(songs.nth(1)).toBeFocused();
  await page.keyboard.press('Home');
  await expect(songs.first()).toBeFocused();
  // The row's other controls go along: from a menu button, ↓ lands on the next row's menu button.
  const menus = page.getByRole('main').getByRole('button', { name: /^More options for / });
  await menus.first().focus();
  await page.keyboard.press('ArrowDown');
  await expect(menus.nth(1)).toBeFocused();
  // The last row used is the list's Tab stop.
  expect(await songs.evaluateAll((els) => els.map((el) => el.tabIndex))).toEqual([-1, 0, -1]);
});

test('Show error log moves focus to the log, not the page', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInFake(page);
  await visit(page, '/settings');
  const show = page.getByRole('button', { name: 'Show error log' });
  await show.focus();
  await page.keyboard.press('Enter');
  const heading = page.getByRole('heading', { level: 3, name: /problem|No problems/ });
  await expect(heading).toBeFocused();
  // Refresh lands there too.
  await page
    .getByRole('region', { name: 'Error log' })
    .getByRole('button', { name: 'Refresh' })
    .click();
  await expect(heading).toBeFocused();
});

test('focus goes back to what opened a dialog however it closes: Escape, the close button or a click outside', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signInPlaying(page);
  await visit(page, '/settings');
  const opener = page.getByRole('main').getByRole('button', { name: 'Keyboard shortcuts' });
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  for (const how of ['escape', 'button', 'outside'] as const) {
    await opener.click();
    await expect(dialog).toBeVisible();
    if (how === 'escape') await page.keyboard.press('Escape');
    if (how === 'button') await dialog.getByRole('button', { name: 'Close' }).click();
    if (how === 'outside') await page.mouse.click(4, 4);
    await expect(dialog).toHaveCount(0);
    await expect(opener, how).toBeFocused();
  }
  // A dialog over a playing screen keeps its focus while the song ticks, and gives it back.
  await visit(page, '/now-playing');
  const mood = page.getByRole('main').getByRole('button', { name: /^Mood/ });
  await mood.click();
  const panel = page.getByRole('dialog', { name: 'Your mood right now' });
  const first = panel.getByRole('checkbox');
  await expect(first).toBeFocused();
  await page.waitForTimeout(1500);
  await expect(first).toBeFocused();
  await page.mouse.click(4, 4);
  await expect(panel).toHaveCount(0);
  await expect(mood).toBeFocused();
});
