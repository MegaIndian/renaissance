# ADR 0036: The talking DJ: intros from known facts, spoken on the device

Date: 2026-12-12 (Q67, F85). Status: accepted. Builds on ADR 0007 and ADR 0010 (the intent engine's
model calls, budget and recorded answers).

## Context

F85 asks for a DJ that says a sentence or two between songs. Two things can go wrong. A model asked
"introduce this song" answers from memory: a release year, a chart place, a band member, a story
that is not true of the family's copy or not true at all. And speech can trample the music: a voice
over a chorus at full volume, or a voice that keeps talking after Next.

## Decision

1. **Facts in, nothing else.** The app sends the song's own fields from its library (title, artist,
   album, year, up to three genres), why it is in the mix when a screen said so, and the part of the
   day from the device's clock. The hub adds the song's mood words from its tags (F77). That set is
   the `<facts>` block, escaped as data; the system prompt allows nothing beyond it. The track id is
   never sent to the model.
2. **Checked out.** The model's words pass `introProblem` (core, shared with tests) or are not used:
   at most two sentences and about 30 words (12 seconds at 2.5 words a second), no markup or
   unfilled placeholder, and no figure (Latin or Gujarati digits) that is not a whole figure in the
   facts. The facts' own words are taken out before the markup, sentence and figure checks, so a
   title quoted as written ("Song [Remastered 2011]", "Mr. Brightside") passes. A refused intro
   answers with the template and `reason: "ungrounded"`; one cut off at the token cap (160, 400 for
   Gujarati script) with `"truncated"`; neither is ever spoken as the model wrote it.
3. **Always something to say.** The template, "Up next, <title> by <artist>, from <album>, <year>."
   with whatever of album and year is known, in English or Gujarati (`dj` namespace), answers when
   there is no key, the month's budget or the person's daily calls are spent, the call fails, the
   model refuses, or the words fail the check. So the DJ works with no key at all.
4. **One budget.** Intro calls reserve and record through the Ask path's budget (ADR 0010) and count
   against the person's daily calls, priced as the DJ model (`ANTHROPIC_DJ_MODEL`, default
   `claude-haiku-5-5`: a short text answer needs no tools and no Opus). One call per intro, at most
   160 output tokens, the system prompt cached.
5. **Cached per song and context.** An intro is kept 30 days under a hash of its facts (song fields,
   moods, reason, part of the day, language), so a song heard again in the same context calls
   nothing. A refused, cut-off or declined intro's template is kept a week, so a song the model keeps
   getting wrong is not paid for on every play; an outage or a spent budget is not kept. One
   person's two asks for the same intro at once make one call (per person, so one person's spent
   day is never another's answer).
6. **Recorded mode.** With `RENAISSANCE_ASK_RECORDED=<dir>` the intros replay from `<dir>/dj`, keyed
   by title (and artist and language), with `"*"` for any song and the facts filled into
   `{title}`-style slots; the replay goes through the same check, cache and budget.
7. **Speech on the device first.** The web app speaks with the browser's `speechSynthesis` (free,
   local): the stored voice when it speaks the language, else the default, else the first; English
   at rate 1, Gujarati at 0.95. A device with no Gujarati voice asks for the English intro. The
   `Speaker` interface and `speakerSource` are the seam for a voice the hub renders later.
8. **Never over a song at full volume.** The next song's intro is asked for 30 seconds before the
   end and started so it ends about when the song does, with the songs ramped down to 20 %; the new
   song stays down until the voice ends. The first song of a mix has no song before it, so its intro
   is said over its first seconds, turned down the same way (dropped if not ready 8 seconds in). The
   duck is a separate factor in the audio port, never the person's volume, so it is never saved.
   Where a page cannot set a song's volume (iPhone and iPad Safari) the DJ stays quiet and Settings
   says why. A voice that never reports its end is cut after twice its length, so the music always
   comes back up.
9. **The person is in charge.** Off by default. Settings: on or off, every song / every few songs
   (every third) / only at the start of a mix (a new queue), and the voice. At most 20 intros an
   hour. Next, Previous, a tapped song (any change that is not the song ending by itself), a pause,
   or switching the DJ off stops the voice at once and brings the volume back. A new mix is a new
   queue (no song of the old one kept); shuffling, moving or adding songs is the same mix. Repeat
   one has no next song and no intro. The DJ's code loads in its own chunk only once it is on.

## Consequences

- The shell grows by the switch that loads the DJ and the duck factor (about 0.3 kB); the DJ and
  the speech code are lazy chunks.
- With every song on and no cache, a person uses one daily call per song: the daily limit (200)
  bounds it, and the template takes over past it.
- Words the model could have said truthfully ("from the album that made their name") are refused
  when the facts do not hold them; plainer intros are the price of never inventing.
- Mobile speaks nothing yet (expo-speech is a later change); the hub-side voice is a later change.
- iPhone and iPad web stay quiet until the songs can be ducked there (Web Audio gain needs the
  streams served for CORS).
- `reason` ("why it is in this mix") is in the API and the prompt; no screen passes one yet.
