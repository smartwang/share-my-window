import test from 'node:test';
import assert from 'node:assert/strict';
import { captureConstraints, preferredVideoCodecs, stopCapture, videoEncodingPolicy } from '../extension/capture.js';
import { PageController } from '../extension/page-control.js';
test('tab capture opens a fixed physical rectangle, not square maxima or advisory ideals', () => {
  for (const [w,h] of [[1600,900],[800,1200],[2880,1800]]) {
    const m = captureConstraints('tab-id',w,h).video.mandatory;
    assert.equal(m.minWidth,w); assert.equal(m.maxWidth,w);
    assert.equal(m.minHeight,h); assert.equal(m.maxHeight,h);
    assert.equal(m.chromeMediaSource,'tab'); assert.equal(m.maxFrameRate,60);
  }
  assert.throws(()=>captureConstraints('',1200,800));
  assert.throws(()=>captureConstraints('id',0,900));
});
test('video encoding policy bounds bitrate, framerate and contentHint by source and preference', () => {
  const managed = videoEncodingPolicy({ source: 'debugger', degradationPreference: 'balanced', width: 2560, height: 1440 });
  assert.equal(managed.contentHint, 'detail');
  assert.equal(managed.maxFramerate, 30);
  assert.equal(managed.maxBitrate, 14_000_000);
  const managedSmall = videoEncodingPolicy({ source: 'debugger', degradationPreference: 'balanced', width: 1280, height: 720 });
  assert.equal(managedSmall.maxBitrate, 4_000_000);
  const managedHigh = videoEncodingPolicy({ source: 'debugger', degradationPreference: 'maintain-resolution', width: 2560, height: 1440 });
  assert.equal(managedHigh.maxFramerate, 30);
  assert.equal(managedHigh.maxBitrate, 16_000_000);
  const tabBalanced = videoEncodingPolicy({ source: 'tab', degradationPreference: 'balanced', width: 2880, height: 1800 });
  assert.equal(tabBalanced.contentHint, 'detail');
  assert.equal(tabBalanced.maxFramerate, 60);
  assert.equal(tabBalanced.maxBitrate, 14_000_000);
  const tabSmooth = videoEncodingPolicy({ source: 'tab', degradationPreference: 'maintain-framerate', width: 1280, height: 720 });
  assert.equal(tabSmooth.contentHint, 'motion');
  assert.equal(tabSmooth.maxFramerate, 60);
  assert.equal(tabSmooth.maxBitrate, 3_225_600);
  const tabSharp = videoEncodingPolicy({ source: 'tab', degradationPreference: 'maintain-resolution', width: 2560, height: 1440 });
  assert.equal(tabSharp.contentHint, 'detail');
  assert.equal(tabSharp.maxFramerate, 30);
  assert.equal(tabSharp.maxBitrate, 16_000_000);
});
test('preferredVideoCodecs prioritizes VP9 profile 0 for sharp text and H264 for motion while keeping RTX', () => {
  const sample = [
    { mimeType: 'video/VP8' },
    { mimeType: 'video/rtx', sdpFmtpLine: 'apt=96' },
    { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f' },
    { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=2' },
    { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=0' },
  ];
  const balanced = preferredVideoCodecs(sample, 'balanced');
  assert.equal(balanced[0].mimeType, 'video/VP9');
  assert.equal(balanced[0].sdpFmtpLine, 'profile-id=0');
  assert.equal(balanced[1].mimeType, 'video/VP9');
  assert.equal(balanced[2].mimeType, 'video/H264');
  assert.equal(balanced[3].mimeType, 'video/VP8');
  assert.equal(balanced[4].mimeType, 'video/rtx');
  const smooth = preferredVideoCodecs(sample, 'maintain-framerate');
  assert.equal(smooth[0].mimeType, 'video/H264');
  assert.equal(smooth[1].mimeType, 'video/VP9');
  assert.equal(smooth[1].sdpFmtpLine, 'profile-id=0');
});
test('replacing capture stops its tracks without treating it as session termination', () => {
  let stopped=0; const track={onended:()=>assert.fail('manual stop must not end sharing'),stop(){stopped++;}};
  stopCapture({getTracks:()=>[track]}); assert.equal(stopped,1); assert.equal(track.onended,null);
});
test('failed capture resize can retry identical geometry and still restores emulation', async () => {
  const commands=[]; let fail=true;
  const controller=new PageController(async(m)=>{commands.push(m);}, async()=>{if(fail)throw new Error('temporary capture failure');});
  const size={width:1600,height:900,dpr:1};
  await assert.rejects(controller.fit(size)); assert.equal(controller.resize,null);
  fail=false; await controller.fit(size); assert.equal(controller.resize.width,1600);
  await controller.close(); assert.ok(commands.includes('Emulation.clearDeviceMetricsOverride'));
  const broken=new PageController(async(m)=>commands.push(m), async()=>{throw new Error('stop during resize');});
  await assert.rejects(broken.fit(size)); await broken.close();
  assert.equal(commands.filter(m=>m==='Emulation.clearDeviceMetricsOverride').length,2);
});
test('resize repair reapplies identical page metrics', async () => {
  const commands = [];
  const controller = new PageController(async method => { commands.push(method); }, async () => {});
  const size = { kind: 'resize', width: 1600, height: 900, dpr: 1 };
  await controller.dispatch(size);
  await controller.dispatch({ ...size, repair: true });
  assert.equal(commands.filter(method => method === 'Emulation.setDeviceMetricsOverride').length, 2);
});
test('surface inspection never blocks wheel/typing dispatch and deduplicates unchanged feedback', async () => {
  let evals = 0, releaseEval, selection = '';
  const emitted = [], dispatched = [];
  const controller = new PageController(async (method, params) => {
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
    if (method === 'Runtime.evaluate') {
      evals++;
      if (evals === 1) await new Promise(resolve => { releaseEval = resolve; });
      return { result: { value: { cursor: 'default', selection, editable: true } } };
    }
    if (method === 'Input.dispatchMouseEvent') dispatched.push([method, params]);
    return {};
  }, async payload => { emitted.push(payload); });
  await controller.initialize();
  for (let i = 0; i < 5; i++) {
    await controller.dispatch({ kind: 'wheel', x: 0.5, y: 0.5, dx: 0, dy: 40, modifiers: 0 });
  }
  assert.equal(dispatched.length, 5, 'wheel events must dispatch immediately while Runtime.evaluate is in flight');
  assert.equal(evals, 1, 'burst wheel events must not stack parallel Runtime.evaluate calls');
  releaseEval();
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(emitted.length, 1, 'identical surface snapshots must not emit duplicate messages');
  selection = 'selected text';
  await controller.dispatch({ kind: 'key', phase: 'down', key: 'a', code: 'KeyA', keyCode: 65, modifiers: 2, repeat: false, location: 0 });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(emitted.at(-1)?.selection, 'selected text', 'Ctrl+A must refresh selection immediately');
  await controller.close();
});
test('slow surface inspection cools down after completion and urgent/reset refreshes always emit', async () => {
  let evals = 0, releaseSlow;
  const emitted = [], expressions = [];
  const controller = new PageController(async (method, params) => {
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 1000, clientHeight: 800 } };
    if (method === 'Runtime.evaluate') {
      evals++;
      expressions.push(params.expression);
      if (evals === 1) await new Promise(resolve => { releaseSlow = resolve; });
      return { result: { value: { cursor: 'pointer', selection: 'kept', editable: false } } };
    }
    return {};
  }, async payload => { emitted.push(payload); });
  await controller.initialize();
  await controller.dispatch({ kind: 'wheel', x: 0.25, y: 0.5, dx: 0, dy: 60, modifiers: 0 });
  assert.deepEqual(controller.point, { x: 250, y: 400 }, 'wheel must update inspection coordinates');
  assert.ok(expressions[0].includes('{"x":250,"y":400}'));
  await controller.dispatch({ kind: 'wheel', x: 0.3, y: 0.5, dx: 0, dy: 60, modifiers: 0 });
  await new Promise(resolve => setTimeout(resolve, 140));
  releaseSlow();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(evals, 1, 'slow Runtime.evaluate must cool down after completion rather than firing back-to-back');
  await new Promise(resolve => setTimeout(resolve, 130));
  assert.equal(evals, 2, 'trailing inspection must run after the post-completion cooldown');
  assert.equal(emitted.length, 1, 'non-urgent trailing inspection still deduplicates unchanged snapshots');
  await controller.dispatch({ kind: 'pointer', phase: 'up', x: 0.3, y: 0.5, button: 0, buttons: 0, clicks: 1, modifiers: 0 });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(emitted.length, 2, 'urgent pointerup must emit even when the snapshot matches the cached one');
  controller.resetSurface();
  await controller.surface(true);
  assert.equal(emitted.length, 3, 'resetSurface must clear dedup cache for a new viewer');
  await controller.close();
});
