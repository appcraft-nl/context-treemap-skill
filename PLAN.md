# Live page: requests stuck on "Loading…"

Seen on 2026-12-18: a transcript entry stayed on "Loading…". `curl /transcript?entry=24` answered in 1 ms; a
`fetch` of the same URL from the page timed out after 5 s, with no console errors. Suspected cause: Chrome allows
6 HTTP/1.1 connections per host, and every open live page holds one for its `/events` stream (SSE). With several
pages open, new requests queue behind the streams. HTTP/2 is not an option: browsers only speak it over TLS.
A second problem makes it worse: after a dropped fetch, selecting the same row again never retries.

## Phase 1: confirm the cause
- [ ] Log the open stream count in the server (`clients.size` in server.mjs) when it changes.
- [ ] Reproduce: open 6 live pages, then fetch from one of them; close one, and the fetch should go through.
- [ ] If it is not the connection limit, stop here and rework the plan.

## Phase 2: pages that aren't visible let go of their stream
- [ ] client.js: on `visibilitychange`, close the EventSource once the page has been hidden for ~30 s.
- [ ] Reconnect when the page is visible again; the server sends the current model on connect, so nothing is lost.
- [ ] Show the state in the live indicator ("paused" while hidden), not "reconnecting".
- [ ] The server stops 10 min after its last stream closes: a hidden page pings `/ping` every few minutes
      (background timers run about once a minute), and the server counts a recent ping as an open page.
- [ ] Tests: the idle timer with pings and no streams (server tests); the pause and resume in the page.

## Phase 3: a dropped request can be tried again
- [ ] Give each page fetch a timeout (AbortController, ~10 s): content list and item, transcript rows, search, entry.
- [ ] transcript.js `showSelected` and content.js `loadItem`: on failure or timeout, clear `shown` and show
      "Could not load this entry" with a Retry link, so selecting the row again fetches it again.
- [ ] Replace the "being fetched" check (`same` with no cache) with the request in flight per id, so a second
      select waits on it instead of returning.
- [ ] Tests: a fetch that fails, then succeeds on reselect.

## Phase 4: finish
- [ ] Update SKILL.md's description of the live page (hidden pages pause), run tests and typecheck, delete this file.
