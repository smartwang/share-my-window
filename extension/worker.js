import { InputGate, degradationPreference, serverOrigin, pageOrigin } from './core.js';
import { ManagedHost } from './managed-host.js';
import { openManagedTab, cleanStartupTabs } from './managed-tabs.js';
import { PageController } from './page-control.js';

// One reservation per tab, retained until all asynchronous cleanup has finished.
const sessions = new Map(), tabs = new Map(), reasons = new Map();
const popupUrl = chrome.runtime.getURL('popup.html');
const engineUrl = chrome.runtime.getURL('offscreen.html');
const live = s => Boolean(s && !s.ended && sessions.get(s.id) === s);
const alive = s => { if (!live(s)) throw new Error('共享已结束。'); };
const cdp = (s, method, params = {}) => chrome.debugger.sendCommand({ tabId: s.tabId }, method, params);
const badge = (tabId, text) => chrome.action.setBadgeText({ tabId, text }).catch(() => {});
const engine = async (s, command, extra = {}) => {
  const response = await chrome.runtime.sendMessage({ target: 'offscreen', sessionId: s.id, command, ...extra });
  if (!response?.ok) throw new Error(response?.error || '媒体引擎不可用。'); return response.value;
};
let documentOpen = false, documentChain = Promise.resolve(), storageChain = Promise.resolve();
function documentOperation(operation) {
  const task = documentChain.catch(() => {}).then(operation); documentChain = task; return task;
}
function ensureDocument() {
  return documentOperation(async () => {
    if (documentOpen) return;
    await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['USER_MEDIA', 'WEB_RTC', 'BLOBS', 'CLIPBOARD', 'IFRAME_SCRIPTING'],
      justification: 'Maintain independent shared tabs and decode explicitly pasted clipboard images.' });
    documentOpen = true;
  });
}
function persist() {
  const task = storageChain.catch(() => {}).then(() => chrome.storage.session.set({ activeTabIds: [...tabs.keys()] }));
  storageChain = task; return task;
}
async function recover() {
  const [saved, legacy] = await Promise.all([chrome.storage.session.get('activeTabIds'), chrome.storage.session.get('activeTabId')]);
  const ids = new Set([...(Array.isArray(saved.activeTabIds) ? saved.activeTabIds : []), legacy.activeTabId].filter(Number.isInteger));
  for (const tabId of ids) {
    for (const [method, params] of [['Emulation.clearDeviceMetricsOverride', {}], ['Emulation.setFocusEmulationEnabled', { enabled: false }], ['Page.setInterceptFileChooserDialog', { enabled: false }]]) {
      await chrome.debugger.sendCommand({ tabId }, method, params).catch(() => {});
    }
    await chrome.debugger.detach({ tabId }).catch(() => {}); await badge(tabId, '');
  }
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) await chrome.offscreen.closeDocument();
  await chrome.storage.session.remove('activeTabId'); await chrome.storage.session.remove('activeTabIds');
  await chrome.action.setBadgeText({ text: '' }).catch(() => {});
}
const ready = recover();
let managedConfigValue = null;
async function managedConfig() {
  // A server-owned copy includes the binding; manual installations retain storage configuration.
  try {
    const response = await fetch(chrome.runtime.getURL('managed-config.json'), { cache: 'no-store' });
    if (response.ok) {
      const value = await response.json();
      if (value.server && /^[a-f0-9]{64}$/.test(value.hostId) && /^[a-f0-9]{64}$/.test(value.hostToken)) {
        return { server: serverOrigin(value.server), hostId: value.hostId, hostToken: value.hostToken, noAuth: value.noAuth === true,
          startupUrl: `${serverOrigin(value.server)}/managed-start#${value.hostId}` };
      }
    }
  } catch {}
  const v = await chrome.storage.local.get(['managedServer', 'managedHostId', 'managedHostToken', 'managedNoAuth']);
  if (!v.managedServer || (!v.managedNoAuth && !v.managedHostToken) || (v.managedNoAuth && !v.managedHostId)) return null;
  return { server: serverOrigin(v.managedServer), hostId: v.managedHostId, hostToken: v.managedHostToken || '', noAuth: Boolean(v.managedNoAuth) };
}
function managedHeaders(config) {
  return config.noAuth ? { 'x-swm-host-id': config.hostId } : { Authorization: `Bearer ${config.hostToken}` };
}
async function managedRequest(config, path, body) {
  const response = await fetch(config.server + path, { method: body ? 'POST' : 'GET', cache: 'no-store',
    headers: { ...managedHeaders(config), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(8000) });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || `管理服务请求失败（HTTP ${response.status}）`);
  return value;
}
const managedHost = new ManagedHost({
  poll: (config, windows) => managedRequest(config, '/api/manage/hosts/poll', { windows }),
  result: (config, command, result) => managedRequest(config, '/api/manage/hosts/result', { commandId: command.id, assignmentId: command.assignmentId, ...result }),
  inspect: tabId => chrome.tabs.get(tabId).catch(() => null),
  windows: async managedJobs => {
    const byTab = new Map(managedJobs.filter(job => Number.isInteger(job.tabId)).map(job => [job.tabId, job]));
    const windows = await chrome.windows.getAll({ populate: true });
    return windows
      .filter(window => window.type === 'normal' && Number.isInteger(window.id))
      .flatMap(window => {
        const tabs = Array.isArray(window.tabs) ? window.tabs : [];
        const active = tabs.find(tab => tab.active) || tabs[0];
        const managedTabs = tabs.filter(tab => byTab.has(tab.id));
        if (!managedTabs.length) return [{
          windowId: window.id,
          tabId: Number.isInteger(active?.id) ? active.id : null,
          assignmentId: null,
          title: active?.title || '',
          url: active?.url || active?.pendingUrl || '',
          state: 'unmanaged',
          tabCount: tabs.length,
        }];
        return managedTabs.map(tab => {
          const managed = byTab.get(tab.id);
          return {
            windowId: window.id,
            tabId: tab.id,
            assignmentId: managed.assignmentId,
            title: tab.title || '',
            url: tab.url || tab.pendingUrl || '',
            state: managed.state,
            tabCount: tabs.length,
          };
        });
      });
  },
  create: async (url, config, assignmentId, onBound) => {
    const requested = new URL(url);
    const opened = await openManagedTab(chrome, requested.href, config.startupUrl, onBound);
    for (let attempt = 0; attempt < 40; attempt++) {
      const current = await chrome.tabs.get(opened.tab.id);
      if (typeof current.url === 'string' && /^https?:\/\//i.test(current.url)) return current;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error(`标签页未完成导航：${requested.href}`);
  },
  persist: jobs => chrome.storage.session.set({ managedJobs: jobs }),
  close: async tabId => {
    managedHost.ignoreTab(tabId);
    await stop(tabs.get(tabId), '后台回收托管页');
    await chrome.tabs.remove(tabId).catch(error => { if (!/No tab|Invalid tab/i.test(error.message)) throw error; });
  },
  focus: async windowId => {
    await chrome.windows.update(windowId, { focused: true });
  },
  start: async (tabId, config, assignmentId) => {
    await start({ tabId, server: config.server, admin: config.hostToken, managedAssignmentId: assignmentId, managedNoAuth: config.noAuth, managedHostId: config.hostId });
    return tabs.get(tabId).room;
  },
});
const managedReady = ready.then(async () => {
  const saved = await chrome.storage.session.get('managedJobs');
  await managedHost.restore(saved.managedJobs);
});
async function managedPoll() {
  await managedReady;
  managedConfigValue = await managedConfig();
  if (managedConfigValue) {
    await managedHost.poll(managedConfigValue);
    await cleanStartupTabs(chrome, managedConfigValue.startupUrl,
      managedHost.snapshot().filter(job => job.state === 'active').map(job => job.tabId));
  }
}
if (chrome.alarms) {
  chrome.alarms.create('managed-poll', { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'managed-poll') void managedPoll().catch(() => {}); });
}
let managedPollTimer = null;
function scheduleManagedPoll() {
  clearTimeout(managedPollTimer);
  managedPollTimer = setTimeout(() => {
    void managedPoll().catch(() => {}).finally(scheduleManagedPoll);
  }, 2000);
  managedPollTimer.unref?.();
}
scheduleManagedPoll();
void managedPoll().catch(() => {});
function summary(s) {
  return { active: !s.ended, busy: s.initializing || s.ended, sessionId: s.id, tabId: s.tabId,
    title: s.title, origin: s.origin, status: s.ended ? 'stopping' : s.status,
    degradationPreference: s.degradationPreference, stats: s.stats || null, capture: s.captureProgress || null,
    invite: s.room && !s.ended ? `${s.server}/#room=${s.room.room}&token=${s.room.viewerToken}` : '' };
}
const SCREENCAST_OPTIONS = Object.freeze({
  format: 'jpeg',
  quality: 92,
  maxWidth: 3840,
  maxHeight: 3840,
  everyNthFrame: 1,
});
function stopManagedCapture(s) {
  const loop = s.captureLoop;
  if (!loop) return;
  s.captureLoop = null;
  loop.stop();
}
async function syncManagedCapture(s) {
  if (!live(s) || !s.captureLoop) return;
  if (s.status === 'waiting' || s.viewerHidden) s.captureLoop.pause();
  else await s.captureLoop.resume().catch(() => {});
}
async function startManagedCapture(s) {
  let stopped = false, paused = false, first = true, resolveFirst, rejectFirst, failures = 0;
  let processing = false, pending = null, dropped = 0;
  const firstFrame = new Promise((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });
  const ack = sessionId => {
    if (sessionId == null) return;
    void cdp(s, 'Page.screencastFrameAck', { sessionId }).catch(() => {});
  };
  const loop = {
    get paused() { return paused; },
    pause() {
      if (stopped || paused) return;
      paused = true;
      if (pending) { ack(pending.sessionId); pending = null; }
      if (s.captureProgress) s.captureProgress.step = 'paused';
      void cdp(s, 'Page.stopScreencast').catch(() => {});
    },
    async resume() {
      if (stopped || !paused || !live(s)) return;
      paused = false;
      if (s.captureProgress) s.captureProgress.step = 'screencast';
      await cdp(s, 'Page.startScreencast', SCREENCAST_OPTIONS);
      if (stopped || paused) void cdp(s, 'Page.stopScreencast').catch(() => {});
    },
    stop() {
      stopped = true;
      paused = false;
      s.captureHandler = null;
      if (pending) { ack(pending.sessionId); pending = null; }
      void cdp(s, 'Page.stopScreencast').catch(() => {});
      if (first) rejectFirst(new Error('共享已取消。'));
    },
  };
  s.captureLoop = loop;
  s.captureProgress = { frames: 0, dropped: 0, step: 'starting', error: '' };
  const processFrame = async params => {
    if (stopped || paused || !live(s)) return;
    try {
      s.captureProgress.step = 'publish';
      await engine(s, 'frame', { data: params.data, mimeType: 'image/jpeg' });
      s.captureProgress.frames++;
      s.captureProgress.dropped = dropped;
      failures = 0;
      s.captureProgress.step = 'waiting';
      s.captureProgress.error = '';
      if (first) { first = false; resolveFirst(); }
    } catch (error) {
      failures++;
      s.captureProgress.error = error.message;
      if (first) { first = false; rejectFirst(new Error(`无法捕获托管页面：${error.message}`)); return; }
    }
  };
  const drainFrames = async () => {
    if (processing) return;
    processing = true;
    try {
      while (!stopped && !paused && live(s) && pending) {
        const current = pending;
        pending = null;
        // Ack once publishing starts so Chromium can encode the next frame in
        // parallel while offscreen decodes and draws the current one. A frame
        // arriving mid-publish remains un-acked in `pending` until picked up
        // or superseded, preserving natural backpressure without backlog.
        ack(current.sessionId);
        await processFrame(current);
      }
    } finally {
      processing = false;
      if (!stopped && !paused && live(s) && pending) void drainFrames();
    }
  };
  s.captureHandler = params => {
    if (stopped || paused || !live(s)) {
      ack(params.sessionId);
      return Promise.resolve();
    }
    if (pending) {
      ack(pending.sessionId);
      dropped++;
      s.captureProgress.dropped = dropped;
    }
    pending = params;
    return drainFrames();
  };
  s.captureProgress.step = 'screencast';
  await cdp(s, 'Page.startScreencast', SCREENCAST_OPTIONS);
  let timeoutId;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error('托管页面在 10 秒内没有产生画面。')), 10000);
  });
  try {
    await Promise.race([firstFrame, timeoutPromise]);
  } catch (error) {
    loop.stop();
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}
function view(tabId) {
  const s = tabs.get(tabId);
  return { ...(s ? summary(s) : { active: false, busy: false, tabId, reason: reasons.get(tabId) || '' }),
    managed: { configured: Boolean(managedConfigValue), ...managedHost.status() },
    sessions: [...sessions.values()].map(summary) };
}
async function start(message) {
  if (!Number.isInteger(message.tabId)) throw new Error('没有可共享的标签页。');
  if (tabs.has(message.tabId)) throw new Error('此标签页已有共享正在运行或清理。');
  if (sessions.size >= 32) throw new Error('同时分享的标签页数量已达上限。');
  const server = serverOrigin(message.server), admin = message.admin;
  if (!message.managedNoAuth && (!admin || admin.length < 32)) {
    const configResponse = await fetch(server + '/api/manage/config', { signal: AbortSignal.timeout(8000) });
    const config = await configResponse.json();
    if (!config.noAuth) throw new Error('请填写服务控制台中的连接令牌。');
    message.managedNoAuth = true;
  }
  const preference = degradationPreference(message.degradationPreference || 'balanced');
  const s = { id: crypto.randomUUID(), tabId: message.tabId, title: '共享标签页', origin: '', server,
    degradationPreference: preference, gate: new InputGate(), status: 'starting', room: null,
    managedAssignmentId: typeof message.managedAssignmentId === 'string' ? message.managedAssignmentId : null,
    managedNoAuth: Boolean(message.managedNoAuth), managedHostId: message.managedHostId || null,
    attached: false, viewerHidden: false, queue: [], drain: null, stats: null, ended: false, initializing: true };
  sessions.set(s.id, s); tabs.set(s.tabId, s); reasons.delete(s.tabId);
  s.startTask = begin(s, admin);
  try { await s.startTask; alive(s); return view(s.tabId); }
  catch (error) { await stop(s, error.message); throw error; }
  finally { s.initializing = false; }
}
async function waitForPage(tabId, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let lastUrl = '';
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId);
    const value = typeof tab.url === 'string' && tab.url
      ? tab.url
      : typeof tab.pendingUrl === 'string' ? tab.pendingUrl : '';
    lastUrl = value;
    try {
      pageOrigin(value);
      return { tab, url: value };
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`托管页面地址尚未就绪${lastUrl ? `（当前地址：${lastUrl}）` : ''}，请检查网络后重试。`);
}
async function begin(s, admin) {
  const loaded = await waitForPage(s.tabId); alive(s);
  const tab = loaded.tab;
  s.title = tab.title || s.title; s.origin = loaded.url ? pageOrigin(loaded.url) : '';
  const managed = Boolean(s.managedAssignmentId);
  if (managed) {
    await chrome.debugger.attach({ tabId: s.tabId }, '1.3'); s.attached = true; alive(s);
  }
  await ensureDocument(); alive(s);
  if (!managed) {
    let streamId;
    try { streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: s.tabId }); }
    catch (error) { error.needsAttention = true; throw error; }
    alive(s);
    await engine(s, 'capture', { streamId, width: tab.width, height: tab.height,
      degradationPreference: s.degradationPreference }); alive(s);
  }
  await persist(); alive(s);
  if (!managed) await chrome.debugger.attach({ tabId: s.tabId }, '1.3').then(() => { s.attached = true; }); alive(s);
  s.page = new PageController((method, params) => cdp(s, method, params), async payload => {
    if (!live(s)) return;
    if (payload.type === 'viewport') s.viewport = payload;
    await engine(s, payload.type === 'viewport' ? 'resize' : 'feedback', { payload });
  }, () => live(s));
  await s.page.initialize(); alive(s);
  if (managed) {
    await engine(s, 'capture', { source: 'debugger', width: tab.width, height: tab.height,
      degradationPreference: s.degradationPreference, captureMode: 'canvas' }); alive(s);
    await startManagedCapture(s); alive(s);
  }
  let response;
  try {
    const headers = s.managedNoAuth
      ? (s.managedHostId ? { 'x-swm-host-id': s.managedHostId } : {})
      : { Authorization: `Bearer ${admin}` };
    response = await fetch(s.server + '/api/rooms', { method: 'POST', credentials: 'omit', cache: 'no-store',
      headers, signal: AbortSignal.timeout(8000) });
  } catch { throw new Error(`无法连接 ${s.server}。请确认服务已启动、浏览器代理已对该 IP 直连。`); }
  if (!response.ok) throw new Error(`连接服务失败（HTTP ${response.status}），请检查地址与连接令牌。`);
  const room = await response.json();
  if (room.publicOrigin !== s.server || !['room', 'hostToken', 'viewerToken'].every(key => /^[a-f0-9]{64}$/.test(room[key]))
    || !Number.isFinite(room.expiresAt) || room.expiresAt < 0 || room.expiresAt > 0 && room.expiresAt <= Date.now()) throw new Error('服务返回了无效的分享链接。');
  s.room = room; alive(s);
  if (room.inputProtocol !== 2 || room.sessionProtocol !== 1) throw new Error('服务端版本过旧，请升级并重启 share-my-window 服务后再分享。');
  await engine(s, 'connect', { server: s.server, room }); alive(s);
  if (s.status === 'starting') s.status = 'waiting';
  await syncManagedCapture(s);
  if (room.expiresAt) s.expiry = setTimeout(() => void stop(s, '共享已结束。'), room.expiresAt - Date.now());
  await badge(s.tabId, s.status === 'waiting' ? 'ON' : 'LIVE');
}
function enqueue(s, raw) {
  if (!live(s)) return;
  const input = s.gate.accept(raw); if (!input) return;
  const last = s.queue.at(-1);
  if (last && (input.kind === 'resize' && last.kind === 'resize'
    || input.kind === 'visibility' && last.kind === 'visibility'
    || input.kind === 'pointer' && input.phase === 'move' && last.kind === 'pointer' && last.phase === 'move')) {
    s.queue[s.queue.length - 1] = input;
  } else if (last && input.kind === 'wheel' && last.kind === 'wheel'
    && last.modifiers === input.modifiers
    && Math.abs(last.dx + input.dx) <= 1500 && Math.abs(last.dy + input.dy) <= 1500) {
    s.queue[s.queue.length - 1] = { ...input, dx: last.dx + input.dx, dy: last.dy + input.dy };
  } else s.queue.push(input);
  if (s.queue.length > 1024) { void stop(s, '输入连接积压，请重新连接。'); return; }
  pump(s);
}
function pump(s) {
  if (s.drain || !live(s) || !s.queue.length) return;
  s.drain = drain(s).finally(() => {
    s.drain = null;
    // Input may arrive after drain's last loop check but before this finalizer.
    pump(s);
  });
}
async function drain(s) {
  while (live(s) && s.queue.length) {
    const input = s.queue.shift();
    if (input.kind === 'clipboard') { await performPaste(s, input); continue; }
    if (!s.gate.current(input)) continue;
    if (input.kind === 'visibility') {
      s.viewerHidden = input.hidden;
      await engine(s, 'visibility', { hidden: input.hidden }).catch(() => {});
      await syncManagedCapture(s);
      continue;
    }
    try { await s.page.dispatch(input); }
    catch (error) {
      if (live(s)) await engine(s, 'feedback', { payload: { type: 'notice', text: `页面暂时无法执行该操作：${error.message}` } }).catch(() => {});
    }
  }
}
function stop(s, reason = '共享已结束。') {
  if (!s) return Promise.resolve();
  if (s.stopTask) return s.stopTask;
  s.ended = true; reasons.set(s.tabId, reason);
  s.gate.setEnabled(false); cancelQueue(s); clearTimeout(s.expiry);
  stopManagedCapture(s);
  s.stopTask = (async () => {
    // Cancel the engine promptly, then wait for late startup resources to settle.
    await engine(s, 'stop', { reason }).catch(() => {});
    await s.startTask?.catch(() => {});
    await cleanup(s, reason);
  })();
  return s.stopTask;
}

function recoverManaged(s) {
  if (!live(s) || !s.managedAssignmentId || !s.room) return Promise.resolve();
  if (s.recoveryTask) return s.recoveryTask;
  s.recoveryTask = (async () => {
    s.status = 'starting';
    s.stats = null;
    stopManagedCapture(s);
    await s.page?.close().catch(() => {});
    s.page = null;
    s.attached = false;
    const tab = await chrome.tabs.get(s.tabId);
    await chrome.debugger.attach({ tabId: s.tabId }, '1.3');
    s.attached = true;
    await ensureDocument();
    s.page = new PageController((method, params) => cdp(s, method, params), async payload => {
      if (!live(s)) return;
      if (payload.type === 'viewport') s.viewport = payload;
      await engine(s, payload.type === 'viewport' ? 'resize' : 'feedback', { payload });
    }, () => live(s));
    await s.page.initialize();
    await engine(s, 'replace-capture', {
      source: 'debugger',
      width: tab.width,
      height: tab.height,
      degradationPreference: s.degradationPreference,
      captureMode: 'canvas',
    });
    await startManagedCapture(s);
    s.status = s.gate.enabled ? 'connected' : 'waiting';
    await syncManagedCapture(s);
    await badge(s.tabId, s.status === 'waiting' ? 'ON' : 'LIVE');
  })().catch(error => {
    if (live(s)) void stop(s, `托管页面连接已中断：${error.message}`);
    throw error;
  }).finally(() => {
    s.recoveryTask = null;
  });
  return s.recoveryTask;
}

async function cleanup(s, reason) {
  stopManagedCapture(s);
  await engine(s, 'stop', { reason }).catch(() => {});
  if (s.drain) await s.drain;
  await s.page?.close().catch(() => {});
  if (s.attached) await chrome.debugger.detach({ tabId: s.tabId }).catch(() => {});
  if (s.room) await fetch(s.server + '/api/rooms/' + s.room.room, { method: 'DELETE', credentials: 'omit',
    headers: { Authorization: `Bearer ${s.room.hostToken}` }, signal: AbortSignal.timeout(3000) }).catch(() => {});
  await badge(s.tabId, '');
  if (tabs.get(s.tabId) === s) tabs.delete(s.tabId);
  sessions.delete(s.id);
  await persist().catch(() => {});
  await documentOperation(async () => {
    if (sessions.size || !documentOpen) return;
    await chrome.offscreen.closeDocument(); documentOpen = false;
  }).catch(() => {});
}
function assertPaste(s, job) {
  if (!live(s) || !s.gate.enabled || s.gate.generation !== job.generation
    || s.clipboardQueued !== job || (s.navigation || 0) !== job.navigation) throw new Error('图片粘贴会话或页面已变化。');
}
function queuePaste(s, message) {
  if (typeof message.jobId !== 'string' || !/^[a-f0-9-]{36}$/.test(message.jobId)
    || !s.gate.enabled || s.gate.generation !== message.generation || s.clipboardQueued
    || s.queue.length >= 1024) throw new Error('图片粘贴事务无效或正在处理中。');
  return new Promise((resolve, reject) => {
    const job = { kind: 'clipboard', jobId: message.jobId, generation: message.generation,
      navigation: s.navigation || 0, resolve, reject, delivered: false };
    s.clipboardQueued = job; s.queue.push(job); pump(s);
  });
}
async function performPaste(s, job) {
  try {
    assertPaste(s, job); s.clipboardActive = job;
    await engine(s, 'clipboard-commit', { jobId: job.jobId, generation: job.generation });
    if (!job.delivered) throw new Error('浏览器未执行图片粘贴。');
    job.resolve();
  } catch (error) { job.reject(error); }
  finally {
    if (s.clipboardActive === job) s.clipboardActive = null;
    if (s.clipboardQueued === job) s.clipboardQueued = null;
  }
}
function activePaste(s, message) {
  const job = s.clipboardActive;
  if (!job || job.jobId !== message.jobId || job.generation !== message.generation || job.delivered) throw new Error('图片粘贴事务已失效。');
  assertPaste(s, job); return job;
}
async function deliverPaste(s, message) {
  const job = activePaste(s, message);
  job.delivered = true;
  await s.page.paste(() => { assertPaste(s, job); });
}
function cancelQueue(s) {
  for (const job of s.queue) if (job.kind === 'clipboard') {
    job.reject(new Error('图片粘贴已取消。'));
    if (s.clipboardQueued === job) s.clipboardQueued = null;
  }
  s.queue.length = 0;
}

async function handle(message, sender) {
  await ready;
  if (sender.id !== chrome.runtime.id) throw new Error('无效的扩展消息。');
  if (sender.url === engineUrl) {
    const s = sessions.get(message.sessionId);
    if (message.command === 'heartbeat') return { alive: live(s) };
    if (!live(s)) throw new Error('共享会话已失效。');
    switch (message.command) {
      case 'capture-id': return chrome.tabCapture.getMediaStreamId({ targetTabId: s.tabId });
      case 'input': enqueue(s, message.raw); break;
      case 'pending':
        s.status = 'connecting'; s.viewerHidden = false; s.stats = null; s.page?.resetSurface?.();
        await syncManagedCapture(s);
        await engine(s, 'gate', { gate: s.gate.setEnabled(false) }); break;
      case 'approved':
        s.status = 'connecting'; s.viewerHidden = false; s.page?.resetSurface?.();
        await syncManagedCapture(s);
        await engine(s, 'gate', { gate: s.gate.setEnabled(true) }); break;
      case 'connected':
        s.status = 'connected';
        await syncManagedCapture(s);
        await badge(s.tabId, 'LIVE'); break;
      case 'waiting':
        s.status = 'waiting'; s.viewerHidden = false; s.stats = null; s.page?.resetSurface?.();
        await syncManagedCapture(s);
        await engine(s, 'gate', { gate: s.gate.setEnabled(false) }); await badge(s.tabId, 'ON'); break;
      case 'stats': s.stats = message.stats || null; break;
      case 'capture-size':
        s.captureSize = { width: message.width, height: message.height };
        if (s.viewport) await engine(s, 'feedback', {
          payload: { ...s.viewport, captureWidth: message.width, captureHeight: message.height },
        });
        break;
      case 'clipboard-paste': return queuePaste(s, message);
      case 'clipboard-ready': activePaste(s, message); break;
      case 'clipboard-deliver': await deliverPaste(s, message); break;
      case 'ended': void stop(s, message.reason || '连接已结束。'); break;
      default: throw new Error('未知媒体消息。');
    }
    return null;
  }
  if (sender.url !== popupUrl) throw new Error('无效的控制面板消息。');
  if (!Number.isInteger(message.tabId)) throw new Error('必须指定当前标签页。');
  switch (message.command) {
    case 'managed-refresh': await managedPoll(); return view(message.tabId);
    case 'managed-authorize':
      await managedPoll();
      await managedHost.authorize(message.tabId);
      return view(message.tabId);
    case 'status': return view(message.tabId);
    case 'start': return start(message);
    case 'stop': {
      const s = tabs.get(message.tabId);
      if (s && s.id !== message.sessionId) throw new Error('分享会话已变化，请刷新面板后重试。');
      await stop(s); return view(message.tabId);
    }
    default: throw new Error('未知命令。');
  }
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.target !== 'worker') return;
  handle(message, sender).then(value => reply({ ok: true, value }), error => reply({ ok: false, error: error.message })); return true;
});
chrome.debugger.onDetach.addListener(source => {
  const s = tabs.get(source.tabId);
  if (!live(s)) return;
  if (s.managedAssignmentId && s.room) {
    void recoverManaged(s).catch(() => {});
  } else {
    void stop(s, '页面调试连接已关闭。');
  }
});
chrome.tabs.onRemoved.addListener(tabId => {
  const s = tabs.get(tabId);
  void stop(s, '原标签页已关闭。').finally(async () => {
    await managedHost.forgetTab(tabId).catch(() => {});
    reasons.delete(tabId);
  });
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  const s = tabs.get(tabId); if (!live(s)) return;
  if (change.title) s.title = change.title;
  if (change.url) { try { s.origin = pageOrigin(change.url); } catch {} }
});
chrome.debugger.onEvent.addListener((source, method, params) => {
  const s = tabs.get(source.tabId);
  if (method === 'Page.screencastFrame') {
    if (live(s) && s.captureHandler) void s.captureHandler(params).catch(() => {});
    return;
  }
  if (!live(s) || !s.page || source.sessionId) return;
  if (method === 'Page.frameNavigated' && !params.frame.parentId) s.navigation = (s.navigation || 0) + 1;
  void (async () => {
    if (method === 'Page.frameNavigated' && !params.frame.parentId) await s.page.navigated();
    else if (method === 'Page.javascriptDialogOpening') await engine(s, 'feedback', { payload: {
      type: 'dialog', dialogType: params.type, message: params.message, defaultPrompt: params.defaultPrompt || '',
    } });
    else if (method === 'Page.fileChooserOpened') await engine(s, 'feedback', { payload: { type: 'notice', text: '当前版本尚未实现远端文件上传，其他操作可继续。' } });
  })().catch(() => {});
});
