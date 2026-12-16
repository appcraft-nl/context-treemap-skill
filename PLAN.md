# Split context-treemap.mjs into cohesive modules

The entry stays `scripts/context-treemap.mjs`. After every phase: golden snapshot byte-identical, `npm test` green, one commit (no push). Delete this file when done.

## Phase 1: pure helpers + multi-file fingerprint
- [x] `scripts/lib/util.mjs`: numbers, names, nodes (estTok, fmt, num, serverLabel, scaleTo, toolGroup, byGroup, …)
- [x] `scripts/lib/transcript.mjs`: session file lookup, JSONL reading, /clear chain, entry accessors
- [x] `scripts/lib/skills.mjs`: skills on disk (addSkillDetails takes `skills` as a parameter)
- [x] `scripts/lib/history.mjs`: scanHistory (takes `days` as a parameter); findUnused follows in phase 3
- [x] `lib/version.mjs`: `build`/stamp cover every file under `scripts/` (sorted, globbed); `serve.test` copies the whole folder
- [x] Test: editing `lib/util.mjs` in the copy makes the next run hand over to a new server

## Phase 2: the page
- [x] `scripts/page/index.html`, `style.css`, `client.js`; `page()` inlines them after a prelude with DATA, LIVE, BUILD and the shared helpers
- [x] Test: editing `page/client.js` hands over too

## Phase 3: explicit state
- [x] `inputs` ({ ctx, tx, history, fresh, freshFlag, sessionFile, editor }) replaces what loadContext set; model functions take what they read. tx, live, md, fresh and statePath stay with the server (phase 4)
- [x] `lib/context.mjs`, `lib/messages.mjs`, `lib/content.mjs`, `lib/model.mjs` (+ findUnused, summary), `lib/page.mjs`

## Phase 4: server and entry
- [ ] `lib/server.mjs`: serve()
- [ ] Entry: options, launcher, report, openInBrowser
- [ ] README file layout and test notes; delete PLAN.md
