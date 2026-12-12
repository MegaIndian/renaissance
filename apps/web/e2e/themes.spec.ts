import { expect, test } from '@playwright/test';

/** F74: a theme applied in Settings is on the page from the first paint of the next visit. */
test('an applied theme survives a reload and is set before the app renders', async ({ page }) => {
  await page.goto('/settings?theme=dark');
  const themes = page.getByRole('group', { name: 'Themes' });
  await themes.getByRole('radio', { name: /High contrast/ }).check();
  await page.getByRole('button', { name: 'Apply' }).click();
  const background = () =>
    page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--background').trim(),
    );
  expect(await background()).toBe('#000000');

  // Record the variable at the moment #root first gets content, before any screen code runs.
  await page.addInitScript(() => {
    new MutationObserver((_, observer) => {
      const root = document.getElementById('root');
      if (!root?.firstChild) return;
      (window as unknown as { firstPaintBg: string }).firstPaintBg = getComputedStyle(
        document.documentElement,
      )
        .getPropertyValue('--background')
        .trim();
      observer.disconnect();
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto('/?theme=dark');
  await page.locator('#root > *').first().waitFor();
  expect(
    await page.evaluate(() => (window as unknown as { firstPaintBg: string }).firstPaintBg),
  ).toBe('#000000');
  expect(await background()).toBe('#000000');
});
