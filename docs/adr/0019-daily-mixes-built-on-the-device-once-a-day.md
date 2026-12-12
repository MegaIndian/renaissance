# ADR 0019: Daily mixes are built on the device at the first open of the day

Date: 2026-12-12. Status: proposed. Builds on ADR 0014 (the listening log lives on the device) and
reads the hub's `/tags` (F77).

## Context

F42 asks for up to six daily mixes from listening history and the enrichment tags, named and
described in words, refreshed daily and stable within a day. They could be built by a hub job each
night or by the app when it first opens on a new day.

## Decision

1. **The app builds them.** The listening log is on the device (ADR 0014) and the hub has no copy
   of it until a sync target exists, so a hub job would have nothing to read. The build is a pure,
   seeded function in core (`buildDailyMixes`) over the cached library, the log's last 90 days and
   the `/tags` answer; it takes milliseconds and works with no hub (the mixes then group by
   language, era, genre and artist only).
2. **Once a day, the same all day.** Every random draw is seeded by `server:user` and the local day.
   The first open of the day (Home's row or a mix page) builds the mixes and keeps them in
   localStorage as song ids per server and user; later opens that day read them back against the
   library. An empty result is not kept, so a new listener gets mixes as soon as they have plays, and
   neither is a build made while the hub's `/tags` failed, so the tags come in at the next open.
3. **Tags through the contract, not the source.** The mixes read `/tags` as `SongTags` (mood words
   and energy). Tags the hub's model fills in (ADR 0018) arrive through the same answer with no
   change here.
4. **Words from templates, a hook for the model.** Names and descriptions come from catalog
   templates over the mix's dominant features. `DailyMixNamer` lets the model's wording (F78) or its
   recorded answers, keyed by `dailyMixSignature`, stand in; with no answer the templates are used.

## Consequences

Two devices of one user can show different mixes on the same day when their logs differ. When the
hub gains a copy of the log, a hub job can take over by serving the same `StoredDailyMixes` shape.
