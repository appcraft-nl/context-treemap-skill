# Deferred simplifications

## Phase 1 — Dialog navigation and content links

- [ ] Centralize hash construction for content and transcript dialogs in the page navigation code. Preserve session and agent IDs, zoom paths, selection, search, Back/Forward, and deep links.
- [ ] Normalize content-to-transcript links to one representation in the server response and page types. Derive the primary entry from the first link and update the browser and integration tests.
- [ ] Run the dialog and server integration tests.

## Phase 2 — Session picker metadata

- [ ] Reuse the current Claude session's tracked agents when building the session picker, avoiding a second filesystem scan on transcript updates.
- [ ] Consolidate the picker model around `sessions` and the selected view's caption. Remove unused duplicate `Data.agents` and `MainOption.time` fields from both providers and update model tests.
- [ ] Evaluate removing browser-side sorting, since both providers return sessions newest first. Update the sorting fixture if the server ordering becomes the sole contract.
- [ ] Run the session, picker, and live-server tests.

## Completion

- [ ] Run `npm run typecheck` and `npm test`.
- [ ] Remove this plan when both phases are complete.
