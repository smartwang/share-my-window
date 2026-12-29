import test from 'node:test';
import assert from 'node:assert/strict';
import { openManagedTab, cleanStartupTabs } from '../extension/managed-tabs.js';

const startup = 'http://127.0.0.1:18787/managed-start#fixture';
function fixture(pages) {
  const calls = { created: 0, updated: [], removed: [] };
  const browser = {
    tabs: {
      query: async () => pages,
      get: async id => pages.find(tab => tab.id === id),
      update: async (id, changes) => {
        calls.updated.push(id);
        return Object.assign(pages.find(tab => tab.id === id), changes);
      },
      remove: async id => { calls.removed.push(id); },
    },
    windows: {
      get: async id => ({ id, type: 'normal', tabs: pages.filter(tab => tab.windowId === id) }),
      create: async ({ url }) => { calls.created++; return { id: 9, tabs: [{ id: 99, windowId: 9, url }] }; },
    },
  };
  return { browser, calls };
}

test('the owned startup window becomes the assigned website without opening a second window', async () => {
  const f = fixture([{ id: 1, windowId: 1, url: startup }]);
  const opened = await openManagedTab(f.browser, 'https://example.test/', startup);
  assert.equal(opened.tab.id, 1);
  assert.equal(opened.windowId, 1);
  assert.equal(opened.tab.url, 'https://example.test/');
  assert.equal(f.calls.created, 0);
});

test('ordinary blank tabs and startup tabs sharing a window are not repurposed', async () => {
  for (const pages of [
    [{ id: 1, windowId: 1, url: 'about:blank' }],
    [{ id: 1, windowId: 1, url: startup }, { id: 2, windowId: 1, url: 'https://example.test/' }],
    [{ id: 1, windowId: 1, url: startup, pendingUrl: 'https://example.test/' }],
  ]) {
    const f = fixture(pages);
    assert.equal((await openManagedTab(f.browser, 'https://assigned.test/', startup)).tab.id, 99);
    assert.deepEqual(f.calls.updated, []);
  }
});

test('recovery removes only this browser configuration startup tabs after a managed page exists', async () => {
  const f = fixture([
    { id: 1, url: startup }, { id: 2, url: 'about:blank' },
    { id: 3, url: 'http://127.0.0.1:18787/managed-start#another' }, { id: 4, url: 'https://assigned.test/' },
  ]);
  await cleanStartupTabs(f.browser, startup, [99]);
  assert.deepEqual(f.calls.removed, []);
  await cleanStartupTabs(f.browser, startup, [4]);
  assert.deepEqual(f.calls.removed, [1]);
});
