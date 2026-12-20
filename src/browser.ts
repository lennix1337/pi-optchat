import { join } from 'node:path';
import { atomicWrite } from './store.ts';
import { type Memory } from './memory.ts';


export function exportBrowser(memory: Memory, profile: string, directory = memory.directory) {
  const data = JSON.stringify({
    profile, budget: memory.budget, size: memory.size, view: memory.view,
    root: memory.root.map(entry => {
      const { i, kind, date } = entry;
      if (memory.isHidden(i)) return { i, kind, date, text: '', hidden: true };
      const { text, origin } = entry;
      return { i, kind, text, date, ...(origin ? { origin: { source: origin.source, title: origin.title } } : {}) };
    }),
    tree: [...memory.visibleNodes()].map(({ l, i, text }) => ({ l, i, text })),
  }).replace(/</g, '\\u003c');
  const path = join(directory, 'memory.html'); atomicWrite(path, PAGE.replace('__DATA__', () => data)); return path;
}


const PAGE = String.raw`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OptChat memory</title>
<style>
:root{--bg:#f7f3ea;--paper:#fffdf8;--ink:#2a2723;--muted:#6b6357;--rule:#e4dccd;--control-border:#877a66;--accent:#7d5630;--bar:#d5c7ad;--bar-active:#847763;--you:#3f6380;--talk:#2a2723;--work:#4c6a41;--tool:#6b6357;--note:#80601f;--hl:#f6e7c1}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:780px;margin:0 auto;padding:64px 28px 160px}
.skip{position:absolute;left:-9999px;top:auto;width:1px;height:1px;overflow:hidden}
.skip:focus{position:fixed;left:16px;top:16px;width:auto;height:auto;padding:8px 14px;background:var(--paper);color:var(--ink);border:2px solid var(--accent);border-radius:6px;text-decoration:none;font-size:14px;font-weight:600;z-index:100;box-shadow:0 2px 8px rgba(0,0,0,.12)}
main:focus{outline:none}
main:focus-visible{outline:2px solid var(--accent);outline-offset:6px;border-radius:4px}
h1{font:400 36px/1.15 "Iowan Old Style",Charter,Georgia,serif;margin:0 0 4px}
h1 small{font-size:18px;color:var(--muted);margin-left:10px}
.lede{color:var(--muted);margin:0 0 4px}
.explain{font-size:14px;color:var(--muted);margin:16px 0 0;max-width:620px}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.shape{display:flex;align-items:flex-end;gap:1px;overflow-x:auto;padding:4px;margin:32px -4px 2px}
.shape.dense{gap:0}
.shape button{position:relative;flex:1 0 24px;min-width:24px;min-height:24px;height:84px;border:0;padding:0;background:none;border-radius:1px;cursor:pointer}
.shape button::after{content:"";position:absolute;left:0;right:0;bottom:0;height:var(--h,6px);background:var(--bar-active);border-radius:1px}
.shape button:hover::after,.shape button:focus-visible::after{background:var(--accent)}
.shape button:focus-visible{position:relative;z-index:1}
.axis{display:flex;justify-content:space-between;font-size:12px;color:var(--muted)}
.tabs{display:flex;gap:28px;margin:48px 0 8px;border-bottom:1px solid var(--rule)}
.tabs button{background:none;border:0;border-bottom:2px solid transparent;margin-bottom:-1px;padding:0 0 10px;font:inherit;color:var(--muted);cursor:pointer}
.tabs button.on,.tabs button[aria-selected=true]{color:var(--ink);border-color:var(--ink)}
.tabs button:focus-visible,button.link:focus-visible,summary.link:focus-visible,.path .steps button:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:2px}
h2.day{font-size:12px;font-weight:600;line-height:1;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:44px 0 0;padding-bottom:10px;border-bottom:1px solid var(--rule)}
.block,.msg{padding:18px 0;border-bottom:1px solid var(--rule)}
.children .block,.children .msg{border-bottom:0;padding:12px 0}
.meta,.who{font-size:13px;color:var(--muted)}
.who b{font-weight:600;letter-spacing:.04em;text-transform:uppercase;font-size:11.5px}
.msg.you .who b{color:var(--you)}.msg.talk .who b{color:var(--talk)}.msg.work .who b{color:var(--work)}.msg.tool .who b{color:var(--tool)}.msg.note .who b{color:var(--note)}
.summary{margin:6px 0 8px}
.pending{color:var(--muted);font-style:italic}
.text{margin-top:4px;white-space:pre-wrap;overflow-wrap:anywhere}
.clamp{display:-webkit-box;-webkit-line-clamp:7;-webkit-box-orient:vertical;overflow:hidden}
.children{margin:4px 0 0 2px;padding-left:20px;border-left:1px solid var(--rule)}
button.link,summary.link{background:none;border:0;padding:0;font:inherit;font-size:14px;color:var(--accent);cursor:pointer}
button.link:hover,summary.link:hover{text-decoration:underline}
summary.link{display:inline-block;list-style:none}
summary.link::-webkit-details-marker{display:none}
button.link{min-width:24px;min-height:24px;padding:2px 4px}
.target{background:var(--hl);box-shadow:-12px 0 0 var(--hl),12px 0 0 var(--hl)}
.search-label{display:block;margin:24px 0 6px;font-size:14px;font-weight:500;color:var(--ink)}
input[type=search]{width:100%;margin:0 0 8px;padding:12px 16px;font:inherit;border:1px solid var(--control-border);border-radius:10px;background:var(--paper);color:var(--ink)}
input[type=search]:focus{border-color:var(--accent);outline:2px solid var(--accent);outline-offset:2px}
.count{font-size:14px;color:var(--muted);margin:0 0 8px}
mark{background:var(--hl);color:inherit;border-radius:2px;padding:0 1px}
.path{margin-top:10px;font-size:13px;color:var(--muted)}
.path .steps{display:flex;flex-wrap:wrap;align-items:center;gap:4px;margin-top:6px}
.path .steps button{font:inherit;font-size:12px;min-width:24px;min-height:24px;padding:3px 9px;border:1px solid var(--control-border);border-radius:99px;background:var(--paper);color:var(--ink);cursor:pointer}
.path .steps button.on{border-color:var(--accent);color:var(--accent)}
.peek{margin:8px 0 0;padding:10px 14px;background:var(--paper);border:1px solid var(--rule);border-radius:8px;font-size:14px;color:var(--ink)}
.empty{color:var(--muted);margin-top:40px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
</style>
<div class="wrap">
<a class="skip" href="#content">Skip to main content</a>
<header><h1>Memory <small id="profile"></small></h1><p class="lede" id="lede"></p>
<p class="explain">Recent messages are kept one by one. Older ones are folded into summaries of 2, 4, 8 or more messages, so the whole history fits in what the model reads each turn. Open a summary to see the two halves it was made from, down to the original messages.</p>
<section id="timeline" aria-label="Memory timeline"><div class="shape" id="shape"></div><div class="axis"><span id="from"></span><span>Each bar is one block the model sees. Taller bars fold more messages.</span><span>now</span></div></section></header>
<main id="content" tabindex="-1">
<div class="tabs" role="tablist" aria-label="Memory views"><button type="button" id="tab-view" role="tab" aria-selected="true" aria-controls="view" tabindex="0" class="on">What the model sees</button><button type="button" id="tab-search" role="tab" aria-selected="false" aria-controls="search" tabindex="-1">Search</button></div>
<div id="view" role="tabpanel" aria-labelledby="tab-view"></div>
<div id="search" role="tabpanel" aria-labelledby="tab-search" hidden><label class="search-label" for="q">Search every message</label><input type="search" id="q" placeholder="Search every message" autocomplete="off"><p class="count" id="count" aria-live="polite"></p><div id="hits"></div></div>
</main>
</div>
<div id="live-polite" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
<div id="live-assertive" class="sr-only" role="alert" aria-live="assertive" aria-atomic="true"></div>
<script type="application/json" id="data">__DATA__</script>
<script>
const D = JSON.parse(document.getElementById('data').textContent);
const nodes = new Map(D.tree.map(n => [n.l + ':' + n.i, n]));
const $ = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const first = p => p.i * 2 ** p.l, count = p => 2 ** p.l;
const year = new Date().getFullYear();
const day = d => d.toLocaleDateString(undefined, Object.assign({ weekday: 'short', day: 'numeric', month: 'short' }, d.getFullYear() !== year ? { year: 'numeric' } : {}));
const time = d => d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const times = D.root.map(e => new Date(e.date).getTime()), at = i => new Date(times[i]);
// Imported history is not always in date order, so a range shows its earliest and latest message.
function when(a, b) {
  let lo = times[a], hi = times[a];
  for (let k = a + 1; k <= b; k++) { lo = Math.min(lo, times[k]); hi = Math.max(hi, times[k]); }
  const x = new Date(lo), y = new Date(hi);
  if (lo === hi) return day(x) + ', ' + time(x);
  return x.toDateString() === y.toDateString() ? day(x) + ', ' + time(x) + '–' + time(y) : day(x) + ' ' + time(x) + ' – ' + day(y) + ' ' + time(y);
}
const SOURCE = { claude: 'Claude Code', 'claude-memory': 'Claude Code memory', codex: 'Codex', pi: 'Pi / OMP', chatgpt: 'ChatGPT' };
// Imported text starts with a "[Historical …]" line for the model; the meta line already says it.
const body = e => { const j = e.origin && e.text.startsWith('[Historical ') ? e.text.indexOf(']\n') : -1; return j < 0 ? e.text : e.text.slice(j + 2); };
const short = (s, n) => { s = s.replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
function who(e) {
  // Logs from before the work kind held reports as user messages starting "[id] "; another extension's shown custom message is tagged the same way.
  if (e.kind === 'work' || e.kind === 'user' && /^\[[\w.:-]+\] /.test(e.text)) return ['Subagent', 'work', 'subagent report'];
  if (e.kind === 'user') return ['You', 'you', 'from you'];
  if (e.kind === 'talk') return ['OptChat', 'talk', 'reply'];
  if (e.kind === 'tool') return ['Tool call', 'tool', 'tool step'];
  if (e.kind === 'echo') return ['Tool result', 'tool', 'tool step'];
  return ['Note', 'note', 'note'];
}
function mix(a, b) {
  const c = new Map();
  for (let k = a; k < b; k++) { const w = who(D.root[k])[2]; c.set(w, (c.get(w) || 0) + 1); }
  return [...c].map(([w, n]) => n.toLocaleString() + ' ' + (n === 1 || w === 'from you' ? w : w === 'reply' ? 'replies' : w + 's')).join(', ');
}
function head(e) {
  const [label] = who(e), h = $('div', 'who');
  h.append($('b', null, label), ' · ' + when(e.i, e.i));
  if (e.origin) h.append(' · imported from ' + SOURCE[e.origin.source] + (e.origin.title ? ': ' + short(e.origin.title, 60) : ''));
  return h;
}
function message(e) {
  const text = body(e), el = $('div', 'msg ' + who(e)[1]), t = $('div', 'text clamp', text);
  el.dataset.k = '0:' + e.i; el.append(head(e), t);
  if (text.length > 600 || text.split('\n').length > 7) {
    const tid = 'msg-text-' + e.i;
    t.id = tid;
    const b = $('button', 'link', 'Show all');
    b.type = 'button';
    b.setAttribute('aria-expanded', 'false');
    b.setAttribute('aria-controls', tid);
    b.onclick = () => {
      const clamped = t.classList.toggle('clamp');
      b.textContent = clamped ? 'Show all' : 'Show less';
      b.setAttribute('aria-expanded', String(!clamped));
    };
    el.append(b);
  } else t.classList.remove('clamp');
  return el;
}
// The model sees a large message as its shortened node, so the view shows that and keeps the original one click away.
function leaf(p) {
  const e = D.root[p.i], n = nodes.get('0:' + p.i);
  if (!n || n.text === e.kind + ': ' + e.text) return message(e);
  const el = $('article', 'block'), d = $('details'), sum = $('summary', 'link', 'Show the original'), kids = $('div', 'children');
  el.dataset.k = '0:' + p.i;
  const fill = () => { if (!kids.childElementCount) kids.append(message(e)); };
  d.append(sum, kids);
  d.addEventListener('toggle', () => {
    if (d.open) fill();
    sum.textContent = d.open ? 'Close' : 'Show the original';
  });
  el._open = () => { fill(); d.open = true; sum.textContent = 'Close'; return kids; };
  el.append($('div', 'meta', who(e)[0] + ' · ' + when(p.i, p.i) + ' · shortened for the model'), $('p', 'summary', n.text), d);
  return el;
}
function block(p) {
  if (p.l === 0) return leaf(p);
  const a = first(p), n = nodes.get(p.l + ':' + p.i), el = $('article', 'block');
  el.dataset.k = p.l + ':' + p.i;
  el.append($('div', 'meta', when(a, a + count(p) - 1) + ' · ' + count(p).toLocaleString() + ' messages: ' + mix(a, a + count(p))));
  el.append(n ? $('p', 'summary', n.text) : $('p', 'summary pending', 'Not summarized yet.'));
  const d = $('details'), sum = $('summary', 'link', 'Open the two halves'), kids = $('div', 'children');
  d.append(sum, kids);
  d.addEventListener('toggle', () => {
    if (d.open) populate(el);
    sum.textContent = d.open ? 'Close' : 'Open the two halves';
  });
  el.append(d);
  return el;
}
function populate(el) {
  const [l, i] = el.dataset.k.split(':').map(Number), kids = el.querySelector(':scope > details > .children');
  if (!kids.childElementCount) kids.append(block({ l: l - 1, i: 2 * i }), block({ l: l - 1, i: 2 * i + 1 }));
  return kids;
}
function open(el, force) {
  const d = el.querySelector(':scope > details'), sum = d.querySelector(':scope > summary'), kids = populate(el);
  d.open = force === undefined ? !d.open : Boolean(force);
  sum.textContent = d.open ? 'Close' : 'Open the two halves';
  return kids;
}
const view = document.getElementById('view'), search = document.getElementById('search');
const tabs = [document.getElementById('tab-view'), document.getElementById('tab-search')];
const tabNames = ['view', 'search'];
function show(tab, focusTab) {
  view.hidden = tab !== 'view'; search.hidden = tab !== 'search';
  tabs.forEach((t, idx) => {
    const active = tabNames[idx] === tab;
    t.classList.toggle('on', active);
    t.setAttribute('aria-selected', String(active));
    t.tabIndex = active ? 0 : -1;
    t.setAttribute('tabindex', active ? '0' : '-1');
  });
  if (focusTab) tabs[tabNames.indexOf(tab)].focus();
  else if (tab === 'search') document.getElementById('q').focus();
}
tabs.forEach((t, idx) => {
  t.onclick = () => show(tabNames[idx]);
  t.onkeydown = ev => {
    let next = -1;
    if (ev.key === 'ArrowRight') next = (idx + 1) % tabs.length;
    else if (ev.key === 'ArrowLeft') next = (idx + tabs.length - 1) % tabs.length;
    else if (ev.key === 'Home') next = 0;
    else if (ev.key === 'End') next = tabs.length - 1;
    if (next < 0) return;
    ev.preventDefault();
    show(tabNames[next], true);
  };
});
function focusTarget(el) {
  if (!el) return;
  el.tabIndex = -1;
  if (typeof el.focus !== 'function') return;
  try { el.focus({ preventScroll: true }); } catch { el.focus(); }
}
function target(el) { if (!el) return; document.querySelectorAll('.target').forEach(x => x.classList.remove('target')); el.classList.add('target'); el.scrollIntoView({ block: 'center' }); focusTarget(el); }
const holder = m => D.view.find(p => first(p) <= m && m < first(p) + count(p));
function reveal(m) {
  show('view');
  const p = holder(m); let el = view.querySelector('[data-k="' + p.l + ':' + p.i + '"]');
  for (let k = p.l; k > 0; k--) el = open(el, true).querySelector(':scope > [data-k="' + (k - 1) + ':' + Math.floor(m / 2 ** (k - 1)) + '"]');
  if (el.matches('article')) {
    if (el._open) el._open();
    else { const d = el.querySelector(':scope > details'); if (d) d.open = true; }
    el = el.querySelector('.children > .msg');
  }
  target(el);
}

document.getElementById('profile').textContent = D.profile;
if (!D.root.length) { document.getElementById('lede').textContent = 'No messages yet.'; document.getElementById('timeline')?.remove(); }
else {
  const kb = n => Math.round(n / 1000).toLocaleString() + ' KB';
  document.getElementById('lede').textContent = D.root.length.toLocaleString() + ' messages since ' + day(at(0)) + '. The model sees them as ' + D.view.length.toLocaleString() + ' blocks, using ' + kb(D.size) + ' of its ' + kb(D.budget) + ' memory view.';
  document.getElementById('from').textContent = day(at(0));
  const shape = document.getElementById('shape'), top = Math.max(1, ...D.view.map(p => p.l));
  shape.classList.toggle('dense', D.view.length > 250);
  for (const p of D.view) {
    const s = $('button'), a = first(p);
    s.type = 'button';
    s.style.setProperty('--h', (6 + 78 * p.l / top) + 'px');
    s.title = when(a, a + count(p) - 1) + ' · ' + count(p).toLocaleString() + (count(p) === 1 ? ' message' : ' messages');
    s.onclick = () => { show('view'); target(view.querySelector('[data-k="' + p.l + ':' + p.i + '"]')); };
    s.setAttribute('aria-label', s.title);
    shape.append(s);
  }
  let last = '';
  for (const p of D.view) {
    const d = at(first(p));
    if (d.toDateString() !== last) { view.append($('h2', 'day', day(d))); last = d.toDateString(); }
    view.append(p.l ? block(p) : leaf(p));
  }
}

const q = document.getElementById('q'), hits = document.getElementById('hits'), counter = document.getElementById('count');
const lower = D.root.map(e => body(e).toLowerCase());
function snippet(text, j, len) {
  const a = Math.max(0, j - 140), b = Math.min(text.length, j + len + 220), el = $('div', 'text');
  el.append((a ? '…' : '') + text.slice(a, j), $('mark', null, text.slice(j, j + len)), text.slice(j + len, b) + (b < text.length ? '…' : ''));
  return el;
}
function path(m) {
  const p = holder(m), wrap = $('div', 'path'), steps = $('div', 'steps'), peek = $('div', 'peek');
  wrap.append(p.l ? 'The model sees this inside a ' + count(p).toLocaleString() + '-message summary. Each step is one zoom:' : 'The model sees this message on its own.');
  const go = $('button', 'link', 'Show in memory'); go.type = 'button'; go.onclick = () => reveal(m);
  if (!p.l) { wrap.append(' ', go); return wrap; }
  const pid = 'peek-' + m, stepButtons = [];
  peek.id = pid;
  peek.hidden = true; go.style.marginLeft = '8px';
  for (let k = p.l; k >= 0; k--) {
    const i = Math.floor(m / 2 ** k), b = $('button', null, k ? (2 ** k).toLocaleString() + ' messages' : 'this message');
    b.type = 'button';
    b.setAttribute('aria-expanded', 'false');
    b.setAttribute('aria-controls', pid);
    b.onclick = () => {
      const on = !b.classList.contains('on');
      stepButtons.forEach(x => { x.classList.remove('on'); x.setAttribute('aria-expanded', 'false'); });
      b.classList.toggle('on', on);
      b.setAttribute('aria-expanded', String(on));
      peek.hidden = !on;
      peek.textContent = (nodes.get(k + ':' + i) || { text: 'Not summarized yet.' }).text;
    };
    stepButtons.push(b);
    steps.append(b);
    if (k) steps.append('›');
  }
  steps.append(go);
  wrap.append(steps, peek);
  return wrap;
}
const live = { polite: document.getElementById('live-polite'), assertive: document.getElementById('live-assertive') };
const liveTimers = { polite: [null, null], assertive: [null, null] };
function announceStatus(message, options) {
  const politeness = options && options.politeness === 'assertive' ? 'assertive' : 'polite';
  const debounceMs = options && options.debounceMs > 0 ? options.debounceMs : 0;
  const region = live[politeness];
  if (!region) return;
  clearTimeout(liveTimers[politeness][0]); clearTimeout(liveTimers[politeness][1]);
  const text = String(message == null ? '' : message).trim();
  if (!text) { region.textContent = ''; return; }
  const write = () => { region.textContent = ''; liveTimers[politeness][1] = setTimeout(() => { region.textContent = text; }, 50); };
  if (debounceMs > 0) liveTimers[politeness][0] = setTimeout(write, debounceMs);
  else write();
}
let timer;
q.oninput = () => { clearTimeout(timer); clearTimeout(liveTimers.polite[0]); clearTimeout(liveTimers.polite[1]); timer = setTimeout(find, 120); };
function find() {
  const s = q.value.trim().toLowerCase();
  hits.replaceChildren(); counter.textContent = '';
  if (s.length < 2) { announceStatus('', { politeness: 'polite' }); return; }
  const found = [];
  for (let i = D.root.length - 1; i >= 0; i--) { if (D.root[i].hidden) continue; const j = lower[i].indexOf(s); if (j >= 0) found.push([i, j]); }
  // Imported history is appended after native messages and may be out of date order, so sort by time.
  found.sort((x, y) => times[y[0]] - times[x[0]] || y[0] - x[0]);
  const summary = found.length ? found.length.toLocaleString() + (found.length === 1 ? ' message' : ' messages') + ', newest first' + (found.length > 100 ? ' (showing 100)' : '') : 'No messages match.';
  counter.textContent = summary;
  announceStatus(summary, { politeness: 'polite', debounceMs: 400 });
  for (const [i, j] of found.slice(0, 100)) {
    const e = D.root[i], el = $('div', 'msg ' + who(e)[1]);
    el.append(head(e), snippet(body(e), j, s.length), path(i));
    hits.append(el);
  }
}
</script></html>`;
