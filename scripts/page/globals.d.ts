// What page() (lib/page.mjs) writes ahead of client.js: the page model and the helpers the page shares with the script.
import type * as Model from '../lib/types';

declare global {
  type Data = Model.Data;
  type Detail = Model.Detail;
  type Row = Model.Row;
  type TreeNode = Model.TreeNode;
  /** A node as the page lays it out (buildTree), which sets every value and depth. */
  interface PageNode extends TreeNode {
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
  /** A row of the content list (contentList in lib/content.mjs). */
  interface ContentRow { i: number; time?: string; summary: string; tokens: number; error?: boolean }
  /** One item in full (contentItem in lib/content.mjs). */
  interface ContentItem {
    time?: string;
    summary: string;
    error?: boolean;
    sections: { label: string; tokens: number; text?: string; cut?: number; input?: Record<string, unknown> }[];
  }
  /** The open tile (see `view` in client.js). */
  interface ContentView {
    key: string;
    title?: string;
    ref?: string;
    list: ContentRow[] | null;
    status: 'loading' | 'error' | 'empty' | null;
    raw: string | null;
    sel: number | null;
    cache: Map<string, ContentItem>;
    shown: string | null;
    seq: number;
  }
  /** The page model; the live page replaces it on every update. */
  let DATA: Data;
  /** The page came from the live server and follows its /events stream. */
  const LIVE: boolean;
  /** The script version of a live page, null for a static one. */
  const BUILD: string | null;
  const estTok: (c: unknown) => number;
  const serverLabel: (name: string) => string;
  const rowSize: (r: Row) => string;
  const rowTools: (r: Row, n: number) => string;
  const rowTitle: (r: Row) => string;
}
