# Recorded tag answers for the demo library

`demo.jsonl` holds Message Batches results, one line per song, for the four demo tracks. Point the
hub at this folder with `RENAISSANCE_ENRICH_RECORDED=docker/demo/enrich-recorded` and the song-tag
fill-in (ADR 0018) replays these lines instead of calling Anthropic: no key, no cost.

A line's `custom_id` is "Artist - Title", so the same file fits any server holding these songs. The
file is a partial batch on purpose: Monkeys Spinning Monkeys and Carefree get tags, Fluffing a Duck's
answer is prose instead of JSON, and the line for Sneaky Snitch is cut off. Settings reads "2 of 4 songs tagged, 2 unreadable, 0 failed, 1 without an answer".
