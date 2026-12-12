# ADR 0041: Family profiles on one phone

Date: 2026-12-12. Status: proposed (parked with PR for F73). Builds on ADR 0014 (mobile app base)
and ADR 0015 (several servers and accounts, PR #63, not merged).

## Context

F73 asks for a shared family phone: several people, each signed in as their own Jellyfin user on
the household's server, switched in two taps, each with their own token, library cache, queue,
downloads, settings and listening log; a "Who's listening?" picker at launch; an optional PIN per
profile; and a kid-safe profile that hides explicit songs. The mobile base (PR #34) held one
session: one Keychain item, one settings key, one recent-search list. Web's several accounts (F3)
are in PR #63 as `packages/core/src/accounts.ts`: an account list with add, switch, sign out and
remove as pure functions; #63 is not merged and this PR does not depend on its web code.

## Decision

1. **The list is #63's.** `packages/core/src/accounts.ts` is copied byte for byte from #63 (subpath
   `@renaissance/core/accounts`), so the two PRs merge without a conflict in that file. Its test is
   copied without #63's strings check (those strings are web's). When either merges first, the
   other keeps the file as it is; the test copy is dropped in favour of #63's.
2. **What a profile adds** is in `packages/core/src/profiles.ts` (subpath
   `@renaissance/core/profiles`): options (PIN set, kid-safe), the PIN record and its check, the
   launch rule and the kid-safe filter. Framework-free; the app passes its SHA-256.
3. **Where things live on the phone.** The list, tokens included, is one Keychain item
   (`renaissance.profiles`, after first unlock, this device only, as the session item). The session
   item stays the active profile, so launch restores one item exactly as before and the list is
   read right after it (before the restored token's check with the server, so the launch lock is
   in place at once). Each profile's options (PIN set, kid-safe) are a second Keychain item
   (`renaissance.profileOptions`): they guard the profiles, so they live and die with the tokens.
   A PIN record (salt, SHA-256 of salt and PIN, wrong-try count, lock time) is a Keychain item of
   its own (`renaissance.pin.<id>`, the id escaped to the characters Expo allows). AsyncStorage
   holds only the last profile's id, the launch-question setting and per-profile settings and
   recent searches; no token, PIN or guard ever reaches it (tested). iOS keeps Keychain items when
   an app is deleted, so the first launch of a fresh install (an AsyncStorage that was read and
   found empty; one that could not be read is not taken for a fresh install) deletes what
   an earlier install left in the Keychain before restoring anything: a reinstall starts signed
   out, never signed in to every profile with no PIN.
4. **The namespace** is #63's account id, `<server host:port>:<user id>`. The library database was
   already per server and user (F86) and the saved queue per user. Settings and recent searches
   move to `renaissance.settings.profile.<id>` and `renaissance.recentSearches.profile.<id>`; the
   first launch after this change copies the phone's own into the one profile it had. Language
   stays per phone. The listening log is the server's, per user (play reports carry the profile's
   token). #34 has no downloads area; when downloads land they take the same namespace.
5. **Switching** pauses the song, saves that profile's queue and place, empties the player without
   saving the empty queue over anyone's (`handOver`), then `SessionController.switchTo` (new in
   core) adopts the other session without signing the first out, and checks it with one
   `/Users/Me`: a token ended on the server while it sat unused signs that profile out and opens
   the sign-in screen with its name filled in. `app.ts` then opens that profile's library and
   restores its queue, paused. The toast's Undo goes back through the picker, so a PIN still
   guards the way back.
6. **The PIN** is four digits, asked before switching to a profile that has one, and before signing
   out or removing another profile that has one. Only the profile itself sets, changes (with the
   current PIN) or removes (with the PIN) its PIN. Five wrong tries lock it for 30 s, each further
   wrong try doubles the wait up to 15 min; the count lives in the Keychain record, so a restart
   does not reset it, and the lock is measured against the server's clock (its `Date` header) when
   the server answers, so moving the phone's clock forward does not end it. When the app opens on
   a profile with a PIN while other profiles are signed in, the picker opens locked: it cannot be
   closed or swiped away, a link to any other page lands back on it, and staying on that profile
   asks for its PIN. A four-digit PIN is a household guard against a curious child, not protection
   against someone with the unlocked phone and tools; the token is protected by the Keychain.
7. **Kid-safe** hides songs whose parental rating is for adults (Jellyfin `OfficialRating`, else
   `CustomRating`: "Explicit", "R", "NC-17", "TV-MA", "AO", "18" and the like, with or without a
   country prefix). The filter sits where songs reach a screen or the player: the library view
   (and so search and every list), the album, playlist and recently-played reads, and the play and
   queue actions. Jellyfin's own parental control (the user's maximum rating) still applies on the
   server. Turning kid-safe off, and removing a kid-safe profile, need the PIN of a guardian (a
   profile with a PIN that is not kid-safe) when one exists; turning it on for another profile
   that has a PIN needs that profile's PIN, so no one makes a parent kid-safe to take away their
   guard. Signing a kid-safe profile out keeps its options, so signing in again keeps kid-safe.
   Songs cached before this change carry no rating: turning kid-safe on reads the library again in
   full (at once for the active profile, else the next time that profile is active), and drops
   rated songs from the queue. The queue saved at launch is restored only once the active
   profile's kid-safe switch is read, so a parent's queue is not trimmed by the moment it is
   hidden while the Keychain is read.
8. **Device id.** All profiles share the install's Jellyfin device id, as Jellyfin's own web client
   does for the users of one browser. Jellyfin ends a user's earlier tokens for the same device
   and user when that user signs in again, not other users' tokens; the stand-in cannot prove
   this against a real server, so it is a known point to check on the household server. Only one
   profile is active at a time, so the server's session list shows the phone once, as whoever is
   listening.
9. **Strings** are a `profiles` namespace (`locales/<lng>/profiles.json`), mobile only for now.
10. **Mobile only.** The two new screens (`who`, `profiles`) have no web twin, an exception to the
    rule that screens are built twice: a browser is not a shared family device the way a phone
    is, and web's own several accounts (F3, #63) already give each person their account and a
    two-tap switch over the same core list. PIN and kid-safe can reach web from core unchanged.

## Consequences

- A family shares one phone without sharing a queue, a library view, favourites or play history.
- Each switch costs one `/Users/Me` request and a library read from disk; no full sync.
- A parent who forgets their PIN deletes and reinstalls the app: every profile signs in again;
  the server keeps favourites, playlists and history, and only local settings are lost.
- Merging with #63 later: the account list is shared; web keeps its own switcher and vault.
