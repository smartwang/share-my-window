// Production local launch, automatic binding and durable resource links.
// All accounts, processes and profiles in this test are disposable.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function websocket(url) {
  const socket = new WebSocket(url);
  await new Promise((resolveOpen, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error('debug websocket timeout')); }, 2000);
    socket.addEventListener('open', () => { clearTimeout(timer); resolveOpen(); }, { once: true });
    socket.addEventListener('error', error => { clearTimeout(timer); reject(error); }, { once: true });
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
      sessionId,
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

const root = await mkdtemp(join(tmpdir(), 'swm-local-access-'));
const binary = process.env.SWM_TEST_BINARY || resolve('target/debug/share-my-window' + (process.platform === 'win32' ? '.exe' : ''));
const browserPath = process.env.SWM_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const headedHost = process.argv.includes('--headed-host');
let serverProcess, viewerProcess, viewerControl, hostControl;
let viewer, hostProfile;
let stderr = '';
const port = await freePort();
const publicHost = process.env.SWM_TEST_HOST || '127.0.0.1';
const origin = `http://${publicHost}:${port}`;
const admin = 'local-smoke-admin-'.repeat(4);
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SWM_')));
Object.assign(environment, { SWM_ADMIN_TOKEN: admin, SWM_BIND: `${publicHost === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0'}:${port}`, SWM_PUBLIC_ORIGIN: origin,
  SWM_DATA_FILE: join(root, 'management.json'), SWM_BROWSER_DATA_DIR: join(root, 'browsers') });
async function startServer() {
  serverProcess = spawn(binary, [], { env: environment, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  serverProcess.stderr.on('data', data => { stderr += data; });
  await waitFor(async () => (await fetch(origin + '/health')).ok, 'server did not start');
}
async function api(path, body, method = body ? 'POST' : 'GET', auth = true) {
  const response = await fetch(origin + path, { method, headers: { ...(auth ? {Authorization: `Bearer ${admin}`} : {}), 'content-type': 'application/json' }, ...(body ? {body: JSON.stringify(body)} : {}) });
  const value = await response.json().catch(() => null);
  assert.ok(response.ok, `HTTP ${response.status}: ${value?.error || path}`);
  return value;
}
async function debug(profile) {
  return waitFor(async () => {
    const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
    return new CDP(await websocket(`ws://127.0.0.1:${port}${path}`));
  }, 'debug endpoint unavailable');
}
async function targetPage(control, url) {
  const { targetId } = await control.command('Target.createTarget', {url});
  return control.attach(targetId);
}
try {
  await startServer();
  const initial = await api('/api/manage/state');
  assert.equal(initial.hosts.length,0,'fresh installations must wait for the administrator to register a browser');
  const viewerProfile = join(root, 'viewer');
  viewerProcess = spawn(browserPath, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${viewerProfile}`, 'about:blank'], {stdio: 'ignore', windowsHide: true});
  viewerControl = await debug(viewerProfile);
  const adminPage = await targetPage(viewerControl, origin + '/manage');
  await waitFor(() => adminPage.evaluate("document.readyState === 'complete' && Boolean(document.querySelector('#login-form'))"), 'admin UI missing');
  await adminPage.evaluate(`document.querySelector('#token').value=${JSON.stringify(admin)}; document.querySelector('#login-form').requestSubmit();`);
  const discovery = await api('/api/manage/browsers/discover');
  const candidate = discovery.browsers.find(c=>c.path.replaceAll('\\','/').toLowerCase()===browserPath.replaceAll('\\','/').toLowerCase());
  assert.ok(candidate?.supported,'the installed browser must be detected');
  await waitFor(() => adminPage.evaluate(`Boolean(document.querySelector('[data-candidate-id="${candidate.id}"]'))`), 'discovery UI missing');
  await adminPage.evaluate(`document.querySelector('[data-candidate-id="${candidate.id}"]').click();document.querySelector('#register-form [name=name]').value='演示浏览器';document.querySelector('#register-form').requestSubmit();`);
  const host = await waitFor(async()=>(await api('/api/manage/state')).hosts.find(h=>h.name==='演示浏览器'),'registration failed');
  assert.equal(host.launchPath,candidate.path,'registration must retain the chosen program');
  if (!headedHost) await api(`/api/manage/hosts/${host.id}`, {launchArgs: ['--headless=new']}, 'PATCH');
  await waitFor(() => adminPage.evaluate("!document.querySelector('#browser-workspace').hidden && !document.querySelector('#register-dialog').open"),'registered browser UI missing');
  await adminPage.evaluate(`var f=document.querySelector('#site-form');f.elements.name.value='测试工作台';f.elements.url.value=${JSON.stringify(origin+'/test-page')};f.requestSubmit();`);
  const resource=await waitFor(async()=>(await api('/api/manage/state')).resources.find(r=>r.hostId===host.id),'website creation failed');
  await adminPage.evaluate(`document.querySelector('[data-tab=users]').click();var f=document.querySelector('#user-form');f.elements.name.value='测试用户';f.requestSubmit();`);
  const user=await waitFor(async()=>(await api('/api/manage/state')).users.find(u=>u.name==='测试用户'),'user creation failed');
  await waitFor(() => adminPage.evaluate(`Boolean(document.querySelector('#assign-form [name=userId] option[value="${user.id}"]'))`),'assignment choices missing');
  await adminPage.evaluate(`document.querySelector('[data-tab=grants]').click();var f=document.querySelector('#assign-form');f.elements.userId.value=${JSON.stringify(user.id)};f.elements.browserId.value=${JSON.stringify(host.id)};f.elements.browserId.dispatchEvent(new Event('change'));f.elements.siteId.value=${JSON.stringify(resource.id)};f.requestSubmit();`);
  const accessUrl=await waitFor(()=>adminPage.evaluate("document.querySelector('#created-url').value"),'grant UI failed');
  const grant={accessUrl};
  assert.equal((await api('/api/manage/state')).assignments.length, 0, 'grant must not launch a session');
  console.log('PASS UI detects and registers the chosen browser, configures its website and allocates user + browser + website');
  viewer = await targetPage(viewerControl, grant.accessUrl);
  hostProfile = join(root, 'browsers', host.id, 'profile');
  const frame = async (page = viewer, url = grant.accessUrl) => {
    await page.command('Page.bringToFront');
    await waitFor(() => page.evaluate("document.querySelector('#video')?.videoWidth > 0 && document.querySelector('#placeholder').hidden"), 'viewer did not decode a frame', 60000);
    const count = await page.evaluate("document.querySelector('#video').getVideoPlaybackQuality().totalVideoFrames");
    await waitFor(() => page.evaluate(`document.querySelector('#video').getVideoPlaybackQuality().totalVideoFrames > ${count + 2}`), 'video stopped after its first frame', 15000);
    assert.equal(await page.evaluate('location.href'), url, 'durable URL must stay in the address bar');
  };
  const reloadViewer = async () => {
    await viewer.evaluate('globalThis.__smokeOldDocument = true');
    await viewer.command('Page.reload', {ignoreCache:true});
    await waitFor(() => viewer.evaluate("!globalThis.__smokeOldDocument && document.readyState === 'complete'"), 'viewer did not reload');
  };
  await frame();
  // The real launch must deliver video before diagnostics connect to the host.
  hostControl = await debug(hostProfile);
  const checkHostPages = async (urls = [resource.url]) => {
    await waitFor(async () => {
      const pages = (await hostControl.command('Target.getTargets')).targetInfos.filter(t => t.type === 'page');
      return pages.length === urls.length && urls.every(url => pages.some(t => t.url === url));
    }, 'hosting browser has unexpected or blank pages', 10000);
  };
  await checkHostPages();
  console.log('PASS URL opens a fresh profile, binds the extension and decodes video without enrollment or clicks');
  hostControl?.socket.close();
  hostControl = await debug(hostProfile);
  const hostTab = async () => waitFor(async () => (await hostControl.command('Target.getTargets')).targetInfos.find(t => t.type === 'page' && t.url === resource.url), 'host tab missing');
  let tab = await hostTab();
  let source = await hostControl.attach(tab.targetId);
  await source.evaluate("localStorage.setItem('smoke-persistence','retained')");
  // Detach the test debugger before resuming production capture.
  await hostControl.command('Target.detachFromTarget', {sessionId: source.sessionId}).catch(() => {});
  await hostControl.command('Target.closeTarget', {targetId: tab.targetId});
  await delay(300);
  await reloadViewer();
  await frame();
  hostControl.socket.close();
  hostControl = await debug(hostProfile);
  await checkHostPages();
  console.log('PASS closing the managed tab then refreshing the SAME URL recreates the resource');
  await hostControl.command('Browser.close').catch(() => {});
  hostControl.socket.close(); hostControl = null;
  await delay(800);
  await reloadViewer();
  await frame();
  hostControl?.socket.close();
  hostControl = await debug(hostProfile);
  await checkHostPages();
  tab = await hostTab(); source = await hostControl.attach(tab.targetId);
  assert.equal(await source.evaluate("localStorage.getItem('smoke-persistence')"), 'retained');
  await hostControl.command('Target.detachFromTarget', {sessionId: source.sessionId}).catch(() => {});
  console.log('PASS closing the entire hosting browser then refreshing the SAME URL relaunches it and retains site storage');
  const extensions = (await hostControl.command('Extensions.getExtensions')).extensions;
  const managedExtension = extensions.find(e => e.path.replaceAll('\\','/').includes(`/browsers/${host.id}/extension`));
  assert.ok(managedExtension, 'the dedicated managed extension must exist');
  const settingsTarget = await hostControl.command('Target.createTarget', {url:'chrome://extensions/',hidden:true,background:true});
  const settings = await hostControl.attach(settingsTarget.targetId);
  await waitFor(() => settings.evaluate("Boolean(chrome.developerPrivate?.updateProfileConfiguration)"), 'extension settings unavailable');
  await settings.evaluate(`(async()=>{await chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:false});await chrome.management.setEnabled(${JSON.stringify(managedExtension.id)},false)})()`,true);
  await hostControl.command('Target.closeTarget',{targetId:settingsTarget.targetId});
  await hostControl.command('Browser.close').catch(() => {});
  hostControl.socket.close(); hostControl=null;
  await delay(800);
  await reloadViewer();
  await frame();
  hostControl=await debug(hostProfile);
  await checkHostPages();
  assert.equal((await hostControl.command('Extensions.getExtensions')).extensions.find(e=>e.id===managedExtension.id)?.enabled,true);
  console.log('PASS an existing profile with developer mode off repairs its disabled managed extension and restores video');
  await stopProcess(serverProcess);
  await startServer();
  await reloadViewer();
  await frame();
  hostControl.socket.close();
  hostControl = await debug(hostProfile);
  await checkHostPages();
  assert.equal((await api('/api/manage/state')).resources.find(r => r.id === resource.id).accessLinks[0].url, grant.accessUrl);
  console.log('PASS server restart retains grants and the SAME URL reconnects with decoded video');
  const secondResource = await api(`/api/manage/browsers/${host.id}/sites`, {name:'第二个工作台', url:origin+'/test-page?second=1', capacity:1});
  const secondGrant = await api('/api/manage/grants', {userId:user.id,browserId:host.id,siteId:secondResource.id});
  const secondViewer = await targetPage(viewerControl,secondGrant.accessUrl);
  await frame(secondViewer,secondGrant.accessUrl);
  await frame();
  await checkHostPages([resource.url, secondResource.url]);
  await viewerControl.command('Target.closeTarget',{targetId:secondViewer.targetId});
  await frame();
  console.log('PASS two resources in the same browser deliver continuous frames independently');
  console.log('PASS initial launch and tab/browser/server recovery create only assigned pages, with no blank windows');
  // Admin UI works over HTTP and provides the durable URL.
  await adminPage.command('Page.bringToFront');
  await adminPage.evaluate("document.querySelector('#refresh').click()");
  await waitFor(() => adminPage.evaluate("!document.querySelector('#app-view').hidden && document.querySelectorAll('.access-link input').length > 0"), 'admin links missing');
  assert.equal(await adminPage.evaluate("document.querySelector('.access-link input').value"), grant.accessUrl);
  await adminPage.evaluate(`Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true});document.execCommand=command=>{globalThis.__copied=document.querySelector('.copy-buffer')?.value;return command==='copy';};document.querySelector('.access-link button').click();`);
  assert.equal(await adminPage.evaluate('globalThis.__copied'),grant.accessUrl,'HTTP clipboard fallback must select the correct URL');
  await adminPage.evaluate("document.querySelector('[data-tab=browsers]').click();const editor=document.querySelector('.site-edit');editor.open=true;editor.querySelector('[name=name]').value='Unsaved draft';");
  await delay(5500);
  assert.equal(await adminPage.evaluate("document.querySelector('.site-edit[open] [name=name]')?.value"),'Unsaved draft','polling must preserve an open editor');
  await adminPage.evaluate("document.querySelector('.site-edit[open]').open=false");
  await adminPage.command('Emulation.setDeviceMetricsOverride', {width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  await mkdir(resolve('.local'),{recursive:true});
  const desktop = await adminPage.command('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
  await writeFile(resolve('.local/local-access-admin.png'),Buffer.from(desktop.data,'base64'));
  await adminPage.evaluate("document.querySelector('[data-tab=grants]').click()");
  const grantsImage = await adminPage.command('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
  await writeFile(resolve('.local/browser-grants.png'),Buffer.from(grantsImage.data,'base64'));
  await adminPage.evaluate("document.querySelector('[data-tab=browsers]').click()");
  await adminPage.command('Emulation.setDeviceMetricsOverride', {width:390,height:844,deviceScaleFactor:1,mobile:true});
  for (const tab of ['grants','users','browsers']) {
    await adminPage.evaluate(`document.querySelector('[data-tab=${tab}]').click()`);
    assert.equal(await adminPage.evaluate('document.documentElement.scrollWidth <= innerWidth'), true, `mobile ${tab} overflow`);
  }
  const mobile = await adminPage.command('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});
  await writeFile(resolve('.local/local-access-admin-mobile.png'),Buffer.from(mobile.data,'base64'));
  console.log('PASS admin UI exposes the URL, preserves unsaved edits and fits desktop/mobile widths');
  await adminPage.evaluate("document.querySelector('[data-tab=grants]').click();globalThis.confirm=()=>true;document.querySelector('.grant-card .danger').click()");
  await waitFor(() => adminPage.evaluate("document.querySelector('#created-link').hidden && !document.querySelector('#created-url').value && document.querySelectorAll('#grants-list .grant-card').length === 1"), 'revoked link remains visible in the admin UI');
  await reloadViewer();
  await waitFor(() => viewer.evaluate("/收回|无效/.test(document.querySelector('#status').textContent)"), 'revoked URL still active');
  console.log('PASS revoking through the UI clears the copied link, invalidates the URL and disconnects its session');
} catch (error) {
  console.error('viewer', await viewer?.evaluate("({status:document.querySelector('#status')?.textContent, width:document.querySelector('#video')?.videoWidth})").catch(() => null));
  const state = await api('/api/manage/state').catch(() => null);
  console.error(JSON.stringify({hosts: state?.hosts?.map(h => ({name:h.name,online:h.online,lastLaunchAt:h.lastLaunchAt})), assignments: state?.assignments?.map(a => ({status:a.status,error:a.error})), stderr}));
  if (!hostControl && hostProfile) hostControl = await debug(hostProfile).catch(() => null);
  if (hostControl) {
    const targets = (await hostControl.command('Target.getTargets').catch(() => ({}))).targetInfos || [];
    console.error('host targets', targets.map(t => ({type:t.type, url:t.url.split('#')[0]})));
    for (const t of targets.filter(t => t.url.endsWith('/offscreen.html'))) {
      const offscreen = await hostControl.attach(t.targetId);
      const proto = await offscreen.command('Runtime.evaluate', {expression:'RTCPeerConnection.prototype'});
      const peers = await offscreen.command('Runtime.queryObjects', {prototypeObjectId:proto.result.objectId});
      const stats = await offscreen.command('Runtime.callFunctionOn', {objectId:peers.objects.objectId, functionDeclaration:`async function(){return Promise.all(this.map(async p=>({state:p.connectionState,tracks:p.getSenders().map(s=>s.track&&({state:s.track.readyState,muted:s.track.muted,settings:s.track.getSettings()})),stats:[...(await p.getStats()).values()].filter(s=>['outbound-rtp','media-source'].includes(s.type))})))}`, awaitPromise:true, returnByValue:true});
      console.error('offscreen stats', JSON.stringify(stats.result?.value));
    }
    for (const t of targets.filter(t => t.type === 'service_worker' && t.url.endsWith('/worker.js'))) {
      const popup = await targetPage(hostControl, t.url.replace('/worker.js', '/popup.html'));
      await waitFor(() => popup.evaluate('Boolean(globalThis.chrome?.runtime?.sendMessage)'), 'popup unavailable', 5000).catch(() => {});
      console.error('worker status', JSON.stringify(await popup.evaluate(`(async()=>{const r=await chrome.runtime.sendMessage({target:'worker',command:'status',tabId:0});return {ok:r.ok,managed:r.value?.managed,sessions:r.value?.sessions?.map(s=>({status:s.status,stats:s.stats,capture:s.capture}))}})()`).catch(e => e.message)));
    }
  }
  throw error;
} finally {
  await stopProcess(serverProcess);
  if (!hostControl && hostProfile) hostControl = await debug(hostProfile).catch(() => null);
  for (const control of [hostControl, viewerControl]) { await control?.command('Browser.close').catch(() => {}); control?.socket.close(); }
  await stopProcess(viewerProcess);
  if (root.startsWith(join(tmpdir(), 'swm-local-access-'))) await removeDirectory(root);
}
