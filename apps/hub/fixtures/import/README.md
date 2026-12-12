# Recorded import readings

`RENAISSANCE_IMPORT_RECORDED=apps/hub/fixtures/import` makes the hub replay these files instead of
calling the model when a picture or a messy pasted list is imported (ADR 0038). One JSON file per
source, keyed by the SHA-256 of the picture's bytes or of the text exactly as sent (trimmed):

```json
{
  "kind": "image",
  "sha256": "<hex>",
  "file": "playlist-screenshot.png",
  "note": "what it shows",
  "reading": {
    "name": "Road Trip",
    "entries": [
      {
        "kind": "song",
        "title": "...",
        "artist": "...",
        "album": null,
        "confidence": 0.97,
        "seen": "..."
      }
    ]
  },
  "usage": { "input_tokens": 1650, "output_tokens": 520 }
}
```

`reading` is replayed as the model's JSON and goes through the same schema, no-invention check and
budget as a live answer; `"error"` in its place replays a failed call. A test checks every `sha256`
against its picture or `text`.

| File                      | Shows                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| `playlist-screenshot.png` | A made-up phone playlist of six songs: four in the demo library, two to request           |
| `cd-shelf.jpg`            | Five made-up CD spines: the demo album, three to request as albums, one blurred (unclear) |
| `messy-list.txt`          | A pasted list the line patterns cannot read; the reading's invented extra song is dropped |

The pictures were drawn as HTML and captured with Playwright; nothing in them is a real screenshot.
