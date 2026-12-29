import { degradationPreference, serverOrigin } from './core.js';
const $ = id => document.getElementById(id);
let busy = false, tabId, currentState = {}, listSignature = '';
let managedPending = null;
const statusText = status => ({ starting: '正在准备…', waiting: '等待接收者', connecting: '正在连接…', connected: '已连接', stopping: '正在结束…' })[status] || status;
const managedStateText = state => ({ created: '正在打开标签页', active: '运行中', attention: '等待重试', failed: '启动失败', releasing: '正在释放' })[state] || state;
async function request(command, extra = {}) {
  const response = await chrome.runtime.sendMessage({ target: 'worker', command, tabId, ...extra });
  if (!response?.ok) throw new Error(response?.error || '扩展不可用。'); return response.value;
}
function render(state) {
  currentState = state; renderSessions(state.sessions || []);
  const managed = state.managed || {};
  const jobs = managed.jobs || [];
  managedPending = jobs.find(job => job.state === 'attention') || null;
  $('managed-status').textContent = managed.error || (managedPending ? managedPending.error : managed.configured ? '本机托管浏览器已绑定，正在自动接收分配。' : '等待本机服务自动绑定。');
  $('managed-authorize').hidden = true;
  $('managed-list').replaceChildren();
  $('managed-list').hidden = jobs.length === 0;
  for (const job of jobs) {
    const row = document.createElement('li');
    const title = document.createElement('strong'); title.textContent = `任务 ${job.assignmentId.slice(0, 10)}`;
    const status = document.createElement('span'); status.className = 'muted'; status.textContent = managedStateText(job.state);
    row.append(title, status);
    if (job.error) { const error = document.createElement('p'); error.textContent = job.error; row.append(error); }
    $('managed-list').append(row);
  }
  $('setup').hidden = state.active; $('session').hidden = !state.active;
  $('start').disabled = busy || state.busy || !Number.isInteger(tabId);
  $('copy').disabled = busy || !state.active || !state.invite;
  $('stop').disabled = !state.active;
  if (!state.active) { if (!busy) $('message').textContent = state.busy ? '当前标签页正在结束分享…' : state.reason || ''; return; }
  $('title').textContent = state.title;
  $('state').textContent = ({ starting: '正在准备…', waiting: '分享已开始，等待对方打开链接', connecting: '对方正在连接…', connected: '已连接 · 对方正在使用共享页面' })[state.status] || state.status;
  $('invite').value = state.invite;
  $('quality').textContent = ({ balanced: '视频策略：平衡', 'maintain-framerate': '视频策略：流畅优先', 'maintain-resolution': '视频策略：清晰优先' })[state.degradationPreference] || '';
  const m = state.stats;
  $('metrics').textContent = m ? ['实时', m.fps != null ? `${m.fps} fps` : '', m.bitrateMbps != null ? `${m.bitrateMbps} Mbps` : '',
    m.rttMs != null ? `RTT ${m.rttMs} ms` : '', m.qualityLimitationReason && m.qualityLimitationReason !== 'none' ? `限制 ${m.qualityLimitationReason}` : '',
    m.codec || ''].filter(Boolean).join(' · ') : '';
}
function renderSessions(sessions) {
  const signature = JSON.stringify(sessions.map(s => [s.sessionId, s.tabId, s.title, s.status, s.invite]));
  if (signature === listSignature) return; listSignature = signature;
  $('sharing-count').textContent = String(sessions.length);
  $('sharing-list').replaceChildren(); $('sharing').hidden = sessions.length === 0;
  for (const s of sessions) {
    const row = document.createElement('li'); row.dataset.tabId = String(s.tabId);
    const title = document.createElement('strong'); title.textContent = (s.tabId === tabId ? '当前页 · ' : '') + s.title;
    const status = document.createElement('span'); status.className = 'muted'; status.textContent = statusText(s.status);
    const copy = document.createElement('button'); copy.textContent = '复制链接'; copy.disabled = !s.invite;
    copy.onclick = () => action(async () => {
      await navigator.clipboard.writeText(s.invite); $('message').textContent = '此标签页的链接已复制。';
    });
    const stop = document.createElement('button'); stop.textContent = '结束此页'; stop.disabled = !s.active;
    stop.onclick = () => action(async () => {
      await request('stop', { tabId: s.tabId, sessionId: s.sessionId }); return request('status');
    });
    row.append(title, status, copy, stop); $('sharing-list').append(row);
  }
}
async function refresh() { if (!busy) { try { render(await request('status')); } catch (e) { $('message').textContent = e.message; } } }
async function action(fn) {
  if (busy) return; busy = true; $('message').textContent = '';
  document.querySelectorAll('button:not(#stop)').forEach(b => b.disabled = true);
  try { const state = await fn(); if (state) render(state); }
  catch (e) { $('message').textContent = e.message; }
  finally {
    busy = false; listSignature = '';
    const message = $('message').textContent; render(currentState); $('message').textContent = message;
  }
}
$('start').onclick = () => action(async () => {
  const server = serverOrigin($('server').value.trim()), url = new URL(server);
  const granted = await chrome.permissions.request({ origins: [`${url.protocol}//${url.hostname}/*`] });
  if (!granted) throw new Error('浏览器未允许连接配对服务。');
  const admin = $('admin').value.trim();
  const preference = degradationPreference($('degradation').value);
  await chrome.storage.local.set({ server, degradationPreference: preference }); await chrome.storage.session.set({ admin });
  return request('start', { server, admin, tabId, degradationPreference: preference });
});
$('stop').onclick = async () => { try { render(await request('stop', { sessionId: currentState.sessionId })); } catch (e) { $('message').textContent = e.message; } };
$('copy').onclick = () => action(async () => {
  try { await navigator.clipboard.writeText($('invite').value); $('message').textContent = '链接已复制。'; }
  catch { $('invite').focus(); $('invite').select(); document.execCommand('copy'); $('message').textContent = '链接已选中，可按 Ctrl+C 复制。'; }
});
const [config, secret, tabs] = await Promise.all([chrome.storage.local.get(['server', 'degradationPreference']), chrome.storage.session.get('admin'), chrome.tabs.query({ active: true, currentWindow: true })]);
if (config.server) $('server').value = config.server;
$('degradation').value = config.degradationPreference || 'balanced';
if (secret.admin) $('admin').value = secret.admin;
tabId = tabs[0]?.id;
$('current-tab').textContent = tabs[0]?.title || '当前标签页';
await refresh(); setInterval(refresh, 900);
