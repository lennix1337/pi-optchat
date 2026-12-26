import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Memory } from '../src/memory.ts';
import { exportBrowser } from '../src/browser.ts';
import { removeDir } from './support.ts';

class BrowserElement {
  children: Array<BrowserElement | string> = [];
  className = '';
  dataset: Record<string, string> = {};
  hidden = false;
  id = '';
  type = '';
  tabIndex = 0;
  value = '';
  onclick?: () => void;
  onkeydown?: (event: { key: string, preventDefault: () => void }) => void;
  oninput?: () => void;
  style: Record<string, string | ((name: string, value: string) => void)> = {
    setProperty(name: string, value: string) { this[name] = value; },
  };
  title = '';
  events: string[] = [];
  private text = '';
  private _open = false;
  private attributes = new Map<string, string>();
  private listeners = new Map<string, Array<() => void>>();
  private onFocus?: (element: BrowserElement) => void;
  constructor(readonly tagName: string, onFocus?: (element: BrowserElement) => void) {
    this.onFocus = onFocus;
  }
  get open() { return this._open; }
  set open(value: boolean) {
    const next = Boolean(value);
    if (this._open === next) return;
    this._open = next;
    for (const listener of this.listeners.get('toggle') ?? []) listener();
  }
  get textContent() { return this.text + this.children.map(child => typeof child === 'string' ? child : child.textContent).join(''); }
  set textContent(value: string) { this.text = value; this.children = []; }
  get childElementCount() { return this.children.filter(child => child instanceof BrowserElement).length; }
  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    const write = (next: string[]) => { this.className = [...new Set(next)].join(' '); };
    return {
      add: (...values: string[]) => write([...tokens(), ...values]),
      remove: (...values: string[]) => write(tokens().filter(token => !values.includes(token))),
      contains: (value: string) => tokens().includes(value),
      toggle: (value: string, force?: boolean) => {
        const enabled = force ?? !tokens().includes(value);
        write(enabled ? [...tokens(), value] : tokens().filter(token => token !== value));
        return enabled;
      },
    };
  }
  append(...values: Array<BrowserElement | string>) { this.children.push(...values); }
  replaceChildren(...values: Array<BrowserElement | string>) { this.text = ''; this.children = [...values]; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  addEventListener(type: string, listener: () => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }
  click() { this.onclick?.(); }
  focus(options?: unknown) { this.events.push(`focus:${JSON.stringify(options ?? null)}`); this.onFocus?.(this); }
  remove() {}
  scrollIntoView(options?: unknown) { this.events.push(`scroll:${JSON.stringify(options ?? null)}`); }
  matches(selector: string): boolean {
    const dataMatch = selector.match(/^\[data-k="([^"]+)"\]$/);
    if (dataMatch) return this.dataset.k === dataMatch[1];
    const [tag, ...classes] = selector.split('.');
    return (!tag || this.tagName === tag) && classes.every(cls => this.classList.contains(cls));
  }
  private elementChildren(): BrowserElement[] {
    return this.children.filter((value): value is BrowserElement => value instanceof BrowserElement);
  }
  private descendants(): BrowserElement[] {
    const result: BrowserElement[] = [];
    for (const child of this.elementChildren()) {
      result.push(child, ...child.descendants());
    }
    return result;
  }
  querySelector(selector: string): BrowserElement | undefined {
    const parts = selector.split(' > ');
    if (parts[0] === ':scope') {
      let current: BrowserElement | undefined = this;
      for (const part of parts.slice(1)) {
        current = current?.elementChildren().find(child => child.matches(part));
      }
      return current;
    }
    if (parts.length > 1) {
      for (const candidate of this.descendants()) {
        if (!candidate.matches(parts[0])) continue;
        const found = candidate.querySelector(`:scope > ${parts.slice(1).join(' > ')}`);
        if (found) return found;
      }
      return undefined;
    }
    return this.descendants().find(child => child.matches(selector));
  }
  querySelectorAll(selector: string): BrowserElement[] {
    return this.descendants().filter(child => child.matches(selector));
  }
}

function render(memory: Memory) {
  const html = readFileSync(exportBrowser(memory, 'test'), 'utf8');
  const [, data] = html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/) ?? [];
  const scripts = [...html.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/g)];
  const script = scripts.at(-1)?.[1];
  assert.ok(data && script);
  const elements = new Map<string, BrowserElement>();
  let activeElement: BrowserElement | null = null;
  const onFocus = (element: BrowserElement) => { activeElement = element; };
  const make = (id: string, tag = 'div', attrs: Record<string, string> = {}) => {
    const element = new BrowserElement(tag, onFocus);
    element.id = id;
    for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
    elements.set(id, element);
    return element;
  };
  const tabView = make('tab-view', 'button', { role: 'tab', 'aria-selected': 'true', 'aria-controls': 'view', tabindex: '0' });
  tabView.className = 'on';
  const tabSearch = make('tab-search', 'button', { role: 'tab', 'aria-selected': 'false', 'aria-controls': 'search', tabindex: '-1' });
  tabSearch.tabIndex = -1;
  const view = make('view', 'div', { role: 'tabpanel', 'aria-labelledby': 'tab-view' });
  const search = make('search', 'div', { role: 'tabpanel', 'aria-labelledby': 'tab-search' });
  search.hidden = true;
  const q = make('q', 'input');
  const count = make('count', 'p', { 'aria-live': 'polite' });
  const hits = make('hits', 'div');
  const document = {
    get activeElement() { return activeElement; },
    createElement: (tag: string) => new BrowserElement(tag, onFocus),
    getElementById: (id: string) => elements.get(id) ?? make(id),
    querySelectorAll: (selector: string) => [...elements.values()].flatMap(el => [
      ...(el.matches(selector) ? [el] : []),
      ...el.querySelectorAll(selector),
    ]),
  };
  document.getElementById('data').textContent = data;
  let scheduled: (() => void) | undefined;
  const setTimeoutStub = (fn: () => void) => { scheduled = fn; return 1; };
  const clearTimeoutStub = () => { scheduled = undefined; };
  new Function('document', 'setTimeout', 'clearTimeout', script)(document, setTimeoutStub, clearTimeoutStub);
  return {
    html,
    document,
    view,
    search,
    tabView,
    tabSearch,
    q,
    count,
    hits,
    runSearch: (query: string) => {
      q.value = query;
      q.oninput?.();
      scheduled?.();
    },
  };
}

test('memory browser embeds escaped data and a script that compiles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  try {
    memory.append('user', 'Hello </script><img src=x onerror=alert(1)> $& $1');
    memory.append('talk', 'Reply\nwith lines');
    const html = readFileSync(exportBrowser(memory, 'test'), 'utf8');
    const [, json] = html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/) ?? [];
    assert.ok(json && !json.includes('<'));
    const data: unknown = JSON.parse(json);
    assert.ok(typeof data === 'object' && data !== null && 'root' in data && Array.isArray(data.root));
    assert.equal(data.root[0].text, 'Hello </script><img src=x onerror=alert(1)> $& $1');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 1);
    assert.doesNotThrow(() => new Function(scripts[0][1]));
  } finally { await memory.close(); removeDir(dir); }
});

test('memory browser does not call an unchanged leaf summary shortened', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  try {
    memory.append('user', 'An ordinary short message.');
    await memory.settle(undefined, 'tree');
    const { view } = render(memory);
    const entry = view.children.find(child => child instanceof BrowserElement && child.dataset.k === '0:0');
    assert.ok(entry instanceof BrowserElement);
    assert.match(entry.textContent, /An ordinary short message\./);
    assert.doesNotMatch(entry.textContent, /shortened for the model/);
  } finally { await memory.close(); removeDir(dir); }
});

test('memory browser shows nested compressed leaves as summaries with the original available', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {}, 1);
  try {
    memory.append('user', 'An ordinary short message.');
    memory.append('talk', 'A long message. '.repeat(80));
    await memory.settle(undefined, 'tree');
    assert.deepEqual(memory.view, [{ l: 1, i: 0 }]);
    const { view } = render(memory);
    const parent = view.children.find(child => child instanceof BrowserElement && child.dataset.k === '1:0');
    assert.ok(parent instanceof BrowserElement);
    const parentDetails = parent.querySelector(':scope > details');
    assert.ok(parentDetails);
    const parentSummary = parentDetails.querySelector(':scope > summary.link');
    assert.equal(parentSummary?.textContent, 'Open the two halves');
    const children = parentDetails.querySelector(':scope > .children');
    assert.ok(children);
    assert.equal(children.childElementCount, 0);
    parentDetails.open = true;
    assert.equal(parentSummary?.textContent, 'Close');
    const [unchanged, compressed] = children.children;
    assert.ok(unchanged instanceof BrowserElement && compressed instanceof BrowserElement);
    assert.match(unchanged.textContent, /An ordinary short message\./);
    assert.doesNotMatch(unchanged.textContent, /shortened for the model/);
    assert.match(compressed.textContent, /shortened for the model/);
    assert.equal(compressed.querySelector(':scope > p.summary')?.textContent, memory.node({ l: 0, i: 1 })?.text);
    const originalDetails = compressed.querySelector(':scope > details');
    assert.ok(originalDetails);
    const originalSummary = originalDetails.querySelector(':scope > summary.link');
    assert.equal(originalSummary?.textContent, 'Show the original');
    const originalChildren = originalDetails.querySelector(':scope > .children');
    assert.equal(originalChildren?.childElementCount, 0);
    originalDetails.open = true;
    assert.equal(originalSummary?.textContent, 'Close');
    assert.equal(originalChildren?.childElementCount, 1);
    assert.ok(compressed.textContent.includes(memory.root[1].text));
  } finally { await memory.close(); removeDir(dir); }
});

test('memory browser exports skip link, single main landmark, labeled timeline, visible search label, and live count', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  try {
    memory.append('user', 'Hello memory');
    await memory.settle(undefined, 'tree');
    const html = readFileSync(exportBrowser(memory, 'test'), 'utf8');
    const mainMatches = html.match(/<main\b/g) ?? [];
    assert.equal(mainMatches.length, 1);
    assert.match(html, /<main id="content" tabindex="-1">/);
    const skipIndex = html.indexOf('<a class="skip" href="#content">');
    const headerIndex = html.indexOf('<header>');
    const shapeIndex = html.indexOf('id="shape"');
    assert.ok(skipIndex > -1 && headerIndex > skipIndex && shapeIndex > headerIndex);
    assert.match(html, /<section id="timeline" aria-label="Memory timeline"><div class="shape" id="shape"><\/div>/);
    const mainStart = html.indexOf('<main id="content" tabindex="-1">');
    const mainEnd = html.indexOf('</main>');
    const tabsIndex = html.indexOf('<div class="tabs" role="tablist" aria-label="Memory views">');
    const viewIndex = html.indexOf('<div id="view" role="tabpanel" aria-labelledby="tab-view">');
    assert.ok(mainStart > -1 && mainEnd > mainStart);
    assert.ok(tabsIndex > mainStart && tabsIndex < viewIndex && viewIndex < mainEnd, '.tabs must be inside <main> before #view');
    assert.match(html, /role="tablist"[^>]*aria-label="Memory views"/);
    assert.match(html, /<button type="button" id="tab-view" role="tab" aria-selected="true" aria-controls="view" tabindex="0"/);
    assert.match(html, /<button type="button" id="tab-search" role="tab" aria-selected="false" aria-controls="search" tabindex="-1"/);
    assert.match(html, /<div id="view" role="tabpanel" aria-labelledby="tab-view">/);
    assert.match(html, /<div id="search" role="tabpanel" aria-labelledby="tab-search" hidden>/);
    assert.match(html, /<label class="search-label" for="q">Search every message<\/label><input type="search" id="q"/);
    assert.match(html, /<p class="count" id="count" aria-live="polite"><\/p>/);
  } finally { await memory.close(); removeDir(dir); }
});

test('memory browser tablist manages aria-selected, roving tabindex, and arrow/home/end keyboard navigation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  try {
    memory.append('user', 'Hello memory');
    await memory.settle(undefined, 'tree');
    const { document, view, search, tabView, tabSearch, q } = render(memory);
    const key = (target: BrowserElement, k: string) => {
      let prevented = false;
      target.onkeydown?.({ key: k, preventDefault: () => { prevented = true; } });
      return prevented;
    };

    assert.equal(tabView.getAttribute('aria-selected'), 'true');
    assert.equal(tabView.getAttribute('tabindex'), '0');
    assert.equal(tabSearch.getAttribute('aria-selected'), 'false');
    assert.equal(tabSearch.getAttribute('tabindex'), '-1');
    assert.equal(view.hidden, false);
    assert.equal(search.hidden, true);

    assert.equal(key(tabView, 'ArrowRight'), true);
    assert.equal(tabView.getAttribute('aria-selected'), 'false');
    assert.equal(tabView.getAttribute('tabindex'), '-1');
    assert.equal(tabSearch.getAttribute('aria-selected'), 'true');
    assert.equal(tabSearch.getAttribute('tabindex'), '0');
    assert.equal(view.hidden, true);
    assert.equal(search.hidden, false);
    assert.equal(document.activeElement, tabSearch);

    assert.equal(key(tabSearch, 'ArrowLeft'), true);
    assert.equal(tabView.getAttribute('aria-selected'), 'true');
    assert.equal(tabView.getAttribute('tabindex'), '0');
    assert.equal(tabSearch.getAttribute('aria-selected'), 'false');
    assert.equal(tabSearch.getAttribute('tabindex'), '-1');
    assert.equal(document.activeElement, tabView);

    assert.equal(key(tabView, 'End'), true);
    assert.equal(tabSearch.getAttribute('aria-selected'), 'true');
    assert.equal(document.activeElement, tabSearch);

    assert.equal(key(tabSearch, 'Home'), true);
    assert.equal(tabView.getAttribute('aria-selected'), 'true');
    assert.equal(document.activeElement, tabView);

    tabSearch.onclick?.();
    assert.equal(tabSearch.getAttribute('aria-selected'), 'true');
    assert.equal(document.activeElement, q);
  } finally { await memory.close(); removeDir(dir); }
});

test('memory browser exposes aria-expanded and aria-controls on Show all, search zoom steps, and opens details during reveal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {}, 1);
  try {
    memory.append('user', 'An ordinary short message.');
    memory.append('talk', 'Needle in a long message. '.repeat(40));
    await memory.settle(undefined, 'tree');
    const { view, hits, runSearch } = render(memory);

    runSearch('needle');
    const hit = hits.children[0];
    assert.ok(hit instanceof BrowserElement);
    const steps = hit.querySelector('.steps');
    const peek = hit.querySelector('.peek');
    assert.ok(steps && peek);
    assert.ok(peek.id);
    const buttons = steps.querySelectorAll('button');
    const zoomButtons = buttons.filter(btn => btn.getAttribute('aria-expanded') !== null);
    const showInMemory = buttons.find(btn => btn.textContent === 'Show in memory');
    assert.equal(zoomButtons.length, 2);
    assert.ok(showInMemory);
    assert.equal(showInMemory.type, 'button');
    assert.equal(showInMemory.getAttribute('aria-expanded'), null);
    for (const btn of zoomButtons) {
      assert.equal(btn.type, 'button');
      assert.equal(btn.getAttribute('aria-expanded'), 'false');
      assert.equal(btn.getAttribute('aria-controls'), peek.id);
    }

    zoomButtons[0].onclick?.();
    assert.equal(zoomButtons[0].getAttribute('aria-expanded'), 'true');
    assert.equal(zoomButtons[1].getAttribute('aria-expanded'), 'false');
    assert.equal(peek.hidden, false);

    zoomButtons[1].onclick?.();
    assert.equal(zoomButtons[0].getAttribute('aria-expanded'), 'false');
    assert.equal(zoomButtons[1].getAttribute('aria-expanded'), 'true');
    assert.equal(peek.hidden, false);

    zoomButtons[1].onclick?.();
    assert.equal(zoomButtons[1].getAttribute('aria-expanded'), 'false');
    assert.equal(peek.hidden, true);

    showInMemory.onclick?.();
    const parent = view.children.find(child => child instanceof BrowserElement && child.dataset.k === '1:0');
    assert.ok(parent instanceof BrowserElement);
    assert.equal(parent.querySelector(':scope > details')?.open, true);
    const compressed = parent.querySelector(':scope > details > .children > [data-k="0:1"]');
    assert.ok(compressed);
    assert.equal(compressed.querySelector(':scope > details')?.open, true);
    const revealedMsg = compressed.querySelector('.children > .msg');
    assert.ok(revealedMsg);
    assert.equal(revealedMsg.classList.contains('target'), true);

    const showAll = revealedMsg.querySelector(':scope > button.link');
    const textEl = revealedMsg.querySelector(':scope > .text');
    assert.ok(showAll && textEl);
    assert.equal(showAll.type, 'button');
    assert.equal(showAll.textContent, 'Show all');
    assert.equal(showAll.getAttribute('aria-expanded'), 'false');
    assert.ok(textEl.id);
    assert.equal(showAll.getAttribute('aria-controls'), textEl.id);

    showAll.onclick?.();
    assert.equal(showAll.textContent, 'Show less');
    assert.equal(showAll.getAttribute('aria-expanded'), 'true');

    showAll.onclick?.();
    assert.equal(showAll.textContent, 'Show all');
    assert.equal(showAll.getAttribute('aria-expanded'), 'false');
  } finally { await memory.close(); removeDir(dir); }
});

test('memory browser shows a tagged background message as a report, not as the user', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  try {
    const html = readFileSync(exportBrowser(memory, 'test'), 'utf8');
    const [source] = html.match(/function who\(e\) \{[\s\S]*?\n\}/) ?? [];
    assert.ok(source);
    const who = new Function(`${source}\nreturn who;`)() as (e: { kind: string, text: string }) => string[];
    assert.equal(who({ kind: 'user', text: '[8964a512] Done.' })[0], 'Subagent');
    assert.equal(who({ kind: 'user', text: '[subagent_result] Sub-agent "Scout" completed.' })[0], 'Subagent');
    assert.equal(who({ kind: 'user', text: '[web-search-results] 3 results.' })[0], 'Subagent');
    assert.equal(who({ kind: 'user', text: 'Fix [the] bug.' })[0], 'You');
    assert.equal(who({ kind: 'user', text: '[Historical Claude Code message]\nHi' })[0], 'You');
  } finally { await memory.close(); removeDir(dir); }
});

test('memory browser embeds persistent live regions and debounces polite search announcements by 400ms', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  try {
    memory.append('user', 'Alpha status message');
    memory.append('talk', 'Beta reply message');
    const html = readFileSync(exportBrowser(memory, 'test'), 'utf8');
    assert.match(html, /id="live-polite" class="sr-only" role="status" aria-live="polite" aria-atomic="true"/);
    assert.match(html, /id="live-assertive" class="sr-only" role="alert" aria-live="assertive" aria-atomic="true"/);

    const [, data] = html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/) ?? [];
    const scripts = [...html.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/g)];
    const script = scripts.at(-1)?.[1];
    assert.ok(data && script);

    const elements = new Map<string, BrowserElement & { value?: string; oninput?: () => void; replaceChildren?: () => void }>();
    const document = {
      createElement: (tag: string) => new BrowserElement(tag),
      getElementById: (id: string) => {
        let element = elements.get(id);
        if (!element) {
          const created = new BrowserElement('div') as BrowserElement & { value?: string; oninput?: () => void; replaceChildren?: () => void };
          created.value = '';
          created.replaceChildren = () => { created.children = []; };
          element = created;
          elements.set(id, element);
        }
        return element;
      },
    };
    document.getElementById('data').textContent = data;
    new Function('document', script)(document);

    const q = document.getElementById('q');
    const counter = document.getElementById('count');
    const polite = document.getElementById('live-polite');

    t.mock.timers.enable({ apis: ['setTimeout'] });
    q.value = 'alpha';
    q.oninput?.();
    t.mock.timers.tick(120);
    assert.equal(counter.textContent, '1 message, newest first');
    t.mock.timers.tick(399);
    assert.equal(polite.textContent, '', 'polite live region waits for 400ms pause');
    t.mock.timers.tick(1);
    t.mock.timers.tick(50);
    assert.equal(polite.textContent, '1 message, newest first');

    q.value = 'nonexistent-query';
    q.oninput?.();
    t.mock.timers.tick(120);
    t.mock.timers.tick(400);
    t.mock.timers.tick(50);
    assert.equal(counter.textContent, 'No messages match.');
    assert.equal(polite.textContent, 'No messages match.');
  } finally { t.mock.timers.reset(); await memory.close(); removeDir(dir); }
});

test('memory browser reveal sets tabIndex = -1 and focuses target message after scrollIntoView', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {}, 1);
  try {
    memory.append('user', 'First searchable needle message.');
    memory.append('talk', 'Second message in memory.');
    await memory.settle(undefined, 'tree');
    const html = readFileSync(exportBrowser(memory, 'test'), 'utf8');
    assert.match(html, /:focus-visible\{outline:/);
    const [, data] = html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/) ?? [];
    const scripts = [...html.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/g)];
    const script = scripts.at(-1)?.[1];
    assert.ok(data && script);
    const elements = new Map<string, BrowserElement>();
    const document = {
      createElement: (tag: string) => new BrowserElement(tag),
      querySelectorAll: () => [],
      getElementById: (id: string) => {
        let element = elements.get(id);
        if (!element) { element = new BrowserElement('div'); elements.set(id, element); }
        return element;
      },
    };
    document.getElementById('data').textContent = data;
    const reveal = new Function('document', `${script}\nreturn reveal;`)(document) as (m: number) => void;
    reveal(0);
    assert.equal(document.getElementById('view').hidden, false);
    assert.equal(document.getElementById('search').hidden, true);
    const targets = document.getElementById('view').querySelectorAll('.target');
    assert.equal(targets.length, 1);
    const targetMsg = targets[0];
    assert.ok(targetMsg instanceof BrowserElement);
    assert.equal(targetMsg.tabIndex, -1);
    assert.equal(targetMsg.classList.contains('target'), true);
    assert.deepEqual(targetMsg.events, ['scroll:{"block":"center"}', 'focus:{"preventScroll":true}']);
  } finally { await memory.close(); removeDir(dir); }
});

test('memory browser preserves visible focus outlines and 24px minimum target sizes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  try {
    memory.append('user', 'First message');
    memory.append('talk', 'Second message');
    const html = readFileSync(exportBrowser(memory, 'test'), 'utf8');
    const [, css] = html.match(/<style>([\s\S]*?)<\/style>/) ?? [];
    assert.ok(css);
    assert.doesNotMatch(css, /\.shape button:focus-visible[^}]*outline\s*:\s*none/);
    assert.doesNotMatch(css, /input\[type=search\][^}]*outline\s*:\s*none/);
    assert.match(css, /:focus-visible\{[^}]*outline:2px solid var\(--accent\);[^}]*outline-offset:2px/);
    assert.match(css, /input\[type=search\]:focus\{[^}]*border-color:var\(--accent\)/);
    assert.match(css, /\.shape button\{[^}]*min-width:24px;[^}]*min-height:24px;[^}]*height:84px/);
    assert.match(css, /\.shape button:focus-visible\{[^}]*position:relative;[^}]*z-index:1/);
    assert.match(css, /button\.link\{[^}]*min-width:24px;[^}]*min-height:24px/);
    assert.match(css, /\.path \.steps button\{[^}]*min-width:24px;[^}]*min-height:24px/);
    assert.match(html, /s\.style\.setProperty\('--h',/);
  } finally { await memory.close(); removeDir(dir); }
});

function contrastRatio(hexA: string, hexB: string): number {
  const lum = (hex: string) => {
    const clean = hex.replace('#', '');
    const full = clean.length === 3 ? clean.split('').map(c => c + c).join('') : clean;
    const [r, g, b] = [0, 2, 4].map(offset => {
      const s = parseInt(full.slice(offset, offset + 2), 16) / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [l1, l2] = [lum(hexA), lum(hexB)].sort((a, b) => b - a);
  return (l1 + 0.05) / (l2 + 0.05);
}

test('memory browser separates control and bar tokens from decorative rules with >= 3:1 contrast', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  try {
    const html = readFileSync(exportBrowser(memory, 'test'), 'utf8');
    const [, style] = html.match(/<style>([\s\S]*?)<\/style>/) ?? [];
    assert.ok(style);
    const token = (name: string) => {
      const match = style.match(new RegExp(`--${name}:(#[0-9a-fA-F]{3,6})`));
      assert.ok(match, `missing --${name}`);
      return match[1];
    };
    const bg = token('bg');
    const paper = token('paper');
    const rule = token('rule');
    const controlBorder = token('control-border');
    const barActive = token('bar-active');
    const accent = token('accent');

    assert.equal(rule, '#e4dccd');
    assert.equal(controlBorder, '#877a66');
    assert.equal(barActive, '#847763');
    assert.ok(contrastRatio(controlBorder, bg) >= 3);
    assert.ok(contrastRatio(controlBorder, paper) >= 3);
    assert.ok(contrastRatio(barActive, bg) >= 3);
    assert.ok(contrastRatio(barActive, paper) >= 3);
    assert.ok(contrastRatio(accent, paper) >= 3);

    assert.match(style, /\.shape button::after\{[^}]*background:var\(--bar-active\)/);
    assert.match(style, /input\[type=search\]\{[^}]*border:1px solid var\(--control-border\)/);
    assert.doesNotMatch(style, /input\[type=search\]\{[^}]*outline:none/);
    assert.match(style, /input\[type=search\]:focus\{[^}]*border-color:var\(--accent\)[^}]*outline:2px solid var\(--accent\)/);
    assert.match(style, /\.path \.steps button\{[^}]*border:1px solid var\(--control-border\)/);
    assert.match(style, /\.tabs\{[^}]*border-bottom:1px solid var\(--rule\)/);
    assert.match(style, /h2\.day\{[^}]*border-bottom:1px solid var\(--rule\)/);
    assert.match(style, /\.block,\.msg\{[^}]*border-bottom:1px solid var\(--rule\)/);
    assert.match(style, /\.children\{[^}]*border-left:1px solid var\(--rule\)/);
  } finally { await memory.close(); removeDir(dir); }
});
