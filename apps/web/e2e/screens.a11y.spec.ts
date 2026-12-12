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
async function clipped(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('body *')) {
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
  });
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
