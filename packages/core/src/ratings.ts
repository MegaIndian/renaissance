/**
 * Track ratings (F18): half stars from half a star to five, kept on the server per user. Jellyfin
 * stores a 0 to 10 number on the item's user data, so one point is one half star and a rating
 * written here comes back exactly. A number another client wrote between the steps (7.3) shows as
 * the nearest half star; a thumbs up from a client that writes `Likes` is a 10 (five stars) and a
 * thumbs down a 1 (half a star). Below half a star counts as unrated. See ADR 0031.
 */

/** The steps a rating can take, lowest first. */
export const STAR_STEPS: readonly number[] = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5];

export const MIN_STARS = 0.5;
export const MAX_STARS = 5;

/** Half stars from a server's 0 to 10 rating; `undefined` when unrated. */
export function starsFromTen(rating: number | null | undefined): number | undefined {
  if (rating === null || rating === undefined || !Number.isFinite(rating)) return undefined;
  const halves = Math.round(Math.min(10, Math.max(0, rating)));
  return halves >= 1 ? halves / 2 : undefined;
}

/** The server's 0 to 10 number for a star rating. */
export function tenFromStars(stars: number): number {
  return Math.round(clampStars(stars) * 2);
}

/** Any number to the nearest half star between half a star and five. */
export function clampStars(stars: number): number {
  const halves = Math.round(stars * 2);
  return Math.min(MAX_STARS * 2, Math.max(1, halves)) / 2;
}

/** The star rating a song carries, `undefined` when unrated. */
export function ratingOf(item: { rating?: number | undefined }): number | undefined {
  return item.rating;
}

/**
 * The rating a key press asks for from the current one (the star control's arrow keys): right and
 * up add half a star, left and down take one off, Home is half a star and End is five. Below half a
 * star there is nothing to step to: clearing is its own control. `null` for a key the control does
 * not use.
 */
export function stepStars(current: number | undefined, key: string): number | null {
  switch (key) {
    case 'ArrowRight':
    case 'ArrowUp':
      return current === undefined ? MIN_STARS : clampStars(current + 0.5);
    case 'ArrowLeft':
    case 'ArrowDown':
      return current === undefined ? MIN_STARS : clampStars(current - 0.5);
    case 'Home':
      return MIN_STARS;
    case 'End':
      return MAX_STARS;
    default:
      return null;
  }
}
