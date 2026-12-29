import test from 'node:test';
import assert from 'node:assert/strict';
import { parseInvite, randomTransferId, videoPoint, videoSizeMismatch, wheelPixels, validGate } from '../web/viewer-core.js';
test('invitation parsing pins origin and rejects duplicate or malformed secrets', () => {
  const origin = 'http://127.0.0.1:18787';
  const fragment = `#room=${'a'.repeat(64)}&token=${'b'.repeat(64)}`;
  assert.equal(parseInvite(origin + '/' + fragment, origin).token, 'b'.repeat(64));
  for (const value of ['https://evil.test/' + fragment, origin + '/path' + fragment, origin + '/' + fragment + '&token=x', origin + '/#room=x&token=y']) {
    assert.throws(() => parseInvite(value, origin));
  }
});
test('letterbox coordinates map only the visible video, including scaled displays', () => {
  const rect = { left: 10, top: 20, width: 1000, height: 1000 };
  assert.deepEqual(videoPoint(510, 520, rect, 1920, 1080), { x: 0.5, y: 0.5 });
  assert.equal(videoPoint(510, 50, rect, 1920, 1080), null);
  const corner = videoPoint(10, 238.75, rect, 1920, 1080);
  assert.ok(Math.abs(corner.x) < 1e-12 && Math.abs(corner.y) < 1e-12);
  assert.equal(videoPoint(10, 20, rect, 0, 1080), null);
  assert.deepEqual(videoPoint(500, 250, { left: 0, top: 0, width: 1000, height: 500 }, 800, 1600), { x: 0.5, y: 0.5 });
  assert.equal(videoPoint(50, 250, { left: 0, top: 0, width: 1000, height: 500 }, 800, 1600), null);
});
test('scroll modes normalize to bounded CSS pixel deltas', () => {
  assert.equal(wheelPixels(2, 1, 800), 32); assert.equal(wheelPixels(1, 2, 800), 800);
  assert.equal(wheelPixels(-1e9, 0, 800), -1500); assert.equal(wheelPixels(NaN, 0, 800), 0);
});
test('video geometry mismatch detects transposed frames without rejecting encoder downscale', () => {
  const viewport = { pixelWidth: 1600, pixelHeight: 900 };
  assert.equal(videoSizeMismatch(viewport, 900, 1600), true);
  assert.equal(videoSizeMismatch(viewport, 800, 450), false);
  assert.equal(videoSizeMismatch(viewport, 1600, 900), false);
  assert.equal(videoSizeMismatch(null, 900, 1600), false);
});
test('receiver recognizes the automatic connection-ready schema', () => {
  assert.ok(validGate({ type: 'gate', enabled: false, generation: 0 }));
  assert.ok(validGate({ type: 'gate', enabled: true, generation: 2 }));
  assert.equal(validGate({ type: 'gate', enabled: true, generation: 0 }), false);
  assert.equal(validGate({ type: 'gate', enabled: true, generation: 1, script: 'x' }), false);
});
test('clipboard transfer ids work without crypto.randomUUID on LAN HTTP', () => {
  let next = 0;
  const cryptoApi = { getRandomValues(bytes) { for (let i = 0; i < bytes.length; i++) bytes[i] = next++; return bytes; } };
  assert.equal(randomTransferId(cryptoApi), '000102030405060708090a0b0c0d0e0f');
  assert.throws(() => randomTransferId({}), /安全随机数/);
});
