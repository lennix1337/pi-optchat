import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createLiveRegion } from '../web/src/live-region.js';

function fakeElement(tagName) {
  const attrs = new Map();
  return {
    tagName,
    className: '',
    textContent: '',
    children: [],
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.get(name) ?? null; },
    append(...nodes) { this.children.push(...nodes); },
  };
}

function fakeDocument() {
  const body = fakeElement('body');
  return {
    body,
    createElement: tag => fakeElement(tag),
  };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('createLiveRegion mounts persistent visually hidden polite and assertive containers at load', () => {
  const doc = fakeDocument();
  const live = createLiveRegion(doc);
  assert.equal(doc.body.children.length, 2);
  const [polite, assertive] = doc.body.children;
  assert.equal(live.regions.polite, polite);
  assert.equal(live.regions.assertive, assertive);
  assert.equal(polite.className, 'sr-only');
  assert.equal(polite.getAttribute('role'), 'status');
  assert.equal(polite.getAttribute('aria-live'), 'polite');
  assert.equal(polite.getAttribute('aria-atomic'), 'true');
  assert.equal(assertive.className, 'sr-only');
  assert.equal(assertive.getAttribute('role'), 'alert');
  assert.equal(assertive.getAttribute('aria-live'), 'assertive');
  assert.equal(assertive.getAttribute('aria-atomic'), 'true');
});

test('announceStatus routes polite and assertive messages, debounces rapid calls, and clears before repeating', async () => {
  const doc = fakeDocument();
  const live = createLiveRegion(doc);
  live.announceStatus('First', { politeness: 'polite', debounceMs: 40 });
  live.announceStatus('Second', { politeness: 'polite', debounceMs: 40 });
  assert.equal(live.regions.polite.textContent, '');
  await wait(120);
  assert.equal(live.regions.polite.textContent, 'Second');

  live.announceStatus('Offline warning', { politeness: 'assertive' });
  assert.equal(live.regions.assertive.textContent, '');
  await wait(70);
  assert.equal(live.regions.assertive.textContent, 'Offline warning');

  live.announceStatus('Offline warning', { politeness: 'assertive' });
  assert.equal(live.regions.assertive.textContent, '', 'identical consecutive alerts clear first to re-announce');
  await wait(70);
  assert.equal(live.regions.assertive.textContent, 'Offline warning');

  live.announceStatus('   ', { politeness: 'polite' });
  assert.equal(live.regions.polite.textContent, '');
});

test('assistant inbox and takeover markup expose semantic live regions without altering existing status containers', () => {
  const inboxHtml = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.match(inboxHtml, /<p id="setup-status" class="muted" role="status"><\/p>/);
  assert.match(inboxHtml, /<p id="fleet-status" class="muted" role="status"><\/p>/);
  for (const id of ['briefing-status', 'inspection-status', 'artifacts-status', 'voice-status', 'notice']) {
    assert.match(inboxHtml, new RegExp(`id="${id}"[^>]*role="status"`), `${id} keeps role="status"`);
  }

  const takeoverHtml = readFileSync(new URL('../computer/takeover.html', import.meta.url), 'utf8');
  assert.match(takeoverHtml, /<p id="status" role="status" aria-live="polite">/);
  assert.match(takeoverHtml, /id="live-alert"[^>]*role="alert"[^>]*aria-live="assertive"[^>]*aria-atomic="true"/);

  const takeoverClient = readFileSync(new URL('../computer/takeover-client.js', import.meta.url), 'utf8');
  assert.match(takeoverClient, /addEventListener\('disconnect'/);
  assert.match(takeoverClient, /Disconnected cleanly/);
  assert.match(takeoverClient, /Disconnected unexpectedly/);
  assert.match(takeoverClient, /announceStatus\(message\)/);
});
