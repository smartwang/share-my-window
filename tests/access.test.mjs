import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const admin = 'access-integration-owner-'.repeat(3);
let root, origin, child, env;
async function start() {
  child = spawn(process.env.SWM_TEST_SERVER || resolve('target/debug/share-my-window' + (process.platform === 'win32' ? '.exe' : '')), [], {
    env, stdio: 'ignore', windowsHide: true,
  });
  for (let attempt = 0; attempt < 120; attempt++) {
    try { if ((await fetch(origin + '/health')).ok) return; } catch {}
    await delay(50);
  }
  throw Error('access test server failed to start');
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const exit = new Promise(resolve => child.once('exit', resolve));
  child.kill(); await exit;
}
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'swm-access-test-'));
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  origin = `http://127.0.0.1:${port}`;
  env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SWM_'))),
    SWM_ADMIN_TOKEN: admin, SWM_BIND: `127.0.0.1:${port}`, SWM_PUBLIC_ORIGIN: origin,
    SWM_DATA_FILE: join(root, 'management.json'), SWM_BROWSER_DATA_DIR: join(root, 'browsers') };
  await start();
});
after(async () => { await stop(); if (root) await rm(root, { recursive: true, force: true }); });

async function request(path, body, { method = body ? 'POST' : 'GET', token = admin } = {}) {
  const response = await fetch(origin + path, { method,
    headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, value: await response.json().catch(() => null) };
}
async function ok(path, body, options) {
  const result = await request(path, body, options);
  assert.ok(result.status >= 200 && result.status < 300, `${path}: ${result.status} ${result.value?.error || ''}`);
  return result.value;
}
const openPath = url => `/api/access/${new URL(url).pathname.split('/').at(-1)}/open`;

test('grants create stable scoped URLs, require admin and do not consume capacity', async () => {
  const host = await ok('/api/manage/hosts', { name: 'External fixture' });
  const a = await ok('/api/manage/users', { name: 'Alice' });
  const b = await ok('/api/manage/users', { name: 'Bob' });
  const resource = await ok('/api/manage/resources', { name: 'Shared fixture', hostId: host.id, url: origin + '/test-page', capacity: 2 });
  assert.equal((await request('/api/manage/grants', { userId: a.id, resourceId: resource.id }, { token: a.token })).status, 401);
  const grantA = await ok('/api/manage/grants', { userId: a.id, resourceId: resource.id });
  const grantB = await ok('/api/manage/grants', { userId: b.id, resourceId: resource.id });
  assert.notEqual(grantA.accessUrl, grantB.accessUrl);
  assert.deepEqual(await ok('/api/manage/grants', { userId: a.id, resourceId: resource.id }), grantA);
  assert.equal((await ok('/api/manage/state')).assignments.length, 0);
  const me = await ok('/api/manage/me', null, { token: a.token });
  assert.equal(me.resources[0].accessUrl, grantA.accessUrl);
  assert.deepEqual(me.resources[0].accessLinks.map(link => link.userId), [a.id]);
  assert.equal(JSON.stringify(me).includes(grantB.accessUrl), false, 'must not leak another user capability');
  assert.equal((await request('/api/manage/state', null, { token: new URL(grantA.accessUrl).pathname.split('/').at(-1) })).status, 401);
  assert.equal((await request('/api/access/invalid/open', {}, { token: null })).status, 404);
});

test('concurrent URL opens and stale reopen requests create only one active assignment', async () => {
  const state = await ok('/api/manage/state');
  const host = state.hosts.find(h => h.name === 'External fixture');
  const resource = state.resources[0];
  const link = resource.accessLinks[0];
  await ok('/api/manage/hosts/poll', null, { token: host.token });
  const opened = await Promise.all(Array.from({ length: 8 }, () => ok(openPath(link.url), {}, { token: null })));
  const assignmentId = opened[0].assignmentId;
  assert.equal(new Set(opened.map(item => item.assignmentId)).size, 1);
  const command = (await ok('/api/manage/hosts/poll', null, { token: host.token })).commands.find(c => c.assignmentId === assignmentId && c.type === 'create');
  const room = await ok('/api/rooms', {}, { token: host.token });
  await ok('/api/manage/hosts/result', { commandId: command.id, assignmentId, ok: true, status: 'ready', roomId: room.room, hostToken: room.hostToken }, { token: host.token });
  assert.equal((await ok(openPath(link.url), {}, { token: null })).status, 'ready');
  await ok(`/api/rooms/${room.room}`, null, { method: 'DELETE', token: room.hostToken });
  const blockedReopens = await Promise.all(Array.from({ length: 5 }, () => request(`/api/manage/assignments/${assignmentId}/reopen`, {})));
  assert.ok(blockedReopens.every(result => result.status === 409));
  const oldCommands = (await ok('/api/manage/hosts/poll', null, { token: host.token })).commands;
  const cleanup = oldCommands.find(c => c.assignmentId === assignmentId && c.type === 'release');
  assert.ok(cleanup);
  await ok('/api/manage/hosts/result', {
    commandId: cleanup.id, assignmentId, ok: true, status: 'released',
  }, { token: host.token });
  const reopens = await Promise.all(Array.from({ length: 5 }, () => ok(`/api/manage/assignments/${assignmentId}/reopen`, {})));
  assert.equal(new Set(reopens.map(a => a.id)).size, 1);
  assert.notEqual(reopens[0].id, assignmentId);
});

test('revocation closes the room, denies old URL and re-grant issues a different URL', async () => {
  const state = await ok('/api/manage/state');
  const resource = state.resources[0], host = state.hosts.find(h => h.id === resource.hostId);
  const link = resource.accessLinks[0];
  const opened = await ok(openPath(link.url), {}, { token: null });
  const command = (await ok('/api/manage/hosts/poll', null, { token: host.token })).commands.find(c => c.assignmentId === opened.assignmentId && c.type === 'create');
  const room = await ok('/api/rooms', {}, { token: host.token });
  await ok('/api/manage/hosts/result', { commandId: command.id, assignmentId: opened.assignmentId, ok: true, status: 'ready', roomId: room.room, hostToken: room.hostToken }, { token: host.token });
  await ok(`/api/manage/resources/${resource.id}`, { allowedUserIds: resource.allowedUserIds.filter(id => id !== link.userId) }, { method: 'PATCH' });
  assert.equal((await request(openPath(link.url), {}, { token: null })).status, 404);
  assert.equal((await request(`/api/manage/assignments/${opened.assignmentId}/connect`)).status, 403);
  assert.equal((await request(`/api/rooms/${room.room}`, null, { method: 'DELETE', token: room.hostToken })).status, 401);
  const newLink = await ok('/api/manage/grants', { userId: link.userId, resourceId: resource.id });
  assert.notEqual(newLink.accessUrl, link.url);
  const cleanup = (await ok('/api/manage/hosts/poll', null, { token: host.token })).commands.find(
    command => command.assignmentId === opened.assignmentId && command.type === 'release',
  );
  if (cleanup) {
    await ok('/api/manage/hosts/result', {
      commandId: cleanup.id,
      assignmentId: opened.assignmentId,
      ok: true,
      status: 'released',
    }, { token: host.token });
  }
});

test('restart preserves links and disabled launch settings, frees stale capacity and permits a new session', async () => {
  let state = await ok('/api/manage/state');
  const local = await ok('/api/manage/hosts', {name:'Local restart fixture',localManaged:true});
  await ok(`/api/manage/hosts/${local.id}`, { launchPath: '' }, { method: 'PATCH' });
  const resource = state.resources[0], host = state.hosts.find(h => h.id === resource.hostId);
  const link = resource.accessLinks[0];
  await ok(openPath(link.url), {}, { token: null });
  await stop(); await start();
  state = await ok('/api/manage/state');
  assert.equal(state.hosts.find(h => h.id === local.id).launchPath, null);
  assert.deepEqual(state.resources[0].accessLinks, resource.accessLinks);
  assert.equal(state.assignments.some(a => ['ready', 'queued', 'starting', 'orphaned'].includes(a.status)), false);
  const restartPoll = await ok('/api/manage/hosts/poll', null, { token: host.token });
  const restartCleanup = restartPoll.commands.find(command => command.type === 'release');
  if (restartCleanup) {
    await ok('/api/manage/hosts/result', {
      commandId: restartCleanup.id,
      assignmentId: restartCleanup.assignmentId,
      ok: true,
      status: 'released',
    }, { token: host.token });
  }
  assert.equal((await ok(openPath(link.url), {}, { token: null })).status, 'queued');
});

test('installed browser discovery requires admin and registration uses only discovered paths', async t => {
  const user=await ok('/api/manage/users',{name:'Discovery user'});
  assert.equal((await request('/api/manage/browsers/discover',null,{token:user.token})).status,401);
  assert.equal((await request('/api/manage/browsers',{name:'Unauthorized',candidateId:'forged'},{token:user.token})).status,401);
  const discovery=await ok('/api/manage/browsers/discover');
  assert.equal(new Set(discovery.browsers.map(b=>b.id)).size,discovery.browsers.length);
  assert.equal((await request('/api/manage/browsers',{name:'Forged',candidateId:'C:/arbitrary.exe'})).status,404);
  const candidate=discovery.browsers.find(b=>b.supported);
  if (!candidate) { t.skip('no installed supported browser'); return; }
  const before=(await ok('/api/manage/state')).hosts.length;
  const browser=await ok('/api/manage/browsers',{name:'Registered detection fixture',candidateId:candidate.id});
  assert.equal(browser.launchPath,candidate.path);
  assert.equal(browser.localManaged,true);
  assert.equal(browser.lastLaunchAt,0,'registration must not launch the browser');
  assert.equal((await request('/api/manage/browsers',{name:browser.name,candidateId:candidate.id})).status,409);
  assert.equal((await ok('/api/manage/state')).hosts.length,before+1);
});

test('browser and website allocation enforces membership and scoped revocation', async () => {
  const a=await ok('/api/manage/hosts',{name:'Browser A'}), b=await ok('/api/manage/hosts',{name:'Browser B'});
  const alice=await ok('/api/manage/users',{name:'Scoped Alice'}), bob=await ok('/api/manage/users',{name:'Scoped Bob'});
  const site=await ok(`/api/manage/browsers/${a.id}/sites`,{name:'Allowed website',url:origin+'/test-page'});
  assert.equal(site.hostId,a.id); assert.equal(site.capacity,1);
  assert.equal((await request('/api/manage/grants',{userId:alice.id,browserId:b.id,siteId:site.id})).status,400);
  const grant=await ok('/api/manage/grants',{userId:alice.id,browserId:a.id,siteId:site.id});
  const other=await ok('/api/manage/grants',{userId:bob.id,browserId:a.id,siteId:site.id});
  assert.deepEqual(await ok('/api/manage/grants',{userId:alice.id,browserId:a.id,siteId:site.id}),grant);
  assert.equal((await request(`/api/manage/grants/${site.id}/${bob.id}`,null,{method:'DELETE',token:alice.token})).status,401);
  await ok(`/api/manage/grants/${site.id}/${alice.id}`,null,{method:'DELETE'});
  assert.equal((await request(openPath(grant.accessUrl),{},{token:null})).status,404);
  const result=(await ok('/api/manage/state')).resources.find(r=>r.id===site.id);
  assert.deepEqual(result.allowedUserIds,[bob.id]); assert.equal(result.accessLinks[0].url,other.accessUrl);
  await ok(`/api/manage/resources/${site.id}`,{enabled:false},{method:'PATCH'});
  assert.equal((await request('/api/manage/grants',{userId:alice.id,browserId:a.id,siteId:site.id})).status,409);
});

test('polling a failed launch returns its error instead of creating endless new sessions', async () => {
  const state = await ok('/api/manage/state'), resource = state.resources[0];
  const host = state.hosts.find(h => h.id === resource.hostId);
  const link = resource.accessLinks[0];
  const opened = await ok(openPath(link.url), {}, { token: null });
  const command = (await ok('/api/manage/hosts/poll', null, { token: host.token })).commands.find(c => c.assignmentId === opened.assignmentId && c.type === 'create');
  await ok('/api/manage/hosts/result', { commandId: command.id, assignmentId: opened.assignmentId, status: 'failed', error: 'fixture startup failed' }, { token: host.token });
  const cleanup = (await ok('/api/manage/hosts/poll', null, { token: host.token })).commands.find(c => c.assignmentId === opened.assignmentId && c.type === 'release');
  assert.ok(cleanup, 'failed launch must clean up its partially created tab');
  await ok('/api/manage/hosts/result', { commandId: cleanup.id, assignmentId: opened.assignmentId, ok: true, status: 'released' }, { token: host.token });
  const before = (await ok('/api/manage/state')).assignments.length;
  const failure = await request(openPath(link.url), { assignmentId: opened.assignmentId }, { token: null });
  assert.equal(failure.status, 409);
  assert.equal(failure.value.error, 'fixture startup failed');
  assert.equal((await ok('/api/manage/state')).assignments.length, before);
  assert.notEqual((await ok(openPath(link.url), {}, { token: null })).assignmentId, opened.assignmentId, 'explicitly reopening the URL retries a failed attempt');
});

test('batch grants, user rename, bulk release and history pruning enforce admin auth and atomicity', async () => {
  const host = await ok('/api/manage/hosts', { name: 'Batch Browser' });
  const u1 = await ok('/api/manage/users', { name: 'Batch User 1' });
  const u2 = await ok('/api/manage/users', { name: 'Batch User 2' });
  const s1 = await ok(`/api/manage/browsers/${host.id}/sites`, { name: 'Site One', url: origin + '/test-page?b=1', capacity: 2 });
  const s2 = await ok(`/api/manage/browsers/${host.id}/sites`, { name: 'Site Two', url: origin + '/test-page?b=2', capacity: 2 });

  assert.equal((await request(`/api/manage/users/${u1.id}`, { name: 'Hacked' }, { method: 'PATCH', token: u1.token })).status, 401);
  assert.equal((await request(`/api/manage/users/${u1.id}`, { name: '   ' }, { method: 'PATCH' })).status, 400);
  const renamed = await ok(`/api/manage/users/${u1.id}`, { name: 'Renamed User 1' }, { method: 'PATCH' });
  assert.equal(renamed.name, 'Renamed User 1');
  assert.equal(renamed.token, u1.token);

  assert.equal((await request('/api/manage/grants/batch', { userIds: [u1.id], siteIds: [s1.id] }, { token: u1.token })).status, 401);
  assert.equal((await request('/api/manage/grants/batch', { userIds: [], siteIds: [s1.id] })).status, 400);
  const batch = await ok('/api/manage/grants/batch', { userIds: [u1.id, u2.id, u1.id], siteIds: [s1.id, s2.id] });
  assert.equal(batch.count, 4);
  assert.equal(batch.created.length, 4);
  const repeat = await ok('/api/manage/grants/batch', { userIds: [u1.id, u2.id], siteIds: [s1.id, s2.id] });
  assert.deepEqual(repeat.created, batch.created, 'batch grant must be idempotent for existing links');

  await ok('/api/manage/hosts/poll', null, { token: host.token });
  const opened = await ok(openPath(batch.created[0].accessUrl), {}, { token: null });
  assert.equal(opened.status, 'queued');
  assert.equal((await request('/api/manage/assignments/release-all', {}, { token: u1.token })).status, 401);
  const released = await ok('/api/manage/assignments/release-all', { hostId: host.id });
  assert.ok(released.released >= 1);
  const poll = await ok('/api/manage/hosts/poll', null, { token: host.token });
  for (const cmd of poll.commands.filter(c => c.type === 'release')) {
    await ok('/api/manage/hosts/result', { commandId: cmd.id, assignmentId: cmd.assignmentId, ok: true, status: 'released' }, { token: host.token });
  }

  assert.equal((await request('/api/manage/assignments/prune', {}, { token: u1.token })).status, 401);
  const pruned = await ok('/api/manage/assignments/prune', {});
  assert.ok(pruned.removed >= 1);
  const after = await ok('/api/manage/state');
  assert.ok(after.assignments.every(a => !['released', 'failed'].includes(a.status)), 'pruning must remove terminal history records');

  await ok(`/api/manage/resources/${s2.id}`, { enabled: false }, { method: 'PATCH' });
  assert.equal((await request('/api/manage/grants/batch', { userIds: [u1.id], siteIds: [s1.id, s2.id] })).status, 409);
});

test('force delete and bulk cleanup cover browsers, websites, users and grants safely', async () => {
  const h1 = await ok('/api/manage/hosts', { name: 'Cleanup Active Host' });
  const hEmpty = await ok('/api/manage/hosts', { name: 'Cleanup Empty Host' });
  const uActive = await ok('/api/manage/users', { name: 'Cleanup Active User' });
  const uIdle = await ok('/api/manage/users', { name: 'Cleanup Idle User' });
  const sActive = await ok(`/api/manage/browsers/${h1.id}/sites`, { name: 'Active Site', url: origin + '/test-page?c=1' });
  const sDisabled = await ok(`/api/manage/browsers/${h1.id}/sites`, { name: 'Disabled Site', url: origin + '/test-page?c=2' });
  await ok(`/api/manage/resources/${sDisabled.id}`, { enabled: false }, { method: 'PATCH' });
  const grant = await ok('/api/manage/grants', { userId: uActive.id, browserId: h1.id, siteId: sActive.id });

  // Non-admin cannot invoke any cleanup endpoint
  for (const path of ['/api/manage/hosts/cleanup', '/api/manage/resources/cleanup', '/api/manage/users/cleanup', '/api/manage/grants/cleanup']) {
    assert.equal((await request(path, {}, { token: uActive.token })).status, 401);
  }

  // Bring host online and create an active assignment
  await ok('/api/manage/hosts/poll', null, { token: h1.token });
  const opened = await ok(openPath(grant.accessUrl), {}, { token: null });
  assert.equal(opened.status, 'queued');

  // Without force, active host / site / user deletes still fail closed with 409
  assert.equal((await request(`/api/manage/hosts/${h1.id}`, null, { method: 'DELETE' })).status, 409);
  assert.equal((await request(`/api/manage/resources/${sActive.id}`, null, { method: 'DELETE' })).status, 409);
  assert.equal((await request(`/api/manage/users/${uActive.id}`, null, { method: 'DELETE' })).status, 409);

  // Scope cleanups remove empty host, disabled site, and unassigned user without touching active items
  const emptyHosts = await ok('/api/manage/hosts/cleanup', { scope: 'empty', force: false });
  assert.ok(emptyHosts.deleted >= 1);
  assert.equal((await ok('/api/manage/state')).hosts.some(h => h.id === hEmpty.id), false);

  const disabledRes = await ok('/api/manage/resources/cleanup', { scope: 'disabled', hostId: h1.id });
  assert.equal(disabledRes.deleted, 1);
  assert.equal((await ok('/api/manage/state')).resources.some(r => r.id === sDisabled.id), false);

  const idleUsers = await ok('/api/manage/users/cleanup', { scope: 'unassigned', force: false });
  assert.ok(idleUsers.deleted >= 1);
  assert.equal((await ok('/api/manage/state')).users.some(u => u.id === uIdle.id), false);

  // Batch grant cleanup revokes pairs and retires active sessions
  const revoked = await ok('/api/manage/grants/cleanup', { pairs: [{ siteId: sActive.id, userId: uActive.id }] });
  assert.equal(revoked.revoked, 1);
  assert.equal((await request(openPath(grant.accessUrl), {}, { token: null })).status, 404);
  const cleanupPoll = await ok('/api/manage/hosts/poll', null, { token: h1.token });
  for (const cmd of cleanupPoll.commands.filter(c => c.type === 'release')) {
    await ok('/api/manage/hosts/result', { commandId: cmd.id, assignmentId: cmd.assignmentId, ok: true, status: 'released' }, { token: h1.token });
  }

  // Re-grant and re-open, then verify ?force=true deletes an active user and an active host cleanly
  const g2 = await ok('/api/manage/grants', { userId: uActive.id, browserId: h1.id, siteId: sActive.id });
  const opened2 = await ok(openPath(g2.accessUrl), {}, { token: null });
  assert.equal(opened2.status, 'queued');
  assert.equal((await request(`/api/manage/users/${uActive.id}?force=true`, null, { method: 'DELETE' })).status, 204);
  assert.equal((await ok('/api/manage/state')).users.some(u => u.id === uActive.id), false);

  const poll2 = await ok('/api/manage/hosts/poll', null, { token: h1.token });
  for (const cmd of poll2.commands.filter(c => c.type === 'release')) {
    await ok('/api/manage/hosts/result', { commandId: cmd.id, assignmentId: cmd.assignmentId, ok: true, status: 'released' }, { token: h1.token });
  }
  const u3 = await ok('/api/manage/users', { name: 'Cleanup Force Host User' });
  const g3 = await ok('/api/manage/grants', { userId: u3.id, browserId: h1.id, siteId: sActive.id });
  await ok(openPath(g3.accessUrl), {}, { token: null });
  assert.equal((await request(`/api/manage/hosts/${h1.id}?force=true`, null, { method: 'DELETE' })).status, 204);
  const finalState = await ok('/api/manage/state');
  assert.equal(finalState.hosts.some(h => h.id === h1.id), false);
  assert.equal(finalState.resources.some(r => r.id === sActive.id), false);
  assert.equal(finalState.assignments.some(a => a.hostId === h1.id), false, 'deleting a browser must remove its assignment logs');

  // Single terminal assignment delete and status-filtered history pruning
  const h2 = await ok('/api/manage/hosts', { name: 'Log Host' });
  const u4 = await ok('/api/manage/users', { name: 'Log User' });
  const sLog = await ok(`/api/manage/browsers/${h2.id}/sites`, { name: 'Log Site', url: origin + '/test-page?log=1', capacity: 2 });
  const gLog = await ok('/api/manage/grants', { userId: u4.id, browserId: h2.id, siteId: sLog.id });
  await ok('/api/manage/hosts/poll', null, { token: h2.token });
  const aFail = await ok(openPath(gLog.accessUrl), {}, { token: null });
  const cFail = (await ok('/api/manage/hosts/poll', null, { token: h2.token })).commands.find(c => c.assignmentId === aFail.assignmentId && c.type === 'create');
  assert.equal((await request(`/api/manage/assignments/${aFail.assignmentId}`, null, { method: 'DELETE' })).status, 409, 'active assignment cannot be deleted directly');
  await ok('/api/manage/hosts/result', { commandId: cFail.id, assignmentId: aFail.assignmentId, status: 'failed', error: 'demo fail' }, { token: h2.token });
  const cRel = (await ok('/api/manage/hosts/poll', null, { token: h2.token })).commands.find(c => c.assignmentId === aFail.assignmentId && c.type === 'release');
  if (cRel) await ok('/api/manage/hosts/result', { commandId: cRel.id, assignmentId: aFail.assignmentId, ok: true, status: 'released' }, { token: h2.token });
  const aFail2 = await ok(openPath(gLog.accessUrl), {}, { token: null });
  const cFail2 = (await ok('/api/manage/hosts/poll', null, { token: h2.token })).commands.find(c => c.assignmentId === aFail2.assignmentId && c.type === 'create');
  await ok('/api/manage/hosts/result', { commandId: cFail2.id, assignmentId: aFail2.assignmentId, status: 'failed', error: 'demo fail 2' }, { token: h2.token });
  const cRel2 = (await ok('/api/manage/hosts/poll', null, { token: h2.token })).commands.find(c => c.assignmentId === aFail2.assignmentId && c.type === 'release');
  if (cRel2) await ok('/api/manage/hosts/result', { commandId: cRel2.id, assignmentId: aFail2.assignmentId, ok: true, status: 'released' }, { token: h2.token });
  assert.equal((await request(`/api/manage/assignments/${aFail.assignmentId}`, null, { method: 'DELETE' })).status, 204);
  const prunedFailed = await ok('/api/manage/assignments/prune', { status: 'failed' });
  assert.ok(prunedFailed.removed >= 1);
  assert.equal((await ok('/api/manage/state')).assignments.some(a => a.id === aFail2.assignmentId), false);
});
