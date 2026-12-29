import { captureConstraints, preferredVideoCodecs, stopCapture, videoEncodingPolicy } from './capture.js';
import { pasteHostImage } from './host-clipboard.js';
import { receiveClipboard } from './clipboard-transfer.js';

const active = new Map();
const workerUrl = chrome.runtime.getURL('worker.js');
async function notify(s, command, extra = {}) {
  const response = await chrome.runtime.sendMessage({ target: 'worker', sessionId: s.id, command, ...extra });
  if (!response?.ok) throw new Error(response?.error || '共享控制器不可用。');
  return response.value;
}
function signal(s, message) {
  if (active.get(s.id) !== s || s.ws?.readyState !== WebSocket.OPEN) throw new Error('信令连接已断开。');
  s.ws.send(JSON.stringify(message));
}
function sendGate(s) {
  if (s.channel?.readyState === 'open') s.channel.send(JSON.stringify(s.gate));
}
function closePeer(s) {
  if (!s) return;
  s.peerGeneration = (s.peerGeneration || 0) + 1;
  s.clipboardReceiver?.close(); s.clipboardReceiver = null;
  clearTimeout(s.negotiationTimer); clearTimeout(s.disconnectTimer); clearInterval(s.statsTimer); clearInterval(s.frameKeepalive);
  s.negotiationTimer = null; s.disconnectTimer = null; s.statsTimer = null; s.frameKeepalive = null; s.statsPrevious = null; s.pendingIce = [];
  s.viewerHidden = false; s.connectedAt = 0;
  for (const channel of [s.channel, s.clipboardChannel]) {
    if (!channel) continue;
    channel.onopen = channel.onclose = channel.onerror = channel.onmessage = null;
    try { channel.close(); } catch {}
  }
  if (s.pc) {
    s.pc.onicecandidate = s.pc.onconnectionstatechange = s.pc.ondatachannel = null;
    try { s.pc.close(); } catch {}
  }
  s.channel = null; s.clipboardChannel = null; s.sender = null; s.pc = null;
}
function end(s, reason, report = true) {
  if (!s || s.ended) return;
  s.ended = true;
  if (active.get(s.id) === s) active.delete(s.id);
  closePeer(s); stopCapture(s.media);
  if (s.frameWriter) void s.frameWriter.abort().catch(() => {});
  clearInterval(s.ping); clearInterval(s.watchdog); clearTimeout(s.expiry);
  if (s.ws?.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify({ type: 'end' }));
  s.ws?.close();
  if (report) void notify(s, 'ended', { reason }).catch(() => {});
}
async function createMedia(message, s) {
  const width = Math.max(16, Math.min(8192, Math.round(message.width || 1280)));
  const height = Math.max(16, Math.min(8192, Math.round(message.height || 720)));
  let media;
  if (message.source === 'debugger') {
    if (message.captureMode !== 'canvas'
      && typeof MediaStreamTrackGenerator === 'function'
      && typeof VideoFrame === 'function') {
      const track = new MediaStreamTrackGenerator({ kind: 'video' });
      s.frameWriter = track.writable.getWriter();
      media = new MediaStream([track]);
    } else {
      // Ant Chromium can crash when a generated VideoFrame track is attached
      // to WebRTC. Canvas capture keeps the same frame-by-frame behavior with
      // a simpler media path.
      const canvas = document.createElement('canvas');
      if (typeof canvas.captureStream !== 'function') throw new Error('当前浏览器不支持托管页面画布捕获。');
      canvas.width = width; canvas.height = height;
      s.canvas = canvas; s.context = canvas.getContext('2d', { alpha: false });
      if (!s.context) throw new Error('无法创建托管页面画布。');
      media = canvas.captureStream(0);
    }
    s.source = 'debugger';
  } else {
    media = await navigator.mediaDevices.getUserMedia(captureConstraints(message.streamId, width, height));
    s.source = 'tab';
  }
  s.captureSize = { width, height };
  const hint = videoEncodingPolicy({ source: s.source, degradationPreference: s.degradationPreference, width, height }).contentHint;
  for (const track of media.getVideoTracks()) {
    track.contentHint = hint;
    track.onended = () => end(s, '标签页捕获已停止。');
  }
  return media;
}

function startWatchdog(s) {
  clearInterval(s.watchdog);
  s.watchdog = setInterval(() => {
    const timeout = setTimeout(() => end(s, '共享控制器失去响应。'), 5000);
    notify(s, 'heartbeat').then(result => { if (!result?.alive) end(s, '共享控制器已重启，旧授权失效。'); })
      .catch(() => end(s, '共享控制器不可用。')).finally(() => clearTimeout(timeout));
  }, 5000);
}

async function capture(message) {
  if (typeof message.sessionId !== 'string' || !message.sessionId || active.has(message.sessionId)) throw new Error('无效或重复的媒体会话。');
  const allowed = ['balanced', 'maintain-framerate', 'maintain-resolution'];
  if (!allowed.includes(message.degradationPreference)) throw new Error('无效的视频质量策略。');
  const s = { id: message.sessionId, ended: false, gate: { type: 'gate', enabled: false, generation: 0 },
    degradationPreference: message.degradationPreference, peerGeneration: 0, signalChain: Promise.resolve(),
    viewerHidden: false, connectedAt: 0, lastFrameAt: 0, lastRealFrameAt: 0,
    inflight: 0, rateStart: performance.now(), rateCount: 0 };
  active.set(s.id, s);
  try {
    const media = await createMedia(message, s);
    if (active.get(s.id) !== s) { media.getTracks().forEach(track => track.stop()); throw new Error('共享已取消。'); }
    s.media = media;
    startWatchdog(s);
  } catch (error) { end(s, error.message, false); throw error; }
}

async function replaceCapture(s, message) {
  if (active.get(s.id) !== s || s.ended || s.source !== 'debugger') throw new Error('托管媒体会话已失效。');
  const previous = s.media;
  const previousWriter = s.frameWriter;
  s.frameWriter = null; s.canvas = null; s.context = null; s.hasFrame = false;
  const media = await createMedia({ ...message, source: 'debugger', captureMode: 'canvas' }, s);
  if (active.get(s.id) !== s || s.ended) {
    media.getTracks().forEach(track => track.stop());
    throw new Error('共享已取消。');
  }
  const track = media.getVideoTracks()[0];
  if (s.sender && track) await s.sender.replaceTrack(track);
  s.media = media;
  const abort = previousWriter?.abort?.();
  await abort?.catch?.(() => {});
  previous?.getTracks().forEach(oldTrack => {
    oldTrack.onended = null;
    oldTrack.stop();
  });
}
function decodeBase64(data) {
  if (typeof data !== 'string' || data.length > 16 * 1024 * 1024) throw new Error('托管页面截图无效。');
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(data);
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function pushCanvasFrame(s) {
  if (s.source !== 'debugger' || !s.canvas || !s.context || !s.hasFrame || s.ended || active.get(s.id) !== s) return;
  const track = s.media?.getVideoTracks()?.[0];
  if (track?.readyState !== 'live') return;
  // Chromium's canvas.captureStream(0) only emits a frame after a canvas draw
  // marks the surface dirty; a 1x1 self-blit keeps pixels identical while
  // letting requestFrame() deliver the cached frame to new or idle peers.
  if (s.canvas.width > 0 && s.canvas.height > 0) {
    s.context.drawImage(s.canvas, 0, 0, 1, 1, 0, 0, 1, 1);
  }
  track.requestFrame?.();
}
async function drawFrame(s, data, mimeType = 'image/jpeg') {
  if (s.source !== 'debugger' || active.get(s.id) !== s || s.ended) return;
  const type = mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
  const bitmap = await createImageBitmap(new Blob([decodeBase64(data)], { type }));
  try {
    if (active.get(s.id) !== s || s.ended) return;
    if (s.frameWriter) {
      // Deliver pixels directly: invisible offscreen canvases can stop producing
      // captureStream frames when Chromium suspends their compositor.
      const frame = new VideoFrame(bitmap, { timestamp: Math.round(performance.now() * 1000) });
      try { await s.frameWriter.write(frame); } finally { frame.close(); }
    } else {
      if (s.canvas.width !== bitmap.width || s.canvas.height !== bitmap.height) {
        s.canvas.width = bitmap.width; s.canvas.height = bitmap.height;
      }
      s.context.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height);
      const now = performance.now();
      s.hasFrame = true;
      s.lastFrameAt = now;
      s.lastRealFrameAt = now;
      s.media.getVideoTracks()[0].requestFrame();
    }
    if (!s.captureSize || s.captureSize.width !== bitmap.width || s.captureSize.height !== bitmap.height) {
      s.captureSize = { width: bitmap.width, height: bitmap.height };
      await applyVideoPreference(s);
      await notify(s, 'capture-size', s.captureSize);
    }
  } finally {
    bitmap.close();
  }
}
function sendFeedback(s, payload) {
  if (s.channel?.readyState === 'open' && !s.ended) s.channel.send(JSON.stringify(payload));
}
async function applyVideoPreference(s) {
  if (!s.sender) return;
  const policy = videoEncodingPolicy({
    source: s.source,
    degradationPreference: s.degradationPreference,
    width: s.captureSize?.width,
    height: s.captureSize?.height,
  });
  const active = !s.viewerHidden;
  try {
    const p = s.sender.getParameters(); p.degradationPreference = policy.degradationPreference;
    p.encodings ??= [{}];
    for (const encoding of p.encodings) {
      encoding.active = active;
      encoding.scaleResolutionDownBy = policy.scaleResolutionDownBy;
      encoding.maxFramerate = policy.maxFramerate;
      encoding.maxBitrate = policy.maxBitrate;
    }
    await s.sender.setParameters(p);
  } catch {
    try {
      const fallback = s.sender.getParameters(); fallback.degradationPreference = policy.degradationPreference;
      fallback.encodings ??= [{}];
      for (const encoding of fallback.encodings) {
        encoding.active = active;
        encoding.scaleResolutionDownBy = policy.scaleResolutionDownBy;
        encoding.maxFramerate = policy.maxFramerate;
      }
      await s.sender.setParameters(fallback);
    } catch { /* Browser-specific encoder hints must not break the connection. */ }
  }
}
async function setVisibility(s, hidden) {
  const next = Boolean(hidden);
  if (s.viewerHidden === next) return;
  s.viewerHidden = next;
  await applyVideoPreference(s);
  if (!next) {
    const now = performance.now();
    s.connectedAt = now;
    s.lastFrameAt = now;
    pushCanvasFrame(s);
  }
}
async function resizeCapture(s, payload) {
  // Navigation callbacks can overlap the input queue. Serialize stream replacement.
  const operation = async () => {
    if (s.ended || active.get(s.id) !== s) return;
    const width = payload.pixelWidth, height = payload.pixelHeight;
    if (s.source === 'debugger') {
      s.expectedCaptureSize = { width, height };
      sendFeedback(s, { ...payload, captureWidth: width, captureHeight: height });
      return;
    }
    const track = s.media?.getVideoTracks()[0];
    if (payload.repair === true || track?.readyState !== 'live' || s.captureSize?.width !== width || s.captureSize?.height !== height) {
      // A tab cannot have two active tabCapture requests. Stop only this source,
      // not the PeerConnection: the receiver retains the last frame while replacing.
      stopCapture(s.media);
      const streamId = await notify(s, 'capture-id');
      if (s.ended || active.get(s.id) !== s) return;
      const media = await navigator.mediaDevices.getUserMedia(captureConstraints(streamId, width, height));
      if (s.ended || active.get(s.id) !== s) { stopCapture(media); return; }
      const replacement = media.getVideoTracks()[0];
      replacement.contentHint = videoEncodingPolicy({
        source: s.source, degradationPreference: s.degradationPreference, width, height,
      }).contentHint;
      replacement.onended = () => end(s, '标签页捕获已停止。');
      try { if (s.sender) await s.sender.replaceTrack(replacement); }
      catch (error) { stopCapture(media); throw error; }
      if (s.ended || active.get(s.id) !== s) { stopCapture(media); return; }
      s.media = media; s.captureSize = { width, height };
      await applyVideoPreference(s);
    }
    const settings = s.media.getVideoTracks()[0].getSettings();
    sendFeedback(s, { ...payload, captureWidth: settings.width, captureHeight: settings.height });
  };
  s.resizeChain = (s.resizeChain || Promise.resolve()).catch(() => {}).then(operation);
  return s.resizeChain;
}
async function sampleStats(s, generation) {
  if (active.get(s.id) !== s || s.peerGeneration !== generation || !s.pc?.getStats) return;
  try {
    const report = await s.pc.getStats();
    const values = [...report.values()];
    const outbound = values.find(x => x.type === 'outbound-rtp' && !x.isRemote && (x.kind === 'video' || x.mediaType === 'video'));
    if (!outbound) return;
    const transport = values.find(x => x.type === 'transport');
    const pair = transport?.selectedCandidatePairId ? report.get(transport.selectedCandidatePairId)
      : values.find(x => x.type === 'candidate-pair' && x.state === 'succeeded' && x.nominated);
    const remote = values.find(x => x.type === 'remote-inbound-rtp' && (x.kind === 'video' || x.mediaType === 'video'));
    const codec = outbound.codecId ? report.get(outbound.codecId) : null;
    const now = performance.now(), previous = s.statsPrevious;
    let bitrateMbps = null, fps = Number.isFinite(outbound.framesPerSecond) ? Math.round(outbound.framesPerSecond) : null;
    if (previous && Number.isFinite(outbound.bytesSent) && now > previous.at) {
      bitrateMbps = Math.round(((outbound.bytesSent - previous.bytesSent) * 8 / (now - previous.at) / 1000) * 10) / 10;
      if (fps == null && Number.isFinite(outbound.framesEncoded) && Number.isFinite(previous.framesEncoded)) {
        fps = Math.round((outbound.framesEncoded - previous.framesEncoded) * 1000 / (now - previous.at));
      }
    }
    s.statsPrevious = { at: now, bytesSent: outbound.bytesSent || 0, framesEncoded: outbound.framesEncoded || 0 };
    const rtt = pair?.currentRoundTripTime ?? remote?.roundTripTime;
    await notify(s, 'stats', { stats: {
      fps, bitrateMbps, rttMs: Number.isFinite(rtt) ? Math.round(rtt * 1000) : null,
      qualityLimitationReason: outbound.qualityLimitationReason || 'none',
      codec: codec?.mimeType?.replace(/^video\//, '') || '',
      width: outbound.frameWidth || null, height: outbound.frameHeight || null,
    } });
  } catch { /* Stats are diagnostic only. */ }
}
function startStats(s, generation) {
  clearInterval(s.statsTimer); s.statsPrevious = null;
  void sampleStats(s, generation);
  s.statsTimer = setInterval(() => void sampleStats(s, generation), 1500);
}
function setupClipboardChannel(s, channel, peerGeneration) {
  s.clipboardReceiver = receiveClipboard(channel, {
    current: () => active.get(s.id) === s && s.peerGeneration === peerGeneration && s.gate.enabled,
    epoch: () => s.gate.generation,
    notice: text => sendFeedback(s, { type: 'notice', text }),
    deliver: async (blob, generation) => {
      const job = { id: crypto.randomUUID(), blob, generation, committed: false };
      job.valid = () => {
        if (active.get(s.id) !== s || s.peerGeneration !== peerGeneration || !s.gate.enabled
          || s.gate.generation !== generation || s.clipboardJob !== job) throw new Error('图片粘贴的接收会话已失效。');
      };
      s.clipboardJob = job;
      try {
        job.valid();
        await notify(s, 'clipboard-paste', { jobId: job.id, generation });
        job.valid(); sendFeedback(s, { type: 'notice', text: '图片已交给共享页面。' });
      } finally { if (s.clipboardJob === job) s.clipboardJob = null; }
    },
  });
}
async function commitClipboard(s, message) {
  const job = s.clipboardJob;
  if (!job || job.id !== message.jobId || job.generation !== message.generation || job.committed) throw new Error('图片粘贴事务已失效。');
  job.valid(); job.committed = true;
  const identity = { jobId: job.id, generation: job.generation };
  await pasteHostImage(job.blob, { valid: job.valid,
    beforeWrite: () => notify(s, 'clipboard-ready', identity),
    paste: () => notify(s, 'clipboard-deliver', identity) });
}

async function peerLost(s, generation, reason) {
  if (active.get(s.id) !== s || s.peerGeneration !== generation) return;
  closePeer(s);
  await notify(s, 'waiting', { reason }).catch(() => end(s, '控制器不可用。'));
}
function applyCodecPreference(s) {
  if (!s.pc || !s.sender || typeof globalThis.RTCRtpSender?.getCapabilities !== 'function') return;
  try {
    const transceiver = s.pc.getTransceivers?.().find(item => item.sender === s.sender);
    if (typeof transceiver?.setCodecPreferences !== 'function') return;
    const ordered = preferredVideoCodecs(globalThis.RTCRtpSender.getCapabilities('video')?.codecs, s.degradationPreference);
    if (ordered.length) transceiver.setCodecPreferences(ordered);
  } catch { /* Browser-specific codec hints must not break negotiation. */ }
}
async function startPeer(s) {
  if (active.get(s.id) !== s || s.ended) return;
  closePeer(s);
  const generation = s.peerGeneration, pc = new RTCPeerConnection({ iceServers: [] });
  s.pc = pc; s.pendingIce = [];
  pc.onicecandidate = event => {
    if (active.get(s.id) !== s || s.peerGeneration !== generation) return;
    try { signal(s, { type: 'signal', kind: 'ice', value: event.candidate?.toJSON() || null }); }
    catch (error) { end(s, error.message); }
  };
  pc.onconnectionstatechange = () => {
    if (active.get(s.id) !== s || s.peerGeneration !== generation) return;
    if (pc.connectionState === 'connected') {
      clearTimeout(s.negotiationTimer); clearTimeout(s.disconnectTimer); startStats(s, generation);
      const now = performance.now();
      s.connectedAt = now;
      if (!s.viewerHidden) {
        s.lastFrameAt = now;
        pushCanvasFrame(s);
      }
      clearInterval(s.frameKeepalive);
      if (s.source === 'debugger' && s.canvas) {
        s.frameKeepalive = setInterval(() => {
          if (active.get(s.id) !== s || s.peerGeneration !== generation || s.ended) return;
          if (s.viewerHidden || !s.hasFrame) return;
          const tick = performance.now();
          const fast = tick - (s.connectedAt || 0) < 3000 || tick - (s.lastRealFrameAt || 0) < 5000;
          const interval = fast ? 350 : 2000;
          if (tick - (s.lastFrameAt || 0) >= interval) {
            s.lastFrameAt = tick;
            pushCanvasFrame(s);
          }
        }, 400);
      }
      void notify(s, 'connected').catch(() => end(s, '控制器不可用。'));
    } else if (pc.connectionState === 'disconnected') {
      clearTimeout(s.disconnectTimer); s.disconnectTimer = setTimeout(() => void peerLost(s, generation, '连接暂时中断。'), 3000);
    } else if (['failed', 'closed'].includes(pc.connectionState)) void peerLost(s, generation, '连接已中断。');
  };
  pc.ondatachannel = event => event.channel.close();
  for (const track of s.media.getVideoTracks()) s.sender = pc.addTrack(track, s.media);
  applyCodecPreference(s);
  const channel = pc.createDataChannel('control', { ordered: true });
  const clipboard = pc.createDataChannel('clipboard', { ordered: true });
  s.channel = channel; s.clipboardChannel = clipboard; setupClipboardChannel(s, clipboard, generation);
  channel.onopen = () => { if (s.peerGeneration === generation) sendGate(s); };
  channel.onclose = () => void peerLost(s, generation, '控制通道已关闭。');
  channel.onerror = () => void peerLost(s, generation, '控制通道出错。');
  channel.onmessage = event => {
    if (!s.gate.enabled || active.get(s.id) !== s || s.peerGeneration !== generation) return;
    if (typeof event.data !== 'string' || event.data.length > 131072) { void peerLost(s, generation, '输入消息无效。'); return; }
    const now = performance.now();
    if (now - s.rateStart > 1000) { s.rateStart = now; s.rateCount = 0; }
    if (++s.rateCount > 2000 || s.inflight >= 1024) { void peerLost(s, generation, '输入速率超限。'); return; }
    s.inflight++;
    void notify(s, 'input', { raw: event.data }).catch(() => end(s, '输入控制器不可用。')).finally(() => s.inflight--);
  };
  s.negotiationTimer = setTimeout(() => void peerLost(s, generation, '局域网点对点连接超时。'), 25000);
  await pc.setLocalDescription(await pc.createOffer());
  await applyVideoPreference(s);
  if (active.get(s.id) === s && s.peerGeneration === generation) signal(s, { type: 'signal', kind: 'offer', value: pc.localDescription.toJSON() });
}
async function onSignal(s, message) {
  if (active.get(s.id) !== s) return;
  switch (message.type) {
    case 'pending':
      await notify(s, 'pending'); closePeer(s); signal(s, { type: 'approve' }); break;
    case 'approved': await notify(s, 'approved'); await startPeer(s); break;
    case 'viewer_left':
      closePeer(s); await notify(s, 'waiting', { reason: message.reason || '接收端已断开。' }); break;
    case 'signal':
      if (message.kind === 'answer' && s.pc) {
        await s.pc.setRemoteDescription(message.value);
        for (const candidate of s.pendingIce.splice(0)) await s.pc.addIceCandidate(candidate);
      } else if (message.kind === 'ice') {
        if (s.pc?.remoteDescription) await s.pc.addIceCandidate(message.value);
        else { if (s.pendingIce.length >= 128) throw new Error('ICE 消息过多。'); s.pendingIce.push(message.value); }
      } else throw new Error('无效的信令角色。');
      break;
    case 'closed': end(s, `共享已结束：${message.reason}`); break;
    case 'error': end(s, `配对失败：${message.code}`); break;
    case 'pong': break;
    default: throw new Error('未知信令。');
  }
}
function connect(s, message) {
  if (s.ws) throw new Error('重复信令连接。');
  s.server = message.server; s.room = message.room;
  const url = new URL('/ws', message.server); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  s.ws = new WebSocket(url);
  if (message.room.expiresAt) s.expiry = setTimeout(() => end(s, '共享已结束。'), Math.max(1, message.room.expiresAt - Date.now()));
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { end(s, '配对连接超时。'); reject(new Error('配对连接超时。')); }, 8000);
    let joined = false;
    s.ws.onopen = () => signal(s, { type: 'join', role: 'host', room: message.room.room, token: message.room.hostToken, name: '' });
    s.ws.onmessage = event => {
      if (active.get(s.id) !== s || s.ended) return;
      let incoming;
      try { incoming = JSON.parse(event.data); } catch { end(s, '无效信令。'); return; }
      if (incoming.type === 'joined') {
        if (joined) { end(s, '重复配对响应。'); return; }
        joined = true; clearTimeout(timeout);
        s.ping = setInterval(() => { try { signal(s, { type: 'ping' }); } catch { end(s, '配对连接已断开。'); } }, 20000);
        resolve(); return;
      }
      s.signalChain = s.signalChain.then(() => onSignal(s, incoming)).catch(error => end(s, error.message));
    };
    s.ws.onerror = () => { clearTimeout(timeout); reject(new Error('无法连接配对服务，请检查服务地址与代理直连规则。')); end(s, '配对连接失败。'); };
    s.ws.onclose = () => { clearTimeout(timeout); if (!joined) reject(new Error('配对连接被关闭。')); end(s, '信令连接已关闭。'); };
  });
}
async function handle(message, sender) {
  if (sender.id !== chrome.runtime.id || sender.tab || sender.url && sender.url !== workerUrl) throw new Error('拒绝非控制器消息。');
  if (message.command === 'capture') return capture(message);
  const s = active.get(message.sessionId);
  if (!s || s.ended) {
    if (message.command === 'stop') return;
    throw new Error('媒体会话已失效。');
  }
  switch (message.command) {
    case 'clipboard-commit': return commitClipboard(s, message);
    case 'replace-capture': return replaceCapture(s, message);
    case 'connect': return connect(s, message);
    case 'frame': return drawFrame(s, message.data, message.mimeType);
    case 'capture-size': return;
    case 'feedback': sendFeedback(s, message.payload); return;
    case 'visibility': return setVisibility(s, message.hidden);
    case 'resize': return resizeCapture(s, message.payload);
    case 'gate': s.gate = message.gate; sendGate(s); return;
    case 'stop': end(s, message.reason, false); return;
    default: throw new Error('未知媒体命令。');
  }
}
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.target !== 'offscreen') return;
  handle(message, sender).then(value => reply({ ok: true, value }), error => reply({ ok: false, error: error.message }));
  return true;
});
