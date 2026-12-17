---
name: context-treemap
description: Treemap of /context usage in the browser.
argument-hint: "[--static | --stop] [--fresh] [--history project|all|none] [--days N] [--editor NAME]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/scripts/context-treemap.mjs"*)
---

# Context treemap

Run this from the user's current working directory, passing along any arguments they gave:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/context-treemap.mjs" $ARGUMENTS
```

The script reads the current session's transcript (found through `CLAUDE_CODE_SESSION_ID`), starts a live page for it and opens it in the browser. It prints the page's URL, then a Markdown summary of the same numbers the page shows: the header, every category with its note, and the sidebar sections (heaviest servers, tools and skills, the context of each subagent, and what was never used). Answer from that summary; don't open the page. The user does not need to run `/context` first: the baseline categories come from the session's latest `/context` output if there is one, and otherwise from `claude -p /context`, which takes 10–60s. That run can miss an MCP server that connects slowly: its tools are then sized from their definitions and marked ≈, and the live server runs `claude -p /context` again in the background (twice, 20s apart) and updates the page if a later run lists the server. When neither rerun lists it, a new server in the same session skips the reruns for the next hour while the same servers are missing.

Options:
- `--fresh`: take the baseline categories from `claude -p /context` even if the session has `/context` output. A live server keeps that `claude -p /context` output, and the servers that replace it in the session reuse it rather than run it again; a run with `--fresh` that starts a new server measures again.
- `--history project|all|none`: which past transcripts to scan for skills and MCP servers that were never used. `project` (the default) scans `~/.claude/projects/<cwd>`; `all` scans every project.
- `--days N`: only scan transcripts from the last N days.
- The live page (the default): the script starts a background server on 127.0.0.1 that watches the session's transcript and pushes every change to the open page (SSE), keeping the zoom position, then returns; the server keeps running. Running the script again in the same session reuses that server. After `/clear` the server switches to the new session (found through its transcript's `derived-from` record), so the open page follows it and a run in the new session reuses it. The page's picker also offers the project's earlier sessions (and their subagents), apart from the current one, `main`; they are read from their transcripts and are not live, and the summary covers only the current session. Its *Transcript* button lists every entry of the view shown, in order, each linked to the tile that counts it. The server stops by itself 10 minutes after the last page closes. The baseline categories are read once, when it starts: if the user runs `/context` later, the page says so, and the next run replaces the server. So does a run with other options or after the script was updated; the replacement takes the same port, so the open page reconnects to it by itself. If the server can't start, the script warns and writes a static page instead. `--serve` asks for the live page explicitly, and fails rather than falling back.
- `--static`: write a self-contained HTML file instead and print its path. The file is a snapshot: it doesn't update and can't show the text behind tiles.
- `--stop`: stop this session's live server and forget its `claude -p /context` output, so the next run measures again (as it does after the idle timeout).
- `--editor vscode|vscode-insiders|vscodium|cursor|windsurf|zed|none`: the editor the page's skill links open in. The default comes from `$VISUAL` or `$EDITOR`.
- `-o <file>`: write a static page to this path (implies `--static`). The default path is `$TMPDIR/context-treemap.html`.
- A file path, or `-`, parses a saved `/context` markdown dump instead; the static page then shows that snapshot.

When it's done, give the URL (or, for a static page, the path) and the key points:
- The page shows this session's context as it is now. The header total is exact (the API's token counts recorded in the transcript) and says "exact"; if it says "estimated", the transcript had no usage figures. The model shown is the latest reply's; the window size comes from `/context`, so after `/model` the header says "model changed since /context" and the size and percentage may be off until `/context` runs again.
- The first reply's context is the baseline. When the transcript records the first request (`api-request-shape` and its message blobs, newer Claude Code), it is split by what that request sent: system prompt, tool schemas per tool, deferred tool names, agent listing, MCP server instructions, skills, memory files, environment & session and any compaction summary, scaled to the exact baseline; the first prompt counts under Messages. Otherwise it is split into /context's categories, with the rest as "Other at start". On top come Messages (thinking, replies, user messages, system reminders, tool calls per server and tool) and "Tools loaded this session" (definitions ToolSearch added). Only the split within one step is estimated.
- The sidebar also lists the skills that fired and the loaded skills and MCP servers never used in the scanned transcripts. Servers there are sized by their cost per session (loaded schemas plus deferred tool names), not by their full schemas; don't present the full deferred size as tokens a session spends. Those lists are only complete with `--history all` (skills used elsewhere count) and `--fresh` (interactive `/context` lists only 10 skills).

Point out the top two or three heaviest MCP servers or tools if the user asked which ones are expensive, using the figures in the summary rather than guessing.
