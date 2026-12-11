# Plan: follow-ups from the /simplify review

Two refactors the review raised and the cleanup skipped, because each reaches past a cleanup. Delete this file when both are done or dropped.

## 1. One place decides which transcript is the session's

**Now.** Two code paths decide which file is "the session":
- `sessionTranscript()` maps `CLAUDE_CODE_SESSION_ID` to a file once, at startup.
- `followClear()` in `serve()` scans the project folder for a `derived-from … via: "clear"` record. It then swaps the module state itself: `transcript`, `offset`, `entries`, `snapshotAt` and `statePath`.

`update()` already has its own reset path, for a transcript that was rewritten (`r.reset`).

**Cost.** Any new per-transcript state has to be reset by hand in `followClear` too, and the two lookups can drift apart. For example, `sessionTranscript()` looks in every project folder, while `followClear` looks only in the current one.

**Proposal.**
- [ ] Add `currentTranscript(file)`, which returns the newest transcript in the chain `file` starts. A transcript is next in the chain when its `derived-from` record names the previous one with `via: "clear"`. It holds the folder scan, the mtime gate and the not-cleared cache that are now in `followClear`.
- [ ] Have `update()` ask it for the path on every poll. A changed path takes the same branch as a rewritten file (`reset`). `update()` also re-points the watcher and moves the state file, through `claimState`/`releaseState`.
- [ ] Gather the per-transcript state (`transcript`, `offset`, `entries`, `snapshotAt`) into one object that a single function resets, instead of loose module `let`s.
- [ ] Decide whether the static mode should follow the chain as well. A run started with the old session ID after `/clear` would then show the newest session rather than the cleared one. Probably not: an explicit ID should mean that session.
- [ ] Tests: the existing `/clear` test in `test/serve.test.mjs` should pass unchanged. Add a case for two `/clear`s in a row, and one for a transcript that is rewritten after a switch.

## 2. One check for a snapshot that no longer matches

**Now.** The live page can go stale against the `/context` snapshot it read at startup in three ways, and each is handled differently:

| Cause | Header | `/summary` 409, so the next run restarts the server |
|---|---|---|
| Newer `/context` output in the transcript | "newer /context output: …" | yes |
| Latest reply's model ≠ `/context` model | "model changed since /context …" (in `buildData`) | no |
| Server switched sessions after `/clear` | nothing | no |

**Cost.** Three header texts and three code paths. Adding a fourth cause, such as a new MCP server connected mid-session, means touching all three places.

**Proposal.**
- [ ] One function, `snapshotDrift(live)`, returns a list of reasons: `{ code, text, restart }`. Both `buildData` (for the header lines) and the `/summary` handler (for the 409) read it.
- [ ] Set `restart` only where a new server would actually read something newer:
  - **Newer `/context`:** `restart: true`, as now.
  - **Model changed with no newer `/context`:** `restart: false`. A restart reads the same old snapshot, which is why the cleanup skipped this; the header note asks you to run `/context`.
  - **`/clear` followed:** `restart: false`, with a header note such as "following the session /clear started; start categories from the earlier /context" when the start split isn't from a recorded first request. When it is, no note is needed.
- [ ] Have the `stale` flag in `serve()` come from this list rather than being its own variable.
- [ ] Tests: one golden case for each reason's header text, and one serve case for the 409. The existing "newer /context" assertions should still pass.

## Order

Do 1 first: 2's `/clear` reason reads the session switch that 1 makes explicit. Each is one commit, with tests first.
