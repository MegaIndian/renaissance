# ADR 0021: About notes from cited sources, read by the hub

Date: 2026-12-12 (Q51, F81). Status: proposed (parked on PR #73's branch).
Builds on ADR 0007 (keys on the hub only, the budget) and ADR 0010 (the intent engine).

## Context

F81 asks for "tell me about this album": who made it, when, on which label, what the encyclopedia
says, in the reader's language. A model asked that question answers from memory, and memory about
records is where models invent most: release years, labels, awards, members. The household reads
Gujarati and English, and Gujarati and Hindi Wikipedia hold pages English does not, and the other
way round. The hub already talks to MusicBrainz under a one-a-second limiter and keeps the only key.

## Decision

1. **The hub reads the sources, the model only rewords them.** `GET /about/:kind/:id` finds the
   album (release group) or artist in MusicBrainz, by the MusicBrainz id the file carries, else by
   an exact-name search at score 90 or more that exactly one row passes (an album's credited artist
   must match too; an album with no artist is not searched); it reads the release group and up to 25 official
   editions (labels, media) or the artist, then the linked Wikidata item and the Wikipedia intro.
   Nothing is read from memory, and the model sees only these texts.
2. **The reader's language first.** A Gujarati reader gets the Gujarati page, else the Hindi one,
   else the English one; an English reader gets English. The page's language is shown with the
   excerpt and on the source link.
3. **Every sentence cites, or the summary goes.** One call per item and language to the intent model
   with one strict tool, `write_about`, forced: 3 to 5 sentences, each with the ids of the sources it
   came from (`musicbrainz`, `wikipedia`, `wikidata`). The hub drops the whole summary when any
   sentence has no source, names one it was not given, or holds a year no cited source holds
   (Gujarati and Devanagari digits read as Latin ones). One bad sentence makes the rest suspect.
4. **The facts stand without the model.** With no key, no budget, no Wikipedia page, a dropped or a
   reported summary, the note is the facts block (year, label, genres, tracklist notes) and the
   Wikipedia excerpt with links, and one line says why.
5. **Cached per item and language.** Sources for 30 days (a day when Wikimedia failed), the summary
   beside them, a dropped summary marked for a week so a refusal is not paid for on every visit,
   identical requests in flight shared. The summary call is billed to the person who opened it,
   against the same household cap and daily limit as the Ask bar.
6. **Polite to the sources.** MusicBrainz through the hub's one-a-second limiter in the typing
   lane (someone is waiting; Discover's background batch is not ahead of them); Wikidata and Wikipedia through a limiter of their own, one call every 250 ms,
   with the hub's User-Agent naming the app and a contact.
7. **"Report a mistake" hides for good and reads again.** Only the summary shown can be reported;
   its hash is kept a year and that text is never shown again for the item and language. The sources are read again and a new
   summary written, at most once per item every ten minutes.
8. **The Ask bar's `explain` points at the same note.** The answer carries `result.about` (`kind`,
   `id`) for an album, an artist or a catalogue song's album; the app fetches `/about` for the card.
   The Ask answer itself stays one model call (ADR 0010 point 3).
9. **Recorded summaries for tests and judging.** `RENAISSANCE_ABOUT_RECORDED` replays `write_about`
   calls keyed by subject and language, with templates that quote the call's own facts and intro,
   so the whole path (citation check, budget, report) runs with no key.

## Consequences

- An album without MusicBrainz tags and with a name MusicBrainz spells differently gets the library's
  own facts and no summary.
- The Wikipedia intro can disagree with MusicBrainz (A. R. Rahman's birth year differs between the
  Gujarati page and MusicBrainz); a sentence citing each says what each says, and the reader sees
  both links.
- The year check catches invented dates, not invented words; a claim without a year that a source
  does not support passes the check. "Report a mistake" is the backstop.
- Summaries in Gujarati are written by the model from Gujarati, Hindi or English text; their
  wording wants a Gujarati reader's ear.
