import { describe, expect, it } from 'vitest';

import {
  MAX_STARS,
  MIN_STARS,
  STAR_STEPS,
  clampStars,
  ratingOf,
  starsFromTen,
  stepStars,
  tenFromStars,
} from '../src/ratings';

describe('ratings (F18)', () => {
  it('maps half stars to Jellyfin tenths and back without loss', () => {
    expect(STAR_STEPS).toHaveLength(10);
    for (const stars of STAR_STEPS) expect(starsFromTen(tenFromStars(stars))).toBe(stars);
    expect(tenFromStars(MIN_STARS)).toBe(1);
    expect(tenFromStars(MAX_STARS)).toBe(10);
  });

  it('reads any server number as the nearest half star, below half a star as unrated', () => {
    expect(starsFromTen(undefined)).toBeUndefined();
    expect(starsFromTen(null)).toBeUndefined();
    expect(starsFromTen(Number.NaN)).toBeUndefined();
    expect(starsFromTen(0)).toBeUndefined();
    expect(starsFromTen(0.49)).toBeUndefined();
    expect(starsFromTen(6.5)).toBe(3.5);
    expect(starsFromTen(12)).toBe(5);
    expect(starsFromTen(-3)).toBeUndefined();
  });

  it('clamps any number to a step', () => {
    expect(clampStars(0)).toBe(0.5);
    expect(clampStars(2.3)).toBe(2.5);
    expect(clampStars(9)).toBe(5);
    expect(tenFromStars(7)).toBe(10);
  });

  it('steps half a star per arrow, Home and End to the ends, other keys do nothing', () => {
    expect(stepStars(undefined, 'ArrowRight')).toBe(0.5);
    expect(stepStars(undefined, 'ArrowLeft')).toBe(0.5);
    expect(stepStars(3, 'ArrowRight')).toBe(3.5);
    expect(stepStars(3, 'ArrowUp')).toBe(3.5);
    expect(stepStars(3, 'ArrowDown')).toBe(2.5);
    expect(stepStars(5, 'ArrowRight')).toBe(5);
    expect(stepStars(0.5, 'ArrowLeft')).toBe(0.5);
    expect(stepStars(3, 'Home')).toBe(0.5);
    expect(stepStars(3, 'End')).toBe(5);
    expect(stepStars(3, 'a')).toBeNull();
  });

  it('reads a rating off an item', () => {
    expect(ratingOf({ rating: 2 })).toBe(2);
    expect(ratingOf({})).toBeUndefined();
  });
});
