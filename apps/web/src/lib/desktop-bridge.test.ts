import { afterEach, describe, expect, it } from 'vitest';

import { fakeDesktop, installDesktop } from '../test/desktop';
import { desktopBridge } from './desktop-bridge';

describe('desktopBridge', () => {
  let remove = (): void => undefined;
  afterEach(() => remove());

  it('is null in a browser', () => {
    expect(desktopBridge()).toBeNull();
  });

  it('finds the bridge the desktop app puts on the page', () => {
    const { bridge } = fakeDesktop();
    remove = installDesktop(bridge);
    expect(desktopBridge()).toBe(bridge);
  });

  it('ignores a bridge of another version or shape, so an older shell does not half work', () => {
    remove = installDesktop({ ...fakeDesktop().bridge, version: 2 } as never);
    expect(desktopBridge()).toBeNull();
    remove();
    remove = installDesktop({ version: 1 } as never);
    expect(desktopBridge()).toBeNull();
  });
});
