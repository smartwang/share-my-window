const port = Number(process.argv[2]);
const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
const socket = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener('open', resolve, { once: true });
  socket.addEventListener('error', reject, { once: true });
});
let next = 0;
const pending = new Map();
socket.addEventListener('message', event => {
  const message = JSON.parse(event.data);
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
const extensions = await command('Extensions.getExtensions');
const targets = (await command('Target.getTargets')).targetInfos;
const extensionId = extensions.extensions.find(item => item.name === 'Share My Window - Original Tab')?.id;
console.log(JSON.stringify({
  extensions: extensions.extensions,
  targets: targets.map(target => ({ id: target.targetId, type: target.type, url: target.url })),
}, null, 2));
for (const target of targets.filter(item => item.type === 'service_worker' && item.url.includes('worker.js'))) {
  const attached = await command('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const value = await command('Runtime.evaluate', {
    expression: `(async()=>({manifest:chrome.runtime.getManifest(),session:await chrome.storage.session.get(null)}))()`,
    awaitPromise: true,
    returnByValue: true,
  }, attached.sessionId);
  console.log(JSON.stringify({
    target: target.url,
    value: value.result?.value,
    exception: value.exceptionDetails,
  }, null, 2));
  await command('Target.detachFromTarget', { sessionId: attached.sessionId }).catch(() => {});
}

if (extensionId && process.argv[3] === '--status') {
  const created = await command('Target.createTarget', {
    url: `chrome-extension://${extensionId}/popup.html`,
  });
  const attached = await command('Target.attachToTarget', {
    targetId: created.targetId,
    flatten: true,
  });
  const status = await command(
    'Runtime.evaluate',
    {
      expression: `(async()=>chrome.runtime.sendMessage({
        target: 'worker',
        command: 'status',
        tabId: ${Number(process.argv[4])}
      }))()`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    },
    attached.sessionId,
  );
  console.log(JSON.stringify({ extensionStatus: status.result?.value }, null, 2));
  await command('Target.closeTarget', { targetId: created.targetId }).catch(() => {});
}

if (process.argv[3] && process.argv[3] !== '--status') {
  const created = await command('Target.createTarget', { url: process.argv[3] });
  const attached = await command('Target.attachToTarget', {
    targetId: created.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  const evaluate = async expression => {
    const result = await command(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result?.value;
  };
  const deadline = Date.now() + 30000;
  let frame;
  let page;
  while (Date.now() < deadline) {
    page = await evaluate(`(()=>({
      href: location.href,
      readyState: document.readyState,
      status: document.querySelector('#status')?.textContent || '',
      connection: document.querySelector('#connection')?.textContent || '',
      body: document.body?.innerText || ''
    }))()`);
    frame = await evaluate(`(()=>({
      width: document.querySelector('#video')?.videoWidth || 0,
      height: document.querySelector('#video')?.videoHeight || 0,
      placeholderHidden: document.querySelector('#placeholder')?.hidden || false,
      status: document.querySelector('#status')?.textContent || ''
    }))()`);
    if (frame.width > 0 && frame.height > 0 && frame.placeholderHidden) break;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  console.log(JSON.stringify({ viewerPage: page, viewerFrame: frame }, null, 2));
  await command('Target.closeTarget', { targetId: created.targetId }).catch(() => {});
}

socket.close();
