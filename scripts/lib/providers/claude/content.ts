// What a tile holds, for the live page's content view (/content).
import { LATE_ATTACHMENTS } from './messages.ts';
import { fmt } from '../../shared.ts';
import { callSummary, firstLine, section } from '../../content.ts';
import type { AgentOf, ContentItem, ContentRow, ContentSection } from '../../types.d.ts';
import type { Attachment, Block, Item, Live } from './types.d.ts';

// ---------- what a tile holds (--serve) ----------
// The items behind a tile whose node has a `content` key, as the split filed them: "start:<category>" (each text the
// first request and later listings sent), "bucket:<Messages bucket>" (each message, thinking block or attachment) or
// "calls:<tool>" (each call, with its input and result); [] for a key with nothing behind it. Each is sized by the
// tokens the split counted for it.
export const tileItems = (live: Live, key: string): Item[] => live.items?.get(key) ?? [];
// The list the content view shows: one light row per item, without rendering its text. `agentOf` names the subagent
// a call started (by the call's id), which the page offers to open.
export const contentList = (items: Item[], agentOf: AgentOf = () => undefined): ContentRow[] => items.map((x, i) => {
  const agent = 'input' in x ? agentOf(x.use?.id) : undefined;
  return { i, time: x.time, summary: summaryOf(x), tokens: tokensOf(x), ...(isError(x) && { error: true }), ...(agent && { agent }) };
});
// A call (Item) has an input; a start text (StartItem) its text; any other item is a SplitItem.
const isError = (x: Item): boolean => 'input' in x && !!x.res?.is_error;
const tokensOf = (x: Item): number => ('input' in x ? Math.round(x.input) + (x.res ? Math.round(x.result) : 0) : Math.round(x.v ?? 0));
export function summaryOf(x: Item): string {
  if ('input' in x) return callSummary(x.use?.input ?? {});
  if ('text' in x) return x.text?.name ?? firstLine(startText(x.text)); // a tool schema by its name
  if (x.attachment) return (x.attachment.type ?? 'attachment') + ' · ' + firstLine(x.attachment.content ?? x.attachment.text ?? '');
  return x.block ? firstLine(blockView(x.block)[1]) : '';
}
export function contentItem(x: Item, agentOf: AgentOf = () => undefined): ContentItem {
  let sections: ContentSection[];
  if ('input' in x) {
    sections = [{ label: 'Input', tokens: Math.round(x.input), input: x.use?.input ?? {} }];
    if (x.res) sections.push(withImages(section('Result', x.result, resultText(x.res.content)), x.res.content));
  } else {
    const [label, text] = 'text' in x ? ['Text', startText(x.text)] : x.attachment ? attachmentView(x.attachment) : blockView(x.block ?? { type: 'text' });
    sections = [withImages(section(label, x.v, text), 'block' in x && x.block ? [x.block] : [])];
  }
  const agent = 'input' in x ? agentOf(x.use?.id) : undefined;
  return { time: x.time, summary: summaryOf(x), sections, ...(isError(x) && { error: true }), ...(agent && { agent }) };
}
// A section with the images among its blocks, as data URLs the page shows (an image is sent whole, never cut).
export function withImages(s: ContentSection, blocks: any): ContentSection {
  const images = Array.isArray(blocks) ? blocks.map(imageUrl).filter((u) => u != null) : [];
  return images.length ? { ...s, images } : s;
}
const imageUrl = (b: Block): string | undefined => (b?.type !== 'image' ? undefined
  : b.source?.type === 'base64' && /^image\/[\w.+-]+$/.test(b.source.media_type ?? '') && typeof b.source.data === 'string'
    ? 'data:' + b.source.media_type + ';base64,' + b.source.data
    : b.source?.type === 'url' && /^https?:/.test(b.source.url ?? '') ? b.source.url : undefined);
const attachmentView = (a: Attachment): [string, string] => [a.type ?? 'attachment', LATE_ATTACHMENTS[a.type]?.text(a) ?? JSON.stringify(a, null, 2)];
function blockView(b: Block): [string, string] {
  switch (b.type) {
    case 'text': return ['Text', b.text ?? ''];
    case 'image': return ['image', '[image' + (b.source?.media_type ? ', ' + b.source.media_type : '')
      + (b.source?.data ? ', ' + fmt(b.source.data.length * 3 / 4 / 1024) + ' KB' : '') + ']'];
    case 'thinking': return ['thinking', b.thinking ?? ''];
    case 'redacted_thinking': return ['redacted_thinking', '[redacted thinking]'];
    default: return [b.type, JSON.stringify(b, null, 2)];
  }
}
// A start text: the system prompt's blocks joined, a tool schema laid out as JSON.
const startText = (t: any): string => (Array.isArray(t) ? t.map((b) => b.text ?? JSON.stringify(b)).join('\n\n')
  : typeof t === 'string' ? t : JSON.stringify(t, null, 2));
// A tool result's content as text: its text blocks, with a placeholder for anything else.
export const resultText = (c: any): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b.type === 'text' ? b.text
  : b.type === 'tool_reference' ? '[loaded tool ' + b.tool_name + ']' : '[' + b.type + ']')).join('\n') : JSON.stringify(c ?? ''));
