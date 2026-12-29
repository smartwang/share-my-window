import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve, join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const admin = 'test-only-owner-token-'.repeat(4);
let child, origin, wsUrl, dataDir;
const sockets = new Set();
before(async () => {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}/ws`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SWM_')));
  dataDir = await mkdtemp(join(tmpdir(), 'swm-server-test-'));
  Object.assign(env, { SWM_DATA_FILE: join(dataDir, 'management.json'), SWM_ADMIN_TOKEN: admin, SWM_BIND: `127.0.0.1:${port}`, SWM_PUBLIC_ORIGIN: origin });
  child = spawn(process.env.SWM_TEST_SERVER || resolve('target/debug/share-my-window' + (process.platform === 'win32' ? '.exe' : '')), [], { env, stdio: 'pipe' });
  let startup = '';
  child.stderr.on('data', chunk => startup += chunk.toString());
  child.on('error', error => { startup += error.message; });
  for (let i = 0; i < 150; i++) {
    try { if ((await fetch(origin + '/health')).ok) return; } catch {}
    await delay(50);
  }
  throw new Error(`Server failed to start; run cargo build first. ${startup}`);
});
after(async () => {
  for (const ws of sockets) { try { ws.close(); } catch {} }
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited;
  }
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});
async function room() {
  const response = await fetch(origin + '/api/rooms', { method: 'POST', headers: { Authorization: `Bearer ${admin}` } });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return response.json();
}
async function connect(r, role, token = role === 'host' ? r.hostToken : r.viewerToken) {
  const ws = new WebSocket(wsUrl);
  sockets.add(ws);
  const queue = [];
  const waiters = [];
  ws.addEventListener('message', event => {
    const value = JSON.parse(event.data);
    const index = waiters.findIndex(waiter => waiter.type === value.type);
    if (index >= 0) { const [waiter] = waiters.splice(index, 1); clearTimeout(waiter.timer); waiter.resolve(value); }
    else queue.push(value);
  });
  ws.addEventListener('error', () => {});
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  const peer = {
    ws,
    send: data => ws.send(JSON.stringify(data)),
    next(type) {
      const index = queue.findIndex(message => message.type === type);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = { type, resolve, timer: setTimeout(() => {
          const index = waiters.indexOf(waiter); if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`Timed out waiting for ${type}; queued: ${JSON.stringify(queue)}`));
        }, 3000) };
        waiters.push(waiter);
      });
    },
  };
  peer.send({ type: 'join', room: r.room, role, token, name: role === 'viewer' ? 'Integration test guest' : '' });
  return peer;
}
async function pair() {
  const r = await room();
  const host = await connect(r, 'host'); await host.next('joined');
  const viewer = await connect(r, 'viewer'); await viewer.next('joined');
  assert.equal((await host.next('pending')).name, 'Integration test guest');
  return { r, host, viewer };
}

test('room creation needs an owner secret; unsafe origins are refused', async () => {
  assert.equal((await fetch(origin + '/api/rooms', { method: 'POST' })).status, 401);
  assert.equal((await fetch(origin + '/api/rooms', { method: 'POST', headers: { Origin: 'https://evil.test', Authorization: `Bearer ${admin}` } })).status, 403);
});
test('viewer cannot self-approve; violation disconnects only that viewer', async () => {
  const { r, host, viewer } = await pair();
  viewer.send({ type: 'approve' });
  assert.equal((await viewer.next('error')).code, 'forbidden-message');
  assert.equal((await host.next('viewer_left')).reason, 'peer-disconnected');
  const next = await connect(r, 'viewer'); await next.next('joined'); await host.next('pending');
  host.send({ type: 'end' }); await next.next('closed');
});
test('signaling before owner approval disconnects the viewer but keeps the room reusable', async () => {
  const { r, host, viewer } = await pair();
  viewer.send({ type: 'signal', kind: 'ice', value: null });
  assert.equal((await viewer.next('error')).code, 'forbidden-message');
  await host.next('viewer_left');
  const next = await connect(r, 'viewer'); await next.next('joined'); await host.next('pending');
  host.send({ type: 'end' }); await next.next('closed');
});
test('approved signaling works; the same invitation replaces the previous viewer and stays reusable', async () => {
  const { r, host, viewer } = await pair();
  host.send({ type: 'approve' }); await host.next('approved'); await viewer.next('approved');
  host.send({ type: 'signal', kind: 'offer', value: { type: 'offer', sdp: 'v=0' } });
  assert.equal((await viewer.next('signal')).kind, 'offer');
  viewer.send({ type: 'signal', kind: 'answer', value: { type: 'answer', sdp: 'v=0' } });
  assert.equal((await host.next('signal')).kind, 'answer');
  const replacement = await connect(r, 'viewer'); await replacement.next('joined');
  assert.equal((await viewer.next('closed')).reason, 'replaced');
  await host.next('pending');
  host.send({ type: 'signal', kind: 'ice', value: null }); // stale ICE from the replaced PeerConnection is ignored
  host.send({ type: 'approve' }); await host.next('approved'); await replacement.next('approved');
  host.send({ type: 'approve' }); // duplicate auto-approval during replacement is harmless
  host.send({ type: 'ping' }); await host.next('pong');
  replacement.send({ type: 'ping' }); await replacement.next('pong');
  replacement.send({ type: 'end' }); await host.next('viewer_left');
  const rejoined = await connect(r, 'viewer'); await rejoined.next('joined'); await host.next('pending');
  host.send({ type: 'approve' }); await host.next('approved'); await rejoined.next('approved');
  host.send({ type: 'end' }); await rejoined.next('closed');
  const replay = await connect(r, 'viewer');
  assert.equal((await replay.next('error')).code, 'unauthorized-or-expired');
});
test('wrong token cannot consume an invitation; role secrets differ', async () => {
  const r = await room();
  assert.notEqual(r.hostToken, r.viewerToken);
  const wrongHost = await connect(r, 'host', r.viewerToken);
  assert.equal((await wrongHost.next('error')).code, 'unauthorized-or-used');
  const host = await connect(r, 'host'); await host.next('joined');
  const wrong = await connect(r, 'viewer', '0'.repeat(64)); await wrong.next('error');
  const viewer = await connect(r, 'viewer'); await viewer.next('joined'); await host.next('pending');
  host.send({ type: 'reject' });
  assert.equal((await viewer.next('closed')).reason, 'rejected');
});
test('HTTP revoke requires the room owner secret and closes both peers', async () => {
  const { r, host, viewer } = await pair();
  const request = token => fetch(origin + '/api/rooms/' + r.room, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await request(r.viewerToken)).status, 401);
  assert.equal((await request(r.hostToken)).status, 204);
  assert.equal((await viewer.next('closed')).reason, 'owner-ended'); await host.next('closed');
});
test('owner disconnect ends the viewer connection', async () => {
  const { host, viewer } = await pair();
  host.ws.close();
  assert.equal((await viewer.next('closed')).reason, 'peer-disconnected');
});

test('retired clipboard endpoint never performs a server desktop operation', async () => {
  const r = await room();
  const response = await fetch(origin + '/api/rooms/' + r.room + '/clipboard', {
    method: 'POST', headers: { Authorization: `Bearer ${r.hostToken}`, 'Content-Type': 'application/x-windows-dib' },
    body: new Uint8Array(44),
  });
  assert.equal(response.status, 410);
  assert.equal((await response.json()).error, 'clipboard-moved-to-host');
  assert.equal((await fetch(origin + '/health')).status, 200);
});
