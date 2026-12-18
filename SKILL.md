---
name: context-treemap
description: See what fills this session's context window, as a live treemap in the browser.
argument-hint: "[--static | --stop] [--fresh] [--history project|all|none] [--days N] [--editor NAME]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/scripts/context-treemap.mjs"*)
---

# Context treemap

Run this from the user's current working directory, passing along any arguments they gave:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/context-treemap.mjs" $ARGUMENTS
```

## What it does

The script reads the current session's transcript (through `CLAUDE_CODE_SESSION_ID`), opens a live page for it in the browser, and prints two things: the page's URL, and a Markdown summary of the same numbers the page shows (the header, every category with its note, and the sidebar: heaviest servers, tools and skills, each subagent's context, and what was never used).

Answer from that summary; don't open the page.

The user doesn't need to run `/context` first. The baseline comes from the session's latest `/context` output, or else from `claude -p /context`, which takes 10–60 seconds. That run can miss an MCP server that is slow to connect. Its tools are then estimated (marked ≈), and the server tries `claude -p /context` twice more in the background, 20 seconds apart, updating the page if the server shows up. If it never does, later runs in the session skip those retries for an hour.

## The live page

This is the default. The script starts a small server on 127.0.0.1 and returns; the server keeps running and pushes every change in the transcript to the open page, without losing the zoom position.

- **Reuse:** running the script again in the same session reuses the server, and opens no other tab while a page of it is open. After `/clear` the server follows the new session, and the open page with it.
- **Other views:** the picker also lists the project's earlier sessions and their subagents. Those are read once and don't update; the summary covers only the current session.
- **Transcript:** the *Transcript* button lists every entry of the view shown, in order, each linked to the tile that counts it.
- **Background tabs:** a page left in the background for 30 seconds lets go of its connection (its indicator says *paused*) and catches up when shown again. This keeps several open pages from blocking each other, as a browser allows only 6 connections to one server.
- **Stopping:** the server stops by itself 10 minutes after the last page closes, or 2 hours after a background page last checked in. A page whose server has stopped says so and asks for a new run.
- **Replacing:** the baseline is read once, at start. If the user runs `/context` later, the page says so and the next run starts a new server. So does a run with other options, or after the script changed. The new server takes the same port, so open pages reconnect by themselves.
- **Fallback:** if the server can't start, the script warns and writes a static page instead. `--serve` asks for the live page explicitly and fails rather than fall back.

## Options

- `--fresh`: measure the baseline with `claude -p /context` even if the session has `/context` output. Without it, a new server reuses the measurement of the one it replaces.
- `--history project|all|none`: which past transcripts to scan for skills and MCP servers that were never used. `project` (the default) scans `~/.claude/projects/<cwd>`; `all` scans every project.
- `--days N`: only scan transcripts from the last N days.
- `--static`: write a self-contained HTML file and print its path. It's a snapshot: it doesn't update and can't show the text behind tiles.
- `-o <file>`: write the static page to this path (implies `--static`). The default is `$TMPDIR/context-treemap.html`.
- `--stop`: stop this session's server and forget its measurement, so the next run measures again.
- `--editor vscode|vscode-insiders|vscodium|cursor|windsurf|zed|none`: the editor that the page's skill links open in. The default comes from `$VISUAL` or `$EDITOR`.
- A file path, or `-`: read a saved `/context` Markdown dump instead; the static page shows that snapshot.

## What to tell the user

Give the URL (or, for a static page, the path) and the key points:

- **The total is exact.** It comes from the API's token counts in the transcript, and the header says "exact". If it says "estimated", the transcript had no usage figures. The model shown is the latest reply's; the window size comes from `/context`, so after `/model` the header says "model changed since /context" and the size and percentage may be off until `/context` runs again.
- **How it is split.** The first reply's context is the baseline. If the transcript records the first request (newer Claude Code), the baseline is split by what that request sent: system prompt, each tool's schema, deferred tool names, agent listing, MCP server instructions, skills, memory files, environment and session, and any compaction summary. The first prompt counts under Messages. Otherwise the baseline uses `/context`'s categories, with the rest as "Other at start". On top come Messages (thinking, replies, user messages, system reminders, and tool calls per server and tool) and "Tools loaded this session" (what ToolSearch added). Only the split within each step is estimated.
- **Unused skills and servers.** The sidebar lists the skills that fired, and the loaded skills and MCP servers that were never used in the scanned transcripts. A server there is sized by what it costs each session (its loaded schemas plus its deferred tool names), not by its full schemas: don't present its full deferred size as tokens a session spends. These lists are only complete with `--history all` (skills used in other projects count) and `--fresh` (interactive `/context` lists only 10 skills).

If the user asked which MCP servers or tools are expensive, name the top two or three, with the figures from the summary rather than guesses.
