export function parseInvite(value, expectedOrigin) {
  const url = new URL(value, expectedOrigin + '/');
  if (url.origin !== expectedOrigin || url.pathname !== '/' || url.search || url.username || url.password) {
    throw new Error('请在邀请所属的配对服务页面打开邀请。');
  }
  const params = new URLSearchParams(url.hash.slice(1));
  if (params.getAll('room').length !== 1 || params.getAll('token').length !== 1 || [...params.keys()].some(key => !['room', 'token'].includes(key))) {
    throw new Error('邀请格式不正确。');
  }
  const room = params.get('room'), token = params.get('token');
  if (!/^[a-f0-9]{64}$/.test(room) || !/^[a-f0-9]{64}$/.test(token)) throw new Error('邀请不完整或已失效。');
  return { room, token };
}
// Normalize against the actual object-fit:contain image, not the outer <video> box.
export function videoPoint(clientX, clientY, rect, width, height) {
  if (![clientX, clientY, rect.left, rect.top, rect.width, rect.height, width, height].every(Number.isFinite)
    || width <= 0 || height <= 0 || rect.width <= 0 || rect.height <= 0) return null;
  const scale = Math.min(rect.width / width, rect.height / height);
  const renderedWidth = width * scale, renderedHeight = height * scale;
  const x = clientX - rect.left - (rect.width - renderedWidth) / 2;
  const y = clientY - rect.top - (rect.height - renderedHeight) / 2;
  const epsilon = 1e-7;
  if (x < -epsilon || y < -epsilon || x > renderedWidth + epsilon || y > renderedHeight + epsilon) return null;
  return { x: Math.max(0, Math.min(1, x / renderedWidth)), y: Math.max(0, Math.min(1, y / renderedHeight)) };
}
export function wheelPixels(delta, mode, viewportHeight) {
  if (!Number.isFinite(delta)) return 0;
  const pixels = delta * (mode === 1 ? 16 : mode === 2 ? viewportHeight : 1);
  return Math.max(-1500, Math.min(1500, pixels));
}
export function videoSizeMismatch(viewport, width, height, tolerance = 0.08) {
  const expectedWidth = viewport?.pixelWidth || viewport?.captureWidth;
  const expectedHeight = viewport?.pixelHeight || viewport?.captureHeight;
  if (![expectedWidth, expectedHeight, width, height].every(Number.isFinite)
    || expectedWidth <= 0 || expectedHeight <= 0 || width <= 0 || height <= 0) return false;
  return Math.abs(width / height - expectedWidth / expectedHeight) > tolerance;
}
export function validGate(message) {
  return message?.type === 'gate' && typeof message.enabled === 'boolean' && Number.isSafeInteger(message.generation)
    && message.generation >= 0 && (!message.enabled || message.generation > 0)
    && Object.keys(message).length === 3;
}
export function randomTransferId(cryptoApi = globalThis.crypto) {
  if (!cryptoApi?.getRandomValues) throw new Error('当前浏览器不支持安全随机数。');
  const bytes = new Uint8Array(16);
  cryptoApi.getRandomValues(bytes);
  return [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
}
