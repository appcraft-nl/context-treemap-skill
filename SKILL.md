---
name: context-treemap
description: See what fills a local Claude Code or Codex session’s context window, as a live treemap in the browser.
argument-hint: "[--session ID] [--static | --stop] [--fresh] [--history project|all|none] [--days N] [--editor NAME]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/scripts/context-treemap.mjs"*)
---

# Context treemap

Run the bundled script from the user’s current working directory, passing along the options they gave. In Claude Code:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/context-treemap.mjs" $ARGUMENTS
```

In Codex, take the absolute path of this skill's loaded `SKILL.md` and use the script in its sibling `scripts/` directory:

```bash
node "/absolute/path/to/context-treemap/scripts/context-treemap.mjs" --provider codex
```

Append any user options. Codex selects the current thread using `CODEX_THREAD_ID` (or `CODEX_SESSION_ID` if absent). For another thread, or when the host exposes neither ID, pass `--session <thread-id>`. If no local thread record matches, request the ID or explain that its local record is unavailable. Never select a different thread based only on recency.

## What it does

The script reads the selected session's local transcript, opens a live page for it in the browser, and prints two things: the page's URL, and a Markdown summary of the same numbers the page shows (the header, every category with its note, and the sidebar: heaviest servers, tools and skills, each subagent's context, and usage history).

Answer from that summary; don't open the page.

In Claude Code the user doesn't need to run `/context` first. The baseline comes from the session's latest `/context` output, or else from `claude -p /context`, which takes 10–60 seconds. That run can miss an MCP server that is slow to connect. Its tools are then estimated (marked ≈), and the server tries `claude -p /context` twice more in the background, 20 seconds apart, updating the page if the server shows up. If it never does, later runs in the session skip those retries for an hour.

Codex reads its existing rollout JSONL under `$CODEX_HOME/sessions` and `archived_sessions` (home defaults to `~/.codex`). It uses recorded usage, instructions, tool declarations and conversation history without starting a separate model session.

## The live page

This is the default. The script starts a small server on 127.0.0.1 and returns; the server keeps running and pushes every change in the transcript to the open page, without losing the zoom position.

- **Reuse:** running the script again in the same session reuses the server, and opens no other tab while a page of it is open. In Claude Code, after `/clear` the server follows the new session. Codex follows the selected thread; a fork is a separate thread.
- **Other views:** the picker also lists the project's other open sessions and earlier sessions, with their subagents. Open sessions update live while selected; earlier sessions are snapshots. The summary covers only the current session.
- **Transcript:** the *Transcript* button lists the recorded entries of the view shown in order, with links to their context tiles when applicable.
- **Background tabs:** a page left in the background for 30 seconds lets go of its connection (its indicator says *paused*) and catches up when shown again. This keeps several open pages from blocking each other, as a browser allows only 6 connections to one server.
- **Stopping:** the server stops by itself 10 minutes after the last page closes, or 2 hours after a background page last checked in. A page whose server has stopped says so and asks for a new run.
- **Replacing:** in Claude Code the baseline is read once at start. Running `/context` later prompts a server restart on the next run. Other options or changes to the script also start a new server. The new server takes the same port, so open pages reconnect by themselves.
- **Fallback:** if the server can't start, the script warns and writes a static page instead. `--serve` asks for the live page explicitly and fails rather than fall back.

## Options

- `--provider claude|codex`, `--session ID`: select the provider and a specific local session or thread.
- `--fresh` (Claude only): measure the baseline with `claude -p /context` even if the session has `/context` output. Without it, a new server reuses the measurement of the one it replaces.
- `--history project|all|none`: which past transcripts to scan for skill and MCP usage. `project` (the default) scans the selected conversation's project with `--session` or in Codex, and otherwise the current folder in Claude Code. `all` scans every local project.
- `--days N`: only scan transcripts from the last N days.
- `--no-open`: print the URL or path without opening a browser.
- `--serve`: request a live page explicitly.
- `--static`: write a self-contained HTML file and print its path. It's a snapshot: it doesn't update and can't show the text behind tiles.
- `-o <file>`: write the static page to this path (implies `--static`). The default is `$TMPDIR/context-treemap.html`.
- `--stop`: stop this session's server and forget its cached baseline, where applicable.
- `--editor vscode|vscode-insiders|vscodium|cursor|windsurf|zed|none`: the editor that the page's skill links open in. The default comes from `$VISUAL` or `$EDITOR`.
- A file path, or `-` (Claude only): read a saved `/context` Markdown dump instead; the static page shows that snapshot.

## What to tell the user

Give the URL (or, for a static page, the path) and the key points from the summary.

### Claude Code

- **The total is exact.** It comes from the API's token counts in the transcript, and the header says "exact". If it says "estimated", the transcript had no usage figures. The model shown is the latest reply's; the window size comes from `/context`, so after `/model` the header says "model changed since /context" and the size and percentage may be off until `/context` runs again.
- **How it is split.** The first reply's context is the baseline. If the transcript records the first request (newer Claude Code), the baseline is split by what that request sent: system prompt, each tool's schema, deferred tool names, agent listing, MCP server instructions, skills, memory files, environment and session, and any compaction summary. The first prompt counts under Messages. Otherwise the baseline uses `/context`'s categories, with the rest as "Other at start". On top come Messages (thinking, replies, user messages, system reminders, and tool calls per server and tool) and "Tools loaded this session" (what ToolSearch added). Only the split within each step is estimated.
- **Unused skills and servers.** The sidebar lists the skills that fired, and the loaded skills and MCP servers that were never used in the scanned transcripts. A server there is sized by what it costs each session (its loaded schemas plus its deferred tool names), not by its full schemas: don't present its full deferred size as tokens a session spends. These lists are only complete with `--history all` (skills used in other projects count) and `--fresh` (interactive `/context` lists only 10 skills).

### Codex

- **Context usage:** the headline is the latest applicable recorded context usage, or an estimate of recorded material when usage is unavailable. Use the reported/estimated/unavailable label from the summary. Cumulative usage is spending across responses. Cached input and reasoning output are included in those response totals.
- **Estimated breakdown:** category sizes are attributed from recorded content and usage. Unattributed context covers the remaining reported tokens. A missing window size means the percentage and free space are unknown. Reasoning may have an available summary or be opaque.
- **Coverage:** compaction and rollback affect retained context. Some paginated or forked histories rely on records absent from local JSONL; the transcript and breakdown may be incomplete.
- **History:** skill mentions and identifiable skill-file reads, and recorded MCP calls, are evidence of use. The sidebar counts occurrences and reports coverage. Avoid claiming an exhaustive list of unused tools or skills.

If the user asked which MCP servers or tools are expensive, name the top two or three, with the figures from the summary rather than guesses.
