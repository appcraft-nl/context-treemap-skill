# Changelog

What changed for people using context-treemap, by version (the `version` in `.claude-plugin/plugin.json`). Internal
refactors, types and tests are left out.

## 0.7.0 — 2026-12-23

### Added

- **Codex support.** View the current or a selected local Codex thread, including reported context usage,
  estimated token attribution, tool declarations and calls, reasoning, history and searchable transcripts.
  Child threads have their own context window.
- Open project sessions and their subagents update live while selected. Press **S** to open the session picker.
- Both content and transcript dialogs show the original JSONL line numbers and link to the exact selected entry,
  including results grouped with a tool call. Content selections are saved in the URL for deep links and browser history.
- The page header and browser tab identify the project.

### Changed

- The picker lists all project sessions together, newest first, with their subagents beneath them.
- Codex estimates opaque reasoning from the recorded model and ciphertext size when usage is unavailable.

### Fixed

- JSON objects and arrays in script results render with syntax highlighting, including concatenated JSON and
  output preceded by truncation warnings.

## 0.6.0 — 2026-12-18

### Added

- **Subagents.** The live page reads the transcript Claude Code writes for each subagent. The sidebar lists them, and
  the picker in the header switches the treemap to one of them: its own start split, messages and tool calls. Agents
  that a subagent started are nested under it (↳). The picker names each agent with its task, model, effort, size and
  status.
- **Earlier sessions.** The picker has a group *Earlier sessions*: the project's 30 most recent other transcripts,
  each named by when it started and its first prompt, with its subagents under it. They are read once and marked
  *not live*.
- **Transcript dialog.** The *Transcript* button (or **T**) opens every entry of the view shown, in order: prompts,
  replies, thinking, tool calls, results, attachments and system entries, each with its size and a chip for the tile
  that counts it. Results link to their calls, and a call that started a subagent links to that agent's transcript.
  Rows load as you scroll, and new ones are added while the dialog is open.
- **Search in the transcript** (⌘F / Ctrl+F): lists only the rows whose text holds the query and marks the matches.
  Enter and Shift+Enter step through them; *Show in transcript* shows the selected row among the rows around it.
- **Keyboard:** ↑/↓ or j/k move through the rows; Home/g and End/G jump to the first and last entry.
- **Syntax highlighting** in the content and transcript dialogs: C-like languages, Python, shell (with heredocs in
  their own language), JSON, config files, CSS, HTML/XML, SQL, Ruby, diffs, Markdown, test output and ANSI colours. A
  call's file picks the language; otherwise it is guessed. An Edit's old and new text are tinted as removed and added.
- **JSON as a tree:** strings that hold text or JSON are opened up and highlighted as what they hold. A *raw JSON*
  checkbox shows the text as it is.
- **Images** from prompts and tool results (such as screenshots) show in both dialogs.
- The header shows the Claude Code version.
- A static page says in its header whether its figures are exact or estimated, and as of when.

### Changed

- A run opens no new browser tab while a page of the live server is open, including a page in a background tab.
- A page hidden for 30 seconds lets go of its connection and shows *paused*; shown again, it catches up. This keeps
  several open pages from using up the browser's connections to the server.
- When a run replaces the live server (other options, `--fresh`), open pages wait for the new one and reconnect.
- Live updates redraw only the transcript rows that changed.

### Fixed

- Requests on the live page no longer get stuck on "Loading…" with several pages open. A request that fails shows
  *Retry*.
- A page whose server has stopped says so, and tells you to run `/context-treemap` again.
- An environment snapshot sent as an object shows its fields, not `[object Object]`.

## 0.5.1 — 2026-12-16

No user-facing changes.

## 0.5.0 — 2026-12-16

### Changed

- The live server restarts by itself when any file under `scripts/` changes, and open pages reload.

## 0.4.1 — 2026-12-11

### Added

- The live server restarts by itself when the script changes, on the same port, so open pages reconnect.
- Later servers of a session reuse the `claude -p /context` output the first one ran, which saves 10–60 seconds.
  `--stop`, `--fresh` and the idle timeout forget it, so the next run measures again.

### Changed

- After an update, the next run replaces a running live server on the same port, and the page reconnects. The
  `--restart` option is gone.

## 0.4.0 — 2026-12-11

### Added

- MCP servers show loaded tools (full schema in context) apart from deferred ones (only the name). A new sidebar
  section, *Not in context*, lists the deferred tools.
- A server that `claude -p /context` missed (it connected late) is sized from its definitions, marked ≈, and measured
  by a later run in the background.
- The header says when the page drifted from its `/context` snapshot (model switched, `/clear`, newer `/context`
  output).

### Changed

- **The live page is the default** inside a session; `--static` writes a single HTML file instead.
- `--restart` replaces the live server on the same port; the open page reconnects to it.
- The sidebar calls never-used items *Unused skills* and *Unused MCP servers*.

### Fixed

- After `/clear` the live page follows the new session.
- Switching models no longer breaks the live page.

## 0.3.0 — 2026-12-10

### Added

- **Live page** (`--serve`, `--stop`): a background server on `127.0.0.1` watches the session's transcript and pushes
  every change to the page, keeping the zoom position.
- **Details panel:** clicking a tool or MCP server tile shows a tool's description and input schema, a server's
  instructions and tools, and a skill's listing, frontmatter and files, with links that open them in your editor
  (`--editor`, else `$VISUAL` or `$EDITOR`).
- **Content dialog** (live page): clicking a Messages tile, a tool's calls or a start category lists what it holds,
  largest first, with the selected item in full.

### Changed

- The sidebar is on the left and can be resized.

## 0.2.0 — 2026-12-09

### Added

- The baseline is split by what the first API request actually sent (Claude Code 2.1.340 and later record it in the
  transcript), instead of fitting `/context`'s categories and leaving the rest as *Other at start*. Older transcripts
  keep the `/context` split.
- A warning when an expected section of the first request is missing, and the Claude Code version the split came from.

### Changed

- The sidebar's categories are sorted by size.

## 0.1.0 — 2026-12-09

First release: the `/context` output of a session as a SequoiaView-style cushion treemap in the browser, with a
sidebar that ranks the same data.

- Messages split into tool calls (by server, then tool), thinking, Claude's replies and your messages, estimated from
  the transcript and scaled to `/context`'s total.
- Toggles for deferred tool schemas and for free space and the autocompact buffer.
- Click to zoom, right-click or Esc to zoom out, browser back/forward through zoom levels.
- Options: `--fresh`, `--history project|all|none`, `--days N`, `-o <file>`, a saved dump or `-` for stdin,
  `--no-open`.
