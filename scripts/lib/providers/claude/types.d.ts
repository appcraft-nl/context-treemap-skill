// Claude Code record shapes and the /context-specific model.
import type { Detail, Entry as RawEntry, Group, GroupedRow, History, LeafNode, TreeNode, ViewInputs } from '../../types.d.ts';

/** A transcript line as Claude Code writes it. Only the fields the script reads are named. */
export interface Entry extends RawEntry {
  subtype?: string;
  sessionId?: string;
  isSidechain?: boolean;
  message?: { id?: string; role?: string; model?: string; content?: string | Block[]; usage?: Usage };
  attachment?: Attachment;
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


/** Something the split filed under a tile: a message, block, attachment or tool call (SplitItem, StartItem, Call), with
 * the tokens it counted. */
export type Item = SplitItem | StartItem | Call;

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

/** Claude's additional model inputs, from its /context snapshot. */
export interface Inputs extends ViewInputs<Live> {
  ctx: Ctx;
  snapshotAt: number;
  history: History | null;
  /** The /context output came from `claude -p /context`. */
  fresh: boolean;
  /** --fresh was given. */
  freshFlag: boolean;
  sessionFile: string | null;
  /** Workspace for project skill discovery and fresh /context, or null when a selected session did not record one. */
  projectCwd: string | null;
  /** The transcript is not the one /context describes. */
  foreign?: boolean;
  /** Skills of the main session, which can resolve a subagent's skill calls. */
  skillListing?: Group<LeafNode>[];
}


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
