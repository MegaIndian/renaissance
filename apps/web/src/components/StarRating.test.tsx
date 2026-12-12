import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { setLanguage } from '../lib/i18n';
import { libraryStore } from '../lib/library';
import { flushRatings } from '../lib/ratings';
import { i18n } from '../lib/i18n';
import { signInFake, tracks } from '../test/fakes';
import { renderWithI18n } from '../test/render';
import { StarRating, TrackRating } from './StarRating';

function Controlled({
  start,
  onChange,
}: {
  start?: number;
  onChange?: (v: number | null) => void;
}) {
  const [value, setValue] = useState<number | undefined>(start);
  return (
    <StarRating
      value={value}
      label="Rating for Song"
      onChange={(next) => {
        onChange?.(next);
        setValue(next ?? undefined);
      }}
    />
  );
}

describe('StarRating (F18)', () => {
  it('is one labelled radio group of ten half-star radios, the checked one being the rating', () => {
    setLanguage('en');
    renderWithI18n(<Controlled start={3.5} />);
    const group = screen.getByRole('radiogroup', { name: 'Rating for Song' });
    const radios = screen.getAllByRole('radio');
    expect(group).toContainElement(radios[0]!);
    expect(radios).toHaveLength(10);
    expect(radios.map((r) => r.getAttribute('aria-label'))).toEqual([
      '0.5 stars',
      '1 star',
      '1.5 stars',
      '2 stars',
      '2.5 stars',
      '3 stars',
      '3.5 stars',
      '4 stars',
      '4.5 stars',
      '5 stars',
    ]);
    expect(screen.getByRole('radio', { name: '3.5 stars' })).toBeChecked();
    expect(
      screen.getAllByRole('radio').filter((r) => (r as HTMLInputElement).checked),
    ).toHaveLength(1);
  });

  it('picks a half by pointer, Home and End jump, Delete and the Clear button clear', () => {
    setLanguage('en');
    const onChange = vi.fn();
    renderWithI18n(<Controlled start={2} onChange={onChange} />);
    fireEvent.click(screen.getByRole('radio', { name: '4.5 stars' }));
    expect(onChange).toHaveBeenLastCalledWith(4.5);
    const group = screen.getByRole('radiogroup');
    fireEvent.keyDown(group, { key: 'ArrowLeft' });
    expect(onChange).toHaveBeenLastCalledWith(4);
    fireEvent.keyDown(group, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith(4.5);
    fireEvent.keyDown(group, { key: 'Home' });
    expect(onChange).toHaveBeenLastCalledWith(0.5);
    fireEvent.keyDown(group, { key: 'End' });
    expect(onChange).toHaveBeenLastCalledWith(5);
    // End again, or a step past five, is the rating already: nothing new is asked, nothing wraps.
    const before = onChange.mock.calls.length;
    fireEvent.keyDown(group, { key: 'End' });
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    fireEvent.keyDown(group, { key: 'x' });
    expect(onChange.mock.calls.length).toBe(before);
    fireEvent.keyDown(group, { key: 'Delete' });
    expect(onChange).toHaveBeenLastCalledWith(null);
    expect(screen.queryByRole('button', { name: 'Clear rating' })).not.toBeInTheDocument();
    // Unrated, Delete has nothing to clear.
    fireEvent.keyDown(group, { key: 'Backspace' });
    expect(onChange).toHaveBeenCalledTimes(before + 1);
    fireEvent.click(screen.getByRole('radio', { name: '1 star' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear rating' }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('previews on hover and draws full, half and empty stars', () => {
    setLanguage('en');
    const { container } = renderWithI18n(<Controlled start={1.5} />);
    const filled = () =>
      [...container.querySelectorAll('[role="radiogroup"] svg')].map((svg) =>
        svg.querySelector('clipPath')
          ? 'half'
          : svg.querySelector('path')?.getAttribute('fill') === 'none'
            ? 'empty'
            : 'full',
      );
    expect(filled()).toEqual(['full', 'half', 'empty', 'empty', 'empty']);
    const label = screen.getByRole('radio', { name: '4 stars' }).closest('label')!;
    fireEvent.mouseEnter(label);
    expect(filled()).toEqual(['full', 'full', 'full', 'full', 'empty']);
    fireEvent.mouseLeave(screen.getByRole('radiogroup'));
    expect(filled()).toEqual(['full', 'half', 'empty', 'empty', 'empty']);
    // A preview gives way once the rating moves, with or without a mouseleave (a tap, a key).
    fireEvent.mouseEnter(label);
    fireEvent.keyDown(screen.getByRole('radiogroup'), { key: 'ArrowRight' });
    expect(filled()).toEqual(['full', 'full', 'empty', 'empty', 'empty']);
    fireEvent.mouseEnter(label);
    fireEvent.click(screen.getByRole('radio', { name: '0.5 stars' }));
    expect(filled()).toEqual(['half', 'empty', 'empty', 'empty', 'empty']);
  });

  it('asks for the first focus on the checked star, or half a star when unrated', () => {
    setLanguage('en');
    const { unmount } = renderWithI18n(
      <StarRating value={3} label="R" onChange={() => undefined} autoFocus />,
    );
    expect(document.querySelector('[data-autofocus]')).toBe(
      screen.getByRole('radio', { name: '3 stars' }),
    );
    unmount();
    renderWithI18n(<StarRating value={undefined} label="R" onChange={() => undefined} autoFocus />);
    expect(document.querySelector('[data-autofocus]')).toBe(
      screen.getByRole('radio', { name: '0.5 stars' }),
    );
  });

  it('bound to a song, it shows the cached rating and writes through the action', async () => {
    setLanguage('en');
    const { calls } = signInFake();
    renderWithI18n(<TrackRating track={tracks[0]!} />);
    expect(
      screen.getByRole('radiogroup', { name: 'Rating for Sneaky Snitch' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: '3 stars' }));
    expect(libraryStore.get().snapshot.tracks.find((x) => x.id === 't1')?.rating).toBe(3);
    expect(await screen.findByRole('radio', { name: '3 stars' })).toBeChecked();
    await flushRatings(i18n.t.bind(i18n));
    expect(calls.ratings).toEqual([{ id: 't1', stars: 3 }]);
  });
});
