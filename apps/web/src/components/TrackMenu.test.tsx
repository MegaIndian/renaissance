import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { fakeDesktop, installDesktop } from '../test/desktop';
import { signInFake, tracks } from '../test/fakes';
import { renderWithI18n } from '../test/render';
import { TrackMenu } from './TrackMenu';

describe('TrackMenu download (desktop app only)', () => {
  let remove = (): void => undefined;
  afterEach(() => remove());

  it('a browser has no download item', async () => {
    setLanguage('en');
    signInFake();
    renderWithI18n(<TrackMenu track={tracks[0]!} />);
    await userEvent.setup().click(screen.getByRole('button', { name: /More options/ }));
    expect(await screen.findByRole('menuitem', { name: 'Play next' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'Download this song' })).not.toBeInTheDocument();
  });

  it("the desktop app saves the song's original file", async () => {
    setLanguage('en');
    signInFake();
    const { bridge } = fakeDesktop();
    remove = installDesktop(bridge);
    renderWithI18n(<TrackMenu track={tracks[0]!} />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: /More options/ }));
    await user.click(await screen.findByRole('menuitem', { name: 'Download this song' }));
    await waitFor(() =>
      expect(bridge.saveFile).toHaveBeenCalledWith({
        url: `http://demo.local/Items/${tracks[0]!.id}/Download`,
        fileName: `${tracks[0]!.artistName} - ${tracks[0]!.title}`,
      }),
    );
  });
});
