# ADR 0023: Library care through Jellyfin's item updates, with hiding instead of deleting

Date: 2026-12-12. Status: accepted (F83).

## Context

A household library collects the same song twice (a download next to the album rip), albums the
server lists twice because one song's album artist or year differs, and songs with no album artist,
year, track number, artist or cover. An admin should see these with a proposed fix and apply it on a
tap, and every applied fix must be undoable. The app must never delete a file: the files are the
household's, and a wrong guess about a duplicate cannot be taken back.

## Decision

1. **The checks are core code.** `@renaissance/core/care` (a subpath export, outside the barrel, so
   the shell never carries it) holds the rules and the finding shapes: duplicates by MusicBrainz
   recording id, or the same title and first artist (featured artists and edition tags left out) within
   2 s; split albums by album name (disc suffixes left out) with an artist in common; missing album
   artist, year and track number; unknown artists; one artist spelled two ways on an album; missing
   covers. The best copy is lossless first, then bitrate, then sample rate and bit depth. A finding's id
   comes from its kind and items, so it stays the same across scans.
2. **The hub runs the job.** On demand (`POST /care/scan`) and weekly (checked hourly), with the hub's
   Jellyfin API key. Proposals come from the album's own songs and file names first, then MusicBrainz
   (release-group year, recording artist when every match agrees, release tracklist) and Deezer
   (cover), at most 250 lookups a scan, cached 30 days (misses 7). Findings and the log live in the
   household database (`care_findings`, `care_log`). Every route is admin only (403 for members).
3. **Tags are written through Jellyfin's item update.** The hub reads the item with every field the
   update sends back, changes only the fixed fields (`AlbumArtists`, `ArtistItems` and their plain
   copies, `Album`, `ProductionYear`, `IndexNumber`, `ParentIndexNumber`) and posts it. Before writing
   it checks the item still reads as the scan saw it (409 `stale` otherwise); if a later item fails, the
   ones already written are put back. The previous values are stored with the finding; Undo writes
   them back, and refuses (409 `changed`) when someone edited the field since.
4. **Covers** are downloaded by Jellyfin itself (`RemoteImages/Download`); Undo removes the image.
5. **Duplicates are hidden, never deleted.** The extra copy gets the tag `Renaissance: hidden copy`,
   and the hub adds that tag to every Jellyfin user's blocked tags, so Jellyfin leaves it out of every
   app, not only Renaissance. The screen lists the files so the admin can remove them by hand. Undo
   takes the tag off; the blocked tag stays on the users, where it hides nothing once no item has it.

## Consequences

- Jellyfin keeps the edits in its database; it does not write them into the audio files. A refresh
  that replaces all metadata, or a changed file, brings the file's tags back; the next scan then finds
  the problem again (an applied finding stays applied and can be undone).
- A split album is merged by Jellyfin only once the songs' tags agree; until the server regroups them,
  the fixed songs keep their album id.
- A new Jellyfin user created after a hide does not block the tag until the next hide.
- The migration adds two tables; another lane adding a migration at the same index must renumber on
  rebase.
