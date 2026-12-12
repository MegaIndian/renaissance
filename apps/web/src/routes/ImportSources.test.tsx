import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { signInFake } from '../test/fakes';
import { renderApp } from '../test/render';
import appleText from '../test-fixtures/imports/apple-music-playlist.txt?inline';
import appleLibrary from '../test-fixtures/imports/apple-music-library.xml?raw';
import ownColumns from '../test-fixtures/imports/own-columns.csv?raw';
import youtubePlaylist from '../test-fixtures/imports/road_trip-videos.csv?raw';
import youtubeSongs from '../test-fixtures/imports/music-library-songs.csv?raw';

/** The fixture's exact bytes: the Apple text file is UTF-16, which `?raw` would read as UTF-8. */
function bytes(dataUrl: string): Uint8Array<ArrayBuffer> {
  const binary = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function drop(...files: File[]): Promise<void> {
  const user = userEvent.setup();
  await user.upload(await screen.findByLabelText('Playlist file'), files);
}

function groups(): string[] {
  return within(screen.getByRole('radiogroup', { name: 'Results' }))
    .getAllByRole('radio')
    .map((r) => r.textContent ?? '');
}

afterEach(() => {
  void setLanguage('en');
});

describe('importing from other sources', () => {
  it('reads an Apple Music text export, names the source, and lets it be changed', async () => {
    void setLanguage('en');
    signInFake();
    renderApp('/import');
    const user = userEvent.setup();
    await drop(new File([bytes(appleText)], 'Sunday Morning.txt', { type: 'text/plain' }));

    expect(await screen.findByText('Read as Apple Music playlist (text file)')).toBeVisible();
    // The fake library has no lengths, so the three Kevin MacLeod songs wait for a pick.
    expect(groups()).toEqual(['Matched 0', 'To check 3', 'Missing 3']);
    expect(screen.getByRole('textbox', { name: 'Playlist name' })).toHaveValue('Sunday Morning');

    await user.click(screen.getByRole('button', { name: 'Change' }));
    expect(
      screen.getByText('Sunday Morning.txt looks like: Apple Music playlist (text file)'),
    ).toBeVisible();
    const source = screen.getByRole('combobox', { name: 'Read the file as' });
    expect(source).toHaveValue('appleText');
    await user.selectOptions(source, 'appleXml');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'That XML file is not an Apple Music library or playlist export.',
    );
    expect(screen.getByRole('button', { name: 'Match songs' })).toBeDisabled();
    await user.selectOptions(source, 'appleText');
    await user.click(screen.getByRole('button', { name: 'Match songs' }));
    expect(await screen.findByText('Read as Apple Music playlist (text file)')).toBeVisible();
  });

  it('asks for the columns of a CSV it does not know, with the first rows to go by', async () => {
    void setLanguage('en');
    const { calls } = signInFake();
    renderApp('/import');
    const user = userEvent.setup();
    await drop(new File([ownColumns], 'mine.csv', { type: 'text/csv' }));

    expect(
      await screen.findByText('mine.csv looks like: Other CSV (name the columns)'),
    ).toBeVisible();
    const columns = screen.getByRole('group', { name: 'Columns' });
    const match = screen.getByRole('button', { name: 'Match songs' });
    expect(match).toBeDisabled();
    await user.selectOptions(within(columns).getByRole('combobox', { name: 'Title' }), 'Tune');
    await user.selectOptions(within(columns).getByRole('combobox', { name: 'Artist' }), 'Who');
    await user.selectOptions(within(columns).getByRole('combobox', { name: 'Length' }), 'Mins');
    expect(within(columns).getAllByRole('listitem')[0]).toHaveTextContent(
      'Sneaky Snitch · Kevin MacLeod',
    );
    await user.click(match);

    expect(await screen.findByText('Read as Other CSV (name the columns)')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Use the closest song for each' }));
    expect(groups()).toEqual(['Matched 2', 'To check 0', 'Missing 1']);
    await user.click(screen.getByRole('button', { name: 'Create playlist with 2 songs' }));
    await waitFor(() => expect(calls.playlists).toEqual(['create mine t1,t2']));
  });

  it('keeps the named columns when the results go back to the source step', async () => {
    void setLanguage('en');
    signInFake();
    renderApp('/import');
    const user = userEvent.setup();
    await drop(new File([ownColumns], 'mine.csv', { type: 'text/csv' }));
    const columns = await screen.findByRole('group', { name: 'Columns' });
    await user.selectOptions(within(columns).getByRole('combobox', { name: 'Title' }), 'Tune');
    await user.selectOptions(within(columns).getByRole('combobox', { name: 'Artist' }), 'Who');
    await user.click(screen.getByRole('button', { name: 'Match songs' }));
    await user.click(await screen.findByRole('button', { name: 'Change' }));
    expect(screen.getByRole('combobox', { name: 'Title' })).toHaveDisplayValue('Tune');
    expect(screen.getByRole('combobox', { name: 'Artist' })).toHaveDisplayValue('Who');
  });

  it('lets one playlist be picked from an Apple Music library', async () => {
    void setLanguage('en');
    signInFake();
    renderApp('/import');
    const user = userEvent.setup();
    await drop(new File([appleLibrary], 'Library.xml', { type: 'text/xml' }));

    const playlist = await screen.findByRole('combobox', { name: 'Playlist' });
    expect(
      within(playlist)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Every song in the file', 'Sunday Morning (2)', 'Rainy Day (3)']);
    await user.selectOptions(playlist, 'Rainy Day (3)');
    await user.click(screen.getByRole('button', { name: 'Match songs' }));
    expect(await screen.findByRole('textbox', { name: 'Playlist name' })).toHaveValue('Rainy Day');
    expect(screen.getByText('Read as Apple Music library or playlist (XML)')).toBeVisible();
  });

  it('names a YouTube playlist from the songs file dropped with it', async () => {
    void setLanguage('en');
    signInFake();
    renderApp('/import');
    await drop(
      new File([youtubePlaylist], 'Road trip-videos.csv', { type: 'text/csv' }),
      new File([youtubeSongs], 'music-library-songs.csv', { type: 'text/csv' }),
    );
    expect(await screen.findByText('Read as YouTube Music playlist (Takeout)')).toBeVisible();
    expect(
      screen.getByText(/1 video the songs file does not name was left out/),
    ).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Playlist name' })).toHaveValue('Road trip');
    expect(groups().reduce((n, g) => n + Number(g.replace(/\D/g, '')), 0)).toBe(3);
  });

  it('says what to add when a YouTube playlist comes alone', async () => {
    void setLanguage('en');
    signInFake();
    renderApp('/import');
    await drop(new File([youtubePlaylist], 'Road trip-videos.csv', { type: 'text/csv' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Drop it together with music-library-songs.csv',
    );
    expect(screen.getByRole('button', { name: 'Match songs' })).toBeDisabled();
  });
});
