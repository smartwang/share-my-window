// Pure, host-side protocol validation. No browser globals or remote CDP passthrough.
export const EDIT_KEYS = Object.freeze({
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, PageUp: 33, PageDown: 34,
  End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
});
const finite = value => typeof value === 'number' && Number.isFinite(value);
const unit = value => finite(value) && value >= 0 && value <= 1;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
export function serverOrigin(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('服务地址必须是 HTTP(S) origin，不含路径、用户名或参数。');
  }
  if (['0.0.0.0', '[::]'].includes(url.hostname)) {
    throw new Error('0.0.0.0 是监听地址；请填写服务电脑的实际局域网 IP 或域名。');
  }
  return url.origin;
}
export function pageOrigin(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('只支持普通 HTTP(S) 网页。');
  return url.origin;
}
export function sameOrigin(value, origin) {
  try { return pageOrigin(value) === origin; } catch { return false; }
}
// Version 2 carries normal page input and automatic viewport negotiation.
export const PROTOCOL_VERSION = 2;
export const DEGRADATION_PREFERENCES = Object.freeze(['balanced', 'maintain-framerate', 'maintain-resolution']);
export function degradationPreference(value) {
  if (!DEGRADATION_PREFERENCES.includes(value)) throw new Error('无效的视频质量策略。');
  return value;
}
export const modifiers = event => (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
const integer = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const textValue = (s, max = 16384) => typeof s === 'string' && s.length <= max && !s.includes('\0');
export function keyPayload(event, phase) {
  return { kind: 'key', phase, key: event.key, code: event.code || '', keyCode: event.keyCode || EDIT_KEYS[event.key] || 0,
    modifiers: modifiers(event), repeat: Boolean(event.repeat), location: event.location || 0 };
}
export function parseInput(raw) {
  let message;
  try {
    if (typeof raw === 'string' && new TextEncoder().encode(raw).length > 131072) return null;
    message = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch { return null; }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  if (message.v !== PROTOCOL_VERSION || !positiveInt(message.generation) || !positiveInt(message.seq)) return null;
  let extra;
  switch (message.kind) {
    case 'pointer':
      extra = ['phase', 'x', 'y', 'button', 'buttons', 'clicks', 'modifiers'];
      if (!['move', 'down', 'up'].includes(message.phase) || !unit(message.x) || !unit(message.y)
        || !integer(message.button, 0, 2) || !integer(message.buttons, 0, 7) || !integer(message.clicks, 0, 3)
        || !integer(message.modifiers, 0, 15)) return null;
      break;
    case 'wheel':
      extra = ['x', 'y', 'dx', 'dy', 'modifiers'];
      if (!unit(message.x) || !unit(message.y) || !finite(message.dx) || !finite(message.dy)
        || Math.abs(message.dx) > 1500 || Math.abs(message.dy) > 1500 || !integer(message.modifiers, 0, 15)) return null;
      break;
    case 'text':
      extra = ['text'];
      if (!textValue(message.text) || !message.text.length) return null;
      break;
    case 'composition':
      extra = ['text', 'start', 'end'];
      if (!textValue(message.text) || !integer(message.start, 0, message.text.length) || !integer(message.end, message.start, message.text.length)) return null;
      break;
    case 'key':
      extra = ['key', 'code', 'keyCode', 'phase', 'modifiers', 'repeat', 'location'];
      if (!textValue(message.key, 64) || !message.key || !textValue(message.code, 64) || !integer(message.keyCode, 0, 255)
        || !['down', 'up'].includes(message.phase) || !integer(message.modifiers, 0, 15)
        || typeof message.repeat !== 'boolean' || !integer(message.location, 0, 3)) return null;
      break;
    case 'resize':
      extra = ['width', 'height', 'dpr'];
      if (message.repair !== undefined) {
        extra.push('repair');
        if (typeof message.repair !== 'boolean') return null;
      }
      if (!integer(message.width, 16, 8192) || !integer(message.height, 16, 8192) || !finite(message.dpr) || message.dpr < 0.5 || message.dpr > 4) return null;
      break;
    case 'dialog':
      extra = ['accept', 'text'];
      if (typeof message.accept !== 'boolean' || !textValue(message.text, 4096)) return null;
      break;
    case 'visibility':
      extra = ['hidden'];
      if (typeof message.hidden !== 'boolean') return null;
      break;
    case 'release': case 'cut': extra = []; break;
    default: return null;
  }
  const keys = ['v', 'generation', 'seq', 'kind', ...extra];
  if (Object.keys(message).length !== keys.length || Object.keys(message).some(key => !keys.includes(key))) return null;
  return structuredClone(message);
}
export class InputGate {
  // This is connection bookkeeping, not a user-facing control switch.
  constructor(now = () => performance.now()) {
    this.now = now; this.enabled = false; this.generation = 0; this.lastSeq = 0;
    this.tokens = 1000; this.lastTime = now();
  }
  setEnabled(enabled) {
    this.enabled = Boolean(enabled); this.generation++; this.lastSeq = 0;
    this.tokens = 1000; this.lastTime = this.now(); return this.snapshot();
  }
  snapshot() { return { type: 'gate', enabled: this.enabled, generation: this.generation }; }
  accept(raw) {
    if (!this.enabled) return null;
    const input = parseInput(raw);
    if (!input || input.generation !== this.generation || input.seq <= this.lastSeq) return null;
    const time = this.now(); this.tokens = Math.min(1000, this.tokens + Math.max(0, time - this.lastTime) * 0.5); this.lastTime = time;
    // Never drop a key/button release because a mouse generated too many moves.
    if (this.tokens < 1 && (input.kind === 'pointer' && input.phase === 'move' || input.kind === 'resize')) return null;
    this.tokens = Math.max(0, this.tokens - 1); this.lastSeq = input.seq; return input;
  }
  current(input) { return this.enabled && input.generation === this.generation; }
}
export function deviceMetrics(input) {
  // Keep CSS geometry intact, even on very large/high-DPI displays. Only the
  // renderer's physical scale is bounded to an 8K edge / 32-Mpixel surface.
  const dpr = Math.min(input.dpr, 8192 / Math.max(input.width, input.height), Math.sqrt(33554432 / (input.width * input.height)));
  return { width: input.width, height: input.height, deviceScaleFactor: dpr, mobile: false,
    screenWidth: input.width, screenHeight: input.height, dontSetVisibleSize: false };
}
export function inputCommand(input, viewport) {
  if (input.kind === 'text') return ['Input.insertText', { text: input.text }];
  if (input.kind === 'composition') return ['Input.imeSetComposition', { text: input.text, selectionStart: input.start, selectionEnd: input.end }];
  if (input.kind === 'dialog') return ['Page.handleJavaScriptDialog', { accept: input.accept, promptText: input.text }];
  if (input.kind === 'key') {
    const down = input.phase === 'down';
    const params = { type: down ? 'rawKeyDown' : 'keyUp', key: input.key, code: input.code,
      windowsVirtualKeyCode: input.keyCode, modifiers: input.modifiers, autoRepeat: input.repeat, isKeypad: input.location === 3, location: input.location === 3 ? 0 : input.location };
    if (down && input.key === 'Enter') { params.type = 'keyDown'; params.text = '\r'; params.unmodifiedText = '\r'; }
    if (down && input.modifiers & 6 && !(input.modifiers & 1)) {
      const key = input.key.toLowerCase();
      if (key === 'a') params.commands = ['selectAll'];
      if (key === 'z') params.commands = [input.modifiers & 8 ? 'redo' : 'undo'];
      if (key === 'y') params.commands = ['redo'];
    }
    return ['Input.dispatchKeyEvent', params];
  }
  if (!viewport || !finite(viewport.width) || !finite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) throw new Error('页面视口暂不可用。');
  const point = { x: Math.min(input.x * viewport.width, viewport.width - 0.01), y: Math.min(input.y * viewport.height, viewport.height - 0.01) };
  if (input.kind === 'wheel') return ['Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: input.dx, deltaY: input.dy, modifiers: input.modifiers }];
  return ['Input.dispatchMouseEvent', { type: { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' }[input.phase],
    ...point, button: input.phase === 'move' && !input.buttons ? 'none' : ['left', 'middle', 'right'][input.button], buttons: input.buttons,
    clickCount: input.phase === 'move' ? 0 : Math.max(1, input.clicks), modifiers: input.modifiers }];
}
