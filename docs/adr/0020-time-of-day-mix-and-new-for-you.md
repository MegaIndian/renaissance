# ADR 0020: The time-of-day mix and New for you sit beside the daily mixes

Date: 2026-12-12. Status: proposed. Builds on ADR 0019 (daily mixes built on the device) and reads
the hub's `/tags` (F77) and `/discover` (F88).

## Context

F78 asks for mixes from the enrichment tags plus listening history: one that follows the time of
day, and a weekly "New for you" that also offers songs not in the library, each one tap from being
added.

## Decision

1. **Built on the device, like the daily mixes.** Both are pure, seeded core functions
   (`buildTimeOfDayMix`, `buildNewForYou`) over the cached library and the log's last 90 days. They
   reuse ADR 0019's affinity, features and seeded draws, read the log and `/tags` through the same
   queries, and are kept in localStorage per server and user.
2. **The time-of-day mix is kept per part of the day.** Parts start at 5:00, 12:00, 17:00 and 22:00
   local time; late night after midnight belongs to the day before. Songs played in this part lead,
   and liked songs from other times come in when their energy and mood match what this part is
   played with. With few plays in a part yet, a fixed leaning stands in (calmer late at night). A
   timer, and coming back to the tab, rebuilds it when the part changes.
3. **New for you is kept per week, from Monday.** Library songs never played, drawn by fit to the
   user's taste, plus songs from Discover. Discover is asked once a week with `transient: true`, so
   the hub keeps no seeds from it and fetches nothing in the background. Adding goes through the
   existing add and request path (`addRow`), and Not for me through Discover's hide. A week built
   while Discover failed is not kept, so its songs come in at the next open.
4. **One row, one page.** Both are cards at the front of the daily mixes' row and open at
   `/mix/time` and `/mix/new`, so simple-mode Home keeps its sections.
5. **Words from templates.** Names and descriptions come from catalog templates; recorded answers
   keyed by `timeMixSignature` and `newForYouSignature` can stand in for the model's wording.

## Consequences

The time-of-day mix can share songs with the day's mixes. A song hidden on the Discover tab of
another device stays in this week's list on this one until the next week.

Like the daily mixes (ADR 0019), both are web only for now: the mobile app has no listening log
yet to build them from. A part of the day with too few plays for a mix is not kept, so each open in
it reads the log and the tags again until it has one.
