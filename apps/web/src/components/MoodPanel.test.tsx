import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { updateSettings } from '../lib/settings';
import { moodStore, moodTagsStore, resetMoodForTests, startMood } from '../lib/mood';
import { signInFake, track } from '../test/fakes';
import { renderApp } from '../test/render';
import { setViewport } from '../test/setup';

const songs = [
  ...Array.from({ length: 4 }, (_, i) =>
    track(`f${i}`, {
      title: `Folk ${i}`,
      artistName: `Folk ${i % 2}`,
      genres: ['Indie Folk'],
      year: 2015,
    }),
  ),
  ...Array.from({ length: 4 }, (_, i) =>
    track(`r${i}`, {
      title: `Rock ${i}`,
      artistName: `Rock ${i % 2}`,
      genres: ['Rock'],
      year: 1995,
    }),
  ),
];

describe('MoodPanel', () => {
  afterEach(() => {
    resetMoodForTests();
    moodTagsStore.set({ tags: {}, done: 0, total: 0 });
    updateSettings({ mode: 'simple' });
  });

  it('opens from Now Playing, sets the mood from the song, and offers mood, genre and era chips', async () => {
    setLanguage('en');
    setViewport(390);
    const { player } = signInFake();
    libraryStore.set((s) => ({ ...s, snapshot: { ...s.snapshot, tracks: songs } }));
    resetMoodForTests();
    startMood();
    moodTagsStore.set({
      tags: Object.fromEntries(
        songs.map((s) => [
          s.id,
          s.id.startsWith('f')
            ? { moods: ['chill' as const], energy: 0.2 }
            : { moods: ['energetic' as const], energy: 0.9 },
        ]),
      ),
      done: 6,
      total: 8,
    });
    player.playTracks([songs[0]!], 0);
    renderApp('/now-playing');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Mood' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Your mood right now' }));
    expect(dialog.getByTestId('mood-summary')).toHaveTextContent('Nothing yet');
    expect(dialog.getByText('Reading moods for your songs: 6 of 8')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'More like this song' }));
    expect(moodStore.get().keepGoing).toBe(true);
    expect(dialog.getByTestId('mood-summary')).toHaveTextContent('Chill');
    expect(dialog.getByRole('checkbox', { name: /Keep this vibe going/ })).toBeChecked();
    const queued = player.snapshot.queue.items.slice(1).map((t) => t.id);
    expect(queued.length).toBeGreaterThan(0);
    expect(queued.every((id) => id.startsWith('f'))).toBe(true);

    const moods = within(dialog.getByRole('group', { name: 'Mood' }));
    await user.click(moods.getByRole('button', { name: 'Energetic' }));
    expect(moodStore.get().session.chips.moods).toEqual(['energetic']);
    expect(moods.getByRole('button', { name: 'Energetic' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await user.click(moods.getByRole('button', { name: 'Energetic' }));
    expect(moodStore.get().session.chips.moods).toEqual([]);
    const genres = within(dialog.getByRole('group', { name: 'Genre' }));
    await user.click(genres.getByRole('button', { name: 'Rock' }));
    expect(moodStore.get().session.chips.genres).toEqual(['rock']);
    const eras = within(dialog.getByRole('group', { name: 'Era' }));
    await user.click(eras.getByRole('button', { name: '90s' }));
    expect(moodStore.get().session.chips.decades).toEqual([1990]);

    await user.click(dialog.getByRole('checkbox', { name: /Keep this vibe going/ }));
    expect(player.snapshot.queue.items).toHaveLength(1);
    await user.click(dialog.getByRole('button', { name: 'Start over' }));
    expect(moodStore.get().session.signals).toEqual([]);
    await user.click(dialog.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('with nothing playing, Play this mood starts the mood or says nothing fits', async () => {
    setLanguage('en');
    setViewport(1280);
    const { player } = signInFake();
    libraryStore.set((s) => ({ ...s, snapshot: { ...s.snapshot, tracks: songs } }));
    resetMoodForTests();
    startMood();
    renderApp('/now-playing');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Mood' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.queryByRole('button', { name: 'More like this song' })).not.toBeInTheDocument();
    await user.click(
      within(dialog.getByRole('group', { name: 'Genre' })).getByRole('button', {
        name: 'Indie Folk',
      }),
    );
    expect(dialog.getByTestId('mood-summary')).toHaveTextContent('Indie Folk');
    await user.click(dialog.getByRole('button', { name: 'Play this mood' }));
    expect(player.snapshot.queue.items.every((t) => t.id.startsWith('f'))).toBe(true);
    expect(player.snapshot.queue.items.length).toBeGreaterThan(0);
  });
  it('advanced mode shows the song’s tags and marks the ones the model guessed', async () => {
    setLanguage('en');
    setViewport(1280);
    const { player } = signInFake();
    libraryStore.set((s) => ({ ...s, snapshot: { ...s.snapshot, tracks: songs } }));
    resetMoodForTests();
    startMood();
    moodTagsStore.set({
      tags: {
        f0: {
          moods: ['chill'],
          energy: 0.2,
          era: 2010,
          language: 'fr',
          vocal: 'vocal',
          explicit: true,
          guessed: ['era', 'language', 'vocal', 'explicit'],
        },
        f1: { moods: ['sad'], energy: null, guessed: ['moods'] },
        f2: { moods: ['chill'], energy: 0.3 },
      },
      done: 8,
      total: 8,
    });
    player.playTracks([songs[0]!], 0);
    renderApp('/now-playing');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Mood' }));
    let dialog = within(await screen.findByRole('dialog'));
    // Simple mode: no per-song tags, no guess marks.
    expect(dialog.queryByTestId('mood-song-tags')).not.toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Close' }));

    updateSettings({ mode: 'advanced' });
    await user.click(await screen.findByRole('button', { name: 'Mood' }));
    dialog = within(await screen.findByRole('dialog'));
    const line = dialog.getByTestId('mood-song-tags');
    // Website tags stand as they are; model guesses say so.
    expect(line).toHaveTextContent('Chill · low energy · 10s (guessed)');
    expect(line).toHaveTextContent('French (guessed)');
    expect(line).toHaveTextContent('vocals (guessed) · explicit (guessed)');
    expect(line).not.toHaveTextContent('Chill (guessed)');
    expect(dialog.getByTestId('mood-guessed-count')).toHaveTextContent(
      'Tags guessed by the model: 2 songs',
    );
  });
});
