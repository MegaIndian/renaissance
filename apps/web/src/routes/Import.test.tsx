import { LibraryIndex, buildSnapshot } from '@renaissance/core';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { setLanguage } from '../lib/i18n';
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
});

describe('Spotify import', () => {
  it('drops the sample, shows three groups, takes a pick, and makes the playlist in CSV order', async () => {
    void setLanguage('en');
    const { calls } = signInFake();
    demoLengths();
    renderApp('/import');
    const user = userEvent.setup();
    expect(await screen.findByRole('heading', { name: 'Import a playlist' })).toBeVisible();
    await drop(csv(sample));

    await screen.findByRole('radiogroup', { name: 'Results' });
    expect(groups()).toEqual(['Matched 3', 'To check 1', 'Missing 21']);
    expect(screen.getByText('3 of 25 songs are in your library')).toBeInTheDocument();
    expect(document.title).toBe('Import a playlist · Renaissance');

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

  it('keeps the missing songs listed, with Request missing off while there is no hub', async () => {
    void setLanguage('en');
    signInFake();
    demoLengths();
    renderApp('/import');
    const user = userEvent.setup();
    await drop(csv(sample));
    await user.click(await screen.findByRole('radio', { name: 'Missing 21' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(21);
    expect(screen.getByText('EARFQUAKE')).toBeInTheDocument();
    expect(screen.getByText('Kesariya (From "Brahmastra")')).toBeInTheDocument();
    const request = screen.getByRole('button', { name: 'Request 21 missing' });
    expect(request).toBeDisabled();
    expect(request).toHaveAccessibleDescription('Requests need the hub, and it is not reachable.');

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

    await user.click(screen.getByRole('button', { name: 'Import another' }));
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
    const input = screen.getByLabelText('Playlist CSV file or picture');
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
    expect(await screen.findByRole('heading', { name: 'Import a playlist' })).toBeVisible();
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
    expect(await screen.findByRole('heading', { name: 'પ્લેલિસ્ટ ઇમ્પોર્ટ કરો' })).toBeVisible();
  });

  it('is reached from Playlists and from Settings', async () => {
    void setLanguage('en');
    signInFake();
    const user = userEvent.setup();
    const { unmount } = renderApp('/library?section=playlists');
    await user.click(await screen.findByRole('link', { name: 'Import a playlist' }));
    expect(await screen.findByRole('heading', { name: 'Import a playlist' })).toBeVisible();
    unmount();
    renderApp('/settings');
    expect(await screen.findByRole('link', { name: 'Import a playlist' })).toHaveAttribute(
      'href',
      '/import',
    );
    expect(
      screen.getByText(
        'Bring a playlist over from a picture, a pasted list, a Spotify or Apple Music link, or an Exportify CSV file.',
      ),
    ).toBeVisible();
  });
});
