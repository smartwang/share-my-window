import { modifiers, keyPayload } from './protocol.js';

// A native input element lives at the click/caret position but has no visible
// box. It exists only to let the local OS/browser deliver IME and paste events.
export class DirectInput {
  constructor({ surface, sink, send, ready, point, pasteFile = async () => false, notice = () => {} }) {
    Object.assign(this, { surface, sink, send, ready, point, pasteFile, notice });
    this.pressed = new Map(); this.composing = false; this.buttons = 0; this.selection = ''; this.handlers = [];
    this.pendingWheel = null; this.wheelFrame = null; this.wheelFrameKind = null; this.lastWheel = 0;
    const on = (target, type, handler, options) => {
      target.addEventListener(type, handler, options); this.handlers.push(() => target.removeEventListener(type, handler, options));
    };
    on(surface, 'pointerdown', e => {
      if (!ready() || e.button > 2) return;
      const p = point(e); if (!p) return;
      if (this.pendingWheel) this.flushWheel();
      e.preventDefault(); this.place(e.clientX, e.clientY); this.focus();
      surface.setPointerCapture(e.pointerId); this.buttons = e.buttons; this.lastPoint = p;
      send({ kind: 'pointer', phase: 'down', ...p, button: e.button, buttons: e.buttons, clicks: Math.min(3, Math.max(1, e.detail)), modifiers: modifiers(e) });
    });
    on(surface, 'pointermove', e => {
      if (!ready() || performance.now() - (this.lastMove || 0) < 16) return;
      const p = point(e); if (!p) return;
      this.lastMove = performance.now(); this.lastPoint = p;
      const button = this.buttons & 1 ? 0 : this.buttons & 2 ? 2 : this.buttons & 4 ? 1 : 0;
      send({ kind: 'pointer', phase: 'move', ...p, button, buttons: this.buttons, clicks: 0, modifiers: modifiers(e) });
    });
    on(surface, 'pointerup', e => {
      if (!ready() || e.button > 2) return;
      if (this.pendingWheel) this.flushWheel();
      const p = point(e) || this.lastPoint; this.buttons = e.buttons;
      if (p) send({ kind: 'pointer', phase: 'up', ...p, button: e.button, buttons: e.buttons, clicks: Math.min(3, Math.max(1, e.detail)), modifiers: modifiers(e) });
    });
    on(surface, 'pointercancel', () => this.release());
    on(surface, 'contextmenu', e => { if (ready()) e.preventDefault(); });
    on(surface, 'wheel', e => {
      if (!ready()) return;
      const p = point(e); if (!p) return;
      e.preventDefault();
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? surface.clientHeight : 1;
      const bound = n => Number.isFinite(n) ? Math.max(-1500, Math.min(1500, n * scale)) : 0;
      const dx = bound(e.deltaX), dy = bound(e.deltaY), mods = modifiers(e);
      if (!dx && !dy) return;
      const now = performance.now();
      if (!this.pendingWheel && now - this.lastWheel >= 16) {
        this.lastWheel = now;
        send({ kind: 'wheel', ...p, dx, dy, modifiers: mods });
        return;
      }
      if (this.pendingWheel && (this.pendingWheel.modifiers !== mods
        || Math.abs(this.pendingWheel.dx + dx) > 1500
        || Math.abs(this.pendingWheel.dy + dy) > 1500)) {
        this.flushWheel();
      }
      if (this.pendingWheel) {
        this.pendingWheel.x = p.x;
        this.pendingWheel.y = p.y;
        this.pendingWheel.dx += dx;
        this.pendingWheel.dy += dy;
      } else {
        this.pendingWheel = { kind: 'wheel', ...p, dx, dy, modifiers: mods };
      }
      this.scheduleWheel();
    }, { passive: false });
    on(sink, 'keydown', e => {
      if (!ready() || this.composing || e.isComposing || e.keyCode === 229 || ['Process', 'Dead', 'Unidentified'].includes(e.key)) return;
      if (this.pendingWheel) this.flushWheel();
      this.suppressCommit = null;
      // Local clipboard events provide text even on LAN HTTP. Never route a
      // paste shortcut to the owner's OS clipboard.
      if ((e.ctrlKey || e.metaKey) && ['c', 'v', 'x'].includes(e.key.toLowerCase())) return;
      const payload = keyPayload(e, 'down'); this.pressed.set(e.code || e.key, payload);
      send(payload);
      const altGraph = e.getModifierState?.('AltGraph');
      if (e.key.length !== 1 || (e.ctrlKey || e.metaKey || e.altKey) && !altGraph) e.preventDefault();
    });
    on(sink, 'keyup', e => {
      const payload = this.pressed.get(e.code || e.key); if (!payload) return;
      this.pressed.delete(e.code || e.key); e.preventDefault();
      send({ ...payload, phase: 'up', repeat: false, modifiers: modifiers(e) });
    });
    on(sink, 'compositionstart', () => { this.composing = true; this.suppressCommit = null; });
    on(sink, 'compositionupdate', e => {
      if (!ready()) return;
      const text = e.data || ''; send({ kind: 'composition', text, start: text.length, end: text.length });
    });
    on(sink, 'compositionend', e => {
      this.composing = false;
      const text = e.data || ''; this.suppressCommit = text;
      if (text) this.text(text); else send({ kind: 'composition', text: '', start: 0, end: 0 });
      queueMicrotask(() => { if (!this.composing) sink.value = ''; });
    });
    on(sink, 'beforeinput', e => {
      if (!ready() || this.composing || e.isComposing || e.inputType === 'insertCompositionText') return;
      if (e.inputType === 'insertFromComposition' || this.suppressCommit && e.data === this.suppressCommit) {
        if (e.cancelable) e.preventDefault(); this.suppressCommit = null; return;
      }
      if (e.inputType === 'insertFromPaste') return; // handled by the paste event
      if (['insertText', 'insertReplacementText'].includes(e.inputType) && e.data != null) {
        if (e.cancelable) { e.preventDefault(); this.text(e.data); sink.value = ''; }
      } else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') {
        e.preventDefault(); this.tap('Enter', 13);
      } else if (e.inputType === 'deleteContentBackward' || e.inputType === 'deleteContentForward') {
        e.preventDefault(); this.tap(e.inputType.endsWith('Backward') ? 'Backspace' : 'Delete', e.inputType.endsWith('Backward') ? 8 : 46);
      }
    });
    on(sink, 'input', e => {
      if (this.composing || e.isComposing) return;
      if (this.suppressCommit && (e.data === this.suppressCommit || e.inputType === 'insertFromComposition')) {
        this.suppressCommit = null; sink.value = ''; return;
      }
      // Fallback for input sources whose beforeinput was non-cancelable.
      if (sink.value) { this.text(sink.value); sink.value = ''; }
    });
    on(sink, 'paste', e => {
      if (!ready()) return;
      e.preventDefault(); this.suppressCommit = null;
      const image = [...(e.clipboardData?.items || [])]
        .find(item => ['image/png', 'image/jpeg', 'image/webp'].includes(item.type))?.getAsFile();
      if (image) {
        sink.value = '';
        void this.pasteFile(image).catch(error => this.notice(error.message || '图片粘贴失败。'));
        return;
      }
      this.text(e.clipboardData?.getData('text/plain') || ''); sink.value = '';
    });
    for (const type of ['copy', 'cut']) on(sink, type, e => {
      if (!ready()) return;
      e.preventDefault(); e.clipboardData?.setData('text/plain', this.selection);
      if (type === 'cut' && this.selection) { send({ kind: 'cut' }); this.selection = ''; }
    });
    on(window, 'blur', () => this.release());
    on(document, 'visibilitychange', () => { if (document.hidden) this.release(); });
  }
  text(text) {
    // Bound individual DataChannel frames without truncating a long paste or
    // splitting UTF-16 surrogate pairs.
    let part = '';
    for (const char of text.replaceAll('\0', '')) {
      if (part.length + char.length > 2048) { this.send({ kind: 'text', text: part }); part = ''; }
      part += char;
    }
    if (part) this.send({ kind: 'text', text: part });
  }
  tap(key, keyCode) {
    const data = { kind: 'key', key, code: key, keyCode, modifiers: 0, repeat: false, location: 0 };
    this.send({ ...data, phase: 'down' }); this.send({ ...data, phase: 'up' });
  }
  place(x, y) {
    this.sink.style.left = `${Math.max(0, Math.min(innerWidth - 4, x))}px`;
    this.sink.style.top = `${Math.max(0, Math.min(innerHeight - 28, y))}px`;
  }
  focus() { if (this.ready()) this.sink.focus({ preventScroll: true }); }
  feedback(data) {
    this.selection = typeof data.selection === 'string' ? data.selection : '';
    const allowed = /^(auto|default|none|pointer|text|vertical-text|crosshair|move|grab|grabbing|not-allowed|wait|progress|help|[nesw]{1,2}-resize|[ns]s?-resize|ew-resize|col-resize|row-resize|zoom-in|zoom-out)$/;
    this.surface.style.cursor = allowed.test(data.cursor) ? data.cursor : 'default';
  }
  clearWheel() {
    if (this.wheelFrame !== null) {
      if (typeof cancelAnimationFrame === 'function' && this.wheelFrameKind === 'raf') cancelAnimationFrame(this.wheelFrame);
      else clearTimeout(this.wheelFrame);
      this.wheelFrame = null;
      this.wheelFrameKind = null;
    }
    this.pendingWheel = null;
  }
  flushWheel() {
    const pending = this.pendingWheel;
    this.clearWheel();
    if (!pending || !this.ready() || !pending.dx && !pending.dy) return;
    this.lastWheel = performance.now();
    this.send(pending);
  }
  scheduleWheel() {
    if (this.wheelFrame !== null) return;
    const run = () => {
      this.wheelFrame = null;
      this.wheelFrameKind = null;
      this.flushWheel();
    };
    if (typeof requestAnimationFrame === 'function') {
      this.wheelFrameKind = 'raf';
      this.wheelFrame = requestAnimationFrame(run);
    } else {
      this.wheelFrameKind = 'timeout';
      this.wheelFrame = setTimeout(run, 16);
      this.wheelFrame.unref?.();
    }
  }
  release() {
    this.clearWheel();
    if (this.ready()) this.send({ kind: 'release' });
    this.pressed.clear(); this.buttons = 0; this.composing = false; this.suppressCommit = null; this.sink.value = '';
  }
  destroy() { this.release(); this.handlers.splice(0).forEach(remove => remove()); }
}
