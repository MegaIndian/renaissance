import { HubClientError } from '@renaissance/core';
import type { ExtractResponse, ImportClient } from '@renaissance/core/import-anything';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { importClientSource } from '../lib/import-anything';
import { signInFake } from '../test/fakes';
import { request, useFakeHub } from '../test/hub';
import { renderApp } from '../test/render';

const realMake = importClientSource.make;
afterEach(() => {
  importClientSource.make = realMake;
  setHubForTests(null);
  void setLanguage('en');
});

/** A hub import client that answers every extract with `answer`, and records what it was sent. */
function fakeImport(answer: ExtractResponse | Error) {
  const sent: unknown[] = [];
  const client = {
    extract: vi.fn(async (input: unknown) => {
      sent.push(input);
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  } as unknown as ImportClient;
  importClientSource.make = () => client;
  return { sent, client };
}

function groups(): string[] {
  return within(screen.getByRole('radiogroup', { name: 'Results' }))
    .getAllByRole('radio')
    .map((r) => r.textContent ?? '');
}

async function paste(user: ReturnType<typeof userEvent.setup>, text: string): Promise<void> {
  const box = await screen.findByRole('textbox', { name: 'Paste a list, a link or a picture' });
  await user.click(box);
  await user.paste(text);
  await user.click(screen.getByRole('button', { name: 'Read' }));
}

describe('Import from anything', () => {
  it('reads a pasted list on the page, with no hub, and makes the playlist', async () => {
    const { calls } = signInFake();
    importClientSource.make = () => null;
    renderApp('/import');
    const user = userEvent.setup();
    await paste(
      user,
      'Sunday\n1. Kevin MacLeod - Carefree\n2. Sneaky Snitch by Kevin MacLeod\n3. Dua Lipa - Levitating',
    );
    await screen.findByRole('radiogroup', { name: 'Results' });
    expect(groups()).toEqual(['Matched 2', 'To check 0', 'Missing 1']);
    expect(screen.getByRole('textbox', { name: 'Playlist name' })).toHaveValue('Sunday');
    await user.click(screen.getByRole('button', { name: 'Create playlist with 2 songs' }));
    await waitFor(() => expect(calls.playlists).toEqual(['create Sunday t2,t1']));
  });

  it('says how to write a list when the patterns cannot read it and there is no hub', async () => {
    signInFake();
    importClientSource.make = () => null;
    renderApp('/import');
    const user = userEvent.setup();
    await paste(user, 'carefree and that duck one');
    expect(await screen.findByRole('alert')).toHaveTextContent('Write one song per line');
    // The words are still in the box after the failed read.
    expect(screen.getByRole('textbox', { name: 'Paste a list, a link or a picture' })).toHaveValue(
      'carefree and that duck one',
    );
  });

  it('sends a messy list to the hub and says what the no-invention check left out', async () => {
    signInFake();
    const { sent } = fakeImport({
      model: 'recorded',
      extraction: {
        origin: 'text',
        via: 'recorded',
        name: 'saturday drive',
        entries: [
          { kind: 'song', title: 'Carefree', artist: 'Kevin MacLeod', confidence: 0.9 },
          { kind: 'song', title: 'Levitating', artist: 'Dua Lipa', confidence: 0.95 },
        ],
        unclear: 0,
        dropped: 1,
      },
    });
    renderApp('/import');
    const user = userEvent.setup();
    await paste(user, 'carefree, kevin macleod\nlevitating (dua lipa)');
    await screen.findByRole('radiogroup', { name: 'Results' });
    expect(sent).toEqual([
      { kind: 'text', text: 'carefree, kevin macleod\nlevitating (dua lipa)' },
    ]);
    expect(
      screen.getByText('1 of 2 songs are in your library · 1 song not in the source was left out'),
    ).toBeInTheDocument();
  });

  it('reads a link through the hub, then requests the missing songs with one Undo', async () => {
    signInFake();
    const hub = useFakeHub({
      create: (input) =>
        request({ id: `r-${input.title}`, title: input.title, artist: input.artist }),
    });
    const { sent } = fakeImport({
      model: 'off',
      extraction: {
        origin: 'link',
        via: 'page',
        service: 'spotify',
        name: 'Discovery',
        entries: [
          {
            kind: 'song',
            title: 'One More Time',
            artist: 'Daft Punk',
            album: 'Discovery',
            confidence: 1,
            durationMs: 320_357,
          },
          {
            kind: 'song',
            title: 'Aerodynamic',
            artist: 'Daft Punk',
            album: 'Discovery',
            confidence: 1,
          },
          { kind: 'song', title: 'Carefree', artist: 'Kevin MacLeod', confidence: 1 },
        ],
        unclear: 0,
        dropped: 0,
      },
    });
    renderApp('/import');
    const user = userEvent.setup();
    await paste(user, 'https://open.spotify.com/album/2noRn2Aes5aoNVsU6iWThc');
    expect(sent).toEqual([
      { kind: 'link', url: 'https://open.spotify.com/album/2noRn2Aes5aoNVsU6iWThc' },
    ]);
    await user.click(await screen.findByRole('radio', { name: 'Missing 2' }));
    expect(screen.getByText('One More Time')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Request 2 missing' }));
    await waitFor(() =>
      expect(hub.created).toEqual([
        {
          kind: 'track',
          title: 'One More Time',
          artist: 'Daft Punk',
          album: 'Discovery',
          duration: 320,
        },
        { kind: 'track', title: 'Aerodynamic', artist: 'Daft Punk', album: 'Discovery' },
      ]),
    );
    const toastLine = await screen.findByText('Requested 2 songs.');
    expect(screen.getByRole('button', { name: 'Requested' })).toBeDisabled();
    await user.click(
      within(toastLine.closest('[role="status"]')!).getByRole('button', { name: 'Undo' }),
    );
    await waitFor(() => expect(hub.client.cancelRequest).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Cancelled 2 requests.')).toBeInTheDocument();
  });

  it('stops requesting at a full minute and says how many failed', async () => {
    signInFake();
    let n = 0;
    useFakeHub({
      create: (input) =>
        ++n > 1 ? new HubClientError(429, 'rate_limited') : request({ title: input.title }),
    });
    fakeImport({
      model: 'off',
      extraction: {
        origin: 'text',
        via: 'parse',
        entries: ['A', 'B', 'C'].map((t) => ({
          kind: 'song' as const,
          title: `Song ${t}`,
          artist: 'Nobody Here',
          confidence: 1,
        })),
        unclear: 0,
        dropped: 0,
      },
    });
    renderApp('/import');
    const user = userEvent.setup();
    await paste(user, 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M');
    await user.click(await screen.findByRole('radio', { name: 'Missing 3' }));
    await user.click(screen.getByRole('button', { name: 'Request 3 missing' }));
    expect(
      await screen.findByText('Requested 1 song. 1 could not be requested.'),
    ).toBeInTheDocument();
  });

  it('counts songs already here or on their way apart from new requests', async () => {
    signInFake();
    useFakeHub({
      create: (input) =>
        input.title === 'Song A'
          ? { alreadyRequested: true as const, request: request({ id: 'r-a', title: 'Song A' }) }
          : request({ id: 'r-b', title: input.title }),
    });
    fakeImport({
      model: 'off',
      extraction: {
        origin: 'text',
        via: 'parse',
        entries: ['A', 'B'].map((t) => ({
          kind: 'song' as const,
          title: `Song ${t}`,
          artist: 'Nobody Here',
          confidence: 1,
        })),
        unclear: 0,
        dropped: 0,
      },
    });
    renderApp('/import');
    const user = userEvent.setup();
    await paste(user, 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M');
    await user.click(await screen.findByRole('radio', { name: 'Missing 2' }));
    await user.click(screen.getByRole('button', { name: 'Request 2 missing' }));
    expect(
      await screen.findByText('Requested 1 song. 1 was already here or on its way.'),
    ).toBeInTheDocument();
  });

  it('says when everything read was too unclear, and when the hub refused the sign-in', async () => {
    signInFake();
    fakeImport({
      model: 'recorded',
      error: 'nothing',
      extraction: { origin: 'image', via: 'recorded', entries: [], unclear: 3, dropped: 0 },
    });
    renderApp('/import');
    fireEvent.drop(await screen.findByTestId('import-drop'), {
      dataTransfer: { files: [new File(['x'], 'a.png', { type: 'image/png' })] },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Nothing in it could be read clearly enough to list.',
    );
    fakeImport(new HubClientError(401, 'unauthorized'));
    fireEvent.drop(screen.getByTestId('import-drop'), {
      dataTransfer: { files: [new File(['x'], 'a.png', { type: 'image/png' })] },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The hub did not accept this sign-in.',
    );
  });

  it('reads a dropped picture of a CD shelf as albums, leaving the unclear one out', async () => {
    signInFake();
    useFakeHub();
    const { sent } = fakeImport({
      model: 'recorded',
      extraction: {
        origin: 'image',
        via: 'recorded',
        entries: [
          { kind: 'album', title: 'Royalty Free', artist: 'Kevin MacLeod', confidence: 0.95 },
          { kind: 'album', title: 'Discovery', artist: 'Daft Punk', confidence: 0.96 },
        ],
        unclear: 1,
        dropped: 0,
      },
    });
    renderApp('/import');
    const zone = await screen.findByTestId('import-drop');
    const png = new File(
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
      'shelf.png',
      {
        type: 'image/png',
      },
    );
    fireEvent.drop(zone, { dataTransfer: { files: [png] } });
    await screen.findByRole('radiogroup', { name: 'Results' });
    expect(sent).toEqual([{ kind: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' }]);
    expect(groups()).toEqual(['Matched 2', 'To check 0', 'Missing 1']);
    expect(
      screen.getByText(
        '2 of 3 songs are in your library · 1 entry too unclear to read was left out',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Playlist name' })).toHaveValue('Imported playlist');
    const user = userEvent.setup();
    await user.click(screen.getByRole('radio', { name: 'Missing 1' }));
    expect(screen.getByText('Album: Discovery')).toBeInTheDocument();
  });

  it('words what the hub could not do, and refuses a picture type the model cannot read', async () => {
    signInFake();
    fakeImport({ model: 'off', error: 'off' });
    renderApp('/import');
    const zone = await screen.findByTestId('import-drop');
    fireEvent.drop(zone, {
      dataTransfer: { files: [new File(['x'], 'a.png', { type: 'image/png' })] },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('The assistant is off');
    fireEvent.drop(screen.getByTestId('import-drop'), {
      dataTransfer: { files: [new File(['x'], 'a.heic', { type: 'image/heic' })] },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('That picture type cannot be read');
  });

  it('shows what it is reading, and Cancel goes back', async () => {
    signInFake();
    importClientSource.make = () =>
      ({ extract: () => new Promise<never>(() => undefined) }) as unknown as ImportClient;
    renderApp('/import');
    const user = userEvent.setup();
    await paste(user, 'https://music.apple.com/us/album/discovery/697194953');
    expect(await screen.findByText('Reading the playlist page…')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByTestId('import-drop')).toBeInTheDocument();
  });

  it('reads in Gujarati', async () => {
    signInFake();
    await setLanguage('gu');
    renderApp('/import');
    expect(await screen.findByRole('textbox', { name: 'યાદી, લિંક કે ફોટો પેસ્ટ કરો' })).toBeVisible();
  });
});
