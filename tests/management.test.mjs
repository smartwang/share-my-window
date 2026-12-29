import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

let child;
let origin;
let dataDir;

before(async () => {
  const probe = createServer();
  await new Promise(resolveProbe => probe.listen(0, '127.0.0.1', resolveProbe));
  const port = probe.address().port;
  await new Promise(resolveProbe => probe.close(resolveProbe));
  origin = `http://127.0.0.1:${port}`;
  dataDir = await mkdtemp(join(tmpdir(), 'swm-management-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SWM_')));
  Object.assign(env, {
    SWM_NO_AUTH: '1',
    SWM_BIND: `127.0.0.1:${port}`,
    SWM_PUBLIC_ORIGIN: origin,
    SWM_DATA_FILE: join(dataDir, 'management.json'),
  });
  child = spawn(process.env.SWM_TEST_SERVER || resolve('target/debug/share-my-window' + (process.platform === 'win32' ? '.exe' : '')), [], {
    env,
    stdio: 'ignore',
  });
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      if ((await fetch(origin + '/health')).ok) return;
    } catch {}
    await delay(50);
  }
  throw new Error('Management test server did not start.');
});

after(async () => {
  child?.kill();
  await rm(dataDir, { recursive: true, force: true });
});

async function json(path, options = {}) {
  const response = await fetch(origin + path, options);
  const value = await response.json().catch(() => null);
  return { response, value };
}

async function create(path, body, headers = {}) {
  const result = await json(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  assert.ok(result.response.ok, `${path} returned HTTP ${result.response.status}`);
  return result.value;
}

test('managed assignment moves from queue to ready and releases cleanly', async () => {
  assert.deepEqual((await json('/api/manage/config')).value.noAuth, true);
  const host = await create('/api/manage/hosts', { name: 'Integration host' });
  const user = await create('/api/manage/users', { name: 'Integration user' });
  const otherUser = await create('/api/manage/users', { name: 'Other user' });
  const resource = await create('/api/manage/resources', {
    name: 'Integration resource',
    hostId: host.id,
    url: origin + '/test-page',
    capacity: 1,
    allowedUserIds: [user.id],
  });

  const stateWithSecrets = (await json('/api/manage/state')).value;
  assert.equal(stateWithSecrets.hosts.find(item => item.id === host.id).token, host.token);
  assert.equal(stateWithSecrets.users.find(item => item.id === user.id).token, user.token);
  assert.match(
    stateWithSecrets.users.find(item => item.id === user.id).manageUrl,
    new RegExp(`/manage#user=${user.token}$`),
  );
  const userView = (await json('/api/manage/me', {
    headers: { 'x-swm-user-id': user.id },
  })).value;
  assert.equal(userView.user.token, user.token);
  const linkedUserView = await json('/api/manage/me', {
    headers: { Authorization: `Bearer ${user.token}` },
  });
  assert.equal(linkedUserView.response.status, 200);
  assert.equal(linkedUserView.value.user.id, user.id);
  assert.deepEqual(userView.resources.map(item => item.id), [resource.id]);
  assert.equal(userView.resources[0].hostName, undefined);
  assert.ok(!JSON.stringify(userView).includes(host.name));
  const blocked = await json('/api/manage/assignments', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-swm-user-id': otherUser.id },
    body: JSON.stringify({ resourceId: resource.id }),
  });
  assert.equal(blocked.response.status, 403);
  const updated = await json(`/api/manage/resources/${resource.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ allowedUserIds: [user.id, otherUser.id] }),
  });
  assert.equal(updated.response.status, 200);
  const otherUserView = (await json('/api/manage/me', {
    headers: { 'x-swm-user-id': otherUser.id },
  })).value;
  assert.deepEqual(otherUserView.resources.map(item => item.id), [resource.id]);
  assert.equal((await json(`/api/manage/resources/${resource.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ allowedUserIds: [user.id] }),
  })).response.status, 200);

  await json('/api/manage/hosts/poll', { headers: { 'x-swm-host-id': host.id } });
  const assignment = await create('/api/manage/assignments', {
    userId: user.id,
    resourceId: resource.id,
  });
  const poll = () => json('/api/manage/hosts/poll', { headers: { 'x-swm-host-id': host.id } });
  const command = (await json('/api/manage/hosts/poll', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-swm-host-id': host.id },
    body: JSON.stringify({
      windows: [{
        windowId: 42,
        tabId: 84,
        assignmentId: assignment.id,
        title: 'Integration window',
        url: resource.url,
        state: 'created',
        tabCount: 1,
      }],
    }),
  })).value.commands.find(item => item.type === 'create');
  assert.equal(command.assignmentId, assignment.id);
  const windowState = (await json('/api/manage/state')).value.hosts.find(item => item.id === host.id);
  assert.equal(windowState.windows[0].userName, user.name);
  assert.equal(windowState.windows[0].resourceName, resource.name);
  assert.equal(windowState.windows[0].windowId, 42);

  const room = (await json('/api/rooms', {
    method: 'POST',
    headers: { 'x-swm-host-id': host.id },
  })).value;
  await create('/api/manage/hosts/result', {
    commandId: command.id,
    assignmentId: assignment.id,
    ok: true,
    status: 'ready',
    roomId: room.room,
    hostToken: room.hostToken,
  }, { 'x-swm-host-id': host.id });

  await create(`/api/manage/assignments/${assignment.id}/focus`, {});
  const focusCommand = (await poll()).value.commands.find(item => item.type === 'focus');
  assert.equal(focusCommand.assignmentId, assignment.id);
  await create('/api/manage/hosts/result', {
    commandId: focusCommand.id,
    assignmentId: assignment.id,
    ok: true,
    status: 'focused',
  }, { 'x-swm-host-id': host.id });

  const connected = await json(`/api/manage/assignments/${assignment.id}/connect`, {
    headers: { 'x-swm-user-id': user.id },
  });
  assert.equal(connected.response.status, 200);
  assert.match(connected.value.url, /#room=/);

  const activeResourceDelete = await json(`/api/manage/resources/${resource.id}`, { method: 'DELETE' });
  assert.equal(activeResourceDelete.response.status, 409);
  const activeUserDelete = await json(`/api/manage/users/${user.id}`, { method: 'DELETE' });
  assert.equal(activeUserDelete.response.status, 409);
  const referencedHostDelete = await json(`/api/manage/hosts/${host.id}`, { method: 'DELETE' });
  assert.equal(referencedHostDelete.response.status, 409);

  const released = await create(`/api/manage/assignments/${assignment.id}/release`, {}, {
    'x-swm-user-id': user.id,
  });
  assert.equal(released.status, 'releasing');
  const releaseCommand = (await poll()).value.commands.find(item => item.type === 'release');
  assert.ok(releaseCommand);

  await create('/api/manage/hosts/result', {
    commandId: releaseCommand.id,
    assignmentId: assignment.id,
    ok: true,
    status: 'released',
  }, { 'x-swm-host-id': host.id });
  const state = (await json('/api/manage/state')).value;
  assert.equal(state.assignments.at(-1).status, 'released');

  const directResource = await create('/api/manage/resources', {
    name: 'Direct allocation resource',
    hostId: host.id,
    url: origin + '/test-page',
    capacity: 1,
    allowedUserIds: [],
  });
  const directAssignment = await create('/api/manage/assignments', {
    userId: otherUser.id,
    resourceId: directResource.id,
  });
  const directState = (await json('/api/manage/state')).value;
  assert.deepEqual(
    directState.resources.find(item => item.id === directResource.id).allowedUserIds,
    [otherUser.id],
  );
  const otherUserAfterDirect = (await json('/api/manage/me', {
    headers: { 'x-swm-user-id': otherUser.id },
  })).value;
  assert.ok(otherUserAfterDirect.resources.some(item => item.id === directResource.id));
  const directReleased = await create(`/api/manage/assignments/${directAssignment.id}/release`, {});
  assert.equal(directReleased.status, 'releasing');
  const directReleaseCommand = (await poll()).value.commands.find(item => item.type === 'release');
  assert.equal(directReleaseCommand.assignmentId, directAssignment.id);
  await create('/api/manage/hosts/result', {
    commandId: directReleaseCommand.id,
    assignmentId: directAssignment.id,
    ok: true,
    status: 'released',
  }, { 'x-swm-host-id': host.id });

  assert.equal((await json(`/api/manage/resources/${resource.id}`, { method: 'DELETE' })).response.status, 204);
  assert.equal((await json(`/api/manage/resources/${directResource.id}`, { method: 'DELETE' })).response.status, 204);
  assert.equal((await json(`/api/manage/users/${user.id}`, { method: 'DELETE' })).response.status, 204);
  assert.equal((await json(`/api/manage/users/${otherUser.id}`, { method: 'DELETE' })).response.status, 204);
  assert.equal((await json(`/api/manage/hosts/${host.id}`, { method: 'DELETE' })).response.status, 204);
  const remaining = (await json('/api/manage/state')).value;
  assert.equal(remaining.hosts.some(item => item.id === host.id), false);
  assert.equal(remaining.users.some(item => item.id === user.id), false);
  assert.equal(remaining.resources.some(item => item.id === resource.id), false);
});

test('deleting an idle browser cascades its websites while keeping users', async () => {
  const host = await create('/api/manage/hosts', { name: 'Cascade browser' });
  const user = await create('/api/manage/users', { name: 'Cascade user' });
  const first = await create(`/api/manage/browsers/${host.id}/sites`, {
    name: 'Cascade site one', url: origin + '/test-page',
  });
  const second = await create(`/api/manage/browsers/${host.id}/sites`, {
    name: 'Cascade site two', url: origin + '/test-page?two=1',
  });
  await create('/api/manage/grants', { browserId: host.id, siteId: first.id, userId: user.id });
  await create('/api/manage/grants', { browserId: host.id, siteId: second.id, userId: user.id });
  const deleted = await json(`/api/manage/hosts/${host.id}`, { method: 'DELETE' });
  assert.equal(deleted.response.status, 204, JSON.stringify(deleted.value));
  const state = (await json('/api/manage/state')).value;
  assert.equal(state.hosts.some(item => item.id === host.id), false);
  assert.equal(state.resources.some(item => [first.id, second.id].includes(item.id)), false);
  assert.equal(state.resources.some(item => item.accessLinks?.some(link => link.userId === user.id)), false);
  assert.ok(state.users.some(item => item.id === user.id), 'deleting a browser keeps users');
});

test('a lost room can be reopened without changing the long-term resource grant', async () => {
  const host = await create('/api/manage/hosts', { name: 'Reopen host' });
  const user = await create('/api/manage/users', { name: 'Reopen user' });
  const resource = await create('/api/manage/resources', {
    name: 'Reopen resource',
    hostId: host.id,
    url: origin + '/test-page',
    capacity: 1,
    allowedUserIds: [user.id],
  });
  const poll = () => json('/api/manage/hosts/poll', { headers: { 'x-swm-host-id': host.id } });
  await poll();
  const assignment = await create('/api/manage/assignments', {
    userId: user.id,
    resourceId: resource.id,
  });
  const command = (await poll()).value.commands.find(item => item.assignmentId === assignment.id);
  const room = (await json('/api/rooms', {
    method: 'POST',
    headers: { 'x-swm-host-id': host.id },
  })).value;
  await create('/api/manage/hosts/result', {
    commandId: command.id,
    assignmentId: assignment.id,
    ok: true,
    status: 'ready',
    roomId: room.room,
    hostToken: room.hostToken,
  }, { 'x-swm-host-id': host.id });

  const closed = await json(`/api/rooms/${room.room}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${room.hostToken}` },
  });
  assert.equal(closed.response.status, 204);
  const staleConnect = await json(`/api/manage/assignments/${assignment.id}/connect`, {
    headers: { 'x-swm-user-id': user.id },
  });
  assert.equal(staleConnect.response.status, 409);

  const blockedReopen = await json(`/api/manage/assignments/${assignment.id}/reopen`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-swm-user-id': user.id },
    body: '{}',
  });
  assert.equal(blockedReopen.response.status, 409);
  const staleReleaseCommand = (await poll()).value.commands.find(item => item.assignmentId === assignment.id && item.type === 'release');
  assert.ok(staleReleaseCommand);
  await create('/api/manage/hosts/result', {
    commandId: staleReleaseCommand.id,
    assignmentId: assignment.id,
    ok: true,
    status: 'released',
  }, { 'x-swm-host-id': host.id });
  const reopened = await create(`/api/manage/assignments/${assignment.id}/reopen`, {}, {
    'x-swm-user-id': user.id,
  });
  assert.notEqual(reopened.id, assignment.id);
  assert.equal(reopened.status, 'queued');
  const reopenCommand = (await poll()).value.commands.find(item => item.assignmentId === reopened.id);
  const reopenedRoom = (await json('/api/rooms', {
    method: 'POST',
    headers: { 'x-swm-host-id': host.id },
  })).value;
  await create('/api/manage/hosts/result', {
    commandId: reopenCommand.id,
    assignmentId: reopened.id,
    ok: true,
    status: 'ready',
    roomId: reopenedRoom.room,
    hostToken: reopenedRoom.hostToken,
  }, { 'x-swm-host-id': host.id });
  const connected = await json(`/api/manage/assignments/${reopened.id}/connect`, {
    headers: { 'x-swm-user-id': user.id },
  });
  assert.equal(connected.response.status, 200);

  const released = await create(`/api/manage/assignments/${reopened.id}/release`, {}, {
    'x-swm-user-id': user.id,
  });
  assert.equal(released.status, 'releasing');
  const releaseCommand = (await poll()).value.commands.find(item => item.assignmentId === reopened.id && item.type === 'release');
  await create('/api/manage/hosts/result', {
    commandId: releaseCommand.id,
    assignmentId: reopened.id,
    ok: true,
    status: 'released',
  }, { 'x-swm-host-id': host.id });
  assert.equal((await json(`/api/manage/resources/${resource.id}`, { method: 'DELETE' })).response.status, 204);
  assert.equal((await json(`/api/manage/users/${user.id}`, { method: 'DELETE' })).response.status, 204);
  assert.equal((await json(`/api/manage/hosts/${host.id}`, { method: 'DELETE' })).response.status, 204);
});

test('an offline host with a launcher accepts an open request and queues work', async () => {
  const host = await create('/api/manage/hosts', { name: 'Launcher host' });
  const user = await create('/api/manage/users', { name: 'Launcher user' });
  const resource = await create('/api/manage/resources', {
    name: 'Launcher resource',
    hostId: host.id,
    url: origin + '/test-page',
    capacity: 1,
    allowedUserIds: [user.id],
  });
  const launchPath = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
  const configured = await json(`/api/manage/hosts/${host.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ launchPath, launchArgs: ['/c', 'exit', '0'] }),
  });
  assert.equal(configured.response.status, 200);
  const userView = (await json('/api/manage/me', {
    headers: { 'x-swm-user-id': user.id },
  })).value;
  assert.equal(userView.resources.find(item => item.id === resource.id).available, true);
  assert.equal(userView.resources.find(item => item.id === resource.id).hostOnline, false);
  const assignment = await json('/api/manage/assignments', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-swm-user-id': user.id },
    body: JSON.stringify({ resourceId: resource.id }),
  });
  assert.equal(assignment.response.status, 201);
  assert.equal(assignment.value.status, 'queued');
  const state = (await json('/api/manage/state')).value;
  assert.ok(state.hosts.find(item => item.id === host.id).lastLaunchAt > 0);
});
