// What page() (lib/page.mjs) writes ahead of client.js: the page model and the helpers the page shares with the script.
import type { Data, Row, TreeNode } from '../lib/types';

declare global {
  /** A node as the page lays it out (buildTree). */
  interface PageNode extends TreeNode {
    children?: PageNode[];
    parent?: PageNode;
    depth?: number;
    hue?: number;
    /** Drawn faded: deferred, or under a deferred node. */
    faded?: boolean;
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
