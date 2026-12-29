import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const id = 'a'.repeat(32), base = `chrome-extension://${id}/`;
let listener, lastGate, holdText, holdClipboard, holdFrame, protocol = 2;
const commands = [], events = [], storage = new Map(), listeners = {};
const tab = { id: 7, title: 'Existing tab', url: 'https://site.test/existing-session' };
const eventSource = name => ({ addListener: fn => { listeners[name] = fn; } });
const oldFetch = globalThis.fetch;
globalThis.chrome = {
  runtime: { id, getURL: p => base + p, getContexts: async () => [], onMessage: { addListener: fn => { listener = fn; } },
    sendMessage: async message => { events.push(message); if (message.command === 'gate') lastGate = message.gate;
      if (message.command === 'frame' && holdFrame) await holdFrame(message);
      if (message.command === 'clipboard-commit') {
        if (holdClipboard) await holdClipboard();
        return rpc('clipboard-deliver', { jobId: message.jobId, generation: message.generation }, true);
      }
      return { ok: true }; } },
  storage: { session: { get: async k => ({ [k]: storage.get(k) }), set: async data => Object.entries(data).forEach(([k,v]) => storage.set(k,v)), remove: async k => storage.delete(k) } },
  action: { setBadgeText: async () => {} }, offscreen: { createDocument: async () => {}, closeDocument: async () => {} },
  tabCapture: { getMediaStreamId: async ({ targetTabId }) => { assert.equal(targetTabId, 7); return 'original-stream'; } },
  tabs: { get: async () => tab, onRemoved: eventSource('removed'), onUpdated: eventSource('updated') },
  debugger: { attach: async t => commands.push(['attach',t]), detach: async t => commands.push(['detach',t]),
    onEvent: eventSource('event'), onDetach: eventSource('detach'), sendCommand: async (target, method, params) => {
      assert.deepEqual(target, { tabId: 7 }); commands.push([method,params]);
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
      if (method === 'Input.insertText' && holdText) return holdText();
      if (method === 'Runtime.evaluate') return { result: { value: { cursor: 'text', selection: '', editable: true } } };
      return {};
    } },
};
globalThis.fetch = async (_url, options) => options.method === 'DELETE' ? new Response(null, { status: 204 }) : new Response(JSON.stringify({
  room: 'a'.repeat(64), hostToken: 'b'.repeat(64), viewerToken: 'c'.repeat(64), publicOrigin: 'http://192.168.1.20:18787', expiresAt: 0,
  inputProtocol: protocol, sessionProtocol: protocol === 2 ? 1 : 0,
}), { status: 201 });
await import('../extension/worker.js');
const rpc = (command, extra = {}, engine = false) => new Promise(resolve => listener({ target: 'worker', tabId: 7, sessionId: events.findLast(e => e.command === 'capture')?.sessionId, generation: lastGate?.generation, command, ...extra }, { id, url: base + (engine ? 'offscreen.html' : 'popup.html') }, resolve));
after(async () => { await rpc('stop'); globalThis.fetch = oldFetch; delete globalThis.chrome; });
test('worker automatically enables control, keeps navigation alive and restores viewport on stop', async () => {
  const result = await rpc('start', { tabId: 7, server: 'http://192.168.1.20:18787', admin: 'x'.repeat(64), degradationPreference: 'maintain-framerate' });
  assert.equal(result.ok, true, result.error);
  const captureEvent = events.find(e => e.command === 'capture');
  assert.equal(captureEvent.degradationPreference, 'maintain-framerate');
  const sessionId = captureEvent.sessionId;
  const engine = (command, extra = {}) => rpc(command, { sessionId, ...extra }, true);
  await engine('pending'); await engine('approved'); await engine('connected');
  assert.equal(lastGate.enabled, true); assert.equal((await rpc('status')).value.status, 'connected');
  let seq = 0;
  const send = data => engine('input', { raw: JSON.stringify({ v: 2, seq: ++seq, generation: lastGate.generation, ...data }) });
  await send({ kind: 'resize', width: 1440, height: 900, dpr: 1.5 }); await delay(20);
  assert.ok(commands.some(([m,p]) => m === 'Emulation.setDeviceMetricsOverride' && p.width === 1440 && p.deviceScaleFactor === 1.5));
  await send({ kind: 'text', text: '直接输入' }); await delay(20);
  assert.ok(commands.some(([m,p]) => m === 'Input.insertText' && p.text === '直接输入'));
  assert.equal((await engine('clipboard-paste', { jobId: crypto.randomUUID() })).ok, true);
  assert.ok(commands.some(([m,p]) => m === 'Input.dispatchKeyEvent' && p.key === 'v' && p.modifiers === 2 && p.commands?.includes('Paste')));
  await engine('stats', { stats: { fps: 58, bitrateMbps: 7.4, rttMs: 2, qualityLimitationReason: 'cpu', codec: 'VP8' } });
  assert.equal((await rpc('status')).value.stats.fps, 58);
  const oldGeneration = lastGate.generation;
  await engine('waiting'); assert.equal(lastGate.enabled, false); assert.equal((await rpc('status')).value.status, 'waiting');
  await engine('pending'); await engine('approved'); await engine('connected');
  assert.ok(lastGate.generation > oldGeneration);
  const surfaceBeforeReconnect = events.filter(e => e.command === 'feedback' && e.payload?.type === 'surface').length;
  await send({ kind: 'text', text: 'reconnected' }); await delay(150);
  assert.ok(events.filter(e => e.command === 'feedback' && e.payload?.type === 'surface').length > surfaceBeforeReconnect,
    'reconnected viewer must receive surface feedback even when cursor and selection are unchanged');
  const beforeStale = commands.length;
  await engine('input', { raw: JSON.stringify({ v: 2, seq: 999, generation: oldGeneration, kind: 'text', text: 'stale' }) }); await delay(5);
  assert.equal(commands.slice(beforeStale).some(([m,p]) => m === 'Input.insertText' && p.text === 'stale'), false);
  listeners.updated(7, { url: 'https://other.test/next' });
  listeners.event({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'next', url: 'https://other.test/next' } }); await delay(20);
  assert.equal((await rpc('status')).value.active, true); assert.equal(lastGate.enabled, true);
  listeners.event({ tabId: 7 }, 'Page.windowOpen', { url: 'https://other.test/new' });
  listeners.event({ tabId: 7 }, 'Page.fileChooserOpened', {}); await delay(20);
  assert.equal((await rpc('status')).value.active, true);
  assert.equal(commands.some(([m]) => m === 'Fetch.enable'), false);
  let unblock;
  holdText = () => new Promise(resolve => { unblock = resolve; });
  await send({ kind: 'text', text: 'in-flight' }); await delay(1);
  await send({ kind: 'text', text: 'queued-after-stop' });
  const stopped = rpc('stop'); await delay(1); unblock(); await stopped; holdText = null;
  assert.equal(commands.some(([m,p]) => m === 'Input.insertText' && p.text === 'queued-after-stop'), false);
  assert.ok(commands.some(([m]) => m === 'Emulation.clearDeviceMetricsOverride'));
  assert.ok(commands.some(([m]) => m === 'detach'));
  assert.equal(commands.some(([m]) => ['Page.bringToFront', 'Page.navigate', 'Page.reload', 'Browser.setWindowBounds'].includes(m)), false);
});

test('an old running server produces an actionable version message, not a dead control UI', async () => {
  protocol = 1;
  const response = await rpc('start', { tabId: 7, server: 'http://192.168.1.20:18787', admin: 'x'.repeat(64) });
  assert.equal(response.ok, false); assert.match(response.error, /服务端版本过旧/);
  assert.equal((await rpc('status')).value.active, false);
  protocol = 2;
});

test('managed debugger detach recovers the same tab and media session', async () => {
  const startManaged = rpc('start', {
    server: 'http://192.168.1.20:18787',
    managedAssignmentId: 'd'.repeat(64),
    managedNoAuth: true,
    managedHostId: 'e'.repeat(64),
  });
  await delay(5);
  listeners.event({ tabId: 7 }, 'Page.screencastFrame', { data: 'aGVsbG8=', sessionId: 'initial' });
  const started = await startManaged;
  assert.equal(started.ok, true, started.error);
  const sessionId = events.findLast(e => e.command === 'capture').sessionId;
  const startCount = () => commands.filter(([method]) => method === 'Page.startScreencast').length;
  listeners.detach({ tabId: 7 }, 'target-closed');
  for (let i = 0; i < 40 && startCount() < 2; i++) await delay(5);
  assert.equal(startCount(), 2, 'recovery must restart capture on the existing tab');
  listeners.event({ tabId: 7 }, 'Page.screencastFrame', { data: 'aGVsbG8=', sessionId: 'recovered' });
  await delay(20);
  const status = await rpc('status');
  assert.equal(status.value.active, true);
  assert.equal(status.value.tabId, 7);
  assert.equal(events.some(event => event.command === 'stop' && event.sessionId === sessionId), false);
  await rpc('stop');
});

test('managed screencast uses bounded JPEG and drops superseded frames while coalescing wheel bursts', async () => {
  const beforeCommands = commands.length, beforeEvents = events.length;
  const startManaged = rpc('start', {
    server: 'http://192.168.1.20:18787',
    managedAssignmentId: 'f'.repeat(64),
    managedNoAuth: true,
    managedHostId: 'e'.repeat(64),
  });
  await delay(5);
  listeners.event({ tabId: 7 }, 'Page.screencastFrame', { data: 'ZnJhbWUtMA==', sessionId: 's0' });
  const started = await startManaged;
  assert.equal(started.ok, true, started.error);
  const managedCapture = events.slice(beforeEvents).find(e => e.command === 'capture');
  assert.equal(managedCapture.degradationPreference, 'balanced', 'managed sessions must default to balanced degradation');
  const screencastStart = commands.slice(beforeCommands).find(([m]) => m === 'Page.startScreencast');
  assert.deepEqual(screencastStart[1], { format: 'jpeg', quality: 92, maxWidth: 3840, maxHeight: 3840, everyNthFrame: 1 });
  assert.ok(commands.slice(beforeCommands).some(([m]) => m === 'Page.stopScreencast'),
    'waiting managed session must pause screencast until a viewer connects');
  const initialFrame = events.slice(beforeEvents).find(e => e.command === 'frame');
  assert.equal(initialFrame.mimeType, 'image/jpeg');

  const engine = (command, extra = {}) => rpc(command, extra, true);
  const startsBeforeApprove = commands.filter(([m]) => m === 'Page.startScreencast').length;
  await engine('approved');
  assert.equal(commands.filter(([m]) => m === 'Page.startScreencast').length, startsBeforeApprove + 1,
    'approving a viewer must resume managed screencast');

  let releaseFrame, enteredFrame;
  const frameInFlight = new Promise(resolve => { enteredFrame = resolve; });
  holdFrame = message => {
    if (message.data === 'ZnJhbWUtMQ==') {
      enteredFrame();
      return new Promise(resolve => { releaseFrame = resolve; });
    }
  };
  const framesBeforeBurst = events.filter(e => e.command === 'frame').length;
  const acksBeforeBurst = commands.filter(([m]) => m === 'Page.screencastFrameAck').length;
  listeners.event({ tabId: 7 }, 'Page.screencastFrame', { data: 'ZnJhbWUtMQ==', sessionId: 's1' });
  await frameInFlight;
  listeners.event({ tabId: 7 }, 'Page.screencastFrame', { data: 'ZnJhbWUtMg==', sessionId: 's2' });
  listeners.event({ tabId: 7 }, 'Page.screencastFrame', { data: 'ZnJhbWUtMw==', sessionId: 's3' });
  releaseFrame(); holdFrame = null;
  await delay(20);
  const sentData = events.filter(e => e.command === 'frame').slice(framesBeforeBurst).map(e => e.data);
  assert.deepEqual(sentData, ['ZnJhbWUtMQ==', 'ZnJhbWUtMw=='], 'stale intermediate frames must be dropped');
  const acked = commands.filter(([m]) => m === 'Page.screencastFrameAck').slice(acksBeforeBurst).map(([, p]) => p.sessionId);
  assert.deepEqual(acked.sort(), ['s1', 's2', 's3'], 'all received frames including dropped ones must be acknowledged');

  let unblock, enteredText;
  const textBlocked = new Promise(resolve => { enteredText = resolve; });
  holdText = () => { enteredText(); return new Promise(resolve => { unblock = resolve; }); };
  const send = (seq, payload) => engine('input', { raw: JSON.stringify({ v: 2, generation: lastGate.generation, seq, ...payload }) });
  const wheelBefore = commands.filter(([m, p]) => m === 'Input.dispatchMouseEvent' && p?.type === 'mouseWheel').length;
  await send(1, { kind: 'text', text: 'barrier' });
  await textBlocked;
  await send(2, { kind: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 100, modifiers: 0 });
  await send(3, { kind: 'wheel', x: 0.5, y: 0.5, dx: 10, dy: 120, modifiers: 0 });
  await send(4, { kind: 'wheel', x: 0.6, y: 0.4, dx: 5, dy: 80, modifiers: 0 });
  await send(5, { kind: 'wheel', x: 0.6, y: 0.4, dx: 0, dy: 50, modifiers: 2 });
  await send(6, { kind: 'wheel', x: 0.6, y: 0.4, dx: 0, dy: 1480, modifiers: 2 });
  unblock(); holdText = null;
  await delay(20);
  const wheels = commands.filter(([m, p]) => m === 'Input.dispatchMouseEvent' && p?.type === 'mouseWheel').slice(wheelBefore).map(([, p]) => p);
  assert.equal(wheels.length, 3, 'matching wheel deltas coalesce without merging across modifiers or overflow');
  assert.equal(wheels[0].deltaX, 15);
  assert.equal(wheels[0].deltaY, 300);
  assert.equal(wheels[0].modifiers, 0);
  assert.equal(wheels[1].deltaY, 50);
  assert.equal(wheels[1].modifiers, 2);
  assert.equal(wheels[2].deltaY, 1480);
  assert.equal(wheels[2].modifiers, 2);

  // Viewer visibility toggle pauses and resumes managed screencast without disconnecting
  const stopsBeforeHide = commands.filter(([m]) => m === 'Page.stopScreencast').length;
  const startsBeforeHide = commands.filter(([m]) => m === 'Page.startScreencast').length;
  await send(7, { kind: 'visibility', hidden: true });
  await delay(20);
  assert.equal(commands.filter(([m]) => m === 'Page.stopScreencast').length, stopsBeforeHide + 1);
  assert.equal(events.filter(e => e.command === 'visibility').at(-1)?.hidden, true);
  const framesWhileHidden = events.filter(e => e.command === 'frame').length;
  listeners.event({ tabId: 7 }, 'Page.screencastFrame', { data: 'aGlkZGVu', sessionId: 's-hidden' });
  await delay(10);
  assert.equal(events.filter(e => e.command === 'frame').length, framesWhileHidden, 'late frames while paused must not be forwarded');
  assert.ok(commands.some(([m, p]) => m === 'Page.screencastFrameAck' && p?.sessionId === 's-hidden'));
  await send(8, { kind: 'visibility', hidden: false });
  await delay(20);
  assert.equal(events.filter(e => e.command === 'visibility').at(-1)?.hidden, false);
  assert.equal(commands.filter(([m]) => m === 'Page.startScreencast').length, startsBeforeHide + 1);
  // Viewer leaving pauses screencast again and clears hidden state for the next viewer
  await send(9, { kind: 'visibility', hidden: true });
  await delay(20);
  const startsBeforeRejoin = commands.filter(([m]) => m === 'Page.startScreencast').length;
  await engine('waiting');
  await engine('approved');
  assert.equal(commands.filter(([m]) => m === 'Page.startScreencast').length, startsBeforeRejoin + 1);
  await rpc('stop');
});

test('local clipboard transactions block following input and reject navigation or stale delivery', async () => {
  const started = await rpc('start', { server: 'http://192.168.1.20:18787', admin: 'x'.repeat(64) });
  assert.equal(started.ok, true, started.error);
  const engine = (command, extra = {}) => rpc(command, extra, true);
  await engine('approved');
  let release, entered;
  const pause = () => { const ready = new Promise(r => { entered = r; }); holdClipboard = () => { entered(); return new Promise(r => { release = r; }); }; return ready; };
  const pasteCount = () => commands.filter(([m,p]) => m === 'Input.dispatchKeyEvent' && p.commands?.includes('Paste')).length;
  try {
    assert.equal((await engine('clipboard-paste')).ok, false, 'legacy unbound intent must fail');
    assert.equal((await engine('clipboard-deliver', { jobId: crypto.randomUUID() })).ok, false);
    let ready = pause();
    const image = engine('clipboard-paste', { jobId: crypto.randomUUID() }); await ready;
    await engine('input', { raw: JSON.stringify({ v: 2, generation: lastGate.generation, seq: 1, kind: 'text', text: 'after-image' }) });
    await delay(5);
    assert.equal(commands.some(([m,p]) => m === 'Input.insertText' && p.text === 'after-image'), false);
    release(); assert.equal((await image).ok, true); holdClipboard = null; await delay(10);
    assert.equal(commands.some(([m,p]) => m === 'Input.insertText' && p.text === 'after-image'), true);
    const before = pasteCount(); ready = pause();
    const navigated = engine('clipboard-paste', { jobId: crypto.randomUUID() }); await ready;
    listeners.event({ tabId: 7 }, 'Page.frameNavigated', { frame: { id: 'new-document' } });
    release(); assert.equal((await navigated).ok, false); holdClipboard = null;
    assert.equal(pasteCount(), before, 'navigation must cancel an old image before native paste');
    ready = pause();
    const replaced = engine('clipboard-paste', { jobId: crypto.randomUUID() }); await ready;
    await engine('waiting'); await engine('approved');
    release(); assert.equal((await replaced).ok, false); holdClipboard = null;
    assert.equal(pasteCount(), before, 'receiver replacement invalidates the queued transaction');
    let textReady;
    ready = new Promise(r => { textReady = r; });
    holdText = () => { textReady(); return new Promise(r => { release = r; }); };
    await engine('input', { raw: JSON.stringify({ v: 2, generation: lastGate.generation, seq: 1, kind: 'text', text: 'before-stop' }) }); await ready;
    const canceled = engine('clipboard-paste', { jobId: crypto.randomUUID() });
    const stopped = rpc('stop'); release();
    assert.equal((await canceled).ok, false); await stopped; holdText = null;
    assert.equal(pasteCount(), before);
  } finally { release?.(); holdClipboard = null; holdText = null; await rpc('stop'); }
});
