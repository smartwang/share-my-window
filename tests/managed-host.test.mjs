import test from 'node:test';
import assert from 'node:assert/strict';
import { ManagedHost } from '../extension/managed-host.js';

function fixture() {
  const commands = [{ id: 'command', type: 'create', assignmentId: 'assignment', url: 'https://fixture.test/' }];
  const calls = { create: 0, start: 0, close: [], results: [] };
  const io = {
    poll: async () => ({ commands }),
    create: async () => { calls.create++; return { id: 7, windowId: 70 }; },
    persist: async () => {},
    start: async () => { calls.start++; return { room: 'room', hostToken: 'secret' }; },
    close: async id => calls.close.push(id),
    result: async (config, command, result) => calls.results.push({ command, result }),
  };
  return { host: new ManagedHost(io), io, calls, commands };
}

test('repeated command and lost acknowledgement do not create or capture twice', async () => {
  const f = fixture(); let fail = true;
  f.io.result = async (...args) => { if (fail) { fail = false; throw new Error('lost response'); } f.calls.results.push(args[2]); };
  await f.host.poll({});
  assert.equal(f.host.status().error, 'lost response');
  await f.host.poll({});
  assert.equal(f.calls.create, 1); assert.equal(f.calls.start, 1);
  assert.equal(f.calls.results[0].roomId, 'room');
  assert.equal(f.host.windowSnapshot()[0].windowId, 70);
});

test('capture blocked by browser keeps same tab for local user authorization', async () => {
  const f = fixture(); let allowed = false;
  f.io.start = async () => {
    f.calls.start++;
    if (!allowed) { const error = new Error('user gesture required'); error.needsAttention = true; throw error; }
    return { room: 'room', hostToken: 'secret' };
  };
  await f.host.poll({}); await f.host.poll({});
  assert.equal(f.calls.create, 1); assert.equal(f.calls.start, 1);
  assert.equal(f.calls.results[0].result.needsAttention, true);
  allowed = true; await f.host.authorize(7);
  assert.equal(f.calls.create, 1); assert.equal(f.calls.start, 2);
  assert.equal(f.host.status().jobs[0].state, 'active');
});

test('release closes only its managed tab and is idempotent on replay', async () => {
  const f = fixture(); await f.host.poll({});
  f.commands.splice(0, 1, { id: 'release', type: 'release', assignmentId: 'assignment' });
  await f.host.poll({}); await f.host.poll({});
  assert.deepEqual(f.calls.close, [7]); assert.equal(f.host.jobs.size, 0);
});

test('overlapping polls are serialized while tab creation is in flight', async () => {
  const f = fixture(); let unblock;
  f.io.create = () => { f.calls.create++; return new Promise(resolve => { unblock = () => resolve({ id: 7 }); }); };
  const first = f.host.poll({}); await Promise.resolve();
  await f.host.poll({}); assert.equal(f.calls.create, 1);
  unblock(); await first;
});

test('restored jobs reuse their existing tab instead of creating a second one', async () => {
  const f = fixture();
  await f.host.restore([{
    assignmentId: 'assignment',
    tabId: 44,
    command: f.commands[0],
    state: 'created',
  }]);
  await f.host.poll({});
  assert.equal(f.calls.create, 0);
  assert.equal(f.calls.start, 1);
});

test('unexpectedly closed managed tabs report a lost assignment', async () => {
  const f = fixture();
  await f.host.poll({});
  await f.host.forgetTab(7);
  assert.equal(f.calls.results.at(-1).result.status, 'lost');
  assert.equal(f.host.jobs.size, 0);
});

test('managed state saves are serialized to avoid stale storage overwrites', async () => {
  const f = fixture(); let unblock;
  let active = 0; let maximum = 0; let started = 0;
  f.io.persist = async () => {
    started++;
    active++; maximum = Math.max(maximum, active);
    await new Promise(resolve => { unblock = resolve; });
    active--;
  };
  const first = f.host.save();
  await new Promise(resolve => setImmediate(resolve));
  const second = f.host.save();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started, 1);
  assert.equal(maximum, 1);
  unblock();
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(started, 2);
  unblock();
  await second;
  assert.equal(maximum, 1);
});

test('missing managed tabs are reported as lost during polling', async () => {
  const f = fixture();
  f.io.poll = async () => ({ commands: [] });
  f.io.inspect = async () => null;
  await f.host.restore([{
    assignmentId: 'assignment',
    tabId: 44,
    command: f.commands[0],
    config: { server: 'http://fixture.test' },
    state: 'active',
    result: { ok: true, status: 'ready', roomId: 'room', hostToken: 'secret' },
  }]);
  await f.host.poll({});
  assert.equal(f.calls.results.at(-1).result.status, 'lost');
  assert.equal(f.host.jobs.size, 0);
});

test('restored active media is reported lost before the next assignment poll', async () => {
  const f = fixture();
  f.io.poll = async () => ({ commands: [] });
  await f.host.restore([{
    assignmentId: 'assignment',
    tabId: 44,
    command: f.commands[0],
    config: { server: 'http://fixture.test' },
    state: 'active',
    result: { ok: true, status: 'ready', roomId: 'room', hostToken: 'secret' },
  }]);
  await f.host.poll({});
  assert.equal(f.calls.results.at(-1).result.status, 'lost');
  assert.equal(f.host.jobs.size, 0);
});
