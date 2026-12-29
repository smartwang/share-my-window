import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const browser = process.env.SWM_VIEWER_BROWSER
  || (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
    : 'google-chrome');
const url = process.argv[2];
if (!url) throw new Error('viewer URL is required');

async function waitFor(fn, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch {}
    await delay(100);
  }
  throw new Error('timed out waiting for browser');
}

class CDP {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data);
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }

  command(method, params = {}, sessionId) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}

const profile = await mkdtemp(join(tmpdir(), 'swm-viewer-probe-'));
let child;
try {
  child = spawn(browser, [
    '--headless=new',
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-gpu',
    '--no-proxy-server',
    '--autoplay-policy=no-user-gesture-required',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    url,
  ], { stdio: 'ignore', windowsHide: true });
  const endpoint = await waitFor(async () => {
    const text = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
    const [port, path] = text.trim().split(/\r?\n/);
    return port && path ? `ws://127.0.0.1:${port}${path}` : null;
  });
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const cdp = new CDP(socket);
  const target = await waitFor(async () => {
    const targets = (await cdp.command('Target.getTargets')).targetInfos;
    return targets.find(item => item.type === 'page' && item.url.startsWith('http'));
  });
  const attached = await cdp.command('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const sessionId = attached.sessionId;
  const evaluate = async expression => {
    const result = await cdp.command(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result?.value;
  };
  const deadline = Date.now() + 45000;
  let page;
  while (Date.now() < deadline) {
    page = await evaluate(`(()=>({
      href: location.href,
      status: document.querySelector('#status')?.textContent || '',
      connection: document.querySelector('#connection')?.textContent || '',
      width: document.querySelector('#video')?.videoWidth || 0,
      height: document.querySelector('#video')?.videoHeight || 0,
      placeholderHidden: document.querySelector('#placeholder')?.hidden || false
    }))()`);
    if (page.width > 0 && page.height > 0 && page.placeholderHidden) break;
    await delay(500);
  }
  console.log(JSON.stringify(page, null, 2));
  socket.close();
} finally {
  if (child?.pid) {
    child.kill();
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  await rm(profile, { recursive: true, force: true });
}
