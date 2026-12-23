// What page() (lib/page.ts) writes ahead of the page's scripts: the page model and the helpers the page shares with the script.
import type * as Model from '../lib/types';
import type * as Shared from '../lib/shared.ts';

declare global {
  type Data = Model.Data;
  type Detail = Model.Detail;
  type ToolDetail = Model.ToolDetail;
  type ServerDetail = Model.ServerDetail;
  type SkillDetail = Model.SkillDetail;
  type Row = Model.Row;
  type AgentOption = Model.AgentOption;
  type MainOption = Model.MainOption;
  type PickerAgent = Model.PickerAgent;
  type SessionOption = Model.SessionOption;
  type NodeBase = Model.NodeBase;
  type CategoryNode = Model.CategoryNode;
  type CallStats = Model.CallStats;
  /** A node as the page lays it out (buildTree), which sets every value and depth; a tool call leaf has its CallStats. */
  type PageNode = PageNodeBase & ({ calls?: undefined } | CallStats);
  interface PageNodeBase extends Model.NodeBase {
    value: number;
    children?: PageNode[];
    parent?: PageNode;
    depth: number;
    hue?: number;
    /** Drawn faded: deferred, or under a deferred node. */
    faded?: boolean;
    /** Its box in the last layout: x, y, width, height. */
    rect?: [number, number, number, number];
    /** Its depth, kept while render() counts depths from the zoomed node. */
    _d?: number;
  }
  /** A box the layout drew: its node, its rectangle and its cushion's coefficients. */
  interface Leaf { node: PageNode; x: number; y: number; w: number; h: number; sx: number[]; sy: number[] }
  type ContentRow = Model.ContentRow;
  type ContentItem = Model.ContentItem;
  type TimelineRow = Model.TimelineRow;
  /** The open tile (see `view` in content.js): its list once it came (`status` null), else why there is none. */
  type ContentView = ContentViewBase & ({ status: null; list: ContentRow[] } | { status: 'loading' | 'error' | 'empty'; list: null });
  interface ContentViewBase {
    key: string;
    title: string;
    ref?: string;
    raw: string | null;
    sel: number | null;
    /** Transcript row represented by the selection, including a result within a grouped call. */
    source: number | null;
    cache: Map<string, ContentItem>;
    fetching: Map<string, Promise<ContentItem | null>>;
    shown: string | null;
    seq: number;
  }
  /** The page model; the live page replaces it on every update. */
  let DATA: Data;
  /** The page came from the live server and follows its /events stream. */
  const LIVE: boolean;
  /** The script version of a live page, null for a static one. */
  const BUILD: string | null;
  // The exports of lib/shared.ts, which page() writes as they are.
  const estTok: typeof Shared.estTok;
  const fmt: typeof Shared.fmt;
  const serverLabel: typeof Shared.serverLabel;
  const rowSize: typeof Shared.rowSize;
  const rowTools: typeof Shared.rowTools;
  const rowTitle: typeof Shared.rowTitle;
  const searchPattern: typeof Shared.searchPattern;
}
