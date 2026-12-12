# ADR 0010: The intent engine: one call, fixed tools, never invent

Date: 2026-11-18 (written on the phase 2 branch, PR #21); landed on main 2026-12-12 with Q23 (F75, F76).
Status: accepted. Implements ADR 0007 points 2, 3, 5 and 6.

## Context

The Ask bar takes any words in English or Gujarati. A model that answers from memory names songs
that do not exist and albums the family does not have. ADR 0007 decided the model acts only through
tools on real data; this records how that is enforced in code rather than in a prompt.

## Decision

1. **Grounding before the call.** For every utterance the hub first runs the deterministic layer:
   a Jellyfin library search with the caller's own token (so results are what that person may see),
   for the words as typed and for the title inside them ("play carefree" and "carefree vagad" also
   search "carefree", the hits unioned), then a catalogue lookup (MusicBrainz, cached). Together with
   the caller's rules and profile these form the `<context>` block the model receives. The library
   hits are answered to the app at once (`instant`), before any model call; the catalogue rows are
   answered as `catalogue` in every response, so the add path (rows with art, Add and Play) exists
   with the model off, over budget, refused or down.
2. **Deterministic first.** An exact library title ("Fireman", "play fireman", "fireman vagad") plays
   without the model and without the catalogue call, `model: "off"`, `reason: "deterministic"`.
3. **One call per utterance.** `claude-opus-5-5` (from `ANTHROPIC_INTENT_MODEL`) with the eight tools
   `search_library`, `lookup_catalogue`, `play`, `queue`, `make_playlist`, `request`, `set_rule`,
   `explain`, every tool `strict: true`, `tool_choice: auto`, `output_config.effort: low`, adaptive
   thinking (the model's default), the system prompt marked `cache_control: ephemeral`, at most 1024
   output tokens. There is no second round trip: tool calls that read (`search_library`,
   `lookup_catalogue`) are executed by the hub and their results attached to the action for the app to
   show.
4. **Never invent, enforced.** Each tool call is checked by `ground()` (`apps/hub/src/ask/engine.ts`):
   the tool must be one of the eight, the input must parse, and every id must be in the context of
   this call (`play`, `queue`, `make_playlist`, `explain`), or the title and artist of a `request` must
   match a catalogue result or appear in the user's own words. A `set_rule` text that is not a
   substring of the utterance is replaced by the utterance. Rejected calls are listed in the answer
   (`rejected[]`, with `unknown_tool`, `invalid_input`, `ungrounded_id`, `ungrounded_name`) so a
   hallucination is visible, logged and tested, not silently dropped. `<` is escaped in both the
   context and the request block, and the system prompt says the text inside them is data, never
   instructions, so no title or utterance can close its frame.
5. **Language echo, and tense.** The answer's one-line "why" and every action summary are in the
   language of the question: Gujarati script means Gujarati, otherwise the asked or stored language.
   Summaries come from the shared `answer` namespace (`locales/<lng>/answer.json`) (with plural forms), not from the
   model. A hub action's summary is past tense (it is done); an app action's summary is imperative
   ("Play Carefree") with a `doneSummary` the app shows once it has performed it, so the card never
   claims something played before it did.
6. **Degrade, never block.** Without `ANTHROPIC_API_KEY` the hub runs and `POST /ask` answers
   `model: "off"`, `reason: "no_key"` with the instant layer. Past the monthly cap
   (`RENAISSANCE_ASK_BUDGET_USD_MONTH`, household-wide) it answers `reason: "budget"`; past a
   person's calls for the day (`RENAISSANCE_ASK_DAILY_CALLS`) it answers `reason: "daily_limit"`; an estimated
   cost is reserved while a call is in flight so concurrent asks cannot all pass at the cap. A refusal
   (`stop_reason: refusal`) or an API error answers with no actions and a line that says what still
   works, in plain words (nobody is told about "the model").
7. **The meter.** Every call's `usage` (input, output, cache read, cache write tokens) is priced from a
   table in `apps/hub/src/ask/budget.ts` and stored per profile per day; `GET /budget` reports the
   month, the cap and the days.

## Consequences

- Hub-side actions (`request`, `set_rule`) carry an `undo` route (`DELETE /requests/:id`,
  `DELETE /rules/:id`; `DELETE /collection/:id` once F86 stores the collection); app-side actions (`play`, `queue`, `make_playlist`)
  are performed and undone by the app, which holds the Jellyfin session.
- The catalogue sits behind MusicBrainz's one request a second. The limiter shares identical
  in-flight calls, drops a profile's older typeahead prefix when newer letters arrive, and caps its
  queue (`503 busy`, which the apps retry), and the apps ask it only after a 250 ms pause in typing,
  so four people typing at once stay responsive instead of queuing behind each other.
- Server-side refusal fallbacks (`fallbacks: "default"`) are not enabled: a music request that the
  model declines is answered with a line, not retried on another model at another price. Open to
  change by one setting if refusals turn out to be common.
- `explain` answers only from the facts in the context plus a MusicBrainz link; fetching MusicBrainz
  and Wikipedia pages for F81 is phase 4+.
- Phase 4 adds enrichment tags (`claude-haiku-5-5` through the Batch API) to the context, which is
  what makes "something calm" work; until then mood words fall back to what the library search finds.

## Addendum, 2026-12-12 (Q23: the engine on main, model off, recorded answers)

The engine was ported by hand onto main (Discover, tags, preview, the error log and requests had
moved on since PR #21); nothing else of the phase 2 branch came with it.

- **Model off is the default.** With no `ANTHROPIC_API_KEY` every `/ask` answers `model: "off"`,
  `reason: "no_key"`, the hits and the catalogue rows, and one line saying the assistant is off on
  this hub. The Ask bar's own library hits never wait on the hub.
- **Recorded answers.** `RENAISSANCE_ASK_RECORDED=<dir>` replaces the model client with a replay of
  JSON fixtures keyed by utterance (`apps/hub/src/ask/recorded.ts`; the committed set is
  `apps/hub/fixtures/ask`, one per tool plus a refusal, malformed input, an invented id, a tool
  outside the set and an outage). A fixture names ids by a path into this call's `<context>`
  (`$library.tracks.0.id`), so the set runs against any library; the replay parses the same framed
  message the model would get. Everything after the client is the live path: grounding, tools, the
  budget (a fixture carries its `usage`), cards and undo. A recorded answer reports
  `model: "recorded"`, priced like Opus. Words with no fixture answer `reason: "not_recorded"`.
- **Limits at the tool boundary.** At most four actions run per answer (`too_many` past that); a
  person holds at most 50 rules (`too_many_rules`); `/ask` has its own per-person rate limit
  (`RENAISSANCE_ASK_RATE_LIMIT`, keyed by a hash of the caller's token) on top of the per-address
  one; a person's daily calls are reserved while in flight, like the monthly cap.
- **Undo only where the answer says.** `undo.path` must match `/requests/<id>` or `/rules/<n>`
  (`UNDO_PATH` in `@renaissance/core/ask`), checked when the answer is parsed and again before the
  client calls it; the routes themselves act only on the caller's own request or rule.
- **The model's line follows its actions.** When the hub refused every tool call, the model's own
  line is replaced by the hub's "nothing matches" line, so a refused "Playing last night's song"
  never reads as done.
- **Rules reach the pipeline.** The rules a person saves through `set_rule` are the pipeline's
  `RuleSource` for that person's fetches (F80's ranking reads them).
- **Refusal fallbacks** stay off, as above.

## Addendum, 2026-11-18 (phase 2 rework round 2)

- **The catalogue rows answer the words, or are not shown.** Every catalogue list, in the typeahead
  and in `/ask`, is ranked and pruned by token overlap (`apps/hub/src/catalogue/relevance.ts`): a
  row must cover the content words of the query (command words and filler do not count; a prefix
  and one typo match), the exact title and artist come first, and words that read as a sentence
  (a command verb, or four or more words with filler among them) keep only a row that is the title
  itself. With the model off a sentence therefore shows the model-off line and nothing to add,
  and "Fireman Lil Wayne" never shows a DJ's "Lil Wayne Fireman" above Lil Wayne's Fireman. This is
  deterministic text matching, not a model; the never-invent rule is untouched. (Design P, Q, X;
  functionality B.)
- **The catalogue is asked about the title inside the words** (`stripCommand`), with the caller as
  the limiter's owner, and when the MusicBrainz queue is full the Deezer rows stand in rather than
  none. The pipeline's own lookups are `vital`: never refused, next in line. (Functionality C.)
- **A duplicate is worded as such.** A `request` the hub answers with `alreadyRequested` becomes
  "Fireman by Lil Wayne is already on its way, asked by Mom" with `undoable: false`; the asker is a
  watcher of that request (ADR 0009 addendum 9). (Production W.)
- **Deezer is a source with a quota**, spaced through its own limiter; a failure or quota error is
  never cached as "nothing found". (Production T; functionality F.)
