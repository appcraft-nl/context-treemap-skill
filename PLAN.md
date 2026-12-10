# Plan: let the content view reuse the token split's own bookkeeping

Delete this file when every phase is done.

## Context

`scripts/context-treemap.mjs` splits a Claude Code session's context window into treemap tiles. With `--serve`, the live
page can open a tile and list what's behind it: a dialog served by `/content?key=…` (the list) and `&item=N` (one item in
full). Keys are `start:<category>`, `bucket:<Messages bucket>` and `calls:<tool full key>`. They are set as `content` on
tree nodes in `messageParts` and `fitStart`. The feature landed in commit 7d1f13f.

## Problem

`tileItems` walks the transcript a second time and re-implements the rules that `itemsOf`, `exactSplit`,
`estimateSplit` and `fitStart` use to decide what counts where:

- the bucket rules: user vs assistant, string content, text, image, thinking and `redacted_thinking` blocks;
- the attachment rules: `INTERNAL_ATTACHMENTS`, `LATE_ATTACHMENTS`, and attachments before the first reply;
- the skipping of `isCompactSummary` entries;
- the tool key `Skill › x` vs the tool name (a copy of `groupCalls`).

The start categories use yet another mechanism: a `live.texts` map that `startParts` fills through a 4th `text`
argument to `add`, plus a third pass over late attachments in `fitStart`. The copies already disagree:

- Without usage figures, `estimateSplit` counts the compaction summary under "Your messages", but `tileItems` leaves it
  out.
- With usage figures but no recorded first request, messages from before the first reply belong to the baseline, yet
  `tileItems` lists them under Messages.
- The dialog sizes items from the text it displays, not from the split's weights. Images are counted with their base64
  data, redacted thinking by `b.data`, and tool results by `estTok(b.content)`. So item sizes and the "Heaviest"
  ranking don't match the tile.
- `fitStart` and `messageParts` check the process-wide `isServer` flag to decide whether to add `content` keys. Because
  of the check in `fitStart`, start texts are also built in static-file mode, where nothing uses them.

## Phases

- [ ] **1. Record sources in `itemsOf`.** Each item it returns also carries where it came from: the entry index, the
      block (or the attachment), and the timestamp.
- [ ] **2. File items as they're counted.** `exactSplit` and `estimateSplit` keep a map from content key to items,
      using the same bucket and the same `full` key they count under. Each item keeps its weight `w`, and in the exact
      split also its exact share. A tool's input and result are paired by `tool_use_id` as they are now. In
      `fitStart`, late attachments' items move to the start category, together with the `late.values` it already
      moves.
- [ ] **3. Start categories keep raw pieces.** They store references (the system prompt blocks, each tool object, each
      section chunk, each late attachment) instead of pre-formatted text. `add(name, text, child)` derives the size
      from the text, which drops the separate `est` argument and the positional `undefined`s. Drop `live.texts`.
- [ ] **4. `tileItems` becomes a lookup.** It finds the key and only renders: `resultText`, the image placeholder,
      `firstLine` and `callSummary` stay as presentation helpers. Show the split's weights as the item sizes.
- [ ] **5. Always emit `content` keys.** Drop the `isServer` checks in `fitStart` and `messageParts`; the page already
      ignores the keys unless `LIVE`. Make sure the static page doesn't keep large references it doesn't need:
      `if (!isServer) entries = null` is there to save memory.
- [ ] **6. Remember the last result.** Keep the last `tileItems` result per key in the server
      (`{ session, key, items }`, checked by identity, since `session` is replaced on every update), so `&item=N` and
      repeated list fetches don't redo the lookup.
- [ ] **7. Verify.**
  - `npm test` passes and the golden snapshots don't change: tile totals must stay identical, so update a snapshot
    only if an intended change explains it.
  - `test/serve.test.mjs` covers the agreements: the items under a bucket key add up to that bucket's tile value
    (within rounding), the compaction summary appears in the same place in both modes, and `calls:` keys work for
    skill calls.
  - A manual check with `node scripts/context-treemap.mjs --serve` in a real session: the dialog's item sizes match
    the tile they came from.

## Smaller cleanups found in the same review (content feature only)

- [ ] One client view object `{ key, title, ref, list, status, sel, cache, shown, seq }` instead of five loose globals
      plus `dlg`; read `dlgEl.hidden` instead of `dlg.open`; one check for out-of-date responses instead of
      `contentSeq` plus `dlg.loading`.
- [ ] One row renderer for `panels()`, the sidebar's Heaviest rows and the dialog list (one `data-` attribute for the
      item index); one helper for the "N items · ≈T tokens" line.
- [ ] The saved sidebar width goes through `store()`; one `scheduleRender(ms)` for the three render debounces; a
      shared `.close` style; drop the unused `#detail .actions .btn` margin.
- [ ] One `firstReplyAt(entries, start)` for `firstRequest` and `tileItems`; one `callKey(name, skill)` for
      `groupCalls` and `tileItems` (both may disappear with phase 4); parse the request URL once in the server.
- [ ] On live updates, compare the raw `/content` response text instead of encoding both lists to JSON.
