# Recorded DJ intros

With `RENAISSANCE_ASK_RECORDED=apps/hub/fixtures/ask` the talking DJ's intros (F85, ADR 0036) come
from this folder instead of the model. One JSON file per intro:

```json
{
  "title": "Monkeys Spinning Monkeys",
  "artist": "Kevin MacLeod",
  "language": "en",
  "note": "what it shows",
  "text": "{title} by {artist}, a playful one to keep things moving."
}
```

`title` matches the song's title after lower-casing and dropping punctuation; `"*"` matches any song
no other file names. `artist` and `language` narrow the match when given. `text` may name the facts
the hub sent as `{title}`, `{artist}`, `{album}`, `{year}`, `{mood}`, `{genre}`, `{reason}` and
`{partOfDay}`; a fact the hub did not send stays as written and the check refuses it. `"error"`
replays a failed call; `"stop_reason": "refusal"` a refusal. The words go through the same check as
the model's (two sentences, about 30 words, no figure that was not sent), and `usage` is billed
against the budget like a live call.

| Song (demo library)        | Shows                                                       |
| -------------------------- | ----------------------------------------------------------- |
| any song, English          | an intro from the title and artist                          |
| any song, Gujarati         | the same in Gujarati                                        |
| `Monkeys Spinning Monkeys` | a written intro                                             |
| `Fluffing a Duck`          | a year and an award it was not given: refused, the template |
| `Carefree`                 | three sentences, past 30 words: refused, the template       |
| `Sneaky Snitch`            | the call failing: the template                              |
