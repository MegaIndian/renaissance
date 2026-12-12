# ADR 0031: Track ratings in half stars on Jellyfin's user data

Date: 2026-12-12. Status: proposed. Adds to ADR 0008 (library cache), ADR 0012 (delta refresh) and
ADR 0013 (user data through the socket push).

## Context

F18 asks for star ratings stored on the server, per household member (each is a Jellyfin user, F86),
so they follow the person to every client and feed sorting, filters and the smart playlists of F17.
The adapter targets Jellyfin 10.10.7. Its user data (`UserItemDataDto`) has a nullable 0 to 10
`Rating` and a `Likes` flag that is derived from it (`Rating >= 6.5`). Read from the 10.10.7 source:

- `POST /UserItems/{id}/Rating?likes=` only takes a like or a dislike; it writes `Rating` 10 or 1.
- `POST /UserItems/{id}/UserData` (10.9 and later) takes an `UpdateUserItemDataDto` and changes only
  the fields that have a value, `Rating` among them (0 to 10, anything else is refused). A null is
  "no change", so it cannot clear a rating.
- `DELETE /UserItems/{id}/Rating` sets `Likes` to null, which sets `Rating` to null: a real clear.
- Items read with user data carry `UserData.Rating`; Jellyfin's JSON leaves nulls out, so an unrated
  item has no `Rating` at all. The socket's `UserDataChanged` push sends the whole record per item.
- There is no server sort by the user's own rating.

So 10.10.7 has a writable numeric per-user rating, and no hub table or `Likes` workaround is needed.

## Decision

1. **Half stars, 0.5 to 5.** One half star is one point of Jellyfin's scale (`Rating = stars × 2`),
   so a rating written here reads back exactly, and the ten steps are the most the scale can carry
   without fractions. Whole stars would throw away half of what other clients can write and show a
   7 as either 3 or 4 stars. A number between the steps (7.3) shows as the nearest half star; below
   half a star counts as unrated. A thumbs up from a client that writes `Likes` reads as five stars,
   a thumbs down as half a star.
2. **Writes.** `ServerAdapter.ratings?.set(session, id, stars | null)`: a rating is
   `POST /UserItems/{id}/UserData` with `{ Rating }` and nothing else; a clear is
   `DELETE /UserItems/{id}/Rating`. `ratings` is optional on the interface: a server that keeps no
   per-user rating leaves it out and the screens show no stars.
3. **Cache.** `Track.rating` (half stars, absent when unrated) is read on every song list and kept in
   the library cache like the favourite. A rating made on another device arrives through the
   `UserDataChanged` push (an entry with its key but no `Rating` is a cleared rating); the delta
   cannot see it on 10.10.7, as with favourites (ADR 0013). A cache filled before this change has no
   ratings, and a delta only brings what changed, so `LibraryMeta.ratings` marks a store whose songs
   were read with them: a store without the mark is read in full once. `LibrarySnapshot.ratingsSynced`
   says the mark is there; until then an unrated song may be a rated one not yet read, so anything
   that matches on ratings (the smart playlists' rating rule, a rating filter) hides.
4. **Sort and filter.** `sortItems(…, 'rating')` sorts the cache, unrated songs last whichever way it
   runs, ties by name; the Jellyfin adapter maps the key to `SortName` because the server cannot sort
   by it. `filterTracks({ minRating })` never matches an unrated song. Library songs offer the sort.
5. **Screens (web, advanced mode).** One control, `StarRating`: a radio group of ten native radios
   (two per star, each named "3.5 stars"), so Tab enters once, the arrow keys step half a star, Home
   and End go to the ends (the arrows do not wrap), Delete or Backspace clears, and a Clear button
   sits beside it. It is on Now playing, beside each song on the album page, and in a dialog from the song menu's Rate (a radio
   group inside `role="menu"` is not valid ARIA); the dialog opens focused on the song's own rating.
   Simple mode shows only the heart, and advanced mode shows no stars, Rate or Rating sort until
   `ratingsSynced`, so nothing is rated over a rating the cache has not read.
6. **Writes from the screen.** The screen changes at once; the server is written once the stars rest
   for 600 ms (an arrow key is a step, not a write), then one toast offers Undo back to the rating
   before the first step; a failed write puts it back and says so. Writes for one song go out one
   after another, so the server ends on the last one. Until the server has a rating, the disk cache
   does not (`patchItems(…, { persist: false })`, then `persistItems`), a push about that song keeps
   it on screen, and a song the cache does not hold shows it from a small overlay. A rating waiting
   when the page is hidden or closed is written then, best effort; if that write is lost, the next
   load shows the server's rating rather than one it never got. The star code and the Rate dialog are
   lazy chunks; the shell grows by 0.7 kB.

## Consequences

- Updating costs one full library read per device, once.
- The smart playlists PR (#84, F17) reads ratings through `SmartContext.ratingOf`; once both are in,
  it passes `(track) => track.rating` and shows its rating rule when `snapshot.ratingsSynced` is true.
  This change does not depend on it.
- Albums and artists are not rated; Jellyfin keeps a `Rating` on them too, and the same adapter call
  would serve them later.
- Web only for now. Mobile's song rows get `StarRating` under the same name in a later change; the
  glyph is already shared as `iconPaths.star`, and the core half (adapter, cache, sort) is shared.
