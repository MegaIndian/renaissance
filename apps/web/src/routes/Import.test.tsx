import { LibraryIndex, buildSnapshot } from '@renaissance/core';
import type { HubClient, MusicRequest } from '@renaissance/core';
import type { RequestBatch, RequestBatchResult } from '@renaissance/core/request-batch';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { hubStore, requestsStore, setHubForTests } from '../lib/hub';
import { setLanguage } from '../lib/i18n';
import { settingsStore } from '../lib/settings';
import { request as hubRequest } from '../test/hub';
import { libraryStore } from '../lib/library';
import { albums, artists, playlists, signInFake, tracks } from '../test/fakes';
import { renderApp } from '../test/render';
import sample from '../test-fixtures/exportify-sample.csv?raw';

/** The fake library with the demo server's real lengths, so the sample CSV matches as it does there. */
function demoLengths(): void {
  const lengths: Record<string, number> = { t1: 137.1, t2: 205.2, t3: 67.4, t4: 125.3 };
  const withLengths = tracks.map((t) => ({ ...t, duration: lengths[t.id] ?? t.duration }));
  const snapshot = buildSnapshot(withLengths, albums, artists, playlists, {
    syncedAt: '2026-11-17T21:00:00.000Z',
    albumArtistIds: ['a1'],
  });
  libraryStore.set((s) => ({ ...s, snapshot, index: new LibraryIndex(snapshot) }));
}

function csv(text: string, name = 'road_trip.csv'): File {
  return new File([text], name, { type: 'text/csv' });
}

async function drop(file: File): Promise<void> {
  const zone = await screen.findByTestId('import-drop');
  fireEvent.dragOver(zone);
  expect(zone).toHaveTextContent('Drop to import');
  fireEvent.drop(zone, { dataTransfer: { files: [file] } });
}

function groups(): string[] {
  return within(screen.getByRole('radiogroup', { name: 'Results' }))
    .getAllByRole('radio')
    .map((r) => r.textContent ?? '');
}

afterEach(() => {
  void setLanguage('en');
  setHubForTests(null);
  vi.restoreAllMocks();
});

const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/**
 * The hub for the batch: answers each song as `requested`, except the titles in `onItsWay` (someone
 * asked first) and `already` (the server has it). Records every batch it was sent.
 */
function batchHub(options: { onItsWay?: string[]; already?: string[]; fail?: boolean } = {}): {
  sent: RequestBatch[];
  cancelled: string[];
} {
  const sent: RequestBatch[] = [];
  const cancelled: string[] = [];
  let next = 1;
  const cancelRequest = vi.fn(async (id: string) => {
    cancelled.push(id);
    return hubRequest({ id, status: 'cancelled' });
  });
  setHubForTests({ url: 'http://hub.test', cancelRequest } as unknown as HubClient);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    expect(String(input)).toBe('http://hub.test/requests/batch');
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer tok');
    if (options.fail) throw new TypeError('Failed to fetch');
    const batch = JSON.parse(String(init?.body)) as RequestBatch;
    sent.push(batch);
    const results: RequestBatchResult[] = batch.items.map((item) => {
      if (options.already?.includes(item.title))
        return {
          kind: 'already',
          item: {
            id: 0,
            profile: 'u1',
            item: 'j1',
            kind: 'track',
            title: item.title,
            artist: item.artist,
            addedBy: 'u1',
            addedAt: '2026-12-10T00:00:00.000Z',
            source: 'import',
          },
        };
      const request: MusicRequest = hubRequest({
        id: uuid(next++),
        title: item.title,
        artist: item.artist,
        imports: [{ name: batch.source.name, profile: 'u1' }],
      });
      if (options.onItsWay?.includes(item.title))
        return {
          kind: 'onItsWay',
          request: { ...request, requestedBy: 'u2', status: 'downloading' },
        };
      return { kind: 'requested', request };
    });
    return Response.json({ results });
  });
  return { sent, cancelled };
}

function missingRow(title: string): HTMLElement {
  return screen
    .getAllByTestId('import-missing-row')
    .find((row) => within(row).queryByText(title) !== null)!;
}

describe('Spotify import', () => {
  it('drops the sample, shows three groups, takes a pick, and makes the playlist in CSV order', async () => {
    void setLanguage('en');
    const { calls } = signInFake();
    demoLengths();
    renderApp('/import');
    const user = userEvent.setup();
    expect(await screen.findByRole('heading', { name: 'Import a Spotify playlist' })).toBeVisible();
    await drop(csv(sample));

    await screen.findByRole('radiogroup', { name: 'Results' });
    expect(groups()).toEqual(['Matched 3', 'To check 1', 'Missing 21']);
    expect(screen.getByText('3 of 25 songs are in your library')).toBeInTheDocument();
    expect(document.title).toBe('Import a Spotify playlist · Renaissance');

    // The uncertain row shows first: the radio edit, with the album cut as its candidate.
    const choices = screen.getByRole('group', {
      name: 'Songs that could be Fluffing a Duck - Radio Edit',
    });
    expect(choices).toHaveTextContent(
      'On Spotify: Fluffing a Duck - Radio Edit · Kevin MacLeod · 0:52',
    );
    expect(choices).toHaveTextContent('93 % alike');
    expect(screen.getByText('1 song to check is left out until you pick')).toBeInTheDocument();
    await user.click(within(choices).getByRole('radio', { name: /Fluffing a Duck/ }));
    expect(groups()).toEqual(['Matched 4', 'To check 0', 'Missing 21']);
    expect(screen.queryByText(/left out until you pick/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: 'Matched 4' }));
    const matched = screen.getAllByRole('listitem').map((li) => li.textContent);
    expect(matched).toHaveLength(4);
    expect(matched[0]).toContain('Same title, artist and length');
    expect(matched[3]).toContain('Chosen by you');

    const name = screen.getByRole('textbox', { name: 'Playlist name' });
    expect(name).toHaveValue('road trip');
    await user.clear(name);
    expect(screen.getByRole('button', { name: 'Create playlist with 4 songs' })).toBeDisabled();
    await user.type(name, 'Road trip');
    await user.click(screen.getByRole('button', { name: 'Create playlist with 4 songs' }));
    await waitFor(() => expect(calls.playlists).toEqual(['create Road trip t1,t2,t4,t3']));
    expect(await screen.findByRole('status')).toHaveTextContent('Created Road trip');
  });

  it('keeps the missing songs listed, with one button to request them', async () => {
    void setLanguage('en');
    signInFake();
    demoLengths();
    batchHub();
    renderApp('/import');
    const user = userEvent.setup();
    await drop(csv(sample));
    await user.click(await screen.findByRole('radio', { name: 'Missing 21' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(21);
    expect(screen.getByText('EARFQUAKE')).toBeInTheDocument();
    expect(screen.getByText('Kesariya (From "Brahmastra")')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request 21 missing' })).toBeEnabled();

    // None of these sends the uncertain row to the missing list; the closest-song button picks.
    await user.click(screen.getByRole('radio', { name: 'To check 1' }));
    await user.click(screen.getByRole('radio', { name: 'None of these' }));
    expect(groups()).toEqual(['Matched 3', 'To check 0', 'Missing 22']);
    // The answered row moves under Checked, still there to change.
    expect(screen.getByRole('heading', { name: 'Checked 1' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'None of these' })).toBeChecked();
    // Nothing is waiting, so the closest-song button is gone.
    expect(
      screen.queryByRole('button', { name: 'Use the closest song for each' }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Import another file' }));
    expect(await screen.findByTestId('import-drop')).toBeInTheDocument();
  });

  it('picks the closest song for every row still to check', async () => {
    void setLanguage('en');
    const { calls } = signInFake();
    demoLengths();
    renderApp('/import');
    const user = userEvent.setup();
    await drop(csv(sample));
    await user.click(await screen.findByRole('button', { name: 'Use the closest song for each' }));
    expect(groups()).toEqual(['Matched 4', 'To check 0', 'Missing 21']);
    await user.click(screen.getByRole('button', { name: 'Create playlist with 4 songs' }));
    await waitFor(() => expect(calls.playlists).toEqual(['create road trip t1,t2,t4,t3']));
  });

  it('says why a file cannot be imported', async () => {
    void setLanguage('en');
    signInFake();
    renderApp('/import');
    await drop(new File(['hello'], 'notes.txt', { type: 'text/plain' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That file is not a CSV.');
    await drop(csv('Name,Size\nfoo,1\n'));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'no Track Name or Artist Name(s) column',
    );
    // The file picker takes the same path as a drop.
    const input = screen.getByLabelText('Spotify playlist CSV file');
    fireEvent.change(input, { target: { files: [csv('Track Name,Artist Name(s)\n')] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('That CSV has no songs in it.');
  });

  it('shows the progress while a file is read and matched, and stops on Cancel', async () => {
    void setLanguage('en');
    signInFake();
    renderApp('/import');
    const user = userEvent.setup();
    const slow = csv(sample);
    slow.text = () => new Promise<string>(() => undefined);
    await drop(slow);
    const bar = await screen.findByRole('progressbar', { name: 'Matching progress' });
    expect(bar).toHaveAttribute('aria-valuenow', '0');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByTestId('import-drop')).toBeInTheDocument();
  });

  it('asks a signed-out visitor to sign in first', async () => {
    void setLanguage('en');
    renderApp('/import');
    expect(await screen.findByRole('heading', { name: 'Import a Spotify playlist' })).toBeVisible();
    expect(screen.getByText('Your library appears here after you sign in')).toBeVisible();
    expect(screen.queryByTestId('import-drop')).not.toBeInTheDocument();
  });

  it('waits for the first library load before it takes a file', async () => {
    void setLanguage('en');
    signInFake();
    libraryStore.set((s) => ({ ...s, ready: false }));
    renderApp('/import');
    expect(
      await screen.findByText(
        'Your library is still loading. The import works once it has finished.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('import-drop')).not.toBeInTheDocument();
  });

  it('reads in Gujarati', async () => {
    signInFake();
    await setLanguage('gu');
    renderApp('/import');
    expect(await screen.findByRole('heading', { name: 'Spotify પ્લેલિસ્ટ ઇમ્પોર્ટ કરો' })).toBeVisible();
  });

  it('is reached from Playlists and from Settings', async () => {
    void setLanguage('en');
    signInFake();
    const user = userEvent.setup();
    const { unmount } = renderApp('/library?section=playlists');
    await user.click(await screen.findByRole('link', { name: 'Import from Spotify' }));
    expect(await screen.findByRole('heading', { name: 'Import a Spotify playlist' })).toBeVisible();
    unmount();
    renderApp('/settings');
    expect(await screen.findByRole('link', { name: 'Import from Spotify' })).toHaveAttribute(
      'href',
      '/import',
    );
    expect(
      screen.getByText('Bring a Spotify playlist over from an Exportify CSV file.'),
    ).toBeVisible();
  });
});

describe('Request missing (F62)', () => {
  it('asks first with the count, leaves out an unticked song, then sends the rest in one batch', async () => {
    void setLanguage('en');
    const { calls } = signInFake();
    demoLengths();
    const hub = batchHub({ onItsWay: ['Halo'], already: ['Tum Hi Ho'] });
    renderApp('/import');
    const user = userEvent.setup();
    await drop(csv(sample));
    await user.click(await screen.findByRole('radio', { name: 'Missing 21' }));
    await user.click(screen.getByRole('button', { name: 'Request 21 missing' }));

    const sheet = screen.getByRole('dialog', { name: 'Request 21 songs?' });
    expect(sheet).toHaveAccessibleDescription('They arrive over the next minutes to hours.');
    expect(sheet).toHaveTextContent(
      'road trip is made first with the songs you have, and each one is added to it when it arrives.',
    );
    const ticks = within(sheet).getAllByRole('checkbox');
    expect(ticks).toHaveLength(21);
    expect(ticks.every((c) => (c as HTMLInputElement).checked)).toBe(true);
    await user.click(within(sheet).getByRole('checkbox', { name: /EARFQUAKE/ }));
    expect(screen.getByRole('dialog', { name: 'Request 20 songs?' })).toBeInTheDocument();
    await user.click(within(sheet).getByRole('button', { name: 'Request 20 songs' }));

    // The playlist is made first, so its id goes with the requests.
    await waitFor(() => expect(hub.sent).toHaveLength(1));
    expect(calls.playlists).toEqual(['create road trip t1,t2,t4']);
    const [batch] = hub.sent;
    expect(batch!.source).toEqual({ kind: 'import', name: 'road trip', playlistId: 'p-road trip' });
    expect(batch!.items).toHaveLength(20);
    expect(batch!.items.map((i) => i.title)).not.toContain('EARFQUAKE');
    expect(batch!.items.find((i) => i.title === 'Sneaky Snitch')).toBeUndefined();
    const kesariya = batch!.items.find((i) => i.title.startsWith('Kesariya'))!;
    expect(kesariya.kind).toBe('track');
    expect(kesariya.isrc).toMatch(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/);
    expect(kesariya.duration).toBeGreaterThan(0);

    // Each row says where it is; the one someone else asked for first says so.
    expect(await screen.findByRole('status')).toHaveTextContent('Requested 20 songs');
    expect(within(missingRow('Halo')).getByText('Already on its way')).toBeInTheDocument();
    expect(within(missingRow('Halo')).getByText('Downloading')).toBeInTheDocument();
    expect(
      within(missingRow('Tum Hi Ho')).getByText('Already in your library'),
    ).toBeInTheDocument();
    expect(within(missingRow('Take On Me')).getByText('Requested')).toBeInTheDocument();
    expect(within(missingRow('EARFQUAKE')).queryByText('Requested')).not.toBeInTheDocument();
    // The one left out can still be asked for; the playlist is there to open.
    expect(screen.getByRole('button', { name: 'Request 1 missing' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'Open playlist' })).toHaveAttribute(
      'href',
      '/playlist/p-road trip',
    );

    // The pills follow the request store as the hub's stream reports.
    const takeOn = batch!.items.findIndex((i) => i.title === 'Take On Me');
    const takeOnId = [...requestsStore.get().values()].find((r) => r.title === 'Take On Me')!.id;
    expect(takeOn).toBeGreaterThanOrEqual(0);
    const mrB = [...requestsStore.get().values()].find((r) => r.title === 'Mr. Brightside')!;
    act(() =>
      requestsStore.set((current) =>
        new Map(current)
          .set(takeOnId, { ...current.get(takeOnId)!, status: 'ready' })
          .set(mrB.id, { ...mrB, status: 'failed', reason: 'not_configured' }),
      ),
    );
    expect(within(missingRow('Take On Me')).getByText('Ready')).toBeInTheDocument();
    expect(within(missingRow('Mr. Brightside')).getByText('Failed')).toBeInTheDocument();
    expect(
      within(missingRow('Mr. Brightside')).getByText("Fetching isn't set up on the server yet"),
    ).toBeInTheDocument();
    // A failed one can be asked for again, with the one left out.
    expect(screen.getByRole('button', { name: 'Request 2 missing' })).toBeEnabled();
  });

  it('undoes the requests the tap made, not the ones it joined', async () => {
    void setLanguage('en');
    const { calls } = signInFake();
    demoLengths();
    const hub = batchHub({ onItsWay: ['Halo'] });
    renderApp('/import');
    const user = userEvent.setup();
    await drop(csv(sample));
    await user.click(await screen.findByRole('radio', { name: 'Missing 21' }));
    await user.click(screen.getByRole('button', { name: 'Request 21 missing' }));
    await user.click(screen.getByRole('button', { name: 'Request 21 songs' }));
    const toast = await screen.findByRole('status');
    await user.click(within(toast).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(hub.cancelled).toHaveLength(20));
    const halo = [...requestsStore.get().values()].find((r) => r.title === 'Halo')!;
    expect(hub.cancelled).not.toContain(halo.id);
    expect(await screen.findByText('Requests cancelled')).toBeInTheDocument();
    // The playlist the same tap made is deleted too, and the page offers to make it again.
    await waitFor(() => expect(calls.playlists).toContain('delete p-road trip'));
    expect(screen.queryByRole('link', { name: 'Open playlist' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Create playlist/ })).toBeInTheDocument();
    // Every song can be asked for again, into the playlist the next tap makes, Halo included.
    expect(within(missingRow('Take On Me')).queryByText('Requested')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request 21 missing' })).toBeEnabled();
  });

  it('forgets the playlist when its own Undo deletes it', async () => {
    void setLanguage('en');
    const { calls } = signInFake();
    demoLengths();
    batchHub();
    renderApp('/import');
    const user = userEvent.setup();
    await drop(csv(sample));
    await user.click(await screen.findByRole('button', { name: 'Use the closest song for each' }));
    await user.click(screen.getByRole('button', { name: 'Create playlist with 4 songs' }));
    const toast = await screen.findByRole('status');
    expect(toast).toHaveTextContent('road trip');
    await user.click(within(toast).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(calls.playlists).toContain('delete p-road trip'));
    expect(screen.queryByRole('link', { name: 'Open playlist' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Request 21 missing' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('road trip is made first');
  });

  it.each(['off', 'unreachable'] as const)(
    'opens the playlist on Create and offers no requests when the hub is %s',
    async (status) => {
      void setLanguage('en');
      signInFake();
      demoLengths();
      if (status === 'unreachable') {
        batchHub();
        hubStore.set((h) => ({ ...h, status }));
      }
      renderApp('/import');
      const user = userEvent.setup();
      await drop(csv(sample));
      await user.click(await screen.findByRole('radio', { name: 'Missing 21' }));
      expect(
        screen.getByText(
          'These songs are not in your library. Requests need a hub, and none is connected.',
        ),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Request \d+ missing/ })).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Create playlist with 3 songs' }));
      expect(await screen.findByRole('heading', { name: 'road trip' })).toBeInTheDocument();
    },
  );

  it('gives every missing row a line: a repeat follows the first, one with no artist says why', async () => {
    void setLanguage('en');
    signInFake();
    demoLengths();
    const hub = batchHub();
    const halo = sample.split('\n').find((line) => line.includes('"Halo"'))!;
    const extra = [
      halo.replace(/^"spotify:track:\w+"/, '"spotify:track:haloagain00000000000000"'),
      '"spotify:track:mystery0000000000000000","Mystery Song","","","","200000","0","false","","","","",""',
    ].join('\n');
    renderApp('/import');
    const user = userEvent.setup();
    await drop(csv(`${sample.trimEnd()}\n${extra}\n`));
    await user.click(await screen.findByRole('radio', { name: 'Missing 23' }));
    await user.click(screen.getByRole('button', { name: 'Request 21 missing' }));
    await user.click(screen.getByRole('button', { name: 'Request 21 songs' }));
    await waitFor(() => expect(hub.sent).toHaveLength(1));
    const halos = screen
      .getAllByTestId('import-missing-row')
      .filter((row) => within(row).queryByText('Halo') !== null);
    expect(halos).toHaveLength(2);
    for (const row of halos) expect(await within(row).findByText('Requested')).toBeInTheDocument();
    expect(
      within(missingRow('Mystery Song')).getByText("Can't be requested: the file names no artist"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('Every missing song has been requested. Each one shows where it is.'),
    ).not.toBeInTheDocument();
  });

  it('uses the playlist already made, and says the songs go into it', async () => {
    void setLanguage('en');
    const { calls } = signInFake();
    demoLengths();
    const hub = batchHub();
    renderApp('/import');
    const user = userEvent.setup();
    await drop(csv(sample));
    await user.click(await screen.findByRole('button', { name: 'Use the closest song for each' }));
    await user.click(screen.getByRole('button', { name: 'Create playlist with 4 songs' }));
    // Songs are still missing: the page stays on them instead of opening the playlist.
    expect(
      await screen.findByText(
        'road trip is made. The missing songs can be requested here and go into it as they arrive.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Missing 21' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Request 21 missing' }));
    expect(screen.getByRole('dialog')).toHaveTextContent(
      'Each one is added to road trip when it arrives.',
    );
    await user.click(screen.getByRole('button', { name: 'Request 21 songs' }));
    await waitFor(() => expect(hub.sent).toHaveLength(1));
    expect(calls.playlists).toEqual(['create road trip t1,t2,t4,t3']);
    expect(hub.sent[0]!.source.playlistId).toBe('p-road trip');
    expect(
      await screen.findByText('Every missing song has been requested. Each one shows where it is.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Request \d+ missing/ })).not.toBeInTheDocument();
  });

  it("says so when the hub isn't answering, and offers the songs again", async () => {
    void setLanguage('en');
    signInFake();
    demoLengths();
    batchHub({ fail: true });
    renderApp('/import');
    const user = userEvent.setup();
    await drop(csv(sample));
    await user.click(await screen.findByRole('radio', { name: 'Missing 21' }));
    await user.click(screen.getByRole('button', { name: 'Request 21 missing' }));
    await user.click(screen.getByRole('button', { name: 'Request 21 songs' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      "Made road trip · The requests couldn't be sent",
    );
    expect(
      within(missingRow('Halo')).getByText("Not sent: the hub isn't answering"),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request 21 missing' })).toBeEnabled();
  });

  it('closes the sheet without sending anything', async () => {
    void setLanguage('en');
    const { calls } = signInFake();
    demoLengths();
    const hub = batchHub();
    renderApp('/import');
    const user = userEvent.setup();
    await drop(csv(sample));
    await user.click(await screen.findByRole('radio', { name: 'Missing 21' }));
    await user.click(screen.getByRole('button', { name: 'Request 21 missing' }));
    const sheet = screen.getByRole('dialog');
    for (const tick of within(sheet).getAllByRole('checkbox')) await user.click(tick);
    expect(within(sheet).getByRole('button', { name: 'Request 0 songs' })).toBeDisabled();
    await user.click(within(sheet).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(hub.sent).toEqual([]);
    expect(calls.playlists).toEqual([]);
  });

  it('is the same one button in simple mode, and reads in Gujarati', async () => {
    signInFake();
    demoLengths();
    batchHub();
    const before = settingsStore.get();
    onTestFinished(() => settingsStore.set(before));
    settingsStore.set({ ...before, mode: 'simple' });
    await setLanguage('gu');
    renderApp('/import');
    const user = userEvent.setup();
    fireEvent.drop(await screen.findByTestId('import-drop'), {
      dataTransfer: { files: [csv(sample)] },
    });
    await user.click(await screen.findByRole('radio', { name: 'ખૂટતાં 21' }));
    const button = screen.getByRole('button', { name: 'ખૂટતાં 21 ગીતો મંગાવો' });
    expect(button.className).toContain('w-full');
    await user.click(button);
    expect(screen.getByRole('dialog', { name: '21 ગીતો મંગાવવાં છે?' })).toBeInTheDocument();
  });
});
