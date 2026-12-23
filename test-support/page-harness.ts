import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { page } from '../scripts/lib/page.ts';
import type { Data } from '../scripts/lib/types.d.ts';
import { required } from './assertions.ts';

// The page's scripts run as it loads: they draw, read the URL and connect. Run them on a stand-in browser, where every
// element, the canvas and the event stream accept whatever the page asks of them, so an error in that start (a script
// that reads another's state before it exists, say) fails here and not only in a browser. Not how the page looks.
// Each stand-in is callable and keeps what the page sets on it; read as a number or string it is 0.
// Only the properties the harness itself reads or writes are typed here. The VM's dynamic DOM accesses use the proxy.
export interface MockTarget { closest?: (selector: string) => unknown }
export interface MockEvent {
  target?: MockTarget;
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  preventDefault?: () => void;
}
type Listener = (event: MockEvent) => void;
type Task = () => void;
export interface StandIn extends MockTarget {
  (): StandIn;
  innerHTML: string;
  className: string;
  classList: {
    add(c: string): unknown;
    remove(c: string): unknown;
    contains(c: string): boolean;
    toggle?(c: string, on: boolean): unknown;
  };
  dataset: Record<string, string>;
  value: string;
  checked: boolean;
  hidden: boolean;
  tabIndex: number;
  textContent: string;
  activeElement: unknown;
  addEventListener(type: string, callback: Listener): unknown;
  getElementById(id: string): StandIn;
  querySelector(selector: string): unknown;
  querySelectorAll(selector: string): StandIn[];
  insertBefore(el: StandIn): unknown;
  getBoundingClientRect(): { top?: number; bottom?: number };
  focus(): unknown;
  showPicker(): unknown;
  onchange(event?: MockEvent & { target?: { value?: string } }): void;
  onclick(): void;
  oninput(): void;
  missing(): boolean;
}
interface MockStream {
  url: string;
  readyState: number;
  closed?: boolean;
  close(): void;
  send(model: Data): void;
  onmessage(event: { data: string }): void;
  onopen(): void;
  onerror(): void;
}
interface PageOptions {
  live: boolean;
  hash?: string;
  fetch?: (url: string) => unknown;
  storage?: Record<string, string>;
}

const standIn = (): StandIn => {
  const own = new Map<PropertyKey, unknown>();
  return new Proxy(function () {}, {
    get: (_, k) => (k === Symbol.toPrimitive ? () => 0 : k === Symbol.iterator ? function* () {} : k === 'then' ? undefined
      : own.has(k) ? own.get(k) : (own.set(k, standIn()), own.get(k))),
    set: (_, k, v) => (own.set(k, v), true),
    apply: () => standIn(),
    construct: () => standIn(),
  }) as unknown as StandIn;
};
/**
 * Loads a page model's page at `hash`, live or static. Returns what its start and the callbacks it queued threw, its
 * location, the elements it asked for by id, its event streams, each with a send(model) that delivers a message, and
 * fire(type) for window events ('document:<type>' for the document's).
 */
// `fetch`: answers the page's requests (url -> JSON, or a promise of it; null: an error status); every IntersectionObserver is in
// `observers`. Timers of 10s or more (a fetch's time limit, the wait before a hidden page pauses) and intervals wait for
// elapse(), which runs each timer once and each interval again; the others run once the current step is done.
// `storage`: what localStorage holds, as an object (default: a stand-in that keeps nothing).
export function loadPage(data: Data, { live, hash = '', fetch = () => Promise.reject(new Error('offline')), storage }: PageOptions) {
  const script = page(data, live ? 'test-build' : null).match(/<script>\n([\s\S]*)<\/script>/)?.[1];
  assert.ok(script, 'page has no inline script');
  const queued: Task[] = [], late: ({ f: Task; every?: boolean } | null)[] = [], errors: unknown[] = [];
  const queue = (f: Task) => (queued.push(f), queued.length), run = (f: Task) => { try { f(); } catch (e) { errors.push(e); } };
  const listeners: Record<string, Listener[]> = {}, elements = new Map<string, StandIn>(), streams: MockStream[] = [], observers: unknown[] = [], fetched: string[] = [];
  const location = { hash, reload() {}, replace(h: string) { this.hash = h; } };
  const cancel = (id: number) => { if (id < 0) late[-id - 1] = null; }; // a long timer or an interval
  const document = standIn();
  document.addEventListener = (type, f) => (listeners['document:' + type] ??= []).push(f);
  document.getElementById = (id) => elements.get(id) ?? (elements.set(id, standIn()), elements.get(id)!);
  for (const id of ['tdlg', 'side', 'dview']) document.getElementById(id).addEventListener = (type, f) => (listeners[id + ':' + type] ??= []).push(f);
  document.getElementById('tfind').value = ''; // a text box starts empty
  function EventSource(url: string) {
    const s = standIn() as unknown as MockStream;
    s.url = url; s.readyState = 0; // CONNECTING
    s.close = () => { s.closed = true; };
    s.send = (model: Data) => { run(() => s.onmessage({ data: JSON.stringify({ ...model, details: undefined }) })); for (const f of queued.splice(0)) run(f); };
    streams.push(s);
    return s;
  }
  Object.assign(EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  function IntersectionObserver(callback: (...args: unknown[]) => void) { const o = { callback, observed: [] as StandIn[], observe: (el: StandIn) => o.observed.push(el), unobserve: (el: StandIn) => o.observed.splice(o.observed.indexOf(el), 1), disconnect() {} }; observers.push(o); return o; }
  const fetchJson = (url: string, { signal }: { signal?: AbortSignal } = {}) => {
    fetched.push(url);
    const aborted = new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted'))));
    return Promise.race([Promise.resolve(fetch(url)), aborted])
      .then((body) => ({ ok: body != null, status: body != null ? 200 : 404, json: async () => body, text: async () => JSON.stringify(body) }));
  };
  const localStorage = storage ? { getItem: (k: string) => storage[k] ?? null, setItem: (k: string, v: unknown) => { storage[k] = String(v); }, removeItem: (k: string) => { delete storage[k]; } } : standIn();
  const g: Record<string, unknown> = { document, localStorage, navigator: standIn(), EventSource, IntersectionObserver, fetch: fetchJson,
    location, history: { replaceState: (_state: unknown, _unused: string, hash: string) => location.replace(hash) }, devicePixelRatio: 1,
    addEventListener: (type: string, f: Listener) => (listeners[type] ??= []).push(f), URLSearchParams, structuredClone, Event: standIn(),
    setTimeout: (f: Task, ms: number) => (ms >= 10e3 ? -late.push({ f }) : queue(f)), clearTimeout: cancel, setInterval: (f: Task) => -late.push({ f, every: true }), clearInterval: cancel, AbortController, requestAnimationFrame: queue, cancelAnimationFrame() {}, console };
  g.window = g;
  run(() => runInNewContext(script, g, { filename: 'page.js' }));
  for (const f of queued.splice(0)) run(f);
  // fire(type, event): the page's window listeners for an event, such as hashchange.
  const fire = (type: string, event: MockEvent = {}) => { for (const f of listeners[type] ?? []) run(() => f(event)); for (const f of queued.splice(0)) run(f); };
  const elapse = () => {
    late.forEach((t, i) => { if (!t) return; if (!t.every) late[i] = null; run(t.f); });
    for (const f of queued.splice(0)) run(f);
  };
  return { errors, location, document, el: (id: string) => required(elements.get(id), `Missing element ${id}`), streams, observers, fetched, fire, elapse };
}
