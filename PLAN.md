# Plan: follow-ups from the /simplify review

Two refactors the review raised and the cleanup skipped, because each reaches past a cleanup. Delete this file when both are done or dropped.

## 1. One place decides which transcript is the session's — done

`transcriptChain(since)` → `currentTranscript(file)` walks the whole `/clear` chain (this fixed a second `/clear` written in the same poll being missed); the server's `update()` polls it and resets through `readTranscript()`, which owns the per-transcript state in `tx`. Static mode does not follow the chain: an explicit session ID means that session.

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
