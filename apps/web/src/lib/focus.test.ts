import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  controlsIn,
  focusScreen,
  focusableIn,
  rovingTarget,
  setRovingStop,
  trapTab,
} from './focus';

function mount(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.append(host);
  return host;
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('focusableIn and controlsIn', () => {
  it('lists what Tab reaches, in order, without disabled, hidden or taken-out controls', () => {
    const host = mount(`
      <a href="/a" id="link">a</a>
      <a id="nohref">no href</a>
      <button id="b1">1</button>
      <button disabled>off</button>
      <input type="hidden" />
      <input id="i" />
      <div aria-hidden="true"><button>hidden</button></div>
      <div tabindex="0" id="t0">box</div>
      <h1 tabindex="-1">heading</h1>
      <button tabindex="-1" id="out">out of order</button>
      <select id="s"><option>x</option></select>
    `);
    expect(focusableIn(host).map((el) => el.id)).toEqual(['link', 'b1', 'i', 't0', 's']);
    // A list's other rows are still controls, just out of the Tab order.
    expect(controlsIn(host).map((el) => el.id)).toEqual(['link', 'b1', 'i', 't0', 'out', 's']);
  });
});

describe('trapTab', () => {
  const press = (shiftKey = false) => ({ key: 'Tab', shiftKey, preventDefault: vi.fn() });

  it('wraps Tab from the last control to the first and Shift+Tab back', () => {
    const host = mount(
      '<div id="box" tabindex="-1"><input id="a" /><button id="b">OK</button></div><button id="outside">x</button>',
    );
    const box = host.querySelector<HTMLElement>('#box')!;
    host.querySelector<HTMLElement>('#b')!.focus();
    const forward = press();
    expect(trapTab(box, forward)).toBe(true);
    expect(forward.preventDefault).toHaveBeenCalled();
    expect(document.activeElement?.id).toBe('a');
    expect(trapTab(box, press(true))).toBe(true);
    expect(document.activeElement?.id).toBe('b');
    // In the middle, Tab is the browser's.
    host.querySelector<HTMLElement>('#a')!.focus();
    const middle = press();
    expect(trapTab(box, middle)).toBe(false);
    expect(middle.preventDefault).not.toHaveBeenCalled();
    // Shift+Tab from the card itself goes to its last control; focus outside comes back in.
    box.focus();
    trapTab(box, press(true));
    expect(document.activeElement?.id).toBe('b');
    host.querySelector<HTMLElement>('#outside')!.focus();
    trapTab(box, press());
    expect(document.activeElement?.id).toBe('a');
  });

  it('keeps focus on a box with nothing to focus, and ignores other keys', () => {
    const host = mount('<div id="box" tabindex="-1"><p>Only text</p></div>');
    const box = host.querySelector<HTMLElement>('#box')!;
    expect(trapTab(box, press())).toBe(true);
    expect(document.activeElement).toBe(box);
    expect(trapTab(box, { key: 'Enter', shiftKey: false, preventDefault: vi.fn() })).toBe(false);
  });
});

describe('focusScreen', () => {
  it('focuses the heading at once when it is there, without a ring of its own', () => {
    const host = mount('<main tabindex="-1"><h1>Library</h1><button>Play</button></main>');
    const main = host.querySelector('main')!;
    focusScreen(main);
    expect(document.activeElement?.textContent).toBe('Library');
    expect(document.activeElement?.getAttribute('tabindex')).toBe('-1');
  });

  it('holds focus on the main area until a lazy screen renders its heading', async () => {
    const host = mount('<main tabindex="-1"></main>');
    const main = host.querySelector('main')!;
    focusScreen(main);
    expect(document.activeElement).toBe(main);
    const heading = document.createElement('h1');
    heading.textContent = 'Album';
    main.append(heading);
    await vi.waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it('does not take focus back once the user has moved on, and gives up after a while', async () => {
    const host = mount('<main tabindex="-1"></main><button id="away">x</button>');
    const main = host.querySelector('main')!;
    focusScreen(main);
    host.querySelector<HTMLElement>('#away')!.focus();
    main.append(document.createElement('h1'));
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement?.id).toBe('away');

    vi.useFakeTimers();
    const other = mount('<main tabindex="-1"></main>').querySelector('main')!;
    focusScreen(other, 100);
    vi.advanceTimersByTime(150);
    vi.useRealTimers();
    other.append(document.createElement('h1'));
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).toBe(other);
  });
});

describe('rovingTarget', () => {
  it('moves a row in a list and ignores ← and →', () => {
    expect(rovingTarget('ArrowDown', 0, 5)).toBe(1);
    expect(rovingTarget('ArrowUp', 3, 5)).toBe(2);
    expect(rovingTarget('ArrowUp', 0, 5)).toBeNull();
    expect(rovingTarget('ArrowDown', 4, 5)).toBeNull();
    expect(rovingTarget('ArrowRight', 1, 5)).toBeNull();
    expect(rovingTarget('Home', 3, 5)).toBe(0);
    expect(rovingTarget('End', 1, 5)).toBe(4);
    expect(rovingTarget('Home', 0, 5)).toBeNull();
    expect(rovingTarget('PageDown', 2, 50)).toBe(12);
    expect(rovingTarget('PageDown', 45, 50)).toBe(49);
    expect(rovingTarget('PageUp', 5, 50)).toBe(0);
    expect(rovingTarget('Enter', 1, 5)).toBeNull();
    expect(rovingTarget('ArrowDown', 0, 0)).toBeNull();
  });

  it('moves an item sideways and a row up and down in a grid', () => {
    expect(rovingTarget('ArrowRight', 0, 10, 4)).toBe(1);
    expect(rovingTarget('ArrowLeft', 4, 10, 4)).toBe(3);
    expect(rovingTarget('ArrowDown', 1, 10, 4)).toBe(5);
    expect(rovingTarget('ArrowDown', 7, 10, 4)).toBeNull();
    expect(rovingTarget('ArrowUp', 5, 10, 4)).toBe(1);
    expect(rovingTarget('PageDown', 0, 100, 4, 2)).toBe(8);
  });
});

describe('setRovingStop', () => {
  it('takes a control out of the Tab order and gives back the tabindex it had of its own', () => {
    const row = document.createElement('div');
    row.innerHTML = '<button>Play</button><div role="button" tabindex="0">Heart</div>';
    const [play, heart] = controlsIn(row) as [HTMLElement, HTMLElement];
    setRovingStop(play, false);
    setRovingStop(heart, false);
    setRovingStop(heart, false);
    expect(play.tabIndex).toBe(-1);
    expect(heart.getAttribute('tabindex')).toBe('-1');
    // Still the row's controls, so the arrows can land on them and they can come back.
    expect(controlsIn(row)).toEqual([play, heart]);
    expect(focusableIn(row)).toEqual([]);
    setRovingStop(play, true);
    setRovingStop(heart, true);
    expect(play.hasAttribute('tabindex')).toBe(false);
    expect(heart.getAttribute('tabindex')).toBe('0');
    expect(focusableIn(row)).toEqual([play, heart]);
  });
});
