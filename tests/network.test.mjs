import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import https from 'node:https';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

const binary = process.env.SWM_TEST_BINARY || resolve('target/debug/share-my-window' + (process.platform === 'win32' ? '.exe' : ''));
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SWM_')));
function rejected(extra, pattern) {
  const result = spawnSync(binary, [], {
    env: { ...baseEnv, SWM_NO_ERROR_DIALOG: '1', ...extra },
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0, 'unsafe configuration must not start');
  assert.match(result.stderr, pattern);
}
test('optional TLS rejects plaintext public origins without silent fallback', () => {
  rejected({ SWM_TLS_CERT: 'not-read.pem', SWM_TLS_KEY: 'not-read.key', SWM_PUBLIC_ORIGIN: 'http://192.168.1.20:18787' }, /TLS requires an https/);
});
test('empty explicit public origin remains a configuration error', () => {
  rejected({ SWM_PUBLIC_ORIGIN: '' }, /SWM_PUBLIC_ORIGIN must not be empty/);
});
test('wildcard invitation addresses and incomplete TLS fail closed', () => {
  for (const origin of ['http://0.0.0.0:18787', 'http://[::]:18787', 'https://0.0.0.0:18787', 'https://[::]:18787']) {
    rejected({ SWM_TLS_CERT: 'c', SWM_TLS_KEY: 'k', SWM_PUBLIC_ORIGIN: origin }, /real address/);
  }
  rejected({ SWM_TLS_CERT: 'c' }, /provided together/);
});

const openssl = process.env.SWM_TEST_OPENSSL || (process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/openssl.exe' : '/usr/bin/openssl');
function request(origin, path, ca, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const transport = origin.startsWith('https:') ? https : http;
    const req = transport.request(origin + path, { ca, headers, method, servername: 'localhost', rejectUnauthorized: true }, response => {
      let body = '';
      response.setEncoding('utf8'); response.on('data', data => body += data);
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    req.setTimeout(1500, () => req.destroy(new Error('TLS request timeout')));
    req.on('error', reject); req.end();
  });
}
test('real wildcard TLS listener validates certificates, serves HTTPS and preserves Host/auth checks', { skip: !existsSync(openssl) }, async t => {
  const temporary = mkdtempSync(join(tmpdir(), 'swm-tls-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const certPath = join(temporary, 'test-cert.pem'), keyPath = join(temporary, 'test-key.pem');
  const certificate = spawnSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', keyPath, '-out', certPath],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.ifError(certificate.error); assert.equal(certificate.status, 0, certificate.stderr);
  const cert = readFileSync(certPath);
  const useDefaultBind = process.env.SWM_TEST_DEFAULT_BIND === '1';
  let port = 18787;
  if (!useDefaultBind) {
    const probe = createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  }
  const origin = `https://127.0.0.1:${port}`;
  const server = spawn(binary, [], { env: { ...baseEnv, ...(useDefaultBind ? {} : { SWM_BIND: `0.0.0.0:${port}` }), SWM_PUBLIC_ORIGIN: origin,
    SWM_DATA_FILE: join(temporary, 'management.json'), SWM_TLS_CERT: certPath, SWM_TLS_KEY: keyPath, SWM_ADMIN_TOKEN: randomBytes(32).toString('hex') }, windowsHide: true });
  const ended = new Promise(resolve => server.once('exit', resolve));
  let output = ''; server.stdout.on('data', data => output += data); server.stderr.on('data', data => output += data);
  t.after(async () => { if (server.exitCode === null) server.kill(); await ended; });
  let health;
  for (let attempt = 0; attempt < 40; attempt++) {
    try { health = await request(origin, '/health', cert); break; } catch {}
    if (server.exitCode !== null) throw new Error(output);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(health?.status, 200, output);
  assert.equal(JSON.parse(health.body).ok, true);
  assert.ok(output.includes(`Configured listener: 0.0.0.0:${port}`));
  if (process.platform === 'win32') {
    const state = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-NetTCPConnection -State Listen -OwningProcess ${server.pid} | Select-Object LocalAddress,LocalPort | ConvertTo-Json -Compress`],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.ifError(state.error); assert.equal(state.status, 0, state.stderr);
    const listeners = [JSON.parse(state.stdout)].flat();
    assert.ok(listeners.some(item => item.LocalAddress === '0.0.0.0' && item.LocalPort === port));
    console.log(`Verified Windows TCP listener 0.0.0.0:${port}; SWM_BIND ${useDefaultBind ? 'unset (default)' : 'explicit'}`);
  }
  assert.equal((await request(origin, '/health', cert, { Host: 'attacker.invalid' })).status, 403);
  assert.equal((await request(origin, '/api/rooms', cert, {}, 'POST')).status, 401);
  // A client without the test trust anchor MUST fail, never disable verification.
  await assert.rejects(request(origin, '/health', undefined), /self.signed|certificate/i);
});


async function socket(url) {
  const ws = new WebSocket(url), inbox = [];
  ws.addEventListener('message', event => inbox.push(JSON.parse(event.data)));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(new Error('WS connect timeout')); }, 5000);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('WS connection error')); }, { once: true });
  });
  return { ws, send: message => ws.send(JSON.stringify(message)), async take(type) {
    for (let i = 0; i < 100; i++) {
      const index = inbox.findIndex(message => message.type === type);
      if (index >= 0) return inbox.splice(index, 1)[0];
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error(`Missing ${type}; received ${JSON.stringify(inbox)}`);
  } };
}

test('no TLS or public-origin configuration starts real LAN HTTP and WS with approval/auth intact', async t => {
  const temporary = mkdtempSync(join(tmpdir(), 'swm-network-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const useDefaultBind = process.env.SWM_TEST_DEFAULT_BIND === '1';
  let port = 18787;
  if (!useDefaultBind) {
    const probe = createServer(); await new Promise(resolve => probe.listen(0, '0.0.0.0', resolve));
    port = probe.address().port; await new Promise(resolve => probe.close(resolve));
  }
  const admin = randomBytes(32).toString('hex');
  const server = spawn(binary, [], { env: { ...baseEnv, SWM_DATA_FILE: join(temporary, 'management.json'), SWM_ADMIN_TOKEN: admin,
    ...(useDefaultBind ? {} : { SWM_BIND: `0.0.0.0:${port}` }) }, windowsHide: true });
  const ended = new Promise(resolve => server.once('exit', resolve));
  let output = ''; server.stdout.on('data', data => output += data); server.stderr.on('data', data => output += data);
  t.after(async () => { if (server.exitCode === null) server.kill(); await ended; });
  let origin, health;
  for (let attempt = 0; attempt < 40; attempt++) {
    origin = output.match(/Share My Window \S+ - (http:\/\/[^\s]+)/)?.[1];
    if (origin) try { health = await request(origin, '/health'); break; } catch {}
    if (server.exitCode !== null) throw new Error(output);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(health?.status, 200, output);
  assert.equal(JSON.parse(health.body).ok, true);
  assert.equal(new URL(origin).port, String(port));
  assert.ok(!['127.0.0.1', '0.0.0.0', 'localhost'].includes(new URL(origin).hostname));
  assert.match(output, /WARNING: HTTP listener/);
  assert.match(output, /auto-detected (system route|LAN adapter)/);
  assert.equal((await request(origin, '/api/rooms', undefined, {}, 'POST')).status, 401);
  assert.equal((await request(origin, '/health', undefined, { Host: 'attacker.invalid' })).status, 403);
  assert.equal((await request(origin, '/api/rooms', undefined, { Origin: 'http://attacker.invalid', Authorization: `Bearer ${admin}` }, 'POST')).status, 403);
  const created = await request(origin, '/api/rooms', undefined, { Authorization: `Bearer ${admin}` }, 'POST');
  assert.equal(created.status, 201);
  const room = JSON.parse(created.body);
  assert.equal(room.publicOrigin, origin);
  const host = await socket(origin.replace('http:', 'ws:') + '/ws'); t.after(() => host.ws.close());
  host.send({ type: 'join', role: 'host', room: room.room, token: room.hostToken, name: '' });
  await host.take('joined');
  const viewer = await socket(origin.replace('http:', 'ws:') + '/ws'); t.after(() => viewer.ws.close());
  viewer.send({ type: 'join', role: 'viewer', room: room.room, token: room.viewerToken, name: 'HTTP regression' });
  await viewer.take('joined'); await host.take('pending');
  host.send({ type: 'approve' }); await host.take('approved'); await viewer.take('approved');
  const offer = { type: 'offer', sdp: 'v=0\r\n' };
  host.send({ type: 'signal', kind: 'offer', value: offer });
  assert.deepEqual((await viewer.take('signal')).value, offer);
  host.send({ type: 'end' }); await viewer.take('closed');
  if (process.platform === 'win32') {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-NetTCPConnection -State Listen -OwningProcess ${server.pid} | Select-Object LocalAddress,LocalPort | ConvertTo-Json -Compress`],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    assert.ifError(result.error); assert.equal(result.status, 0, result.stderr);
    assert.ok([JSON.parse(result.stdout)].flat().some(item => item.LocalAddress === '0.0.0.0' && item.LocalPort === port));
  }
  console.log(`Verified HTTP/WS ${origin}; listener 0.0.0.0:${port}; TLS/public origin unset; SWM_BIND ${useDefaultBind ? 'unset (default)' : 'explicit'}`);
});
