const port = Number(process.argv[2]);
const mode = process.argv[3] || 'screencast';
const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const socket = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});

let next = 0;
const pending = new Map();
let frames = 0;
socket.addEventListener('message', event => {
  const message = JSON.parse(event.data);
  if (message.method === 'Page.screencastFrame') {
    frames++;
    void command('Page.screencastFrameAck', { sessionId: message.params.sessionId }).catch(() => {});
    return;
  }
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  if (message.error) request.reject(new Error(message.error.message));
  else request.resolve(message.result);
});

function command(method, params = {}, sessionId) {
  const id = ++next;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout ${method}`));
    }, 10000);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}

const targets = (await command('Target.getTargets')).targetInfos;
const target = targets.find(item => item.type === 'page' && !item.url.startsWith('chrome://'));
if (!target) throw new Error('page target not found');
const attached = await command('Target.attachToTarget', { targetId: target.targetId, flatten: true });
const sessionId = attached.sessionId;
await command('Page.enable', {}, sessionId);
if (mode === 'webrtc') {
  const result = await command('Runtime.evaluate', {
    expression: `(async()=>{const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;
      const stream=canvas.captureStream(0);const pc=new RTCPeerConnection();
      pc.addTrack(stream.getVideoTracks()[0],stream);const offer=await pc.createOffer();
      await pc.setLocalDescription(offer);return {state:pc.connectionState,sdp:Boolean(offer.sdp)};})()`,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId);
  console.log(JSON.stringify({ mode, result: result.result?.value }, null, 2));
  socket.close();
  process.exit(0);
} else if (mode === 'screencast') {
  await command('Page.startScreencast', { format: 'png', everyNthFrame: 1 }, sessionId);
} else {
  for (let i = 0; i < 20; i++) {
    await command('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: false,
    }, sessionId);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}
await new Promise(resolve => setTimeout(resolve, 5000));
if (mode === 'screencast') await command('Page.stopScreencast', {}, sessionId).catch(() => {});
console.log(JSON.stringify({ mode, frames, target: target.url }, null, 2));
socket.close();
