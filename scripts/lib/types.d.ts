// The shapes the modules pass to each other, for type checking only (tsconfig.json).
// Fields are listed where the script reads or writes them.

// ---------- transcripts ----------
/** A raw JSONL object. The selected provider interprets its own format. */
export interface Entry { type?: string; timestamp?: string; [field: string]: any }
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
export interface TrackedAgent<T> { agent: Subagent; tx: ServedTx; live: T; total: number }
/** A provider-qualified local conversation reference. */
export interface SessionRef { provider: 'claude' | 'codex'; id: string; file: string; cwd: string | null }
/** The transcript the page shows and how far it has been read (see the launcher's `tx`). */
export interface Tx { file: string | null; entries: Entry[] | null; offset: number; revision?: number }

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
  /** The key of the items the live page shows for the tile (see content.ts). */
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
/** A row of the transcript view (timeline.ts): what an entry, or one block of it, is. */
export interface TimelineRow {
  i: number;
  /** The index of its entry in the transcript. */
  at: number;
  /** One-based physical line in the JSONL file. */
  line?: number;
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
/** A row of the live page's content list (/content, contentList in content.ts). */
export interface ContentLink { entry: number; line: number }
export interface ContentRow { i: number; time?: string; summary: string; tokens: number; /** Corresponding transcript row, when recorded. */ entry?: number; line?: number; /** Additional or grouped transcript rows represented by the same item. */ links?: ContentLink[]; error?: true; /** The subagent an Agent call started. */ agent?: string }
/** One part of an item in full: a text, cut past a limit, or a call's input. */
export interface ContentSection {
  label: string; tokens: number; text?: string; cut?: number; images?: string[]; input?: Record<string, unknown>;
  /** The transcript row this section came from, when recorded. */
  source?: ContentLink & { time?: string; error?: true };
  /** A transcript result row's: the file its call read or wrote (the content view has the call's input beside it). */
  path?: string;
}
/** One item in full (/content?i=, contentItem in content.ts). */
export interface ContentItem { time?: string; summary: string; error?: true; sections: ContentSection[]; agent?: string }
/** Tools, skills and slash commands the scanned transcripts used (scanHistory). */
export interface History {
  scope: string;
  days: number;
  sessions: number;
  groups: Set<string>;
  groupCalls?: Map<string, number>;
  skillCalls: Map<string, number>;
  commands: Map<string, number>;
}
/** Common inputs for any provider's page model, including historical or agent views. */
export interface ViewInputs<T> {
  tx: Tx;
  editor: string | null;
  agents: TrackedAgent<T>[];
  agent: TrackedAgent<T> | null;
  picker?: Picker;
  sessions?: SessionOption[];
  earlier?: string;
  project: string | null;
  history?: History | null;
}
// ---------- the page model ----------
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
  provider?: SessionRef['provider'];
  windowSize?: number | null;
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
  /** The project's sessions the live page can switch to, newest first. */
  sessions: SessionOption[];
  /** The session the live server follows by default. */
  currentSession?: string;
  /** The session this model shows (or one of its agents), or null for a static snapshot. */
  session: string | null;
  /** The subagent this model shows, or null for the session. */
  agent: string | null;
  /** The project's folder name, or null. */
  project: string | null;
}
/** The main session in the page's switcher: its context now as "30k (15%)" (or /context's figure without a live session). */
export interface MainOption { model: string | null; effort: string | null; usage: string; /** Start of the main session, for the live picker. */ time?: string | null }
/** A subagent as its meta describes it. `parent` and `depth` place it in the tree of agents (see Subagent). */
export interface PickerAgent { id: string; name: string; description: string; finished: boolean; parent: string | null; depth: number }
/** A subagent of the current session in the page's switcher, with its context now, as the main session. */
export interface AgentOption extends MainOption, PickerAgent {}
/** Another session of the project in the switcher (earlierSessions): when it started (ISO), its first prompt, the
 * size of its transcript in bytes and its subagents, as their metas describe them. */
export interface SessionOption { open?: boolean; id: string; time: string | null; prompt: string; size: number; agents: PickerAgent[] }
/** What the page's switcher lists, the same in every view. */
export interface Picker { main: MainOption; agents: AgentOption[]; sessions: SessionOption[] }

// ---------- the live server ----------
/** Provider-independent rows and accessors of a transcript projection. */
export interface Timeline {
  rows: TimelineRow[];
  full(i: number): ContentItem | null;
  search(q: string): number[];
  contentEntries(key: string, index: number): number[];
  /** Transcript rows in section order, including gaps for sections without a recorded source. */
  contentSectionEntries(key: string, index: number): (number | undefined)[];
}
export type AgentOf = (callId: string | undefined) => string | undefined;
export interface SessionView<T> { session: SessionRef; tx: ServedTx; live: T; agents: TrackedAgent<T>[] }
export interface PrepareOptions {
  input?: string;
  session: SessionRef | null;
  explicitSession: boolean;
  freshFlag: boolean;
  isServer: boolean;
  statePath: string;
  historyScope: string;
  days: number;
}
/** Optional provider lifecycle for cached and asynchronously refreshed baseline data. */
export interface Baseline<T, I extends ViewInputs<T>> {
  save(statePath: string): void;
  recheck(options: {
    statePath(): string;
    current(): { live: T; inputs: I };
    handingOver(): boolean;
    publish(): void;
  }): Promise<void>;
}
/** The provider-specific operations called by the CLI and live server. */
export interface Provider<T, I extends ViewInputs<T>> {
  name: SessionRef['provider'];
  identity(): string | undefined;
  findSession(id: string, current?: SessionRef): SessionRef | null;
  listSessions(session: SessionRef): SessionOption[];
  listAgents(session: SessionRef): Subagent[];
  follow?(session: SessionRef): SessionRef;
  handover?(file: string): SessionRef | null;
  analyze(entries: Entry[], options?: { agent?: boolean }): T;
  totalOf(live: T): number;
  prepare(base: ViewInputs<T>, options: PrepareOptions): Promise<{ inputs: I; baseline?: Baseline<T,I> }>;
  buildData(live: T | null, inputs: I): { data: Data; warnings: string[]; restart: boolean };
  earlierInputs(id: string, session: SessionView<T>, inputs: I, picker: Picker): I;
  agentInputs(agent: TrackedAgent<T>, inputs: I, picker: Picker): I;
  timeline(entries: Entry[], live: T, startedBy: AgentOf): Timeline;
  content(live: T, key: string, index: number | null, startedBy: AgentOf): ContentRow[] | ContentItem | null;
}
/** What the launcher hands the server, which it owns from then on. */
export interface ServeStart<T, I extends ViewInputs<T>> {
  provider: Provider<T,I>;
  session: SessionRef;
  live: T;
  inputs: I;
  baseline?: Baseline<T,I>;
  trackAgents: (session: SessionRef) => TrackedAgent<T>[];
  statePath: string;
  key: string;
  argv: string[];
  version: { dir: string; stamp: string | null; hash: string };
}
/** The transcript of a server, which always has one. */
export type ServedTx = Tx & { file: string; entries: Entry[] };
/** A session's state file. */
export interface ServerState { pid: number; url: string; key: string; handingOver?: boolean }
/** What a server sends its launcher once it listens. */
export interface Ready { url: string; summary: string; warnings: string[] }
