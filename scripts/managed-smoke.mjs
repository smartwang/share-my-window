// Exercises a managed assignment in a disposable no-auth service and Chrome profile.
// The extension is configured through storage; no action click or tabCapture allowlist
// is used, so a ready assignment proves the managed debugger capture path.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function websocket(url) {
  const socket = new WebSocket(url);
  await new Promise((resolveOpen, reject) => {
    socket.addEventListener('open', resolveOpen, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  return socket;
}

class CDP {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    });
  }

  command(method, params = {}, sessionId) {
    const id = ++this.nextId;
    return new Promise((resolveCommand, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, { resolve: resolveCommand, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async attach(targetId) {
    const { sessionId } = await this.command('Target.attachToTarget', { targetId, flatten: true });
    const command = (method, params = {}) => this.command(method, params, sessionId);
    await command('Runtime.enable');
    return {
      targetId,
      command,
      evaluate: async (expression, userGesture = false) => {
        const result = await command('Runtime.evaluate', {
          expression, awaitPromise: true, returnByValue: true, userGesture,
        });
        if (result.exceptionDetails) {
          throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
        }
        return result.result?.value;
      },
    };
  }
}

async function freePort() {
  const server = createServer();
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const port = server.address().port;
  await new Promise(resolveClose => server.close(resolveClose));
  return port;
}

async function waitFor(fn, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error(`${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function stopProcess(process) {
  if (!process?.pid) return;
  process.kill();
  await new Promise(resolveStop => {
    const timer = setTimeout(resolveStop, 3000);
    process.once('exit', () => { clearTimeout(timer); resolveStop(); });
  });
}

async function removeDirectory(path) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try { await rm(path, { recursive: true, force: true }); return; }
    catch (error) {
      if (error.code !== 'EBUSY' && error.code !== 'EPERM') throw error;
      await delay(150);
    }
  }
  await rm(path, { recursive: true, force: true });
}

const profile = await mkdtemp(join(tmpdir(), 'swm-managed-smoke-'));
const extension = join(profile, 'extension');
const dataFile = join(profile, 'management.json');
const binary = resolve('target/debug/share-my-window' + (process.platform === 'win32' ? '.exe' : ''));
const browserPath = process.env.SWM_TEST_BROWSER
  || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'google-chrome');
let serverProcess, browserProcess, control;
try {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SWM_')));
  Object.assign(environment, {
    SWM_NO_AUTH: '1',
    SWM_BIND: `127.0.0.1:${port}`,
    SWM_PUBLIC_ORIGIN: origin,
    SWM_DATA_FILE: dataFile,
  });
  serverProcess = spawn(binary, [], { env: environment, stdio: 'ignore', windowsHide: true });
  await waitFor(async () => (await fetch(origin + '/health')).ok, 'service did not start');

  await cp(resolve('extension'), extension, { recursive: true });
  const manifestPath = join(extension, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.host_permissions = [`${new URL(origin).protocol}//${new URL(origin).hostname}/*`];
  manifest.optional_host_permissions = [];
  await writeFile(manifestPath, JSON.stringify(manifest));

  const flags = [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-sync',
    '--disable-background-networking', '--enable-unsafe-extension-debugging',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ];
  browserProcess = spawn(browserPath, flags, { stdio: 'ignore', windowsHide: true });
  const endpoint = await waitFor(async () => {
    const lines = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
    return lines[0] && `ws://127.0.0.1:${lines[0]}${lines[1]}`;
  }, 'browser did not open');
  control = new CDP(await websocket(endpoint));
  const { id: extensionId } = await control.command('Extensions.loadUnpacked', { path: extension });

  const host = await (await fetch(origin + '/api/manage/hosts', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Smoke host' }),
  })).json();
  const user = await (await fetch(origin + '/api/manage/users', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Smoke user' }),
  })).json();
  const resource = await (await fetch(origin + '/api/manage/resources', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Smoke resource', hostId: host.id, url: origin + '/test-page', capacity: 1 }),
  })).json();
  const hostHeaders = { 'x-swm-host-id': host.id };
  await fetch(origin + '/api/manage/hosts/poll', { headers: hostHeaders });

  const popupTarget = await control.command('Target.createTarget', { url: `chrome-extension://${extensionId}/popup.html` });
  const popup = await control.attach(popupTarget.targetId);
  await popup.evaluate(`chrome.storage.local.set(${JSON.stringify({
    managedServer: origin, managedHostId: host.id, managedHostToken: '', managedNoAuth: true,
  })}).then(() => chrome.runtime.sendMessage({ target: 'worker', command: 'managed-refresh', tabId: 1 }))`);

  const assignment = await (await fetch(origin + '/api/manage/assignments', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: user.id, resourceId: resource.id }),
  })).json();
  const assignmentState = async () => {
    const state = await (await fetch(origin + '/api/manage/state')).json();
    return state.assignments.find(item => item.id === assignment.id);
  };
  await waitFor(async () => (await assignmentState()).status === 'ready', 'managed assignment did not become ready', 45000);
  const ready = await assignmentState();
  const roomId = ready.room_id || ready.roomId;
  assert.ok(roomId, 'managed assignment has no room');
  console.log('PASS managed assignment reaches ready without an action click');

  const connect = await (await fetch(origin + `/api/manage/assignments/${assignment.id}/connect`, {
    headers: { 'x-swm-user-id': user.id },
  })).json();
  const viewerTarget = await control.command('Target.createTarget', { url: connect.url });
  const viewer = await control.attach(viewerTarget.targetId);
  await waitFor(() => viewer.evaluate("document.querySelector('#video').videoWidth > 0 && document.querySelector('#placeholder').hidden"),
    'managed frame did not reach viewer', 45000);
  const dimensions = await viewer.evaluate("({width: document.querySelector('#video').videoWidth, height: document.querySelector('#video').videoHeight})");
  assert.ok(dimensions.width > 0 && dimensions.height > 0);
  console.log(`PASS managed page produces a decoded video frame (${dimensions.width}x${dimensions.height})`);

  const releaseResponse = await fetch(origin + `/api/manage/assignments/${assignment.id}/release`, {
    method: 'POST', headers: { 'x-swm-user-id': user.id, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.ok(releaseResponse.ok);
  await waitFor(async () => (await assignmentState()).status === 'released', 'managed assignment did not release', 30000);
  console.log('PASS managed assignment releases its browser tab');
} finally {
  await control?.command('Browser.close').catch(() => {});
  control?.socket.close();
  await stopProcess(browserProcess);
  await stopProcess(serverProcess);
  await removeDirectory(profile);
}
