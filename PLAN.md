# Plan: follow-ups from the /simplify review of live-page

## Phase 2: less work per live update (every 1s poll while the session is active)
- [x] timelineOf bumps version only when a row the page may have changed, and says from which row (rows are still rebuilt whole: an earlier row's tile and size can change with a later reply)
- [x] refreshTranscript redraws rows only when what the chips depend on changed; the pane only when its row changed
- [x] The search text of a row is cached in a WeakMap by its source (like sizeOf), not per timeline build
- [x] publish() rebuilds a subagent view only when that agent's offset, finished or name changed, or the picker did
- [x] An earlier session's view keeps its encoded details and re-encodes only the rest
- [x] trackAgents skips readEntries when an agent's file size equals its offset, and reads meta.json again only when it changed

## Phase 3: one reader for a project's transcript heads
- [x] One cached head reader (headReader, in sessions.mjs with transcriptChain): via, first prompt, start time
- [x] transcriptChain and sessionLister both use it, instead of listing the folder and reading heads each on their own

## Phase 4: small reuse
- [ ] A helper in helpers.js binds a checkbox to a stored setting; use it for the 5 toggles in content.js and transcript.js

## Later, only if Phase 1 (done: no new tab while a page is open) is not enough
- Replace the per-page stream with polling a versioned model (or one stream per origin in a SharedWorker); this would drop the pause, ping and stopped machinery

## Verify each phase
- npm run typecheck and npm test; serve.test and page.test cover the stream, ping and Retry paths
