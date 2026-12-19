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
  onclick?: () => void;
  tabIndex = 0;
  style: Record<string, string | ((name: string, value: string) => void)> = {
    setProperty(name: string, value: string) { this[name] = value; },
  };
  title = '';
  events: string[] = [];
  private text = '';
  constructor(readonly tagName: string) {}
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
  setAttribute(_name: string, _value: string) {}
  matches(selector: string) { return this.tagName === selector; }
  click() { this.onclick?.(); }
  scrollIntoView(options?: unknown) { this.events.push(`scroll:${JSON.stringify(options ?? null)}`); }
  focus(options?: unknown) { this.events.push(`focus:${JSON.stringify(options ?? null)}`); }
  querySelector(selector: string): BrowserElement | undefined {
    const keyMatch = /^\[data-k="([^"]+)"\]$/.exec(selector);
    if (keyMatch) return this.children.find((value): value is BrowserElement => value instanceof BrowserElement && value.dataset.k === keyMatch[1]);
    const [parent, child] = selector.split(' > ');
    if (parent === ':scope') {
      const childKey = /^\[data-k="([^"]+)"\]$/.exec(child);
      if (childKey) return this.children.find((value): value is BrowserElement => value instanceof BrowserElement && value.dataset.k === childKey[1]);
      const [tag, cls] = child.split('.');
      return this.children.find((value): value is BrowserElement => value instanceof BrowserElement
        && (!tag || value.tagName === tag) && (!cls || value.classList.contains(cls)));
    }
    if (parent === '.children' && child === '.msg') {
      const kids = this.children.find((value): value is BrowserElement => value instanceof BrowserElement && value.classList.contains('children'));
      return kids?.children.find((value): value is BrowserElement => value instanceof BrowserElement && value.classList.contains('msg'));
    }
    return undefined;
  }
}

function render(memory: Memory) {
  const html = readFileSync(exportBrowser(memory, 'test'), 'utf8');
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
  new Function('document', script)(document);
  return document.getElementById('view');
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
    const view = render(memory);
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
    const view = render(memory);
    const parent = view.children.find(child => child instanceof BrowserElement && child.dataset.k === '1:0');
    assert.ok(parent instanceof BrowserElement);
    const toggle = parent.querySelector(':scope > button.link');
    assert.ok(toggle?.onclick);
    toggle.onclick();
    const children = parent.querySelector(':scope > .children');
    assert.ok(children);
    const [unchanged, compressed] = children.children;
    assert.ok(unchanged instanceof BrowserElement && compressed instanceof BrowserElement);
    assert.match(unchanged.textContent, /An ordinary short message\./);
    assert.doesNotMatch(unchanged.textContent, /shortened for the model/);
    assert.match(compressed.textContent, /shortened for the model/);
    assert.equal(compressed.querySelector(':scope > p.summary')?.textContent, memory.node({ l: 0, i: 1 })?.text);
    const originalToggle = compressed.querySelector(':scope > button.link');
    assert.equal(originalToggle?.textContent, 'Show the original');
    originalToggle?.onclick?.();
    assert.equal(compressed.querySelector(':scope > .children')?.hidden, false);
    assert.ok(compressed.textContent.includes(memory.root[1].text));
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
    const parent = document.getElementById('view').children.find(child => child instanceof BrowserElement && child.dataset.k === '1:0') as BrowserElement;
    const targetMsg = parent.querySelector(':scope > .children')?.children[0] as BrowserElement;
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
    assert.match(style, /nav\{[^}]*border-bottom:1px solid var\(--rule\)/);
    assert.match(style, /h2\.day\{[^}]*border-bottom:1px solid var\(--rule\)/);
    assert.match(style, /\.block,\.msg\{[^}]*border-bottom:1px solid var\(--rule\)/);
    assert.match(style, /\.children\{[^}]*border-left:1px solid var\(--rule\)/);
  } finally { await memory.close(); removeDir(dir); }
});
