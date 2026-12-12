import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { renderWithI18n } from '../test/render';
import { TabBar } from './TabBar';

/** jsdom has no layout: give the bar a width and every label the width its words need. */
function layout(barWidth: number, labelWidth: number) {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.tagName === 'NAV' ? barWidth : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.hasAttribute('data-tab-label') ? labelWidth : 0;
  });
}

describe('TabBar', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows each tab as an icon over its whole label when the labels fit', () => {
    setLanguage('en');
    layout(390, 60);
    renderWithI18n(<TabBar />);
    const nav = screen.getByRole('navigation', { name: 'Navigation' });
    expect(within(nav).getByText('Library')).not.toHaveClass('sr-only');
    expect(within(nav).queryByRole('button', { name: 'More places' })).toBeNull();
  });

  it('turns compact when a label is wider than its tab: icons named by their full labels, and More lists every place in words', async () => {
    setLanguage('en');
    // Four tabs in 390 px leave 97 px each; "Requests" at 200 % text needs 111.
    layout(390, 111);
    renderWithI18n(<TabBar />, '/library');
    const nav = screen.getByRole('navigation', { name: 'Navigation' });
    for (const name of ['Home', 'Library', 'Discover', 'Requests']) {
      expect(within(nav).getByRole('link', { name })).toBeInTheDocument();
      expect(within(nav).getByText(name)).toHaveClass('sr-only');
    }
    await userEvent.setup().click(within(nav).getByRole('button', { name: 'More places' }));
    const sheet = screen.getByRole('dialog', { name: 'Go to' });
    const links = within(sheet).getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual([
      'Home',
      'Library',
      'Discover',
      'Requests',
    ]);
    expect(within(sheet).getByRole('link', { name: 'Library' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    for (const link of links) expect(link.querySelector('.sr-only, .truncate')).toBeNull();
    await userEvent.setup().click(within(sheet).getByRole('link', { name: 'Discover' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
