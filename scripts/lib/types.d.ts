// The shapes the modules pass to each other, for type checking only (tsconfig.json): the modules name them in JSDoc
// `@import` tags, which never run. Fields are listed where the script reads or writes them.

// ---------- transcripts ----------
/** A transcript line as Claude Code writes it. Only the fields the script reads are named. */
export interface Entry {
  type?: string;
  subtype?: string;
  timestamp?: string;
  sessionId?: string;
  isSidechain?: boolean;
  message?: { id?: string; role?: string; model?: string; content?: string | Block[]; usage?: Usage };
  attachment?: Attachment;
  [field: string]: any;
}
export interface Block { type: string; [field: string]: any }
export interface Attachment { type: string; [field: string]: any }
export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  output_tokens_details?: { thinking_tokens?: number };
}
/** A subagent of the session (subagentsOf): its transcript, and what its .meta.json says of it. */
export interface Subagent {
  id: string;
  file: string;
  /** Its name (as Claude Code's agent switcher shows it), else its type, else its id. */
  name: string;
  /** Its task, as the Agent call described it. */
  description: string;
  agentType: string;
  model: string | null;
  finished: boolean;
  /** Its reasoning effort (low, medium, high, …), if Claude Code recorded one. */
  effort: string | null;
  /** The id of the Agent tool call that started it, if one did (a forked skill has none). */
  toolUseId: string | null;
  /** The agent that started it, or null when the session did (or its parent isn't in the folder). */
  parent: string | null;
  /** 1 for an agent the session started, 2 for one such an agent started, … */
  depth: number;
}
/** A subagent as the page follows it (agentTracker): its transcript as read so far, its session and the tokens in its context. */
export interface TrackedAgent { agent: Subagent; tx: ServedTx; live: Live; total: number }
/** The transcript the page shows and how far it has been read (see the launcher's `tx`). */
export interface Tx { file: string | null; entries: Entry[] | null; offset: number; snapshotAt: number }

// ---------- nodes ----------
/** A treemap node: a leaf has a value, a group its children (whose values add up to the group's). A tool call leaf
 * also carries its CallStats. */
export type TreeNode = LeafNode | CallNode | Group;
export interface LeafNode extends NodeBase { value: number; children?: undefined; calls?: undefined }
export interface CallNode extends NodeBase, CallStats { value: number; children?: undefined }
/** A node with children: a group of leaves, as /context's detail tables become. A category has a value too. */
export interface Group<C extends TreeNode = TreeNode> extends NodeBase { children: C[]; value?: number; calls?: undefined }
/** A top-level node: a category, which always has a value. */
export type CategoryNode = TreeNode & { value: number };
/** Per tool, the calls of this conversation: how many, their inputs and results in tokens, and the largest call. */
export interface CallStats { calls: number; input: number; result: number; max: number }
/** What every node may carry. */
export interface NodeBase {
  name: string;
  /** The full name of a tool or skill (`name` may be shortened). */
  full?: string;
  /** The details id a click shows (`tool:…`, `server:…`, `skill:…`). */
  ref?: string;
  /** The key of the items the live page shows for the tile (see content.mjs). */
  content?: string;
  note?: string;
  title?: string;
  deferred?: boolean;
  empty?: boolean;
  unlisted?: boolean;
  estimated?: boolean;
  late?: boolean;
}
/** A leaf before byGroup puts it under its group. */
export type GroupedRow = (LeafNode | CallNode) & { group?: string };

// ---------- /context ----------
export interface More { count: number; value: number }
/** A Markdown table of /context: rows by header; `tokens` names the column with the sizes. */
export interface Table { headers: string[] | null; /** The header of the tokens column, '' if none. */ tokens: string; rows: Record<string, string>[]; more: More | null }
export interface Category { name: string; value: number }
export interface McpTool { name: string; full: string; ref: string; value: number; estimated?: boolean }
export interface McpServer {
  name: string;
  loaded: McpTool[];
  /** `unsized`: full names of deferred tools of unknown size, counted in `count` but not in `value`. */
  deferred: { tools: McpTool[]; unsized: string[]; count: number; value: number };
}
export interface McpModel {
  /** `claude -p /context`: one table of every tool, which can't say which are loaded. */
  listsAll: boolean;
  /** All of them are then treated as deferred. */
  guessed: boolean;
  servers: McpServer[];
  moreTools: More | null;
  moreServers: More | null;
}
/** The model of a /context output (contextModel). */
export interface Ctx {
  meta: Record<string, string>;
  tables: Record<string, Table>;
  categories: Category[];
  windowSize: number;
  skills: Group<LeafNode>[];
  memory: Group<LeafNode>[];
  agents: Group<LeafNode>[];
  mcp: McpModel;
  /** Full tool name -> its schema size, for every tool /context lists. */
  toolSize: Map<string, number>;
  /** Full names of the tools /context lists as loaded. */
  loadedTools: Set<string>;
}

// ---------- the session ----------
/** What a click on a tile or row shows: a tool, an MCP server or a skill. */
export type Detail = ToolDetail | ServerDetail | SkillDetail;
/** A tool: with its schema and size when a request or a definition sent it in full; `deferred` when only its name
 * (and perhaps a description line) is in context, `loaded` once ToolSearch loaded it, `surfaced` when it became
 * available during the session. `server` is its group: a server id, built-in or skills. */
export type ToolDetail = ToolDetailBase & ({ deferred?: undefined; tokens: number } | { deferred: true; tokens?: undefined });
interface ToolDetailBase {
  kind: 'tool';
  name: string;
  server: string;
  description?: string;
  schema?: JsonSchema;
  loaded?: boolean;
  surfaced?: boolean;
}
export interface JsonSchema { type?: string; properties?: Record<string, JsonSchema>; required?: string[]; anyOf?: unknown[]; enum?: unknown[]; [field: string]: unknown }
/** An MCP server: its display name, the id in its tool names, its tools' full names, and its instructions if it sent any. */
export type ServerDetail = { kind: 'server'; name: string; id: string; tools: string[] }
  & ({ instructions: string; tokens: number } | { instructions?: undefined; tokens?: undefined });
/** A skill: its listing line from the first request (`from`: the skills folder it names), the /context group it is
 * listed under (`source`), and what its folder holds where one is found (SkillInfo). */
export interface SkillDetail extends Partial<SkillInfo> {
  kind: 'skill';
  name: string;
  alias?: string;
  listing?: string;
  from?: string;
  tokens?: number;
}
/** What a skill folder holds (skillInfo): where it was found, its frontmatter (description apart), the size of SKILL.md
 * and its first files; `fileCount` is "200+" past the walk's limit. */
export interface SkillInfo {
  source: string;
  dir: string;
  description?: string;
  frontmatter?: Record<string, string>;
  skillTokens?: number;
  files?: { path: string; size: number }[];
  fileCount?: number | string;
}
/** Something the split filed under a tile: a message, block, attachment or tool call (SplitItem, StartItem, Call), with
 * the tokens it counted. */
export type Item = SplitItem | StartItem | Call;
/** A row of the transcript view (timeline.mjs): what an entry, or one block of it, is. */
export interface TimelineRow {
  i: number;
  /** The index of its entry in the transcript. */
  at: number;
  time?: string;
  kind: 'prompt' | 'reply' | 'thinking' | 'call' | 'result' | 'attachment' | 'system' | 'compact' | 'raw';
  summary: string;
  /** What the tile that counts it counted for it, else ≈ chars/4. */
  tokens: number;
  /** The content key of the tile that counts it (see tileItems), if one does. */
  key?: string;
  /** A call's tool, and a result's. */
  tool?: string;
  /** A result: the row of the call it answers. */
  answers?: number;
  error?: true;
  /** A call that started a subagent: its id. */
  agent?: string;
}
/** A row of the live page's content list (/content, contentList in content.mjs). */
export interface ContentRow { i: number; time?: string; summary: string; tokens: number; error?: true; /** The subagent an Agent call started. */ agent?: string }
/** One part of an item in full: a text, cut past a limit, or a call's input. */
export interface ContentSection {
  label: string; tokens: number; text?: string; cut?: number; images?: string[]; input?: Record<string, unknown>;
  /** A transcript result row's: the file its call read or wrote (the content view has the call's input beside it). */
  path?: string;
}
/** One item in full (/content?i=, contentItem in content.mjs). */
export interface ContentItem { time?: string; summary: string; error?: true; sections: ContentSection[]; agent?: string }
/** What a transcript entry or the first request put into context, weighted ≈ chars/4 (`w`), with the content block or
 * attachment it came from. Types, not interfaces, so that they are Items. */
export type SplitItem = {
  w: number;
  time?: string;
  block?: Block;
  attachment?: Attachment;
  /** Text, thinking, images and attachments: their Messages bucket; a listing also names its start category (`late`). */
  bucket?: string;
  late?: string;
  /** A tool that became available. */
  surfaced?: string;
  /** A tool call's input: the call's id. */
  id?: string;
  /** A tool result: its call's id, and the tools a ToolSearch result loaded. */
  result?: string;
  loads?: string[];
  /** The tokens it counts for, once counted. */
  v?: number;
};
/** An item of a transcript entry: `at` is the entry's index. */
export type EntryItem = SplitItem & { at: number };
/** A tool call by id: its input and result in tokens, its tool_use and tool_result blocks and its time. */
export type Call = { input: number; result: number; use?: Block; res?: Block; time?: string };
/** A text the first request sent under a start category: a string, the system prompt's blocks or a tool's schema. */
export type StartItem = { text: any; w: number; time?: string; v?: number };
/** A tool definition as a request sends it. */
export interface ToolDef { name: string; description?: string; input_schema?: any; defer_loading?: boolean; [field: string]: any }
/** The first main-thread request after the last compaction, as Claude Code recorded it (firstRequest). */
export interface FirstRequest {
  shape: { system?: any; tools?: ToolDef[] };
  messages: NonNullable<Entry['message']>[];
  /** Every message of it was found. */
  complete: boolean;
  /** Texts of the compaction summaries before it. */
  summaries: Set<string>;
  /** Display names of the servers whose instructions it sent. */
  instructionServers: Set<string>;
  version?: string;
  time?: string;
}
/** The splits before liveSession completes them. */
export type Split<L extends Live> = Omit<L, 'items' | 'details' | 'model' | 'effort'> & { items: Map<string, Item[]> };
/** add(name, text, child) of the first-request split: counts a text (none: nothing) under a category, and adds a leaf to it. */
export type AddLeaf = (name: string, text?: any, child?: GroupedRow) => void;
/** A listing sent as an attachment after the first reply (LATE_ATTACHMENTS): its category, its text and its leaves. */
export interface LateAttachment {
  name: string;
  text: (a: Attachment) => string;
  leaves?: (text: string, a: Attachment, add: AddLeaf, details: Map<string, Detail>) => void;
}
/** A category of the context at the first reply, as the recorded first request splits it. */
export interface StartPart extends TreeNode { name: string; value: number }
export interface StartInfo { version?: string; agentTool: boolean }
/** The session as the transcript describes it (liveSession): `exact` when the transcript has the API's token counts, and
 * then with the start split when it recorded the first request. */
export type Live = EstimatedLive | ExactLive | StartedLive;
export interface EstimatedLive extends LiveBase { exact: false; start?: undefined; startInfo?: undefined }
export interface ExactLive extends LiveBase {
  exact: true;
  /** The context at the first reply and at the latest one. */
  baseline: number;
  total: number;
  start?: undefined;
  startInfo?: undefined;
}
/** The first request split into start categories (fitStart). */
export interface StartedLive extends Omit<ExactLive, 'start' | 'startInfo'> { start: StartPart[]; startInfo: StartInfo }
interface LiveBase {
  time?: string;
  buckets: Record<string, number>;
  tools: TreeNode[];
  /** Each tool ToolSearch loaded: the entry index and its tokens, or null if unknown. */
  loaded: Map<string, { at: number; value: number | null }>;
  /** Tile key -> items; null once the launcher no longer needs them. */
  items: Map<string, Item[]> | null;
  details: Map<string, Detail>;
  model: string | null;
  /** The reasoning effort of the latest reply, if Claude Code recorded one. */
  effort: string | null;
}
/** Tools, skills and slash commands the scanned transcripts used (scanHistory). */
export interface History {
  scope: string;
  days: number;
  sessions: number;
  groups: Set<string>;
  skillCalls: Map<string, number>;
  commands: Map<string, number>;
}
/** What the page model is built from besides `live` (the launcher's `inputs`). */
export interface Inputs {
  ctx: Ctx;
  tx: Tx;
  history: History | null;
  /** The /context output came from `claude -p /context`. */
  fresh: boolean;
  /** --fresh was given. */
  freshFlag: boolean;
  sessionFile: string | null;
  editor: string | null;
  /** The session's subagents, as read so far. */
  agents: TrackedAgent[];
  /** The subagent the page model shows, or null for the session itself. */
  agent: TrackedAgent | null;
  /** Every view but the session's own: the picker, from the session's own page model. */
  picker?: Picker;
  /** The project's earlier sessions, for the picker (the live server lists them). */
  sessions?: SessionOption[];
  /** An earlier session's view (or one of its agents'): that session's id. */
  earlier?: string;
  /** The transcript is not the one /context describes (a subagent's, an earlier session's): its start is its own. */
  foreign?: boolean;
  /** A subagent's view: the session's skills, which say where a skill the agent calls comes from (its ctx has none). */
  skillListing?: Group<LeafNode>[];
  /** The name of the project's folder, if the transcript says where the session ran. */
  project: string | null;
}

// ---------- the page model ----------
/** A category as it stands now (liveCategories): /context's, or a part of the start split, with what its node shows. */
export interface LiveCategory extends Category {
  /** Messages: its buckets and tool calls. */
  parts?: TreeNode[];
  /** Tools loaded this session. */
  loaded?: { full: string; at: number; value: number }[];
  children?: TreeNode[];
  content?: string;
  /** Part of it was sent after the first reply. */
  late?: boolean;
}
/** The details id of a skill by any name it goes by (addSkillDetails). */
export type SkillRef = (name: string | undefined) => string | undefined;
/** What an MCP server costs every session (`value`), and with all its tools loaded (`full`). */
export interface ServerCost {
  name: string;
  /** Tool counts. */
  loaded: number;
  deferred: number;
  value: number;
  full: number;
  /** Deferred tools of unknown size, not in `full`. */
  unsized: number;
}
/** Skills and servers in context that the scanned transcripts never used (findUnused). */
export interface Unused {
  fired: { name: string; uses: number }[];
  skills: (LeafNode & { source: string })[];
  servers: ServerCost[];
  unlistedSkills: number;
  unlistedServers: number;
}
/** A sidebar row. rowSize and rowTitle read its flags. */
export interface Row {
  name: string;
  title?: string;
  value: number;
  ref?: string;
  /** A server row's tool count. */
  tools?: number;
  /** How many of its tools were sized from their definitions. */
  estimatedTools?: number;
  /** How many of its tools have no known size (not in `value`). */
  unsized?: number;
  /** `value` is what loading every tool would cost. */
  ifLoaded?: boolean;
  /** A subagent's row: its id, which the page switches to. */
  agent?: string;
}
export interface Section {
  title?: string;
  hue?: number;
  note?: string;
  rows: Row[];
  /** Rows that are not tokens in context. */
  off?: boolean;
  /** The summary prints these from the nodes instead. */
  copyOfNodes?: boolean;
}
/** The page model: what the page draws and the summary prints. */
export interface Data {
  /** Items without a value are skipped. */
  header: (string | undefined)[];
  headerNotes: Record<string, string>;
  usage: string;
  /** How current the figures are ("exact, last reply at 09:02"), or '' without a live session; the live dot's hover. */
  asOf: string;
  /** The main session, as the picker lists it. */
  main: MainOption;
  /** What a subagent's view shows, or '' for the session's; the picker's hover. */
  viewNote: string;
  nodes: CategoryNode[];
  sidebar: Section[];
  details: Record<string, Detail>;
  /** URL scheme for opening skill folders, or null. */
  editor: string | null;
  /** The subagents the live page can switch to. */
  agents: AgentOption[];
  /** The project's earlier sessions the live page can switch to, newest first. */
  sessions: SessionOption[];
  /** The earlier session this model shows (or one of its agents), or null for the current one. */
  session: string | null;
  /** The subagent this model shows, or null for the session. */
  agent: string | null;
  /** The project's folder name, or null. */
  project: string | null;
}
/** The main session in the page's switcher: its context now as "30k (15%)" (or /context's figure without a live session). */
export interface MainOption { model: string | null; effort: string | null; usage: string }
/** A subagent as its meta describes it. `parent` and `depth` place it in the tree of agents (see Subagent). */
export interface PickerAgent { id: string; name: string; description: string; finished: boolean; parent: string | null; depth: number }
/** A subagent of the current session in the page's switcher, with its context now, as the main session. */
export interface AgentOption extends MainOption, PickerAgent {}
/** An earlier session of the project in the switcher (earlierSessions): when it started (ISO), its first prompt, the
 * size of its transcript in bytes and its subagents, as their metas describe them. */
export interface SessionOption { id: string; time: string | null; prompt: string; size: number; agents: PickerAgent[] }
/** What the page's switcher lists, the same in every view. */
export interface Picker { main: MainOption; agents: AgentOption[]; sessions: SessionOption[] }

// ---------- the live server ----------
/** What the launcher hands the server (serve): what it read, which the server owns from then on. */
export interface ServeStart {
  live: Live;
  /** The /context output. */
  md: string;
  inputs: Inputs;
  /** Reads the session's subagents on from where the launcher left off (agentTracker). */
  trackAgents: (sessionFile: string) => TrackedAgent[];
  statePath: string;
  key: string;
  /** The command that starts this script, for a successor. */
  argv: string[];
  version: { dir: string; stamp: string | null; hash: string };
}
/** The transcript of a server, which always has one. */
export type ServedTx = Tx & { file: string; entries: Entry[] };
/** A session's state file. */
export interface ServerState { pid: number; url: string; key: string; handingOver?: boolean }
/** What a server sends its launcher once it listens. */
export interface Ready { url: string; summary: string; warnings: string[] }
