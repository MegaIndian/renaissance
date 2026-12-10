# ADR 0015: Several servers and accounts in one app, each in its own namespace

Date: 2026-12-10. Status: accepted. Adds to ADR 0008 (token vault and library cache).

## Context

F3 asks for several servers and accounts saved at once, switched in two taps, each with its own
cache and downloads. Until now the web app held one session: the vault had one record, a sign-in
replaced it, and the streaming quality (F27) and the remembered volume were settings of the
browser. The shell's first-load budget is 218 kB gzipped, so the feature had to stay out of it.

## Decision

1. **The list.** `packages/core/src/accounts.ts` (subpath `@renaissance/core/accounts`, kept out
   of the core index so the shell never pulls it) defines the saved accounts: an entry is a server
   (address), a user id, the display name, the token while signed in, and when it was last used.
   The list names the active entry. Pure functions add (a sign-in adds or refreshes, never
   replaces), activate, sign out (the token goes, the entry stays) and remove; a damaged record is
   read entry by entry.
2. **The namespace.** An entry's id is `<server host:port>:<user id>`, the same key the session
   already used. Under it live the library database (`renaissance-library-<server>-<user>`, as
   before), the per-server settings (`renaissance.account.<id>` in localStorage: Wi-Fi and
   mobile-data quality, the network override, the volume; nothing secret), and the saved queue,
   position and play state, which stay keyed by the Jellyfin user id: Jellyfin makes that a random
   GUID per server, so it is already unique per entry, and keeping the key means an upgrade keeps
   the queue without a move. Two entries for the same user (one server saved under two addresses)
   share that queue, and switching between them keeps it: the player's saver follows the session
   object, not the user id. Mode, theme, language and album-aware shuffle stay per browser.
3. **Where the tokens live.** The list is a second record (`accounts`) in the same vault as the
   session, written the same way: AES-GCM under the non-extractable key on a secure origin, plain
   only where ADR 0008 already says so. No new store holds a token.
4. **The shell stays as it was.** The vault's `session` record is still the active entry, so the
   startup restore reads one record exactly as before. Everything else (the list, migration,
   switching, the switcher's menu, the Servers section and the strings) is a lazy chunk, started
   by the switcher once signed in, by the sign-in screen, or by Settings. The shell adds the lazy
   switcher mount, a generic vault record read and write, and the player stop on any change of
   session: 0.4 kB (the shell is 214.4 kB with it, after #60 split the catalogs).
5. **Migration.** The first time the chunk runs and finds no list, the one session becomes the
   first entry, active, and today's quality and volume are stored as that entry's own. Later runs
   only repair a list that missed a sign-in.
6. **Switching** writes the chosen entry's session into the vault and sets it in the session
   store. The shell's existing follower swaps the adapter, opens that entry's library database
   (shown at once from disk, then refreshed), restores its queue and rebuilds the hub client from
   its token (the hub token is per server address by construction). The song stops; the toast's
   Undo switches back and plays on from the same place. No page reload.
7. **Sign out this account** ends the token on its server and deletes the entry's library copy and
   queue (F86, as before) but keeps the entry to sign in again with the address and name filled
   in. **Remove** does that and forgets the entry and its settings. Neither has an Undo (the
   token is ended on the server); Remove asks once more instead. A token the server revoked while
   the app was closed signs its entry out the same way, so the sign-in screen never offers it as
   one tap.
8. **Strings** are an i18n namespace of their own (`locales/<lng>/accounts.json`), loaded with the
   Settings and sign-in screens (`withStrings`) and by the switcher itself (`useStrings`), so the
   shell's catalog does not grow. Two sign-in sentences both of those screens show moved there from
   `shell`.

## Consequences

- Each family member or server keeps its own library, queue, volume and quality in one browser,
  and moving between them costs no network round trip before the library shows.
- Two tabs share the list; each reads it again before acting, but a tab keeps the account it shows
  until the person switches there too.
- The same core list serves mobile in phase 3, with the keychain in place of the vault; downloads
  (offline files) take the entry's namespace when they arrive.
