---
name: context-treemap
description: Treemap of /context usage in the browser.
argument-hint: "[--fresh] [--history project|all|none] [--days N]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_SKILL_DIR}/scripts/context-treemap.mjs"*)
---

# Context treemap

Run this from the user's current working directory, passing along any arguments they gave:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/context-treemap.mjs" $ARGUMENTS
```

The script reads the current session's transcript (found through `CLAUDE_CODE_SESSION_ID`), writes a self-contained HTML file and opens it in the browser. It prints the file's path, then a Markdown summary of the same numbers the page shows: the header, every category with its note, and the sidebar sections (heaviest servers, tools and skills, and what was never used). Answer from that summary; don't open the HTML file. The user does not need to run `/context` first: the baseline categories come from the session's latest `/context` output if there is one, and otherwise from `claude -p /context`, which takes 10–60s.

Options:
- `--fresh`: take the baseline categories from `claude -p /context` even if the session has `/context` output.
- `--history project|all|none`: which past transcripts to scan for skills and MCP servers that were never used. `project` (the default) scans `~/.claude/projects/<cwd>`; `all` scans every project.
- `--days N`: only scan transcripts from the last N days.
- `-o <file>`: choose the output path. The default is `$TMPDIR/context-treemap.html`.
- A file path, or `-`, parses a saved `/context` markdown dump instead; the page then shows that snapshot.

When it's done, give the path and the key points:
- The page shows this session's context as it is now. The header total is exact (the API's token counts recorded in the transcript) and says "exact"; if it says "estimated", the transcript had no usage figures.
- The first reply's context is the baseline. When the transcript records the first request (`api-request-shape` and its message blobs, newer Claude Code), it is split by what that request sent: system prompt, tool schemas per tool, deferred tool names, agent listing, MCP server instructions, skills, memory files, environment & session and any compaction summary, scaled to the exact baseline; the first prompt counts under Messages. Otherwise it is split into /context's categories, with the rest as "Other at start". On top come Messages (thinking, replies, user messages, system reminders, tool calls per server and tool) and "Tools loaded this session" (definitions ToolSearch added). Only the split within one step is estimated.
- The sidebar also lists the skills that fired and the loaded skills and MCP servers never used in the scanned transcripts. Servers there are sized by their cost per session (loaded schemas plus deferred tool names), not by their full schemas; don't present the full deferred size as tokens a session spends. Those lists are only complete with `--history all` (skills used elsewhere count) and `--fresh` (interactive `/context` lists only 10 skills).

Point out the top two or three heaviest MCP servers or tools if the user asked which ones are expensive, using the figures in the summary rather than guessing.
