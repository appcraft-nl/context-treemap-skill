# Plan: follow-ups from the /simplify review of live-page

## Phase 1: pages no longer pile up on one server (root cause of "Loading…")
- [ ] A re-run of /context-treemap that reuses a server with an open stream does not open another tab (context-treemap.mjs report/openInBrowser)
- [ ] The server reports its open streams (clients.size) where the launcher can read it
- [ ] Optional: the existing page is told to flash or come forward instead
- [ ] Then the 10s fetch timeout is only a safety net: reword its comment in helpers.js so it no longer blames other pages' streams
- [ ] The probe after a dropped stream checks the server without moving lastPing (today /ping keeps a server up for 2h)

## Phase 2: less work per live update (every 1s poll while the session is active)
- [ ] timelineOf builds rows incrementally and bumps version only when an existing row's key, tokens or agent changed
- [ ] refreshTranscript redraws rows only when what the chips depend on changed; showSelected skips an unchanged row
- [ ] The search text of a row is cached in a WeakMap by its source (like sizeOf), not per timeline build
- [ ] publish() rebuilds a subagent view only when that agent's offset, finished or name changed, or the picker did
- [ ] An earlier session's view keeps its encoded details and re-encodes only the rest
- [ ] trackAgents skips readEntries when an agent's file size equals its offset, and reads meta.json again only when it changed

## Phase 3: one reader for a project's transcript heads
- [ ] One cached head reader per project folder in transcript.mjs: via, first prompt, start time
- [ ] transcriptChain and sessionLister both use it, instead of listing the folder and reading heads each on their own

## Phase 4: small reuse
- [ ] A helper in helpers.js binds a checkbox to a stored setting; use it for the 5 toggles in content.js and transcript.js

## Later, only if Phase 1 is not enough
- Replace the per-page stream with polling a versioned model (or one stream per origin in a SharedWorker); this would drop the pause, ping and stopped machinery

## Verify each phase
- npm run typecheck and npm test; serve.test and page.test cover the stream, ping and Retry paths
