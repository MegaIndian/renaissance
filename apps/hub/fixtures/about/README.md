# Recorded About summaries

`RENAISSANCE_ABOUT_RECORDED=apps/hub/fixtures/about` makes the hub replay these files instead of
asking the model for the "About" summaries (F81, ADR 0021). The facts and the Wikipedia intro are
still read from MusicBrainz, Wikidata and Wikipedia; only the summary is recorded.

```json
{
  "subject": "album:*",
  "language": "en",
  "note": "what it shows",
  "response": {
    "sentences": [
      { "text": "{{facts.title}} is an album by {{facts.artist}}.", "sources": ["musicbrainz"] }
    ],
    "usage": { "input_tokens": 1800, "output_tokens": 220 }
  }
}
```

`subject` is `album:<release-group id>`, `artist:<artist id>`, or `album:*` / `artist:*` for any;
`language` is `en`, `gu` or `*`. The most specific match wins. A sentence may quote the call's own
data: `{{facts.<field>}}` (title, artist, year, area, genres, description, …) and
`{{wikipedia.first}}`, the first sentence of the Wikipedia intro. A sentence whose field is missing
is left out, and fewer than three sentences fail the check like a short live answer. `"error"` in
place of `response` replays a failed call. `usage` is billed against the budget like a live call.

| File             | Shows                                                               |
| ---------------- | ------------------------------------------------------------------- |
| `album-en.json`  | any album, English                                                  |
| `album-gu.json`  | any album, Gujarati                                                 |
| `artist-en.json` | any artist, English                                                 |
| `artist-gu.json` | any artist, Gujarati                                                |
| `uncited.json`   | a sentence with no source and an unsourced year: the check drops it |

"Report a mistake" on a recorded summary hides it for good: the refetch replays the same text,
which the hub recognises as the reported one, so the facts and the excerpt stand.
