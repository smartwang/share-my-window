import { parseInvite, randomTransferId, videoPoint, videoSizeMismatch, validGate } from './viewer-core.js';
import { PROTOCOL_VERSION } from './protocol.js';
import { DirectInput } from './direct-input.js';
import { resolveAccess } from './access.js';
const $ = id => document.getElementById(id);
const video = $('video'), stage = $('stage'), toolbar = $('toolbar');
let context = null, invitation = null, hideTimer, noticeTimer, resizeTimer, geometryRepairTimer;
const INVITE_SESSION_KEY = 'share-my-window-invite';
const inviteHref = invite => `${location.origin}/#room=${invite.room}&token=${invite.token}`;
const sameInvite = (a, b) => Boolean(a && b && a.room === b.room && a.token === b.token);
const accessToken = /^\/access\/([a-f0-9]{64})\/?$/.exec(location.pathname)?.[1];
let accessController = null;
async function openManagedResource() {
  accessController?.abort();
  const controller = new AbortController();
  accessController = controller;
  $('join-form').hidden = true;
  status('正在准备托管资源…');
  try {
    const url = await resolveAccess(accessToken, status, controller.signal);
    if (!controller.signal.aborted) activateInvite(parseInvite(url, location.origin));
  } catch (error) {
    if (!controller.signal.aborted) { status(error.message); $('join-form').hidden = false; }
  }
}
function notice(text) {
  clearTimeout(noticeTimer); $('notice').textContent = text; $('notice').hidden = !text;
  if (text) noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 6500);
}
function status(text) { $('status').textContent = text; $('connection').textContent = text; }
function showToolbar() {
  toolbar.classList.remove('tucked'); clearTimeout(hideTimer);
  hideTimer = setTimeout(() => { if (!toolbar.matches(':hover') && $('placeholder').hidden) toolbar.classList.add('tucked'); }, 1800);
}
const ready = () => Boolean(context && !context.ended && context.gate.enabled && context.channel?.readyState === 'open');
function sendInput(payload) {
  if (!ready()) return false;
  const s = context;
  try {
    if (s.channel.bufferedAmount > 1048576 && payload.kind === 'pointer' && payload.phase === 'move') return false;
    s.channel.send(JSON.stringify({ v: PROTOCOL_VERSION, generation: s.gate.generation, seq: ++s.seq, ...payload })); return true;
  } catch { finish(s, '连接已断开。'); return false; }
}
const MAX_CLIPBOARD_IMAGE = 16 * 1024 * 1024;
async function pasteFile(file) {
  if (!ready()) throw new Error('连接尚未准备好。');
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || !file.size || file.size > MAX_CLIPBOARD_IMAGE) {
    throw new Error('仅支持 16 MB 以内的 PNG/JPEG/WebP 图片。');
  }
  const s = context;
  s.clipboardSend = (s.clipboardSend || Promise.resolve()).catch(() => {}).then(async () => {
    if (context !== s || s.ended) throw new Error('图片剪贴板连接已断开。');
    const channel = s.clipboard;
    if (!channel || channel.readyState !== 'open') throw new Error('图片剪贴板通道尚未准备好。');
    const id = randomTransferId();
    channel.send(JSON.stringify({ type: 'clipboard-start', id, mime: file.type, size: file.size }));
    for (let offset = 0; offset < file.size; offset += 65536) {
      while (channel.bufferedAmount > 1048576) {
        if (channel.readyState !== 'open') throw new Error('图片剪贴板连接已断开。');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      channel.send(await file.slice(offset, Math.min(file.size, offset + 65536)).arrayBuffer());
    }
    channel.send(JSON.stringify({ type: 'clipboard-end', id }));
    notice('图片正在发送到共享页面…');
    return true;
  });
  return s.clipboardSend;
}
const input = new DirectInput({ surface: video, sink: $('keyboard-sink'), send: sendInput, ready, pasteFile, notice,
  point: e => videoPoint(e.clientX, e.clientY, video.getBoundingClientRect(), video.videoWidth, video.videoHeight) });
function sendSize(force = false, repair = false) {
  if (!ready()) return;
  const rect = stage.getBoundingClientRect();
  const scale = Math.min(1, 8192 / Math.max(rect.width, rect.height));
  const size = { kind: 'resize', width: Math.max(16, Math.round(rect.width * scale)), height: Math.max(16, Math.round(rect.height * scale)), dpr: Math.max(.5, Math.min(4, devicePixelRatio || 1)), ...(repair ? { repair: true } : {}) };
  const stamp = JSON.stringify({ kind: 'resize', width: size.width, height: size.height, dpr: size.dpr });
  const acknowledged = context.viewport && ['width', 'height', 'dpr'].every(k => Math.abs(context.viewport[k] - size[k]) < .001);
  if (!force && context.lastSize === stamp && (acknowledged || Date.now() - context.sizeSentAt < 2000)) return;
  if (!repair && context.lastSize !== stamp) {
    context.geometryRepairs = 0;
    context.geometryRepairFailed = false;
  }
  if (sendInput(size)) { context.lastSize = stamp; context.sizeSentAt = Date.now(); }
}
function repairGeometry() {
  if (!context || context.ended) return;
  if (!videoSizeMismatch(context.viewport, video.videoWidth, video.videoHeight)) {
    context.geometryRepairs = 0;
    context.geometryRepairFailed = false;
    return;
  }
  if (context.geometryRepairFailed) return;
  context.geometryRepairs = (context.geometryRepairs || 0) + 1;
  if (context.geometryRepairs > 3) {
    context.geometryRepairFailed = true;
    notice('视频比例与页面不一致，请重新打开分享链接。');
    return;
  }
  context.lastSize = '';
  sendSize(true, true);
}
function scheduleGeometryRepair() {
  clearTimeout(geometryRepairTimer);
  geometryRepairTimer = setTimeout(repairGeometry, 700);
}
function signal(s, message) {
  if (s !== context || s.ended || s.ws?.readyState !== WebSocket.OPEN) throw new Error('连接已断开。');
  s.ws.send(JSON.stringify(message));
}
function scheduleVisibilitySync(s = context) {
  if (!s || s.ended) return;
  clearTimeout(s.visibilityTimer);
  s.visibilityTimer = null;
  if (document.hidden) {
    if (s.sentHidden || s.videoTimer || !video.videoWidth) return;
    s.visibilityTimer = setTimeout(() => {
      s.visibilityTimer = null;
      if (context !== s || s.ended || !document.hidden || s.sentHidden || !ready()) return;
      if (sendInput({ kind: 'visibility', hidden: true })) s.sentHidden = true;
    }, 2000);
    return;
  }
  if (s.sentHidden && ready()) {
    s.sentHidden = false;
    sendInput({ kind: 'visibility', hidden: false });
  }
  if (ready()) { sendSize(); scheduleGeometryRepair(); }
}
function finish(s, reason) {
  if (!s || s.ended) return;
  input.release(); s.ended = true;
  clearTimeout(s.joinTimer); clearTimeout(s.peerTimer); clearTimeout(s.videoTimer); clearTimeout(s.visibilityTimer); clearInterval(s.ping); clearInterval(s.displayPoll); clearTimeout(geometryRepairTimer);
  s.visibilityTimer = null; s.sentHidden = false;
  s.channel?.close(); s.clipboard?.close(); s.pc?.close();
  if (s.ws?.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify({ type: 'end' }));
  s.ws?.close();
  for (const track of video.srcObject?.getTracks() || []) track.stop();
  video.pause(); video.srcObject = null; video.style.cursor = 'default';
  $('page-dialog').close(); $('placeholder').hidden = false; $('join-form').hidden = false;
  $('leave').disabled = true; $('dimensions').textContent = ''; toolbar.classList.remove('tucked');
  status(reason || '共享已结束。');
}
async function makePeer(s, offer) {
  if (s.pc) throw new Error('重复连接协商。');
  const pc = new RTCPeerConnection({ iceServers: [] }); s.pc = pc;
  pc.onicecandidate = event => { try { signal(s, { type: 'signal', kind: 'ice', value: event.candidate?.toJSON() || null }); } catch (e) { finish(s, e.message); } };
  pc.ontrack = event => {
    video.srcObject = event.streams[0] || new MediaStream([event.track]);
    event.track.onended = () => finish(s, '分享者已结束共享。');
    void video.play().catch(() => notice('点击画面开始播放。'));
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') { clearTimeout(s.peerTimer); status('已连接'); showToolbar(); }
    if (['disconnected', 'failed', 'closed'].includes(pc.connectionState)) finish(s, '连接已断开，可刷新页面重新连接。');
  };
  pc.ondatachannel = event => {
    const channel = event.channel;
    if (channel.label === 'clipboard' && !s.clipboard) {
      s.clipboard = channel; channel.binaryType = 'arraybuffer';
      channel.onerror = () => notice('图片剪贴板连接出现错误。');
      return;
    }
    if (channel.label !== 'control' || s.channel) { channel.close(); return; }
    s.channel = channel;
    channel.onopen = () => { s.sentHidden = false; sendSize(true); input.focus(); scheduleVisibilitySync(s); };
    channel.onclose = () => finish(s, '共享连接已断开，可刷新页面重新连接。');
    channel.onerror = () => finish(s, '连接出现错误，可刷新页面重新连接。');
    channel.onmessage = event => {
      try {
        if (typeof event.data !== 'string' || event.data.length > 524288) return;
        const message = JSON.parse(event.data);
        if (message.type === 'gate') {
          if (!validGate(message) || message.generation < s.gate.generation) return;
          if (message.generation !== s.gate.generation) { s.seq = 0; s.sentHidden = false; }
          s.gate = message; sendSize(true); input.focus(); scheduleVisibilitySync(s);
        } else if (message.type === 'surface') input.feedback(message);
        else if (message.type === 'viewport') { s.viewport = message; updateDimensions(); scheduleGeometryRepair(); }
        else if (message.type === 'notice') notice(String(message.text || ''));
        else if (message.type === 'dialog') {
          input.release(); $('dialog-message').textContent = message.message;
          $('dialog-text').hidden = message.dialogType !== 'prompt'; $('dialog-text').value = message.defaultPrompt || '';
          $('dialog-cancel').hidden = message.dialogType === 'alert';
          if (!$('page-dialog').open) $('page-dialog').showModal();
        }
      } catch (e) { notice(e.message); }
    };
  };
  await pc.setRemoteDescription(offer);
  for (const ice of s.ice.splice(0)) await pc.addIceCandidate(ice);
  await pc.setLocalDescription(await pc.createAnswer());
  signal(s, { type: 'signal', kind: 'answer', value: pc.localDescription.toJSON() });
  s.peerTimer = setTimeout(() => finish(s, '画面连接超时，请检查两端网络。'), 25000);
  s.videoTimer = setTimeout(() => {
    if (!s.ended && (!video.videoWidth || !video.videoHeight)) finish(s, '已连接但没有收到视频画面，请重新打开分享链接。');
  }, 8000);
}
async function receive(s, message) {
  if (s.ended) return;
  switch (message.type) {
    case 'joined': clearTimeout(s.joinTimer); status('正在连接共享页面…'); break;
    case 'approved': s.accepted = true; break;
    case 'signal':
      if (!s.accepted) throw new Error('连接尚未准备好。');
      if (message.kind === 'offer') await makePeer(s, message.value);
      else if (message.kind === 'ice') {
        if (s.pc?.remoteDescription) await s.pc.addIceCandidate(message.value);
        else s.ice.push(message.value);
      }
      break;
    case 'pong': s.lastPong = Date.now(); break;
    case 'closed':
      finish(s, message.reason === 'replaced' ? '此连接已被新的浏览器连接替换。' : '分享已结束。'); break;
    case 'error': finish(s, `连接失败：${message.code}。请确认分享链接仍然有效。`); break;
  }
}
function connect(invite) {
  if (context && !context.ended) return;
  try {
    if (typeof RTCPeerConnection === 'undefined') throw new Error('当前浏览器不支持 WebRTC，请使用 Chrome 或 Edge。');
    const s = { ended: false, accepted: false, invite, gate: { enabled: false, generation: 0 }, seq: 0, ice: [], chain: Promise.resolve(), lastPong: Date.now(), sentHidden: false, visibilityTimer: null };
    context = s;
    const url = new URL('/ws', location.origin); url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    s.ws = new WebSocket(url);
    s.ws.onopen = () => {
      signal(s, { type: 'join', role: 'viewer', room: invite.room, token: invite.token, name: '' });
      s.ping = setInterval(() => {
        if (Date.now() - s.lastPong > 45000) { finish(s, '服务已断开。'); return; }
        try { signal(s, { type: 'ping' }); } catch { finish(s, '服务已断开。'); }
      }, 20000);
      s.displayPoll = setInterval(() => { if (!document.hidden) { sendSize(); scheduleGeometryRepair(); } }, 1000);
    };
    s.ws.onmessage = event => {
      try { const message = JSON.parse(event.data); s.chain = s.chain.then(() => receive(s, message)).catch(e => finish(s, e.message)); }
      catch { finish(s, '连接数据错误。'); }
    };
    s.ws.onerror = () => finish(s, '无法连接分享服务，请检查地址和浏览器代理。');
    s.ws.onclose = () => finish(s, '连接已断开，可刷新页面重新连接。');
    s.joinTimer = setTimeout(() => finish(s, '服务连接超时。'), 8000);
    $('join-form').hidden = true; $('leave').disabled = false; status('正在连接共享页面…');
  } catch (e) { status(e.message); $('join-form').hidden = false; }
}
function updateDimensions() {
  $('dimensions').textContent = video.videoWidth ? `${video.videoWidth} × ${video.videoHeight}` : '';
  const v = context?.viewport;
  $('dimensions').title = v ? `页面 ${v.width} × ${v.height} · 采集 ${v.captureWidth || '?'} × ${v.captureHeight || '?'} · 视频 ${video.videoWidth} × ${video.videoHeight}` : '';
}
function activateInvite(invite) {
  invitation = invite;
  sessionStorage.setItem(INVITE_SESSION_KEY, inviteHref(invite));
  history.replaceState(null, '', location.pathname);
  if (context && !context.ended) {
    if (sameInvite(context.invite, invite)) return;
    finish(context, '正在切换共享页面…');
  }
  connect(invite);
}
$('leave').onclick = () => { accessController?.abort(); sessionStorage.removeItem(INVITE_SESSION_KEY); finish(context, '已断开连接。'); };
$('fullscreen').onclick = () => {
  const promise = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  promise.catch(() => notice('可使用浏览器 F11 全屏。'));
};
$('join-form').onsubmit = e => {
  e.preventDefault();
  if (accessToken) { void openManagedResource(); return; }
  try { activateInvite(parseInvite($('invite').value.trim(), location.origin)); }
  catch (error) { status(error.message); }
};
$('page-dialog').addEventListener('close', () => { if (ready()) { sendInput({ kind: 'dialog', accept: $('page-dialog').returnValue === 'ok', text: $('dialog-text').value }); input.focus(); } });
video.addEventListener('loadeddata', () => {
  if (context?.videoTimer) { clearTimeout(context.videoTimer); context.videoTimer = null; }
  $('placeholder').hidden = true; showToolbar(); updateDimensions();
  scheduleVisibilitySync(context);
});
video.addEventListener('resize', () => { updateDimensions(); scheduleGeometryRepair(); });
video.addEventListener('click', () => { if (video.paused) void video.play().catch(() => {}); });
document.addEventListener('visibilitychange', () => scheduleVisibilitySync(context));
window.addEventListener('pagehide', () => { accessController?.abort(); finish(context, '接收页面已关闭。'); });
window.addEventListener('hashchange', () => {
  if (!location.hash) return;
  try { activateInvite(parseInvite(location.href, location.origin)); }
  catch (error) { history.replaceState(null, '', location.pathname); notice(error.message); }
});
window.addEventListener('pointermove', e => { if (e.clientY < 12) showToolbar(); });
toolbar.addEventListener('pointerleave', showToolbar);
new ResizeObserver(() => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => sendSize(), 180); }).observe(stage);
window.visualViewport?.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => sendSize(), 180); });
try {
  if (accessToken) {
    $('invite').required = false;
    $('invite').hidden = true;
    document.querySelector('label[for="invite"]').hidden = true;
    $('join-form').querySelector('button').textContent = '重新打开资源';
  } else if (location.hash) invitation = parseInvite(location.href, location.origin);
  else {
    const saved = sessionStorage.getItem(INVITE_SESSION_KEY);
    if (saved) invitation = parseInvite(saved, location.origin);
  }
} catch (error) { sessionStorage.removeItem(INVITE_SESSION_KEY); status(error.message); }
if (accessToken) void openManagedResource();
else if (invitation) activateInvite(invitation);
else {
  history.replaceState(null, '', location.pathname);
  status('打开分享者发来的链接，即可使用共享页面。'); $('join-form').hidden = false;
}
