import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('popup scopes actions to its tab, lists other shares and restores copy buttons', async () => {
  class Element {
    constructor() { this.children = []; this.dataset = {}; this.value = ''; this.textContent = ''; this.hidden = false; this.disabled = false; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    focus() {} select() {}
  }
  const html = await readFile(new URL('../extension/popup.html', import.meta.url), 'utf8');
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(m => [m[1], new Element()]));
  const $ = id => elements.get(id), sent = [], copied = [], shares = new Map();
  const share = tabId => ({ active: true, busy: false, tabId, sessionId: 'session-' + tabId,
    title: '<unsafe> Tab ' + tabId, status: 'waiting', invite: 'http://test/#tab=' + tabId, degradationPreference: 'balanced' });
  shares.set(8, share(8));
  const state = tabId => ({ ...(shares.get(tabId) || { active: false, busy: false, tabId }), sessions: [...shares.values()] });
  const keys = ['chrome', 'document', 'navigator', 'setInterval'];
  const descriptors = keys.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  const globals = {
    document: { getElementById: $, createElement: () => new Element(), execCommand: () => true,
      querySelectorAll: () => [$('start'), $('copy'), ...$('sharing-list').children.flatMap(r => r.children.slice(2))] },
    navigator: { clipboard: { writeText: async text => { copied.push(text); } } },
    setInterval: () => 0,
    chrome: {
      tabs: { query: async () => [{ id: 7, title: 'Current tab A' }] },
      permissions: { request: async () => true },
      storage: { local: { get: async () => ({ server: 'http://test' }), set: async () => {} },
        session: { get: async () => ({ admin: 'x'.repeat(64) }), set: async () => {} } },
      runtime: { sendMessage: async message => {
        sent.push(message); assert.equal(message.target, 'worker');
        if (message.command === 'start') shares.set(message.tabId, share(message.tabId));
        if (message.command === 'stop') {
          assert.equal(message.sessionId, shares.get(message.tabId).sessionId);
          shares.delete(message.tabId);
        }
        return { ok: true, value: state(message.tabId) };
      } },
    },
  };
  try {
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    await import('../extension/popup.js');
    assert.equal($('degradation').value, 'balanced', 'default degradation preference must match balanced recommendation');
    assert.equal($('setup').hidden, false, 'B sharing does not replace A setup');
    assert.equal($('sharing-count').textContent, '1');
    assert.equal(sent[0].tabId, 7);
    await $('start').onclick();
    assert.equal($('setup').hidden, true);
    assert.equal($('sharing-count').textContent, '2');
    assert.equal($('copy').disabled, false, 'copy must be re-enabled after Start');
    await $('copy').onclick(); await $('copy').onclick();
    assert.deepEqual(copied, [share(7).invite, share(7).invite]);
    assert.equal($('copy').disabled, false, 'copy can be used repeatedly');
    const other = $('sharing-list').children.find(row => row.dataset.tabId === '8');
    assert.equal(other.children[0].textContent, '<unsafe> Tab 8', 'titles use text, not HTML');
    await other.children[3].onclick();
    assert.equal(shares.has(7), true); assert.equal(shares.has(8), false);
    assert.equal($('sharing-count').textContent, '1');
    assert.equal($('setup').hidden, true);
    await $('stop').onclick();
    assert.equal(shares.size, 0); assert.equal($('setup').hidden, false);
    assert.equal($('sharing').hidden, true); assert.equal($('start').disabled, false);
    assert.deepEqual(sent.filter(m => m.command === 'stop').map(m => m.tabId), [8, 7]);
  } finally {
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  }
});
