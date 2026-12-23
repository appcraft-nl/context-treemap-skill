# context-treemap

A skill for Claude Code and Codex that shows your session's context window as an interactive treemap in your browser, in the style of [SequoiaView](https://sequoiaview.win.tue.nl/) (shaded "cushion" tiles). Tile size is token usage, so you can see at a glance what fills your context window and which MCP servers, tools and skills cost the most.

![context-treemap: the sidebar with ranked categories on the left; the treemap with tool calls, thinking and messages next to the baseline's tool schemas, skills and system prompt, with the system prompt highlighted on hover](docs/screenshot.jpg)

On the live page (the default), you can also see the text behind a tile, such as the system prompt:

![context-treemap on the live page: a dialog over the treemap showing the full text of the system prompt, with its size in tokens](docs/screenshot-system-prompt.jpg)

And search the session's transcript, with code in the results syntax highlighted:

![context-treemap's transcript dialog: a search for changedSince lists the 11 matching rows (prompts, replies, tool calls and results, thinking); the selected Bash result shows JavaScript source, syntax highlighted, with the match marked](docs/screenshot-transcript-search.jpg)

## What it shows

One treemap of your selected local session's context window. You don't need to run `/context` first. The same browser page supports both providers.

### Claude Code

- **The header total is exact**, as of Claude's last reply.
- **Baseline:** what was in context when the session started: system prompt, the tool schemas sent up front, the list of deferred tool names, agent listing, MCP server instructions, skills, memory files, environment and session context, and any summary after compaction. Newer Claude Code versions record the first API request in the transcript, and the split comes from that. With older transcripts it comes from `/context`, and whatever `/context` doesn't explain shows as *Other at start*.
- **Messages:** what the conversation added since: thinking, Claude's replies, your messages, system reminders, and tool calls grouped by server and then tool.
- **Tools loaded this session:** deferred tools whose full definitions Claude loaded along the way.
- **Subagents:** each subagent the session started has a context window of its own. The sidebar lists them with their size now, and on the live page the picker in the header (or a row) switches the treemap to one of them: its own start split, messages and tool calls, read from the transcript Claude Code writes for it. An agent that a subagent started is listed right under it (↳). The window size still comes from the session's `/context`, and the session's MCP servers, skills and history are left out of an agent's view. An agent whose transcript doesn't record its first request (it hasn't sent one yet, or an older Claude Code) shows its start as one *At start* tile.
- Deferred tool schemas are hidden by default, because only their names are in context; check *deferred tool schemas* to see what each server would cost if all its tools were loaded. Free space and the autocompact buffer are hidden too; turn them on with *free space & buffer*.

The sidebar ranks the same data. MCP servers show loaded tools (full schema in context) apart from deferred ones (only the name). `claude -p /context` can't tell them apart, so the first request recorded in the transcript and the tools loaded since decide. A server that run missed (it connected late) is sized from its definitions and marked ≈ until a background rerun of `claude -p /context` lists it. It also lists, from your past sessions, which skills fired, and which loaded skills and connected MCP servers you **never used**, sized by what they cost you every session. Use `--history all` so things used only in other projects don't show up as unused, and `--fresh` for the full skill list.

Given a saved `/context` dump instead, it shows that snapshot.

### Codex

The treemap shows the reported context total (or a recorded-content estimate), recorded instructions, tool declarations, skill information, retained messages, tool calls and available reasoning summaries. Unexplained reported tokens appear as *Unattributed context*. The live page includes a searchable transcript and a picker for related child threads and earlier threads in the project.

The sidebar ranks recorded tool declarations and calls by estimated token cost. Its history sections count recorded MCP calls and skill usage evidence, such as explicit skill inputs and identifiable reads of `SKILL.md`.

## Install

Requires Node.js 22.18 or later and either Claude Code or Codex with local session recordings.

### Claude Code plugin (recommended for Claude Code)

This repository is its own plugin marketplace. In a Claude Code session, run:

```
/plugin install ctx --marketplace appcraft-nl/context-treemap-skill
```

Plugin skills are namespaced, so the command is **`/ctx:context-treemap`**. Remove with `/plugin uninstall ctx@appcraft-nl`.

#### Upgrade

In your shell, refresh the marketplace so Claude Code sees the new release, then update the plugin:

```bash
claude plugin marketplace update appcraft-nl
claude plugin update ctx@appcraft-nl
```

In a session that's already open, run `/reload-plugins` to load the new version; new sessions load it anyway. `claude plugin list` shows the installed version.

You can also do this inside a session: open `/plugin`, select `ctx` on the **Installed** tab and choose **Update now**. To get updates automatically, turn on auto-update for the marketplace under **Marketplaces**.

### Claude Code standalone skill

Clone the repository into a skills directory. The command is then `/context-treemap`.

```bash
# for one project: commit it with the project or keep it local
git clone https://github.com/appcraft-nl/context-treemap-skill.git .claude/skills/context-treemap

# or for all your projects
git clone https://github.com/appcraft-nl/context-treemap-skill.git ~/.claude/skills/context-treemap
```

In either Claude Code installation, `SKILL.md` finds its script through `${CLAUDE_SKILL_DIR}`, so the skill works wherever it's installed. It also sets `disable-model-invocation: true`, which keeps the skill out of Claude's skill list: it costs no context tokens and only runs when you type the command.

#### Upgrade

Pull in the directory you cloned it to:

```bash
git -C ~/.claude/skills/context-treemap pull   # or .claude/skills/context-treemap
```

### Codex standalone skill

Clone the same repository into a Codex skills directory.

```bash
# for one project
git clone https://github.com/appcraft-nl/context-treemap-skill.git .agents/skills/context-treemap

# or for all your projects
git clone https://github.com/appcraft-nl/context-treemap-skill.git ~/.agents/skills/context-treemap
```

Codex uses `agents/openai.yaml` to make the skill explicit-only. Mention `$context-treemap` in your prompt to invoke it. Codex locates the script relative to the installed `SKILL.md`. See [Codex skill discovery](https://developers.openai.com/codex/skills) for supported locations.

To upgrade, pull in the cloned directory, for example `git -C ~/.agents/skills/context-treemap pull`.

## Usage

Inside Claude Code, run:

```
/ctx:context-treemap                 # installed as a plugin
/context-treemap                     # installed as a standalone skill
```

Options go after the command, e.g. `/context-treemap --history all`.

Inside Codex CLI, the desktop app or IDE extension, select the skill and request the desired options:

```text
$context-treemap
$context-treemap --history all --days 7
$context-treemap --session THREAD_ID --static
```

It opens a live page that follows the conversation as it happens. Use `--static` for a single self-contained HTML file instead: a snapshot you can keep or compare. The first Claude Code run in a session can take 10–60 seconds.

| Option | Effect |
|---|---|
| `--provider claude\|codex` | Choose the provider explicitly. By default the script looks for the current host’s session identity. |
| `--session ID` | Select a local session/thread by ID. Required for Codex if neither thread nor session identity is available. |
| `--fresh` | Claude Code only. Measure the baseline in a fresh session, even if you ran `/context` in this one. This also lists every skill. |
| `--history project\|all\|none` | Which past transcripts to scan for skill and MCP usage. `project` (the default) is the selected conversation's project when `--session` is given or when using Codex; otherwise Claude Code uses the current folder. `all` is every local project. |
| `--days N` | Only scan transcripts from the last N days. |
| `-o <file>` | Write a static page to this path (implies `--static`). The default is `$TMPDIR/context-treemap.html`. |
| `<file>` or `-` | Claude Code only. Parse a saved `/context` markdown dump, or read it from stdin. |
| `--no-open` | Write the file without opening a browser. |
| `--static` | Write a static HTML file instead of the live page. It doesn't update and can't show the text behind tiles. |
| `--serve` | The default inside a session: a small background server on `127.0.0.1` watches the session's transcript and pushes each change to the page over server-sent events, keeping your zoom position. It updates as replies, tool results and attachments are written, not token by token. If it can't start, a static page is written instead (with an explicit `--serve`, the run fails). Running it again reuses the server, and opens no other tab while its page is open. In Claude Code, after `/clear` it switches to the new session. In Codex it follows the selected thread; it stops 10 minutes after the last page closes. |
| `--stop` | Stop this session's live server. In Claude Code it also forgets the `claude -p /context` output the server kept, which later servers of the session reuse, so the next run measures again. So do `--fresh` and the idle timeout. |
| `--editor NAME` | Editor that skill folders open in from the details panel: `vscode`, `vscode-insiders`, `vscodium`, `cursor`, `windsurf`, `zed`, or `none`. Defaults to the one `$VISUAL` or `$EDITOR` names, if it's one of these. |

You can also run the script directly, outside Claude Code:

```bash
claude -p /context | node scripts/context-treemap.ts -  # a fresh Claude snapshot
node scripts/context-treemap.ts --provider codex        # current Codex thread, if identified
node scripts/context-treemap.ts --provider codex --session THREAD_ID --static --no-open -o context.html
```

Codex identity comes from `CODEX_THREAD_ID`, falling back to `CODEX_SESSION_ID`. Explicit selection with `--session` is useful when inspecting historical threads or running in a separate terminal. If a conversation matches both providers, specify `--provider`. Codex does not infer a thread from which file changed most recently.

An explicitly selected Claude session uses its recorded working directory for a fresh `/context` measurement. If the directory is missing, a saved `/context` snapshot can still be displayed.

## Navigating

- **Click** a tile to zoom one level into the group it belongs to. The box you're about to enter is highlighted on hover.
- **Right-click**, **Esc**, or a breadcrumb in the header zooms back out.
- **Details**: clicking a tool or MCP server tile that can't zoom further, or zooming into a server's group, opens what it is made of in the sidebar: a tool's description and input schema (with a size per property), a server's instructions and tools. Sidebar rows for tools and servers open it too, and **Esc** closes it first. In Claude Code, details come from the first request recorded in the transcript (newer Claude Code), plus the definitions of tools surfaced or loaded with ToolSearch during the session. Where the transcript doesn't record a loaded tool's definition, the panel says it was loaded and shows its line in the deferred list. Loaded tools also drop out of the *deferred tool schemas* tiles. Sizes are ≈ chars/4 estimates, not scaled to the exact total like the tiles. In Codex, details come from the recorded tool declarations and skill information.
- **Content** (live page only): on the live page, clicking a Messages tile (your messages, replies, thinking, reminders) or a tool's calls opens a dialog with what it holds, read from the transcript. The left side lists every message or call with a one-line summary (for a call: its file and lines, command, pattern or query) and its size, largest first (the tokens the tile counts for it, so the items add up to the tile); the right side shows the selected one in full, a call's input and result together. **↑/↓** (or **j/k**) move through the list, **Show in transcript** (or **T**) jumps to the selected entry when it has a transcript row, **Esc** closes it; long lines wrap unless "wrap lines" is turned off. Zooming into a start category (system prompt, memory files, environment, skill listing, …) lists the texts the first request sent. The sidebar keeps a summary with the heaviest items, and the list updates as the session goes on.
  Seeing the text works only on the live page; the static HTML file doesn't hold it. The second screenshot at the top shows the system prompt open.
- **Sidebar width**: drag the edge between the sidebar and the treemap; double-click it to reset. The width is remembered.
  Claude Code skills show their listing line, and, where the skill has a folder (in `.claude/skills` of your home, the project or one of its subdirectories, or in an installed plugin; a personal skill wins over a project skill of the same name, as in Claude Code), its full description, frontmatter, the size of `SKILL.md` and its files, with links that open them in your editor (`--editor`). Skills built into Claude Code, claude.ai skills and skills provided by MCP servers have no folder.
  Codex skills with recorded local paths also link to their available files.
  The page file holds this text: tool descriptions, server instructions, skill descriptions and folder paths. Keep that in mind before sharing it.
- **Subagents** (live page only): the picker next to the title names the session and each subagent with its model, effort, size and (for an agent) whether it still runs. Press **S** to open the picker and use the arrow keys to select a view. A row of the *Subagents* section also switches views. In Claude Code's content dialog, an Agent call has a button that opens the subagent it started. In a nested agent's view the breadcrumbs start with `main › <parent> › <agent>`, each a link back.
- **Other sessions** (live page only): the picker lists all project sessions by start date, newest first, including `main`. Each session’s subagents appear beneath it. Open sessions and their subagents update while selected, including when a session resumes or closes. Claude Code detects registered interactive processes; Codex detects loaded threads through their writer-lock descriptors using `lsof` when available (macOS and Linux). Codex may keep a thread loaded after its UI is closed. Without process inspection, stored sessions remain available as historical views. In Claude Code, another session uses its recorded first request or one *At start* tile, with the current session’s `/context` window size; Codex uses each thread’s recorded context and window.
- **Transcript** (live page only): the button in the header opens every entry of the view shown (the session, an earlier session or a subagent), top to bottom, in the order it happened. Each prompt, reply, thinking block, tool call, result, attachment and system entry is a row with a label for its kind. Both dialogs display the original one-based JSONL line numbers. Several blocks can share a line number, and an item grouping a call and its results lists their respective lines. A result is its own row where it arrived, with a link to the call it answers, and a call that started a subagent links to that agent's transcript. A row has a chip with the name of the tile that counts it, in that tile's color: click it to open the tile at that entry, including the result within a grouped call. Rows load as you scroll and their text once they are on screen; long texts are cut, with *show all*. Records the view doesn't understand are hidden behind *raw entries*, which shows their JSON. It opens at the last entry of every view. The *First* and *Last* buttons clear the search and jump to either end of the transcript. While it is open, new entries are added at the end, and the selection follows them while it is on the last row. The search box at the top (⌘F / Ctrl+F) lists only the rows whose text holds what you type, case ignored, and highlights the matches; Enter and Shift+Enter step through them. *Show in transcript* (or Esc) clears the search and shows the selected row among the rows around it. The third screenshot at the top shows a search.
- **Browser back/forward** steps through your zoom levels, subagents and sessions. Each one has its own URL (`#session=…&agent=…&path=Messages>Tool calls`, with `&transcript=1` while the transcript is open, or `&content=…&item=…` for a tile’s content dialog and selected entry), so you can reload or bookmark it.
- **Hover** a tile for its allocated tokens, its share of the view, its path and, for tool calls, call counts.

## Accuracy and limits

### Claude Code

- **The total is exact.** It comes from the API's own token counts, as of Claude's last reply. Your next message isn't counted until Claude answers it.
- **The split is mostly exact.** What each reply and each step added is exact. Only the split within one step and the baseline split are estimated. A session without token counts yet is estimated throughout. A static page says which in its header, with when the last reply came in; on the live page, hover over the *live* indicator.
- **Long lists are cut short.** Interactive `/context` ends long lists with "and 11 more", and each remainder shows as a single tile.

### The baseline split relies on undocumented internals

Newer Claude Code versions (seen from 2.1.340) write each API request into the session file. The script reads the first one and sorts its text into categories by the headings Claude Code uses today, such as "The following skills are available". Neither those records nor the headings are a public format.

- **If a release rewords a heading,** the total stays exact, but that section's tokens are counted under *Environment & session*. Each section keeps a list of the openers it has had, so the fix is to add the new wording; transcripts of older versions keep splitting on the old one.
- **Listings can arrive after the first request.** When a session opens on a background task's notification, Claude Code 2.1.341 sends the skills listing, MCP server instructions, agent listing and deferred tool names with the next request instead. They're recorded as attachments, whose type says what they hold, so no heading is needed: they join the categories of the same name, with their exact share of the step they arrived in, rather than *Messages*. Tools that become available during the session join *Tools loaded this session*.
- **The page warns you** with "Check the start split" when an expected section is missing, or when *Environment & session* takes more than a quarter of the start.
- **The window size comes from `/context`.** The picker next to the title names the model of the latest reply. After `/model` switches it, the header says so: the window size and percentage may be off until you run `/context` again.
- **Versions are shown.** The header names the Claude Code version the split came from. The warning names the version the split was last verified on (`START_VERIFIED_ON` in the script).
- **Older transcripts** have no request records, so the split comes from `/context`, and whatever it doesn't explain shows as *Other at start*.
- **An SDK wouldn't avoid this.** The Claude Agent SDK's `getContextUsage()` returns the same data as `/context`, for a session of its own. Neither it nor the Anthropic SDK shows what an interactive session actually sent.

### Codex

- **Local records:** Codex CLI, desktop and IDE threads with rollout JSONL under `$CODEX_HOME/sessions` or `$CODEX_HOME/archived_sessions` (default home `~/.codex`). The rollout's metadata identifies the thread and project. The parser covers legacy and modern record layouts, including those observed in CLI 0.178.0 and 0.179.0.
- **Reported context:** the latest applicable response usage determines the headline; cumulative usage measures spending across responses. Cached input and reasoning output are already included in the response usage totals. With missing usage, the headline is an estimate or unavailable.
- **Estimated attribution:** instructions, schemas and retained conversation are sized from recorded content, with any remaining reported occupancy shown as *Unattributed context*. If the context window was not recorded, percentage and free space are unknown. When a window is available the page uses raw occupancy of that window, which can differ from Codex’s own remaining-context indicator.
- **Incomplete records:** reasoning can be opaque; recorded summaries are the available readable text. Reasoning attribution uses reported output counts when available, otherwise a ciphertext-length estimate calibrated for observed GPT-6.2-sol and codex-auto-review rollouts, or the readable summary for other models. Historical reasoning retained by the server may differ from the local history. Compaction and rollback affect the current context while earlier recorded entries remain in the transcript. Paginated or forked thread histories can depend on parent history or persisted stores that local rollouts omit. Hosted or ephemeral threads without local records are unavailable. A future option for obtaining missing history is the read-only App Server protocol (`thread/read`, `thread/items/list`). This implementation uses only local rollouts.
- **History coverage:** rankings count recorded calls, skill mentions and identifiable skill-file reads. The available inventory and activations can be incomplete, so an absence from the rankings does not establish that a skill or server was unused.

## Files

```
.claude-plugin/        plugin manifest and marketplace listing
SKILL.md               shared skill definition
agents/openai.yaml     Codex explicit invocation policy
CHANGELOG.md           what changed for users, by version
scripts/               the script (no dependencies): context-treemap.ts is the entry, lib/ its modules (including providers/claude and providers/codex), page/ the browser page
docs/                  screenshots used in this README
test/                  golden tests on synthetic fixtures, and tests of the live server
```

The live server restarts by itself when any file under `scripts/` changes, and open pages reload. When upgrading from the old `.mjs` entry point, run the skill once to switch the existing server to the new `.ts` entry point.

## Development

The script runs directly with Node’s native TypeScript type stripping and needs no install or build step. For development, `npm install` adds TypeScript, and `npm run typecheck` checks the backend, tests and test helpers with `strict` and `erasableSyntaxOnly` enabled. The browser JavaScript has its own strict type-checking config in `scripts/page`.

`npm test` (or `node --test`) runs the script on synthetic `/context` dumps and transcripts and compares the page model with `test/golden.test.ts.snapshot`. After an intended change, review the diff and update with `npm run test:update`. The tests use synthetic transcripts for both providers.

The tests can't tell whether a new Claude Code release still matches the start split. After an update, run the skill in a real session. If there's no "Check the start split" warning and *Environment & session* looks plausible, bump `START_VERIFIED_ON` in `scripts/lib/providers/claude/messages.ts`. If there is a warning, look at the session's first `api-request` and the system message it sent, then add any new heading to its section's `openers` in `START_SECTIONS` (keep the old ones), or map a new attachment type in `LATE_ATTACHMENTS`.

## License

Copyright 2026 Sander Hahn

Licensed under the [Apache License 2.0](LICENSE).
