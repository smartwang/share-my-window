async function request(token, assignmentId, signal) {
  const response = await fetch(`/api/access/${encodeURIComponent(token)}/open`, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ assignmentId }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || `服务请求失败（HTTP ${response.status}）`);
  return value;
}

export async function resolveAccess(token, setStatus, signal) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('访问地址无效或已损坏。');
  let assignmentId = null;
  for (let attempt = 0; attempt < 120; attempt++) {
    signal.throwIfAborted();
    const result = await request(token, assignmentId, signal);
    assignmentId = result.assignmentId;
    if (result.status === 'ready' && result.url) {
      setStatus(`${result.resourceName || '资源'}已准备好，正在连接…`);
      return result.url;
    }
    setStatus(result.message || '正在准备本机浏览器…');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('资源准备时间较长，请刷新此页面重试。');
}
