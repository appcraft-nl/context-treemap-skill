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

The script uses the most recent `/context` output in the current session's transcript (found through `CLAUDE_CODE_SESSION_ID`). It splits Messages using the transcript, scans past transcripts for tool-call usage, writes a self-contained HTML file, opens it in the browser and prints its path. If this session has no `/context` output yet, it falls back to running `claude -p /context`, which takes 10–60s and shows a fresh session without this conversation. In that case, tell the user to run `/context` first and then run `/context-treemap` again to see the current conversation.

Options:
- `--fresh`: ignore the session and always run `claude -p /context`, which shows the baseline for this folder.
- `--history project|all|none`: which transcripts to scan for the Tool calls view. `project` (the default) scans `~/.claude/projects/<cwd>`; `all` scans every project.
- `--days N`: only scan transcripts from the last N days.
- `-o <file>`: choose the output path. The default is `$TMPDIR/context-treemap.html`.
- A file path, or `-`, parses a saved `/context` markdown dump instead.

When it's done, give the path and the key points about the views:
- **Context window** shows the state as of the last `/context` run, and the header shows when that was. Messages is split into tool calls (per server and tool), thinking, Claude's replies and the user's messages. The split is estimated from the transcript (≈ chars/4) and scaled to the Messages total that `/context` reported. Deferred tools are hidden by default because only their names are in context.
- **Tool calls** shows the estimated tokens that tool inputs and results added across the scanned transcripts, grouped by server and tool.

Point out the top two or three heaviest MCP servers or tools if the user asked which ones are expensive. To get the numbers, read the `DATA` JSON in the HTML file instead of guessing.
