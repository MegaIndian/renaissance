# ADR 0018: Song tags the websites leave empty are guessed by Haiku through Message Batches

Date: 2026-12-12. Status: accepted. Adds to ADR 0007 (keys on the hub, strict JSON) for F77.

## Context

F77 tags every library song once. The website-first part (#45) reads MusicBrainz listener tags and
Deezer tempo and loudness into mood words and an energy. Many songs get nothing from either site, and
no site gives era, language, vocal or instrumental, or explicit. ADR 0007 already names Claude Haiku
through the Batch API for enrichment. The library is about 350 songs and grows a few at a time.

## Decision

1. **One batch per run, every song without a guess.** A hub job (`apps/hub/src/enrich/`) lists the
   library, takes every song with no stored guess (songs queued from Ready first), and sends one
   Message Batches request each on `ANTHROPIC_ENRICHMENT_MODEL` (`claude-haiku-5-5`): title, artist,
   album, year, genres, and the first 1,500 characters of the lyrics when Jellyfin has them, at low
   effort with a strict JSON output format. It runs after each six-hourly website pass and 15 minutes
   after a song reaches Ready, so a burst of downloads goes in one batch.
2. **Checked, then stored apart.** Every result line is parsed and checked with a strict zod schema
   (seven mood words, energy 0 to 1, a decade, an ISO 639-1 code, vocal or instrumental, explicit).
   A line that is not JSON, an answer that fails the schema, an errored or refused request, and a song
   with no line are counted, not stored, and the song goes again next run. Passing answers go in
   `model_tags`, never in the website tags' cache.
3. **Websites win.** `GET /tags` merges per song: website mood and energy stand; a guess fills only
   empty fields and lists them in `guessed`. Advanced mode marks those fields in the Mood panel.
4. **Caps priced before sending.** Each request is priced from its length (3.5 characters a token,
   400 output tokens) at the Batch API's Haiku price. A run stops adding songs at
   `RENAISSANCE_ENRICH_RUN_CAP_USD` (0.25) or at what is left of `RENAISSANCE_ENRICH_MONTH_CAP_USD` (1);
   actual spend from each result's usage goes in the household `usage` table under the profile
   `hub:enrich`, so the month's total is one query.
5. **Resumable.** The batch id and its songs are written to `tag_batches` before polling. A restart
   finds the open batch and reads it back instead of sending a second one; a failed poll leaves it
   open for the next run.
6. **Off without a key, replayable without one.** With no `ANTHROPIC_API_KEY` the job sends nothing
   and its status says so. `RENAISSANCE_ENRICH_RECORDED` names a folder of batch-result `*.jsonl`
   files that is replayed instead (tests, demos); a line's `custom_id` is the item id or
   "Artist - Title", so one file fits any server with those songs. Replayed spend is kept under
   `hub:enrich:recorded`, apart from real spend.
7. **Status for admins.** `GET /tags/status` gives website, guessed and untagged counts, the queue,
   the month's spend against the cap, and the last run; Settings shows it to admin profiles.

## Consequences

- One run over 350 songs is about 120,000 input and 50,000 output tokens: about 2 US cents at Batch
  API prices ($0.05 and $0.25 per million). The cautious price before sending is at most about
  5 cents, under the default caps. Later runs send only new songs.
- A guess is kept once made (a song that leaves the library drops out of `/tags`); a later website
  answer still wins at merge time, so a guess never hides it.
- Batches can take up to 24 hours; the job holds one open batch at a time and waits for it.
- The model sees only the song in front of it and answers fixed fields; it cannot add a song or an id,
  which keeps ADR 0007's rule.
