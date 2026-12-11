# Plan: follow-ups from the /simplify review

Items skipped during the cleanup of the "Not in context" / ≈ estimate / background `/context` recheck work.
Delete this file when every item is done or dropped.

## Phase 1: data model over display strings

- [ ] **Estimates as a flag, not a baked label.** `sidebarSections` → `approx` writes `label: '≈' + fmt(value)` and
  appends English to `title`; `catRows` writes `label: ifLoaded(value)`. Put `estimated` (or a count of estimated
  tools) and `ifLoaded` on the row instead. Then `row()` on the page and the row line in `summary()` add the ≈, the
  "if loaded" and the hover text in one place each. Tests then check the flag instead of matching `/^≈/` or `/estimated/`.
- [ ] **Unknown sizes as `undefined`, not `0`.** `mcpSplit` gives tools `/context` did not size `value: 0, unsized: true`.
  Every consumer then has to tell 0 and unknown apart, and each does it differently: `fullCost` (unsized count from
  `serverCosts`), "Deferred MCP servers" (`s.deferred.value ? … : '… unknown'`). "Heaviest deferred MCP tools" doesn't
  check at all and lists them as 0. Keep one `deferred.unsized` count on the server in `place`, and drop unsized tools
  from `toolRows`. Check the snapshots: rows that read 0 today change.

## Phase 2: fewer wasted background runs

- [ ] **Remember recheck outcomes across server starts.** A server that never connects for `claude -p` (claude-artifacts
  here) costs two full `claude -p /context` runs on every `--serve`/`--restart`. Store the missing set that was
  rechecked without success in the state file, and skip `recheckContext` when the new server's missing set is the same.
  Decide first whether that state should expire (a server may start connecting later).

## Phase 3: small cleanups

- [ ] **`row()` signature.** It takes 8 positional parameters (`name, title, value, mx, hue, attrs, off, label`). Pass the
  sidebar row object plus `{ off, attrs }`; update the caller in `panels()`.
- [ ] **Shadowed test helper.** In `test/golden.test.mjs`, "the sidebar splits MCP servers into loaded and deferred tools…"
  defines a local `section(title)` that maps rows to strings, which shadows the file-level `section(data, title)`.
  Rename it (e.g. `rowsOf`) or build it on the shared helper.
- [ ] **"Not in context" text in two places.** The title and the "Not part of the used total." note are written in
  `sidebarSections` and again in `summary()`. Make them one constant if they change again (only two uses today).
- [ ] **Calibration ratio per rebuild (optional).** `mcpSplit` recomputes the definition/`/context` ratio on every live
  rebuild. It's negligible next to the rebuild itself; cache it in `contextModel` only if profiling says so.
