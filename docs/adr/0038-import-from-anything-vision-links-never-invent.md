# ADR 0038: Import from anything: vision reading, public pages, never invent

Date: 2026-12-12 (Q28, F79). Status: accepted. Builds on ADR 0007 and ADR 0010; uses #62's matcher.

## Context

F79 asks for an import from whatever a person has at hand: a screenshot of a playlist, a photo of a
CD shelf, a pasted list, or a public Spotify or Apple Music link. The songs found go through the
Spotify CSV import's matcher and review screen (#62); matched songs become a playlist with Undo, the
rest can be requested. Two of these sources need reading that the line patterns cannot do (a picture,
a messy paragraph), and two need a server to fetch a page the browser cannot (CORS).

## Decision

1. **One hub route, `POST /import/extract`**, signed in, its own per-person limit
   (`RENAISSANCE_IMPORT_RATE_LIMIT`, default 10 a minute) and a 6 MB body limit for this route only.
   It returns a list (`Extraction` in `@renaissance/core/import-anything`), never a match: the app
   matches against its own library cache with #62's matcher, so the hub needs no library access here.
2. **Cheapest reader first.** Pasted text goes through line patterns (`Artist - Title`, `Title by
Artist`, tab-separated, numbering, bullets and durations stripped); the app runs them itself and
   the hub runs them again for direct callers. Only text they cannot read (under 60 % of lines) goes
   to the model. An `A - B` line is matched both ways round and the better answer kept.
3. **Pictures and messy text: one model call** to `ANTHROPIC_INTENT_MODEL` (`claude-opus-5-5`) with
   the picture as vision input (base64; PNG, JPEG, WebP or GIF, sniffed from its first bytes, at most
   3.75 MB; the web app scales anything over 1568 px down first), `output_config.format` with a JSON
   schema (forced tool use is not accepted by this model) and `effort: low`, then zod on the answer.
   Every entry carries `seen`, the words the model says it read for it, and a `confidence`; below 0.5
   it is counted as unclear and left out.
4. **Never invent (ADR 0007 point 2).** An entry is kept only when its title, artist and album are
   words of its source: the pasted text, or for a picture its own `seen` words. Anything else is
   dropped and counted (`dropped`), and the review screen says how many. The prompt says the same,
   but the check is in code. For pasted text that is proof; for a picture it is a consistency check
   only, because the model writes `seen` as well as the entry: it catches a model that corrects or
   completes what it read, not one that invents a song and claims to have read it. That is why a
   picture's list goes through the review screen and nothing is requested without a tap.
5. **Budget.** Every model call goes through ADR 0010's meter: the household monthly cap and each
   person's daily calls, reserved before the call and billed from the answer's usage. With no key or
   a zero cap the reader is off; pasted lists and links still work.
6. **Recorded mode.** `RENAISSANCE_IMPORT_RECORDED=<dir>` replays readings keyed by the SHA-256 of the
   picture's bytes or the text as sent (`apps/hub/fixtures/import`: a playlist screenshot, a CD-shelf
   photo, a messy pasted list, all made up), through the same schema, check and budget.
7. **Links, no account.** Spotify: the public embed page (`open.spotify.com/embed/<playlist|album>/<id>`),
   whose `__NEXT_DATA__` JSON lists title, artists and duration (at most 100 songs). oEmbed has only
   the name and the Web API needs a client token, so neither. Apple Music: the public page
   (`music.apple.com/<store>/<playlist|album>/<id>`), its `serialized-server-data` track list, with the
   album's schema.org JSON-LD as fallback. The Apple Music API needs a developer token, so not that.
   No model reads a page.
8. **Server-side request forgery.** The page address is built from the id `parseMusicLink` accepted
   (22-character Spotify ids, numeric or `pl.` Apple ids, two-letter stores), never from the pasted
   text. Only `https://open.spotify.com` and `https://music.apple.com` on the default port are
   fetched; redirects are followed by hand only to those hosts, at most twice; the answer must be
   `text/html`, is read to at most 4 MB, and the fetch gives up after 10 seconds. Song, artist and
   short (`spotify.link`) links are refused rather than resolved.
9. **Gaps become requests** through the existing `POST /requests`, one per song (an album from a shelf
   is requested as an album), at most 50 per tap, stopping at a rate limit; one toast says how many,
   with an Undo that cancels the new ones.

## Consequences

- A page layout change at Spotify or Apple breaks that link type until the parser follows; the
  recorded pages in `apps/hub/test/fixtures/import` pin today's shape.
- A picture costs about one to three cents on Opus 5.5 against the same cap as the Ask bar.
- The mobile import screen and #69's batch request path (one hub call, a request playlist) are not
  part of this; when #69 lands, Request missing here should move to its batch route.
