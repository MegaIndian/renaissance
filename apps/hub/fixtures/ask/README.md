# Recorded Ask answers

`RENAISSANCE_ASK_RECORDED=apps/hub/fixtures/ask` makes the hub replay these files instead of calling
the model (ADR 0010, addendum 2026-12-12). One JSON file per utterance:

```json
{
  "utterance": "play monkeys",
  "aliases": ["monkeys vagad"],
  "note": "what it shows",
  "response": {
    "stop_reason": "tool_use",
    "content": [
      { "type": "text", "text": "One line" },
      {
        "type": "tool_use",
        "name": "play",
        "input": { "itemId": "$library.tracks.0.id", "kind": "track" }
      }
    ],
    "usage": { "input_tokens": 320, "output_tokens": 90, "cache_read_input_tokens": 1650 }
  }
}
```

The words match after lower-casing and dropping punctuation. A string starting with `$` is a path
into the `<context>` the hub built for this call (`library.tracks`, `library.albums`,
`library.artists`, `catalogue.songs`, `catalogue.albums`, `catalogue.artists`; catalogue ids are
`catalogueId`), so the set works against any library. A literal id is sent as written. `"error"`
in place of `response` replays a failed call. `usage` is billed against the budget like a live call.

| Words (demo library)                 | Shows                                              |
| ------------------------------------ | -------------------------------------------------- |
| `play monkeys`                       | `play` on the first library track                  |
| `monkeys vagad`, `monkeys વગાડો`     | `play`, answered in Gujarati                       |
| `lil wayne nu fireman lavo`          | `request`, answered in Gujarati                    |
| `live gaana nahi joie`               | `set_rule`, answered in Gujarati                   |
| `queue duck`                         | `queue`                                            |
| `get me sneaky`                      | `make_playlist`                                    |
| `get me fireman by lil wayne`        | `request` from the first catalogue song, with Undo |
| `no live versions please`            | `set_rule`, with Undo                              |
| `find monkeys`                       | `explain`                                          |
| `find kevin`                         | `search_library` with other words                  |
| `albums by lil wayne`                | `lookup_catalogue`                                 |
| `write me a poem about my neighbour` | a refusal                                          |
| `play the broken one`                | malformed tool input, refused (`invalid_input`)    |
| `play the song from last night`      | an id no tool returned, refused (`ungrounded_id`)  |
| `delete my library`                  | a tool outside the set, refused (`unknown_tool`)   |
| `what is playing in the kitchen`     | the model call failing                             |
