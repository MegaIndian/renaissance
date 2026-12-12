# ADR 0034: Tag and metadata editing through Jellyfin's item update, stamped and undoable

Date: 2026-12-12. Status: accepted (F19). Follows ADR 0023 (library care), which writes tags the
same way.

## Context

An admin should fix a song's title, artists, album artist, album, track and disc number, year and
genres, an album's title, artists, year, genres and cover, and an artist's name, from the screen
where they see the mistake, and fix a whole album at once (one album artist, year and genre for
every song, tracks numbered in order). Members must never be able to. Jellyfin's item update
(`POST /Items/{id}`) replaces the item with the body it is sent: a body built from the app's own
song model would drop every field the model does not carry (people, studios, provider ids, tags,
overview, locks). Two admins, or an admin and library care, can edit the same item.

## Decision

1. **The hub writes, with its API key; only admins reach it.** Every `/edit` route is behind the
   profile check and `requireAdmin` (403 for a member, `/edit/access` included, which is how the
   app learns whether to show "Edit info"). Jellyfin itself also refuses the update to a user who
   is not an administrator, so a member's token could not do it directly either.
2. **Read whole, change only what was edited.** The hub reads the item with every field the update
   sends back (`Fields=` with `Settings`, which is what brings `LockData`, `LockedFields` and
   `ForcedSortName`; without it the update would unlock a locked item) and replaces only
   the edited fields (`mergeFields` in `@renaissance/core/edit`). The plain and name-and-id copies
   of a list are kept in step (`Artists`/`ArtistItems`, `AlbumArtist`/`AlbumArtists`,
   `Genres`/`GenreItems`), keeping each known name's id. A new year also moves a release date that
   sits in another year.
3. **A stamp refuses edits on top of edits.** Opening an item answers its editable fields and a
   stamp of them (FNV-1a of the fields). A save quotes the stamp; the hub reads the item again and
   answers 409 `changed` when the stamp differs, writing nothing. The album's multi-song edit
   quotes the album's stamp and every song's, and refuses when a song was edited, added or removed.
4. **Undo keeps the item as it was.** Each save stores the whole previous item, the edited fields
   and the stamp of the item as Jellyfin answers right after the save (it may
   respell a name to an existing artist's), in the hub's cache for seven days, under an id the toast's
   Undo quotes. Undo refuses (409 `undo_changed`) when the item no longer has that stamp, and
   otherwise writes the edited fields' old values back onto the item as it is now (not the whole
   old item, so a change to another field since, such as library care's hidden tag, stays). A
   multi-song edit and its Undo are all or nothing: a failed write puts back the ones already made.
5. **Covers** are an upload (JPEG, PNG or WebP up to 5 MB, sent to Jellyfin as base64 on
   `/Items/{id}/Images/Primary`) or a pick from MusicBrainz (Cover Art Archive) and Deezer, which
   Jellyfin downloads itself (`RemoteImages/Download`, those hosts only). Undo uploads the previous
   picture again, or removes the cover when there was none, and refuses when the cover changed since.
6. **The web editor is a lazy chunk** with its own `edit` namespace; the shell carries only the
   access check and the menu entries.

## Consequences

- The edits live in Jellyfin's database, not in the audio files. A metadata refresh that replaces
  all metadata, or a changed file, brings the files' tags back. No field is locked, as with library
  care, so both behave alike.
- Renaming an artist item renames that item; the songs keep the artist names in their own tags until
  their artists are edited (the album's multi-song edit sets album artists for every song).
- Undo lives in the hub's cache: a hub with `:memory:` for a database forgets it on restart.
- Library care (ADR 0023) has its own item client with the same read and update; the two share one
  client when both are on main, with this field list (care's asks for the lock fields by names
  Jellyfin does not know, so it needs `Settings` too).
