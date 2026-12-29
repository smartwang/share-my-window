import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

test('Ant integration scopes profiles, protects credentials and deduplicates asynchronous startup', async () => {
  const root=await mkdtemp(join(tmpdir(),'swm-ant-api-'));
  const antData=join(root,'ant-data');
  const antProfile=join(antData,'profile-A');
  await mkdir(antData);
  await writeFile(join(root,'fake-ant.exe'), '');
  const antDb=new DatabaseSync(join(antData,'app.db'));
  antDb.exec(`
    CREATE TABLE browser_extensions (
      extension_id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '', manifest_json TEXT NOT NULL DEFAULT '{}',
      source_url TEXT NOT NULL DEFAULT '', install_dir TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, installed_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '', install_mode TEXT NOT NULL DEFAULT 'persistent',
      package_path TEXT NOT NULL DEFAULT '', package_hash TEXT NOT NULL DEFAULT '',
      default_install INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE browser_profile_extensions (
      profile_id TEXT NOT NULL, extension_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '', PRIMARY KEY (profile_id, extension_id)
    );
    CREATE TABLE browser_profile_extension_settings (
      profile_id TEXT PRIMARY KEY, configured INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT ''
    );
  `);
  antDb.close();
  let child, launches=0, launchBody, receivedKey, stopCalls=0;
  let finishLaunch;
  const launchGate=new Promise(resolveGate=>{finishLaunch=resolveGate;});
  const ant=createServer(async(req,res)=>{
    receivedKey=req.headers['x-ant-api-key'];
    res.setHeader('content-type','application/json');
    const send=value=>res.end(JSON.stringify(value));
    if (req.url==='/api/profiles') return send({ok:true,items:[
      {profileId:'profile-A',profileName:'\tExisting account',running:false,userDataDir:antProfile,proxyConfig:'SECRET-PROXY'},
      {profileId:'profile-B',profileName:'Other account',running:true},
    ]});
    if (req.url==='/api/health') return send({ok:true});
    if (req.url==='/api/profiles/profile-A/status') return send({ok:true,profileId:'profile-A',running:false});
    if (req.url==='/api/profiles/profile-B/status') return send({ok:true,profileId:'profile-B',running:true});
    if (req.method==='POST' && req.url==='/api/profiles/profile-B/stop') {
      stopCalls++;
      return send({ok:true,running:false});
    }
    if (req.url==='/api/runtime/session') {
      launches++;
      let text='';for await (const chunk of req) text+=chunk;
      launchBody=JSON.parse(text);
      await launchGate;
      res.statusCode=500;return send({ok:false,error:'SECRET-PROXY upstream error'});
    }
    res.statusCode=404;send({ok:false});
  });
  const probe=createServer();
  try {
    await new Promise(r=>ant.listen(0,'127.0.0.1',r));
    await new Promise(r=>probe.listen(0,'127.0.0.1',r));
    const port=probe.address().port;await new Promise(r=>probe.close(r));
    const origin=`http://127.0.0.1:${port}`, token='ant-integration-admin-'.repeat(3);
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('SWM_')));
    Object.assign(env,{SWM_BIND:`127.0.0.1:${port}`,SWM_PUBLIC_ORIGIN:origin,SWM_ADMIN_TOKEN:token,
      SWM_DATA_FILE:join(root,'data.json'),SWM_BROWSER_DATA_DIR:join(root,'browsers')});
    child=spawn(process.env.SWM_TEST_SERVER || resolve('target/debug/share-my-window'+(process.platform==='win32'?'.exe':'')),[],{env,stdio:'ignore',windowsHide:true});
    const request=async(path,body,method=body?'POST':'GET',auth=true)=>{
      const res=await fetch(origin+path,{method,headers:{'content-type':'application/json',...(auth?{Authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})});
      return {status:res.status,body:await res.json().catch(()=>null)};
    };
    for (let i=0;i<150;i++) {
      try { if ((await request('/health')).status===200) break; } catch {}
      await delay(50);
    }
    for (const path of ['/api/manage/ant/settings','/api/manage/ant/profiles']) {
      assert.equal((await request(path,null,'GET',false)).status,401);
    }
    assert.equal((await request('/api/manage/browsers/ant',{profileId:'profile-A',name:'Denied'},'POST',false)).status,401);
    assert.equal((await request('/api/manage/ant/settings',{port:0},'PATCH')).status,400);
    assert.equal((await request('/api/manage/ant/settings',{
      port:ant.address().port,apiKey:'SECRET-ANT',executablePath:join(root,'fake-ant.exe')
    },'PATCH')).status,204);
    const settings=(await request('/api/manage/ant/settings')).body;
    assert.equal(settings.apiKeyConfigured,true);
    assert.ok(!JSON.stringify(settings).includes('SECRET-ANT'));
    const discovered=(await request('/api/manage/ant/profiles')).body;
    assert.equal(receivedKey,'SECRET-ANT');
    assert.equal(discovered.profiles.length,2);
    assert.ok(!JSON.stringify(discovered).includes('SECRET-PROXY'));
    assert.equal((await request('/api/manage/browsers/ant',{profileId:'../escape',name:'Invalid'})).status,400);
    assert.equal((await request('/api/manage/browsers/ant',{profileId:'missing',name:'Missing'})).status,404);
    const registered=await request('/api/manage/browsers/ant',{profileId:'profile-A',name:'Ant · Existing account'});
    assert.equal(registered.status,201);const host=registered.body;
    assert.equal(host.provider,'ant');assert.equal(host.antProfile.profileId,'profile-A');assert.equal(host.launchPath,null);
    assert.equal((await request('/api/manage/browsers/ant',{profileId:'profile-A',name:'Duplicate'})).status,409);
    assert.equal((await request('/api/manage/ant/settings',{port:port},'PATCH')).status,409);
    assert.equal((await request(`/api/manage/hosts/${host.id}`,{launchPath:'other.exe'},'PATCH')).status,400);
    const site=(await request(`/api/manage/browsers/${host.id}/sites`,{name:'Site',url:origin+'/test-page'})).body;
    const user=(await request('/api/manage/users',{name:'User'})).body;
    const grant=(await request('/api/manage/grants',{browserId:host.id,siteId:site.id,userId:user.id})).body;
    const accessPath=new URL(grant.accessUrl).pathname.replace('/access/','/api/access/')+'/open';
    // Discover the existing durable-link API rather than exposing the access token in assertions.
    const accessScript=await readFile(resolve('web/access.js'),'utf8');
    assert.ok(accessScript.includes('/api/access/'));
    const open=()=>request(accessPath,{},'POST',false);
    const first=await open();
    assert.equal(first.status,200);assert.equal(first.body.status,'queued');
    const pending=await Promise.all([open(),open(),open()]);
    assert.ok(pending.every(r=>r.body.assignmentId===first.body.assignmentId));
    for (let i=0;i<50 && !launchBody;i++) await delay(20);
    assert.equal(launches,1);assert.deepEqual(launchBody.selector,{profileId:'profile-A'});
    assert.equal(launchBody.skipDefaultStartUrls,true);
    assert.ok(launchBody.startUrls[0].endsWith('/managed-start#'+host.id));
    assert.ok(launchBody.launchArgs.includes('--enable-unsafe-extension-debugging'));
    assert.ok(!launchBody.launchArgs.some(arg=>arg.startsWith('--load-extension=')));
    assert.ok(!launchBody.launchArgs.some(arg=>/user-data-dir|proxy-server|fingerprint/.test(arg)));
    const state=(await request('/api/manage/state')).body;
    assert.equal(state.assignments.length,1,'management must remain responsive while Ant is starting');
    assert.ok(!JSON.stringify(state).includes('SECRET-ANT'));
    const extensionDb=new DatabaseSync(join(antData,'app.db'));
    const extensionRows=extensionDb.prepare(
      'SELECT COUNT(*) AS count FROM browser_profile_extensions WHERE profile_id = ?'
    ).get('profile-A');
    assert.equal(extensionRows.count, process.platform === 'darwin' ? 0 : 1);
    extensionDb.close();
    finishLaunch();
    let failed;
    for (let i=0;i<100;i++) {
      failed=(await request('/api/manage/state')).body.assignments[0];
      if (failed.status==='failed') break;
      await delay(25);
    }
    assert.equal(failed.status,'failed');assert.match(failed.error,/AntBrowser/);
    assert.ok(!failed.error.includes('SECRET-PROXY'));
    const stale=await request(accessPath,{assignmentId:first.body.assignmentId},'POST',false);
    assert.equal(stale.status,409,'polling a failed request must not relaunch it in a loop');
    assert.equal(launches,1);
    assert.equal((await request(`/api/manage/resources/${site.id}`,null,'DELETE')).status,204);
    assert.equal((await request(`/api/manage/hosts/${host.id}`,null,'DELETE')).status,204);
    assert.equal((await request('/api/manage/ant/profiles')).body.profiles.length,2,'removing a binding must not delete Ant profiles');

    const runningHost=(await request('/api/manage/browsers/ant',{profileId:'profile-B',name:'Running account'})).body;
    const runningSite=(await request(`/api/manage/browsers/${runningHost.id}/sites`,{name:'Running site',url:origin+'/running-page'})).body;
    const runningGrant=(await request('/api/manage/grants',{browserId:runningHost.id,siteId:runningSite.id,userId:user.id})).body;
    const runningPath=new URL(runningGrant.accessUrl).pathname.replace('/access/','/api/access/')+'/open';
    const runningOpen=await request(runningPath,{},'POST',false);
    assert.equal(runningOpen.status,200);
    for (let i=0;i<100;i++) {
      const current=(await request('/api/manage/state')).body.assignments.find(a=>a.id===runningOpen.body.assignmentId);
      if (current?.status==='failed') break;
      await delay(25);
    }
    const runningState=(await request('/api/manage/state')).body.assignments.find(a=>a.id===runningOpen.body.assignmentId);
    assert.equal(runningState.status,'failed');
    assert.match(runningState.error,/已在运行/);
    assert.equal(stopCalls,0,'a running Ant profile must never be stopped implicitly');
  } finally {
    finishLaunch();
    if (child && child.exitCode===null) {
      const done=new Promise(r=>child.once('exit',r));child.kill();await done;
    }
    ant.closeAllConnections();await new Promise(r=>ant.close(r));
    if (probe.listening) await new Promise(r=>probe.close(r));
    if (resolve(root).startsWith(resolve(tmpdir())+ '\\swm-ant-api-') || resolve(root).startsWith(resolve(tmpdir())+'/swm-ant-api-')) {
      await rm(root,{recursive:true,force:true});
    }
  }
});

test('management console can create new AntBrowser instances with catalog options and credential isolation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'swm-ant-create-'));
  const antData = join(root, 'data');
  await mkdir(antData);
  await writeFile(join(root, 'fake-ant.exe'), '');
  const antDb = new DatabaseSync(join(antData, 'app.db'));
  antDb.exec(`
    CREATE TABLE browser_proxies (
      proxy_id TEXT PRIMARY KEY, proxy_name TEXT NOT NULL DEFAULT '',
      proxy_config TEXT NOT NULL DEFAULT '', group_name TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE browser_groups (
      group_id TEXT PRIMARY KEY, group_name TEXT NOT NULL DEFAULT '',
      parent_id TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE browser_cores (
      core_id TEXT PRIMARY KEY, core_name TEXT NOT NULL DEFAULT '',
      core_path TEXT NOT NULL DEFAULT '', is_default INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO browser_proxies (proxy_id, proxy_name, proxy_config, group_name, sort_order)
    VALUES
      ('__direct__', '直连（不走代理）', 'direct://', '', 0),
      ('proxy-us-1', 'US Pool Node', 'socks5://u:DB-PROXY-SECRET@9.9.9.9:1080', '北美', 1);
    INSERT INTO browser_groups (group_id, group_name, parent_id, sort_order)
    VALUES ('grp-shop', '店铺组', '', 0);
    INSERT INTO browser_cores (core_id, core_name, core_path, is_default, sort_order)
    VALUES ('core-144', 'Chrome 144', 'C:\\hidden\\chrome', 1, 0);
  `);
  antDb.close();

  const profiles = [];
  const createRequests = [];
  const deleteRequests = [];
  const stopRequests = [];
  let nextMode = 'ok';
  let seq = 1;
  const ant = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    const send = (value, status = 200) => {
      res.statusCode = status;
      res.end(JSON.stringify(value));
    };
    if (req.url === '/api/health') return send({ ok: true });
    if (req.method === 'GET' && req.url === '/api/profiles') {
      return send({ ok: true, count: profiles.length, items: profiles });
    }
    const stopMatch = /^\/api\/profiles\/([^/]+)\/stop$/.exec(req.url || '');
    if (req.method === 'POST' && stopMatch) {
      const targetId = stopMatch[1];
      stopRequests.push(targetId);
      const item = profiles.find(p => p.profileId === targetId);
      if (!item) return send({ ok: false, error: 'profile not found' }, 404);
      item.running = false;
      return send({ ok: true, stopped: true, profileId: targetId, running: false });
    }
    const deleteMatch = /^\/api\/profiles\/([^/]+)$/.exec(req.url || '');
    if (req.method === 'DELETE' && deleteMatch) {
      const targetId = deleteMatch[1];
      deleteRequests.push({ id: targetId, headers: req.headers });
      if (nextMode === 'delete_405') {
        nextMode = 'ok';
        return send({ ok: false, error: 'method not allowed' }, 405);
      }
      if (nextMode === 'delete_401') {
        nextMode = 'ok';
        return send({ ok: false, error: 'invalid api key' }, 401);
      }
      const idx = profiles.findIndex(p => p.profileId === targetId);
      if (idx === -1) return send({ ok: false, error: 'profile not found' }, 404);
      if (profiles[idx].running) {
        return send({ ok: false, error: 'running profile cannot be deleted SECRET-DEL-409' }, 409);
      }
      const [removed] = profiles.splice(idx, 1);
      return send({ ok: true, deleted: true, profileId: removed.profileId, profileName: removed.profileName });
    }
    if (req.method === 'POST' && req.url === '/api/profiles') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      createRequests.push({ headers: req.headers, body });
      if (nextMode === 'conflict') {
        nextMode = 'ok';
        return send({ ok: false, error: 'launch code already exists SECRET-ERR-409' }, 409);
      }
      if (nextMode === 'bad_request') {
        nextMode = 'ok';
        return send({ ok: false, error: 'proxy id not found SECRET-ERR-400' }, 400);
      }
      if (nextMode === 'method_not_allowed') {
        nextMode = 'ok';
        return send({ ok: false, error: 'method not allowed' }, 405);
      }
      if (nextMode === 'unauthorized') {
        nextMode = 'ok';
        return send({ ok: false, error: 'invalid api key' }, 401);
      }
      const id = `created-profile-${seq++}`;
      const launchCode = body.launchCode || `AUTO${seq}X`;
      const created = {
        profileId: id,
        profileName: body.profile.profileName,
        userDataDir: id,
        proxyId: body.profile.proxyId || '',
        proxyConfig: body.profile.proxyConfig || '',
        groupId: body.profile.groupId || '',
        coreId: body.profile.coreId || '',
        launchCode,
        running: false,
      };
      profiles.push(created);
      return send({
        ok: true,
        created: true,
        updated: false,
        launched: false,
        profileId: id,
        profileName: created.profileName,
        launchCode,
        profile: created,
      }, 201);
    }
    return send({ ok: false, error: 'not found' }, 404);
  });

  const probe = createServer();
  let child;
  try {
    await new Promise(r => ant.listen(0, '127.0.0.1', r));
    await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise(r => probe.close(r));
    const origin = `http://127.0.0.1:${port}`;
    const token = 'ant-create-admin-token-'.repeat(3);
    const dataFile = join(root, 'data.json');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SWM_')));
    Object.assign(env, {
      SWM_BIND: `127.0.0.1:${port}`,
      SWM_PUBLIC_ORIGIN: origin,
      SWM_ADMIN_TOKEN: token,
      SWM_DATA_FILE: dataFile,
      SWM_BROWSER_DATA_DIR: join(root, 'browsers'),
    });
    child = spawn(process.env.SWM_TEST_SERVER || resolve('target/debug/share-my-window' + (process.platform === 'win32' ? '.exe' : '')), [], {
      env,
      stdio: 'ignore',
      windowsHide: true,
    });
    const request = async (path, body, method = body ? 'POST' : 'GET', auth = true) => {
      const res = await fetch(origin + path, {
        method,
        headers: { 'content-type': 'application/json', ...(auth ? { Authorization: 'Bearer ' + token } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    for (let i = 0; i < 150; i++) {
      try { if ((await request('/health')).status === 200) break; } catch {}
      await delay(50);
    }

    assert.equal((await request('/api/manage/ant/options', null, 'GET', false)).status, 401);
    assert.equal((await request('/api/manage/ant/profiles', { profileName: 'NoAuth' }, 'POST', false)).status, 401);

    assert.equal((await request('/api/manage/ant/settings', {
      port: ant.address().port,
      apiKey: 'CREATE-API-SECRET',
      executablePath: join(root, 'fake-ant.exe'),
    }, 'PATCH')).status, 204);

    // 1. Options endpoint returns catalog without proxy secrets or core paths
    const optionsRes = await request('/api/manage/ant/options');
    assert.equal(optionsRes.status, 200);
    assert.equal(optionsRes.body.available, true);
    assert.equal(optionsRes.body.proxies.length, 2);
    assert.equal(optionsRes.body.proxies[1].proxyId, 'proxy-us-1');
    assert.equal(optionsRes.body.groups[0].groupId, 'grp-shop');
    assert.equal(optionsRes.body.cores[0].coreId, 'core-144');
    assert.ok(!JSON.stringify(optionsRes.body).includes('DB-PROXY-SECRET'));
    assert.ok(!JSON.stringify(optionsRes.body).includes('hidden'));

    // 2. Client-side validation rejects invalid inputs before calling AntBrowser
    assert.equal((await request('/api/manage/ant/profiles', { profileName: '   ' })).status, 400);
    assert.equal((await request('/api/manage/ant/profiles', {
      profileName: 'Both proxy',
      proxyId: 'proxy-us-1',
      proxyConfig: 'http://127.0.0.1:7890',
    })).status, 400);
    assert.equal((await request('/api/manage/ant/profiles', {
      profileName: 'Bad code',
      launchCode: 'ab',
    })).status, 400);
    assert.equal((await request('/api/manage/ant/profiles', {
      profileName: 'Bad args',
      launchArgs: ['--load-extension=C:/evil'],
    })).status, 400);
    assert.equal((await request('/api/manage/ant/profiles', {
      profileName: 'Bad fp',
      fingerprintArgs: ['not-a-flag'],
    })).status, 400);
    assert.equal(createRequests.length, 0);

    // 3. Create + auto-register with custom proxy and full advanced config
    const customProxy = 'socks5://alice:CUSTOM-PROXY-SECRET@10.0.0.5:1080';
    const created1 = await request('/api/manage/ant/profiles', {
      profileName: '美区店铺-01',
      register: true,
      registerName: '美区主号',
      proxyConfig: customProxy,
      groupId: 'grp-shop',
      coreId: 'core-144',
      restoreLastSession: 'enabled',
      memoryLimitMb: 2048,
      launchCode: 'shop_01',
      tags: ['电商', '北美', '电商'],
      keywords: ['us-shop'],
      fingerprintArgs: ['--fingerprint-brand=Chrome', '--lang=en-US'],
      launchArgs: ['--window-size=1440,900'],
    });
    assert.equal(created1.status, 201, JSON.stringify(created1.body));
    assert.equal(created1.body.created, true);
    assert.equal(created1.body.registered, true);
    assert.equal(created1.body.launchCode, 'SHOP_01');
    assert.equal(created1.body.host.provider, 'ant');
    assert.equal(created1.body.host.name, '美区主号');
    assert.equal(created1.body.host.antProfile.profileId, 'created-profile-1');
    assert.ok(!JSON.stringify(created1.body).includes('CUSTOM-PROXY-SECRET'));

    assert.equal(createRequests.length, 1);
    assert.equal(createRequests[0].headers['x-ant-api-key'], 'CREATE-API-SECRET');
    assert.deepEqual(createRequests[0].body, {
      profile: {
        profileName: '美区店铺-01',
        coreId: 'core-144',
        restoreLastSession: 'enabled',
        fingerprintArgs: ['--fingerprint-brand=Chrome', '--lang=en-US'],
        proxyConfig: customProxy,
        memoryLimitMb: 2048,
        launchArgs: ['--window-size=1440,900'],
        tags: ['电商', '北美'],
        keywords: ['us-shop'],
        groupId: 'grp-shop',
      },
      launchCode: 'SHOP_01',
      autoLaunch: false,
    });

    const stateAfter1 = (await request('/api/manage/state')).body;
    assert.equal(stateAfter1.hosts.length, 1);
    assert.ok(!JSON.stringify(stateAfter1).includes('CUSTOM-PROXY-SECRET'));
    const persisted = await readFile(dataFile, 'utf8');
    assert.ok(!persisted.includes('CUSTOM-PROXY-SECRET'));

    // Duplicate explicit registerName is rejected BEFORE creating an orphan Ant profile
    const dupName = await request('/api/manage/ant/profiles', {
      profileName: '美区店铺-02',
      register: true,
      registerName: '美区主号',
    });
    assert.equal(dupName.status, 409);
    assert.equal(createRequests.length, 1);

    // 4. Create with auto-generated default registerName deduplication
    const auto1 = await request('/api/manage/ant/profiles', { profileName: '自动命名', register: true });
    assert.equal(auto1.status, 201);
    assert.equal(auto1.body.host.name, 'Ant · 自动命名');
    const auto2 = await request('/api/manage/ant/profiles', { profileName: '自动命名', register: true });
    assert.equal(auto2.status, 201);
    assert.equal(auto2.body.host.name, 'Ant · 自动命名 2');

    // 5. Create without auto-register (register: false) using pool proxyId
    const onlyCreate = await request('/api/manage/ant/profiles', {
      profileName: '仅创建实例',
      register: false,
      proxyId: 'proxy-us-1',
    });
    assert.equal(onlyCreate.status, 201);
    assert.equal(onlyCreate.body.created, true);
    assert.equal(onlyCreate.body.registered, false);
    assert.equal(onlyCreate.body.host, null);
    assert.equal(onlyCreate.body.profile.profileId, 'created-profile-4');
    assert.equal(createRequests.at(-1).body.profile.proxyId, 'proxy-us-1');
    const discovered = (await request('/api/manage/ant/profiles')).body.profiles;
    const createdInList = discovered.find(p => p.profileId === 'created-profile-4');
    assert.ok(createdInList);
    assert.equal(createdInList.registeredHostId, null);

    // 6. Upstream error mapping never leaks secrets and never returns 401 to admin UI
    nextMode = 'conflict';
    const err409 = await request('/api/manage/ant/profiles', { profileName: 'Conflict' });
    assert.equal(err409.status, 409);
    assert.ok(!err409.body.error.includes('SECRET-ERR-409'));

    nextMode = 'bad_request';
    const err400 = await request('/api/manage/ant/profiles', { profileName: 'BadReq' });
    assert.equal(err400.status, 400);
    assert.ok(!err400.body.error.includes('SECRET-ERR-400'));

    nextMode = 'method_not_allowed';
    const err405 = await request('/api/manage/ant/profiles', { profileName: 'OldAnt' });
    assert.equal(err405.status, 502);
    assert.match(err405.body.error, /不支持通过 API 创建实例/);

    nextMode = 'unauthorized';
    const err401 = await request('/api/manage/ant/profiles', { profileName: 'BadKey' });
    assert.equal(err401.status, 502, 'upstream 401 must map to 502 so the admin console is not logged out');

    // 7. Deleting AntBrowser instances directly from management console
    assert.equal((await request('/api/manage/ant/profiles/created-profile-4', null, 'DELETE', false)).status, 401);
    assert.equal((await request('/api/manage/ant/profiles/..%2Fbad', null, 'DELETE')).status, 400);

    // Delete an unregistered idle profile
    const delUnreg = await request('/api/manage/ant/profiles/created-profile-4', null, 'DELETE');
    assert.equal(delUnreg.status, 200, JSON.stringify(delUnreg.body));
    assert.equal(delUnreg.body.deleted, true);
    assert.equal(delUnreg.body.unboundHosts, 0);
    assert.equal(profiles.some(p => p.profileId === 'created-profile-4'), false);
    assert.equal((await request('/api/manage/ant/profiles/created-profile-4', null, 'DELETE')).status, 404);

    // Delete a registered profile cascades its host, sites, and access links
    const boundHostId = created1.body.host.id;
    const boundSite = (await request(`/api/manage/browsers/${boundHostId}/sites`, { name: 'Shop Site', url: origin + '/test-page' })).body;
    const user = (await request('/api/manage/users', { name: 'Shop User' })).body;
    await request('/api/manage/grants', { browserId: boundHostId, siteId: boundSite.id, userId: user.id });

    // Running profile without stopRunning=true returns 409 and does NOT unbind or leak upstream secrets
    profiles.find(p => p.profileId === 'created-profile-1').running = true;
    const delRunningBlocked = await request('/api/manage/ant/profiles/created-profile-1', null, 'DELETE');
    assert.equal(delRunningBlocked.status, 409);
    assert.ok(!delRunningBlocked.body.error.includes('SECRET-DEL-409'));
    assert.equal((await request('/api/manage/state')).body.hosts.some(h => h.id === boundHostId), true);

    // Running profile with stopRunning=true stops it first, deletes it in Ant, and cascades Share My Window cleanup
    const delRunningOk = await request('/api/manage/ant/profiles/created-profile-1?stopRunning=true&force=true', null, 'DELETE');
    assert.equal(delRunningOk.status, 200, JSON.stringify(delRunningOk.body));
    assert.equal(delRunningOk.body.deleted, true);
    assert.equal(delRunningOk.body.unboundHosts, 1);
    assert.deepEqual(stopRequests, ['created-profile-1']);
    assert.equal(profiles.some(p => p.profileId === 'created-profile-1'), false);
    const stateAfterDel = (await request('/api/manage/state')).body;
    assert.equal(stateAfterDel.hosts.some(h => h.id === boundHostId), false);
    assert.equal(stateAfterDel.resources.some(r => r.id === boundSite.id), false);

    // Upstream delete 405 & 401 map to 502 and keep existing hosts intact
    nextMode = 'delete_405';
    const del405 = await request('/api/manage/ant/profiles/created-profile-2', null, 'DELETE');
    assert.equal(del405.status, 502);
    assert.match(del405.body.error, /不支持通过 API 删除实例/);
    nextMode = 'delete_401';
    const del401 = await request('/api/manage/ant/profiles/created-profile-2', null, 'DELETE');
    assert.equal(del401.status, 502);
    assert.equal((await request('/api/manage/state')).body.hosts.some(h => h.antProfile?.profileId === 'created-profile-2'), true);
  } finally {
    if (child && child.exitCode === null) {
      const done = new Promise(r => child.once('exit', r));
      child.kill();
      await done;
    }
    ant.closeAllConnections();
    await new Promise(r => ant.close(r));
    if (probe.listening) await new Promise(r => probe.close(r));
    if (resolve(root).startsWith(resolve(tmpdir()) + '\\swm-ant-create-') || resolve(root).startsWith(resolve(tmpdir()) + '/swm-ant-create-')) {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('management console binds and triggers AntBrowser automation scripts securely without leaking default params', async () => {
  const root = await mkdtemp(join(tmpdir(), 'swm-ant-auto-'));
  const antData = join(root, 'data');
  await mkdir(antData);
  await writeFile(join(root, 'fake-ant.exe'), '');
  const antDb = new DatabaseSync(join(antData, 'app.db'));
  antDb.exec(`
    CREATE TABLE browser_extensions (
      extension_id TEXT PRIMARY KEY, name TEXT NOT NULL, version TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '', manifest_json TEXT NOT NULL DEFAULT '{}',
      source_url TEXT NOT NULL DEFAULT '', install_dir TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, installed_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '', install_mode TEXT NOT NULL DEFAULT 'persistent',
      package_path TEXT NOT NULL DEFAULT '', package_hash TEXT NOT NULL DEFAULT '',
      default_install INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE browser_profile_extensions (
      profile_id TEXT NOT NULL, extension_id TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '', PRIMARY KEY (profile_id, extension_id)
    );
    CREATE TABLE browser_profile_extension_settings (
      profile_id TEXT PRIMARY KEY, configured INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT ''
    );
  `);
  antDb.close();

  const runRequests = [];
  let holdNextRun = false;
  let releaseHeldRun;
  let heldRunPromise = Promise.resolve();
  let runSeq = 1;
  const ant = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    const send = (value, status = 200) => {
      res.statusCode = status;
      res.end(JSON.stringify(value));
    };
    if (req.url === '/api/health') return send({ ok: true });
    if (req.method === 'GET' && req.url === '/api/profiles') {
      return send({
        ok: true,
        items: [{ profileId: 'auto-profile-1', profileName: '电商主号', userDataDir: 'auto-profile-1', running: false }],
      });
    }
    if (req.method === 'GET' && req.url === '/api/automation/scripts') {
      return send({
        ok: true,
        status: 'success',
        data: {
          count: 2,
          items: [
            {
              id: 'login-shop',
              name: '电商自动登录',
              description: '打开店铺后台并自动登录',
              type: 'playwright-cdp',
              status: 'ready',
              tags: ['login'],
              params: { username: 'admin', password: 'SCRIPT-DEFAULT-PASSWORD' },
              updatedAt: '2026-12-27T10:00:00Z',
            },
            {
              id: 'login-ads',
              name: '广告后台登录',
              description: '登录广告管理平台',
              type: 'playwright-cdp',
              status: 'ready',
              tags: ['ads'],
              params: {},
              updatedAt: '2026-12-27T11:00:00Z',
            },
          ],
        },
      });
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/automation/scripts/runs')) {
      return send({
        ok: true,
        status: 'success',
        data: {
          count: 1,
          limit: 20,
          items: [{
            id: 'run-history-1',
            scriptId: 'login-shop',
            scriptName: '电商自动登录',
            scriptType: 'playwright-cdp',
            status: 'success',
            summary: '已登录',
            logText: 'SENSITIVE-LOG-TEXT',
            resultText: '{"secret":"SENSITIVE-RESULT"}',
            durationMs: 2500,
          }],
        },
      });
    }
    if (req.method === 'POST' && req.url === '/api/automation/scripts/run') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      runRequests.push({ headers: req.headers, body });
      if (holdNextRun) {
        holdNextRun = false;
        await heldRunPromise;
      }
      const id = `run-${runSeq++}`;
      return send({
        ok: true,
        status: 'success',
        data: {
          run: {
            id,
            scriptId: body.scriptId,
            scriptName: body.scriptId === 'login-shop' ? '电商自动登录' : '广告后台登录',
            scriptType: 'playwright-cdp',
            status: 'success',
            summary: `登录成功 (${body.selector?.profileId})`,
            error: '',
            logText: 'SENSITIVE-LOG-SHOULD-NOT-LEAK',
            durationMs: 3200,
          },
          summary: `登录成功 (${body.selector?.profileId})`,
        },
      });
    }
    return send({ ok: false, error: 'not found' }, 404);
  });

  const probe = createServer();
  let child;
  try {
    await new Promise(r => ant.listen(0, '127.0.0.1', r));
    await new Promise(r => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise(r => probe.close(r));
    const origin = `http://127.0.0.1:${port}`;
    const token = 'ant-auto-admin-token-'.repeat(3);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SWM_')));
    Object.assign(env, {
      SWM_BIND: `127.0.0.1:${port}`,
      SWM_PUBLIC_ORIGIN: origin,
      SWM_ADMIN_TOKEN: token,
      SWM_DATA_FILE: join(root, 'data.json'),
      SWM_BROWSER_DATA_DIR: join(root, 'browsers'),
    });
    child = spawn(process.env.SWM_TEST_SERVER || resolve('target/debug/share-my-window' + (process.platform === 'win32' ? '.exe' : '')), [], {
      env,
      stdio: 'ignore',
      windowsHide: true,
    });
    const request = async (path, body, method = body ? 'POST' : 'GET', auth = true) => {
      const headers = { 'content-type': 'application/json' };
      if (auth === true) headers.Authorization = 'Bearer ' + token;
      else if (typeof auth === 'string') headers.Authorization = 'Bearer ' + auth;
      const res = await fetch(origin + path, {
        method,
        headers,
        ...(body !== null && body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    for (let i = 0; i < 150; i++) {
      try { if ((await request('/health')).status === 200) break; } catch {}
      await delay(50);
    }

    assert.equal((await request('/api/manage/ant/automation/scripts', null, 'GET', false)).status, 401);
    assert.equal((await request('/api/manage/ant/automation/runs', null, 'GET', false)).status, 401);

    assert.equal((await request('/api/manage/ant/settings', {
      port: ant.address().port,
      apiKey: 'AUTO-API-KEY',
      executablePath: join(root, 'fake-ant.exe'),
    }, 'PATCH')).status, 204);

    // 1. Script list exposes parameter key names only, never secret default values
    const scriptsRes = await request('/api/manage/ant/automation/scripts');
    assert.equal(scriptsRes.status, 200);
    assert.equal(scriptsRes.body.scripts.length, 2);
    assert.deepEqual(scriptsRes.body.scripts[0].paramKeys, ['password', 'username']);
    assert.equal(scriptsRes.body.scripts[0].hasDefaultParams, true);
    assert.ok(!JSON.stringify(scriptsRes.body).includes('SCRIPT-DEFAULT-PASSWORD'));

    // Runs list omits sensitive logText / resultText
    const runsRes = await request('/api/manage/ant/automation/runs?limit=5');
    assert.equal(runsRes.status, 200);
    assert.equal(runsRes.body.runs.length, 1);
    assert.ok(!JSON.stringify(runsRes.body).includes('SENSITIVE-LOG-TEXT'));
    assert.ok(!JSON.stringify(runsRes.body).includes('SENSITIVE-RESULT'));

    // 2. Register Ant host & non-Ant host; reject binding on non-Ant host
    const antHost = (await request('/api/manage/browsers/ant', { profileId: 'auto-profile-1', name: 'Ant · 电商主号' })).body;
    const manualHost = (await request('/api/manage/hosts', { name: 'Manual Host' })).body;
    assert.equal((await request(`/api/manage/hosts/${manualHost.id}`, {
      antAutomation: { scriptId: 'login-shop' },
    }, 'PATCH')).status, 400);
    assert.equal((await request(`/api/manage/hosts/${antHost.id}/automation/run`, {})).status, 400);

    // 3. Bind script to Ant host & trigger one-click run (using script defaults -> useScriptParams: true)
    const bound = await request(`/api/manage/hosts/${antHost.id}`, {
      antAutomation: { scriptId: 'login-shop', scriptName: '电商自动登录', timeoutMs: 90000 },
    }, 'PATCH');
    assert.equal(bound.status, 200);
    assert.equal(bound.body.antAutomation.scriptId, 'login-shop');

    const run1 = await request(`/api/manage/hosts/${antHost.id}/automation/run`, {});
    assert.equal(run1.status, 200, JSON.stringify(run1.body));
    assert.equal(run1.body.ok, true);
    assert.equal(run1.body.run.scriptId, 'login-shop');
    assert.match(run1.body.run.summary, /auto-profile-1/);
    assert.ok(!JSON.stringify(run1.body).includes('SENSITIVE-LOG-SHOULD-NOT-LEAK'));
    assert.deepEqual(runRequests[0].body, {
      scriptId: 'login-shop',
      selector: { profileId: 'auto-profile-1' },
      useScriptSelector: false,
      useScriptParams: true,
      timeoutMs: 90000,
    });
    assert.equal(runRequests[0].headers['x-ant-api-key'], 'AUTO-API-KEY');

    // Extension was pre-registered in AntBrowser app.db so running the script loads SWM automatically
    const extDb = new DatabaseSync(join(antData, 'app.db'));
    const extRow = extDb.prepare('SELECT COUNT(*) AS count FROM browser_profile_extensions WHERE profile_id = ?').get('auto-profile-1');
    assert.equal(extRow.count, 1);
    extDb.close();

    // lastRun persisted onto host state
    const stateAfterRun = (await request('/api/manage/state')).body;
    const savedHost = stateAfterRun.hosts.find(h => h.id === antHost.id);
    assert.equal(savedHost.antAutomation.lastRun.status, 'success');

    // 4. Website-level override script binding & hidden from regular users (/api/manage/me)
    const site = (await request(`/api/manage/browsers/${antHost.id}/sites`, { name: '广告后台', url: origin + '/test-page' })).body;
    const user = (await request('/api/manage/users', { name: '普通用户' })).body;
    await request('/api/manage/grants', { browserId: antHost.id, siteId: site.id, userId: user.id });

    const siteBound = await request(`/api/manage/resources/${site.id}`, {
      antAutomation: { scriptId: 'login-ads', scriptName: '广告后台登录', params: { region: 'US' } },
    }, 'PATCH');
    assert.equal(siteBound.status, 200);
    assert.equal(siteBound.body.antAutomation.scriptId, 'login-ads');

    const userMe = (await request('/api/manage/me', null, 'GET', user.token)).body;
    assert.equal(userMe.resources[0].antAutomation, undefined, 'regular users must never see automation bindings');
    assert.equal(userMe.resources[0].hostName, undefined, 'regular users must never see instance names');
    assert.ok(!JSON.stringify(userMe).includes(antHost.name), 'regular user payload must not leak instance name');

    const siteRun = await request(`/api/manage/resources/${site.id}/automation/run`, {});
    assert.equal(siteRun.status, 200);
    assert.equal(siteRun.body.ok, true);
    assert.deepEqual(runRequests[1].body, {
      scriptId: 'login-ads',
      selector: { profileId: 'auto-profile-1' },
      useScriptSelector: false,
      useScriptParams: false,
      params: { region: 'US' },
      timeoutMs: 120000,
    });

    // 5. Concurrent automation run on the same Ant host returns 409 Conflict
    holdNextRun = true;
    heldRunPromise = new Promise(resolveHold => { releaseHeldRun = resolveHold; });
    const inFlight = request(`/api/manage/hosts/${antHost.id}/automation/run`, {});
    for (let i = 0; i < 40 && runRequests.length < 3; i++) await delay(20);
    const concurrent = await request(`/api/manage/hosts/${antHost.id}/automation/run`, {});
    assert.equal(concurrent.status, 409);
    releaseHeldRun();
    assert.equal((await inFlight).status, 200);

    // 6. Unbind script cleanly
    const unbound = await request(`/api/manage/hosts/${antHost.id}`, { clearAntAutomation: true }, 'PATCH');
    assert.equal(unbound.status, 200);
    assert.equal(unbound.body.antAutomation, null);
  } finally {
    if (releaseHeldRun) releaseHeldRun();
    if (child && child.exitCode === null) {
      const done = new Promise(r => child.once('exit', r));
      child.kill();
      await done;
    }
    ant.closeAllConnections();
    await new Promise(r => ant.close(r));
    if (probe.listening) await new Promise(r => probe.close(r));
    if (resolve(root).startsWith(resolve(tmpdir()) + '\\swm-ant-auto-') || resolve(root).startsWith(resolve(tmpdir()) + '/swm-ant-auto-')) {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('create Ant instance modal defaults to optimized Singapore profile and Ant proxy pool list', async () => {
  const html = await readFile(resolve('web/manage.html'), 'utf8');
  const js = await readFile(resolve('web/manage.js'), 'utf8');
  assert.match(html, /<option value="pool" selected>从 Ant 代理池选择<\/option>/);
  assert.match(html, /<div id="ant-proxy-pool-wrap">/);
  assert.match(html, /<option value="disabled" selected>关闭：不恢复历史标签（推荐）<\/option>/);
  assert.match(html, /<option value="Chrome" selected>Chrome<\/option>/);
  assert.match(html, /<option value="windows" selected>Windows<\/option>/);
  assert.match(html, /<option value="en-US" selected>English US \(en-US\)<\/option>/);
  assert.match(html, /<option value="Asia\/Singapore" selected>Asia\/Singapore \(UTC\+8\)<\/option>/);
  assert.match(html, /<option value="8" selected>8 核<\/option>/);
  assert.match(html, /<option value="1440,900" selected>1440 × 900<\/option>/);
  assert.match(js, /\$\('#ant-proxy-mode'\)\.value = 'pool';/);
  assert.match(js, /form\.elements\.fpTimezone\.value = 'Asia\/Singapore';/);
  assert.match(js, /--webrtc-ip-handling-policy=disable_non_proxied_udp/);
  assert.match(js, /--fingerprint-hardware-concurrency=/);
});
