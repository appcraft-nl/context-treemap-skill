# context-treemap

A Claude Code skill that shows your session's context window as an interactive treemap in your browser, in the style of [SequoiaView](https://sequoiaview.win.tue.nl/) (shaded "cushion" tiles). Tile size is token usage, so you can see at a glance what fills your context window and which MCP servers, tools and skills cost the most.

![context-treemap: Messages split into tool calls, thinking and replies on the left; the "MCP tools (loaded)" group highlighted on hover](docs/screenshot.jpg)

## What it shows

One treemap of your current session's context window, as it is right now. You don't need to run `/context` first.

- **The header total is exact**, as of Claude's last reply.
- **Baseline:** what was in context when the session started: system prompt, MCP tools and their instructions, skills, memory files and custom agents. Anything else there, such as your first prompt or a summary after compaction, shows as *Other at start*.
- **Messages:** what the conversation added since: thinking, Claude's replies, your messages, system reminders, and tool calls grouped by server and then tool.
- **Tools loaded this session:** deferred tools whose full definitions Claude loaded along the way.
- Deferred tool schemas are hidden by default, because only their names are in context; check *deferred tool schemas* to see what each server would cost if all its tools were loaded. Free space and the autocompact buffer are hidden too; turn them on with *free space & buffer*.

The sidebar ranks the same data. It also lists, from your past sessions, which skills fired, and which loaded skills and connected MCP servers you **never used**, sized by what they cost you every session. Use `--history all` so things used only in other projects don't show up as unused, and `--fresh` for the full skill list.

Given a saved `/context` dump instead, it shows that snapshot.

## Install

Requires Claude Code and Node.js 18 or later.

### As a plugin (recommended)

This repository is its own plugin marketplace. In a Claude Code session, run:

```
/plugin install ctx --marketplace appcraft-nl/context-treemap-skill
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

## Usage

Inside Claude Code, run:

```
/ctx:context-treemap                 # installed as a plugin
/context-treemap                     # installed as a standalone skill
```

Options go after the command, e.g. `/context-treemap --history all`.

It writes a single self-contained HTML file and opens it. Run it again whenever you want to see the latest state. The first run in a session can take 10–60 seconds.

| Option | Effect |
|---|---|
| `--fresh` | Measure the baseline in a fresh session, even if you ran `/context` in this one. This also lists every skill. |
| `--history project\|all\|none` | Which past transcripts to scan for skills and servers you never used. `project` (the default) is the current folder; `all` is every project. |
| `--days N` | Only scan transcripts from the last N days. |
| `-o <file>` | Output path. The default is `$TMPDIR/context-treemap.html`. |
| `<file>` or `-` | Parse a saved `/context` markdown dump, or read it from stdin. |
| `--no-open` | Write the file without opening a browser. |

You can also run the script directly, outside Claude Code:

```bash
claude -p /context | node scripts/context-treemap.mjs -      # a snapshot of a fresh session
```

## Navigating

- **Click** a tile to zoom one level into the group it belongs to. The box you're about to enter is highlighted on hover.
- **Right-click**, **Esc**, or a breadcrumb in the header zooms back out.
- **Browser back/forward** steps through your zoom levels. Each level has its own URL (`#path=Messages>Tool calls`), so you can reload or bookmark it.
- **Hover** a tile for its exact tokens, its share of the view, its path and, for tool calls, call counts.

## Accuracy and limits

- **The total is exact; the split is mostly exact.** What each reply and each step added comes from the API's own token counts. Only the split within one step, and the baseline split, are estimates. If the session has no token counts yet, everything is estimated and the header says so.
- **The total is as of the last reply.** Your next message isn't counted until Claude answers it.
- **Long lists are cut short.** Interactive `/context` shortens them ("and 11 more"); those remainders appear as single tiles.
- **Claude Code only.** It reads Claude Code's own session files, so it won't measure the context of other agents such as Codex.

## Files

```
.claude-plugin/plugin.json       plugin manifest
.claude-plugin/marketplace.json  marketplace listing this repository as its only plugin
SKILL.md                         skill definition (slash command)
scripts/context-treemap.mjs      the script (no dependencies)
docs/screenshot.jpg              screenshot used in this README
test/golden.test.mjs             golden tests on synthetic fixtures (test/fixtures)
```

## Development

`npm test` (or `node --test`) runs the script on synthetic `/context` dumps and transcripts and compares the page model with `test/golden.test.mjs.snapshot`. After an intended change, review the diff and update with `npm run test:update`. The tests never read your real `~/.claude` or run `claude`.

## License

[Apache License 2.0](LICENSE)
