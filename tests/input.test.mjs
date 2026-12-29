import test from 'node:test';
import assert from 'node:assert/strict';
import { InputGate, degradationPreference, parseInput, inputCommand, serverOrigin, sameOrigin, deviceMetrics, keyPayload, modifiers } from '../extension/core.js';
const envelope = data => ({ v: 2, generation: 1, seq: 1, ...data });
const text = (seq = 1, generation = 1) => ({ v: 2, seq, generation, kind: 'text', text: '你好，世界' });
test('connection bookkeeping accepts input as soon as the automatic handshake is ready', () => {
  const gate = new InputGate(); assert.equal(gate.accept(text()), null);
  gate.setEnabled(true); assert.deepEqual(gate.accept(text()), text());
});
test('closed connections and duplicate delivery cannot replay input', () => {
  const gate = new InputGate(); gate.setEnabled(true);
  const item = gate.accept(text()); assert.ok(item); assert.equal(gate.accept(text()), null);
  gate.setEnabled(false); assert.equal(gate.current(item), false); assert.equal(gate.accept(text(2)), null);
});
test('malformed protocol frames are ignored without arbitrary methods', () => {
  for (const data of [null, [], '{', { ...text(), method: 'Runtime.evaluate' }, { ...text(), seq: NaN }, { ...text(), v: 1 },
    { ...text(), text: 'x'.repeat(16385) }, { ...text(), text: '\0' }]) assert.equal(parseInput(data), null);
});
test('left, middle, right clicks and dragging preserve button and modifier state', () => {
  for (const [button, buttons, name] of [[0,1,'left'],[1,4,'middle'],[2,2,'right']]) {
    const p = envelope({ kind: 'pointer', phase: 'down', x: .5, y: .25, button, buttons, clicks: 2, modifiers: 8 });
    assert.ok(parseInput(p));
    const [, mapped] = inputCommand(p, { width: 1200, height: 800 });
    assert.equal(mapped.button, name); assert.equal(mapped.x, 600); assert.equal(mapped.y, 200); assert.equal(mapped.modifiers, 8);
  }
});
test('normal editing keys and Ctrl+A/undo/redo are forwarded, not filtered away', () => {
  const key = keyPayload({ key: 'a', code: 'KeyA', keyCode: 65, ctrlKey: true }, 'down');
  assert.ok(parseInput(envelope(key))); assert.equal(key.modifiers, 2);
  assert.deepEqual(inputCommand(key)[1].commands, ['selectAll']);
  const enter = inputCommand(keyPayload({ key: 'Enter', keyCode: 13 }, 'down'))[1];
  assert.equal(enter.text, '\r');
  assert.equal(modifiers({ altKey: true, ctrlKey: true, shiftKey: true }), 11);
});
test('IME preview and committed Unicode use different CDP operations', () => {
  const composition = envelope({ kind: 'composition', text: '你好', start: 2, end: 2 });
  assert.ok(parseInput(composition));
  assert.deepEqual(inputCommand(composition), ['Input.imeSetComposition', { text: '你好', selectionStart: 2, selectionEnd: 2 }]);
  assert.deepEqual(inputCommand(text()), ['Input.insertText', { text: '你好，世界' }]);
  assert.equal(parseInput({ ...composition, end: 3 }), null);
});
test('receiver size and DPR preserve CSS layout rather than stretching a fixed video', () => {
  const size = envelope({ kind: 'resize', width: 1920, height: 1080, dpr: 2 }); assert.ok(parseInput(size));
  const m = deviceMetrics(size); assert.equal(m.width, 1920); assert.equal(m.height, 1080); assert.equal(m.deviceScaleFactor, 2);
  assert.equal(m.dontSetVisibleSize, false); assert.equal(m.mobile, false);
  assert.equal(parseInput({ ...size, height: 0 }), null);
  const big = deviceMetrics({ width: 7680, height: 4320, dpr: 3 });
  assert.equal(big.width, 7680); assert.ok(big.deviceScaleFactor <= 8192 / 7680);
});
test('resize repair is an optional boolean and remains strict', () => {
  assert.ok(parseInput(envelope({ kind: 'resize', width: 1600, height: 900, dpr: 1, repair: true })));
  assert.ok(parseInput(envelope({ kind: 'resize', width: 1600, height: 900, dpr: 1, repair: false })));
  assert.equal(parseInput(envelope({ kind: 'resize', width: 1600, height: 900, dpr: 1, repair: 'yes' })), null);
});
test('mouse bursts never prevent a release or visibility event from passing', () => {
  let now = 0; const gate = new InputGate(() => now); gate.setEnabled(true);
  for (let seq = 1; seq <= 1100; seq++) gate.accept(envelope({ seq, kind: 'resize', width: 900, height: 600, dpr: 1 }));
  assert.ok(gate.accept(envelope({ seq: 1200, kind: 'release' })));
  assert.deepEqual(gate.accept(envelope({ seq: 1201, kind: 'visibility', hidden: true })),
    envelope({ seq: 1201, kind: 'visibility', hidden: true }));
  assert.deepEqual(gate.accept(envelope({ seq: 1202, kind: 'visibility', hidden: false })),
    envelope({ seq: 1202, kind: 'visibility', hidden: false }));
  assert.equal(parseInput(envelope({ kind: 'visibility', hidden: 'yes' })), null);
  assert.equal(parseInput(envelope({ kind: 'visibility' })), null);
  assert.equal(parseInput(envelope({ kind: 'visibility', hidden: true, extra: 1 })), null);
  now += 1000; assert.ok(gate.accept(text(1203)));
});
test('video degradation preference accepts only the three supported WebRTC policies', () => {
  for (const value of ['balanced', 'maintain-framerate', 'maintain-resolution']) assert.equal(degradationPreference(value), value);
  for (const value of ['', 'maintain-framerate-and-resolution', 'fast']) assert.throws(() => degradationPreference(value));
});
test('LAN HTTP, optional HTTPS and navigation origins remain available', () => {
  for (const origin of ['http://127.0.0.1:18787', 'http://192.168.1.5:18787', 'https://share.example.test']) assert.equal(serverOrigin(origin), origin);
  for (const bad of ['http://0.0.0.0:18787', 'https://[::]:18787', 'http://0:18787', 'https://x.test/path', 'https://u:p@x.test']) assert.throws(() => serverOrigin(bad));
  assert.ok(sameOrigin('https://x.test/page', 'https://x.test'));
});
