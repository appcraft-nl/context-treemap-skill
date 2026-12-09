# context-treemap

A Claude Code skill that turns `/context` into an interactive treemap in your browser, in the style of [SequoiaView](https://en.wikipedia.org/wiki/SequoiaView) (shaded "cushion" tiles). Tile size is token usage, so you can see at a glance what fills your context window and which MCP servers, tools and skills cost the most.

![context-treemap: Messages split into tool calls, thinking and replies on the left; the "MCP tools (loaded)" group highlighted on hover](docs/screenshot.jpg)

## What it shows

**Context window** (the default view): the categories `/context` reports, nested as deep as the data allows.

- **MCP tools**: loaded tools grouped by server. Deferred tools are hidden by default because only their names are in context until ToolSearch loads them. Check *deferred tool schemas* to see what each server would cost if all its tools were loaded.
- **Messages**: split into tool calls (by server, then tool), thinking, Claude's replies and your messages. `/context` reports Messages as a single number, so the split is estimated from the session transcript and scaled to add up to that number.
- **Skills, memory files, custom agents**: one tile each.
- **System prompt, system tools, MCP server instructions**: one tile each.
- Free space and the autocompact buffer are hidden by default. Turn them on with *free space & buffer*.

**Tool calls** (pick it from the dropdown): the estimated tokens that tool inputs and results added to your conversations, read from past session transcripts and grouped by server and tool. Each tool shows its number of calls and its largest single call. Uncheck *built-in tools* to see only the MCP servers. This is the runtime cost of tools, as opposed to the cost of their definitions, and it's usually the bigger number.

The sidebar ranks the same data: categories, the parts of Messages, MCP servers and tools, and skills.

## Usage

Inside Claude Code, run `/context` first, then:

```
/ctx:context-treemap                 # installed as a plugin
/context-treemap                     # installed as a standalone skill
```

Options go after the command, e.g. `/context-treemap --history all`.

The script finds the latest `/context` output in the current session's transcript, builds a single self-contained HTML file, and opens it. Run `/context` again whenever you want a fresh snapshot; the header shows when the snapshot was taken.

| Option | Effect |
|---|---|
| `--fresh` | Ignore the session and run `claude -p /context` instead. This shows the baseline for the current folder: tools, skills and memory, with no conversation. |
| `--history project\|all\|none` | Which transcripts the *Tool calls* view scans. `project` (the default) is the current folder; `all` is every project. |
| `--days N` | Only scan transcripts from the last N days. |
| `-o <file>` | Output path. The default is `$TMPDIR/context-treemap.html`. |
| `<file>` or `-` | Parse a saved `/context` markdown dump, or read it from stdin. |
| `--no-open` | Write the file without opening a browser. |

You can also run the script directly, outside Claude Code:

```bash
node scripts/context-treemap.mjs --fresh --history all
claude -p /context | node scripts/context-treemap.mjs -
```

## Navigating

- **Click** a tile to zoom one level into the group it belongs to. The box you're about to enter is highlighted on hover.
- **Right-click**, **Esc**, or a breadcrumb in the header zooms back out.
- **Browser back/forward** steps through your zoom levels. Each level has its own URL (`#view=context&path=Messages>Tool calls`), so you can reload or bookmark it.
- **Hover** a tile for its exact tokens, its share of the view, its path and, for tool calls, call counts.

## How it works

`scripts/context-treemap.mjs` is a single Node script with no dependencies.

1. **Read `/context`.** In an interactive session, `/context` output is stored in the session transcript (`~/.claude/projects/<project>/<session-id>.jsonl`). The script finds that file through `CLAUDE_CODE_SESSION_ID` and parses the markdown tables. Outside a session, or with `--fresh`, it runs `claude -p /context`.
2. **Split Messages.** It walks the transcript from the last compaction up to that `/context` output and estimates each part: text and tool input/result size divided by 4, and about 1.5k tokens per image. It then scales the parts to match the Messages total `/context` reported.
3. **Scan history.** For the *Tool calls* view it matches every `tool_use` with its `tool_result` across the chosen transcripts.
4. **Render.** It embeds the data as JSON in one HTML file. The page draws a squarified treemap on a canvas, with van Wijk & van de Wetering cushion shading.

## Accuracy and limits

- **Category totals and per-tool schema sizes** come straight from `/context`, which labels its own numbers as estimates.
- **The Messages split and the Tool calls view are approximations** based on about 4 characters per token. They're useful for comparing items with each other, not for exact accounting. Thinking is counted as staying in context.
- **Long lists are cut short.** Interactive `/context` shortens them ("and 11 more"); those remainders appear as single tiles.
- **A snapshot is only as current as your last `/context` run.**
- **Claude Code only.** It depends on Claude Code's `/context` output, transcript format and environment variables, so it won't measure the context of other agents such as Codex.

## Install

Requires Claude Code and Node.js 18 or later.

### As a plugin (recommended)

This repository is its own plugin marketplace. In a Claude Code session, run:

```
/plugin install ctx --marketplace appcraft-nl/context-treemap-skill
```

On Claude Code versions older than 2.1.275, add the marketplace first, then install:

```
/plugin marketplace add appcraft-nl/context-treemap-skill
/plugin install ctx@appcraft-nl
```

Plugin skills are namespaced, so the command is **`/ctx:context-treemap`**. Update with `/plugin marketplace update appcraft-nl`; remove with `/plugin uninstall ctx@appcraft-nl`.

### As a standalone skill

Clone the repository into a skills directory. The command is then `/context-treemap`.

```bash
# for one project: commit it with the project or keep it local
git clone https://github.com/appcraft-nl/context-treemap-skill.git .claude/skills/context-treemap

# or for all your projects
git clone https://github.com/appcraft-nl/context-treemap-skill.git ~/.claude/skills/context-treemap
```

Either way, `SKILL.md` finds its script through `${CLAUDE_SKILL_DIR}`, so the skill works wherever it's installed. It also sets `disable-model-invocation: true`, which keeps the skill out of Claude's skill list: it costs no context tokens and only runs when you type the command.

## Files

```
.claude-plugin/plugin.json       plugin manifest
.claude-plugin/marketplace.json  marketplace listing this repository as its only plugin
SKILL.md                         skill definition (slash command)
scripts/context-treemap.mjs      parser, transcript scanner and HTML/canvas renderer
docs/screenshot.jpg              screenshot used in this README
```

## License

[Apache License 2.0](LICENSE)
