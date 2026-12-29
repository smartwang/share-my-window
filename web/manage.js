(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const labels = {
    queued: '准备中',
    starting: '启动中',
    ready: '使用中',
    attention: '等待重试',
    releasing: '关闭中',
    orphaned: '清理中',
    failed: '失败 / 中断',
    released: '已关闭',
  };
  const activeStatuses = ['queued', 'starting', 'ready', 'attention', 'releasing', 'orphaned'];
  const liveAlertStatuses = ['attention'];
  const HISTORY_PAGE_SIZE = 20;
  const tabMeta = {
    browsers: { overline: 'BROWSERS & SITES', title: '浏览器与网址' },
    sessions: { overline: 'LIVE SESSIONS', title: '实时会话监控' },
    grants: { overline: 'ACCESS GRANTS', title: '分配与访问链接' },
    users: { overline: 'USERS', title: '用户管理' },
  };

  const state = {
    mode: 'admin',
    tab: 'browsers',
    token: sessionStorage.getItem('manage.token') || '',
    authenticated: false,
    noAuth: false,
    data: null,
    lastSignature: '',
    userId: '',
    browserId: '',
    browserScope: 'all',
    antScope: 'all',
    discoverTab: 'ant',
    sessionFilter: 'all',
    historyLimit: HISTORY_PAGE_SIZE,
    assignMode: 'single',
    grantGroup: 'flat',
    batchUsers: new Set(),
    batchSites: new Set(),
    browserBulk: false,
    selectedBrowsers: new Set(),
    userBulk: false,
    selectedUsers: new Set(),
    candidates: [],
    scanned: false,
    scanning: false,
    antInitialized: false,
    antScanning: false,
    antError: '',
    antProfiles: [],
    antOptions: { available: false, proxies: [], groups: [], cores: [] },
    antOptionsLoading: false,
    antScripts: [],
    antScriptsLoaded: false,
    antScriptsLoading: false,
    antScriptsError: '',
    runningAutomationHosts: new Set(),
    editingHostAutomation: new Set(),
    generation: 0,
    loading: null,
    busy: new Set(),
    toastTimer: null,
  };

  function node(tag, text, cls) {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }
  const button = (text, fn, cls = 'button small') => {
    const el = node('button', text, cls);
    el.type = 'button';
    if (fn) el.addEventListener('click', fn);
    return el;
  };

  function notice(text, error = false) {
    clearTimeout(state.toastTimer);
    const toast = $('#notice');
    if (!text) {
      toast.hidden = true;
      return;
    }
    $('#notice-text').textContent = text;
    toast.className = error ? 'toast error' : 'toast';
    toast.hidden = false;
    state.toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, error ? 7000 : 4200);
  }

  function formatTime(unixSeconds) {
    if (!unixSeconds) return '暂无记录';
    const d = new Date(unixSeconds * 1000);
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  function formatRelative(unixSeconds) {
    if (!unixSeconds) return '尚未连接';
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSeconds);
    if (diff < 5) return '刚刚心跳';
    if (diff < 60) return `${diff} 秒前心跳`;
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前心跳`;
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前心跳`;
    return formatTime(unixSeconds);
  }

  function updateSyncTime() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const ss = String(now.getSeconds()).padStart(2, '0');
    const el = $('#sync-meta');
    if (el) el.textContent = `已同步 ${hh}:${mm}:${ss}`;
  }

  async function api(path, options = {}, mode = state.mode) {
    const headers = new Headers(options.headers || {});
    if (state.noAuth) {
      if (mode === 'user' && state.userId) headers.set('x-swm-user-id', state.userId);
      else if (mode === 'user' && state.token) headers.set('Authorization', 'Bearer ' + state.token);
    } else {
      headers.set('Authorization', 'Bearer ' + state.token);
    }
    if (options.body) headers.set('content-type', 'application/json');
    const response = await fetch(path, { ...options, headers, cache: 'no-store' });
    const value = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error((value?.error || `请求失败（${response.status}）`).replaceAll('资源', '网址').replaceAll('主机', '浏览器'));
      error.status = response.status;
      throw error;
    }
    return value;
  }
  const post = (path, body) => api(path, { method: 'POST', ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const patch = (path, body) => api(path, { method: 'PATCH', body: JSON.stringify(body) });

  function options(select, items, placeholder, label = item => item.name) {
    const previous = select.value;
    if (select === document.activeElement && items.some(item => item.id === previous)) return;
    select.replaceChildren(new Option(placeholder, ''));
    for (const item of items) select.add(new Option(label(item), item.id));
    if (items.some(item => item.id === previous)) select.value = previous;
  }

  function copy(value, text = '复制链接') {
    const el = button(text, null, 'button small');
    el.dataset.copyValue = value || '';
    return el;
  }

  function linkLine(url) {
    const line = node('div', undefined, 'access-link');
    const input = node('input');
    input.readOnly = true;
    input.value = url;
    input.setAttribute('aria-label', '用户访问链接');
    const open = node('a', '打开', 'button quiet small');
    open.href = url;
    open.target = '_blank';
    open.rel = 'noopener';
    line.append(input, copy(url), open);
    return line;
  }

  function secret(identity) {
    const line = node('div', undefined, 'key-line');
    line.append(node('code', identity.token || '未生成密钥'), copy(identity.token, '复制密钥'));
    return line;
  }

  function navigate(tab) {
    if (!tabMeta[tab]) tab = 'browsers';
    state.tab = tab;
    const meta = tabMeta[tab];
    $('#page-overline').textContent = meta.overline;
    $('#page-title').textContent = meta.title;
    for (const el of document.querySelectorAll('[data-tab]')) {
      const selected = el.dataset.tab === tab;
      el.classList.toggle('selected', selected);
      if (selected) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    }
    for (const name of ['browsers', 'sessions', 'grants', 'users']) {
      $('#tab-' + name).hidden = name !== tab;
    }
  }

  function openDiscover(tab = state.discoverTab) {
    setDiscoverTab(tab);
    const dialog = $('#discover-dialog');
    if (!dialog.open) dialog.showModal();
    if (!state.scanned) void scan();
    if (!state.antInitialized) void initAnt();
    else renderAnt();
  }

  function setDiscoverTab(tab) {
    state.discoverTab = tab === 'local' ? 'local' : 'ant';
    for (const el of document.querySelectorAll('[data-discover-tab]')) {
      el.classList.toggle('selected', el.dataset.discoverTab === state.discoverTab);
    }
    $('#discover-ant').hidden = state.discoverTab !== 'ant';
    $('#discover-local').hidden = state.discoverTab !== 'local';
  }

  function setAssignMode(mode) {
    state.assignMode = mode === 'batch' ? 'batch' : 'single';
    for (const el of document.querySelectorAll('[data-assign-mode]')) {
      el.classList.toggle('selected', el.dataset.assignMode === state.assignMode);
    }
    $('#single-assign-panel').hidden = state.assignMode !== 'single';
    $('#batch-assign-panel').hidden = state.assignMode !== 'batch';
    if (state.assignMode === 'batch' && state.data) renderBatchAssign();
  }

  async function load(fresh = false) {
    if (!state.authenticated) return;
    if (state.loading) {
      await state.loading;
      if (!fresh || !state.authenticated) return;
    }
    const generation = state.generation;
    const task = (async () => {
      try {
        let admin;
        if (state.noAuth) {
          admin = await api('/api/manage/state', {}, 'admin');
          if (generation !== state.generation) return;
          options($('#debug-user'), admin.users, '选择调试用户');
          if (!admin.users.some(u => u.id === state.userId)) state.userId = admin.users[0]?.id || '';
          $('#debug-user').value = state.userId;
        }
        const data = state.mode === 'admin'
          ? admin || await api('/api/manage/state')
          : state.noAuth && !state.userId
            ? { resources: [], assignments: [], user: null }
            : await api('/api/manage/me');
        if (generation !== state.generation || !state.authenticated) return;
        updateSyncTime();
        const signature = JSON.stringify(data);
        if (!fresh && signature === state.lastSignature) return;
        state.lastSignature = signature;
        state.data = data;
        render();
      } catch (error) {
        if (generation !== state.generation) return;
        if (!state.noAuth && [401, 403].includes(error.status)) logout();
        notice(error.message, true);
        if (!state.authenticated) {
          $('#login-error').textContent = error.message;
          $('#login-error').hidden = false;
        }
      }
    })();
    state.loading = task;
    try { await task; } finally { if (state.loading === task) state.loading = null; }
  }

  async function action(key, operation, success) {
    if (state.busy.has(key)) return;
    const generation = state.generation;
    state.busy.add(key);
    try {
      const result = await operation();
      if (generation !== state.generation || !state.authenticated) return;
      await load(true);
      if (generation !== state.generation || !state.authenticated) return;
      if (success) notice(typeof success === 'function' ? success(result) : success);
      return result;
    } catch (error) {
      if (generation === state.generation) notice(error.message, true);
    } finally {
      state.busy.delete(key);
    }
  }

  async function scan() {
    if (state.scanning || !state.authenticated || state.mode !== 'admin') return;
    const generation = state.generation;
    state.scanning = true;
    $('#scan-browsers').disabled = true;
    $('#discovery-status').textContent = '正在读取浏览器安装信息…';
    try {
      const result = await api('/api/manage/browsers/discover');
      if (generation !== state.generation) return;
      state.candidates = result.browsers;
      state.scanned = true;
      renderDetected();
    } catch (error) {
      if (generation === state.generation) $('#discovery-status').textContent = error.message;
    } finally {
      state.scanning = false;
      $('#scan-browsers').disabled = false;
    }
  }

  function renderDetected() {
    const list = $('#detected-list');
    list.replaceChildren();
    $('#discovery-status').textContent = state.candidates.length
      ? `发现 ${state.candidates.length} 个已安装的浏览器，每次注册都会创建独立的登录配置。`
      : '未检测到支持的浏览器。安装 Edge 或 Chrome 后点击“重新检测”。';
    for (const candidate of state.candidates) {
      const card = node('article', undefined, 'detected-browser');
      const icon = node('span', candidate.name.includes('Edge') ? 'E' : candidate.name.includes('Chrome') ? 'C' : candidate.name[0], 'browser-icon');
      const text = node('div', undefined, 'detected-copy');
      text.append(
        node('strong', candidate.name),
        node('small', candidate.path, 'program-path'),
        node('small', candidate.note, 'muted'),
      );
      const register = button(
        candidate.supported ? '注册' : '暂不支持',
        () => openRegistration(candidate),
        'button small ' + (candidate.supported ? 'primary' : 'quiet'),
      );
      register.disabled = !candidate.supported;
      register.dataset.candidateId = candidate.id;
      card.append(icon, text, register);
      list.append(card);
    }
  }

  function openRegistration(candidate) {
    const discover = $('#discover-dialog');
    if (discover.open) discover.close();
    const form = $('#register-form');
    form.elements.candidateId.value = candidate.id;
    form.elements.profileId.value = '';
    $('#register-title').textContent = '注册本机浏览器';
    $('#register-help').textContent = '会自动配置托管扩展并保存独立的登录目录。目标网站需要在此配置中首次登录。';
    let name = candidate.name;
    let count = 2;
    while (state.data?.hosts?.some(h => h.name === name)) name = candidate.name + ' ' + count++;
    form.elements.name.value = name;
    $('#register-program').textContent = candidate.path;
    $('#register-error').hidden = true;
    $('#register-dialog').showModal();
    form.elements.name.focus();
  }

  async function initAnt() {
    state.antInitialized = true;
    const generation = state.generation;
    try {
      const settings = await api('/api/manage/ant/settings');
      if (generation !== state.generation) return;
      const form = $('#ant-settings-form');
      form.elements.port.value = settings.port;
      form.elements.executablePath.value = settings.executablePath || '';
      form.elements.apiKey.placeholder = settings.apiKeyConfigured ? '已保存密钥，留空保留' : '未启用认证可留空';
      await scanAnt();
    } catch (error) {
      if (generation === state.generation) $('#ant-status').textContent = error.message;
    }
  }

  async function scanAnt() {
    if (state.antScanning || !state.authenticated || state.mode !== 'admin') return;
    const generation = state.generation;
    state.antScanning = true;
    state.antError = '';
    $('#scan-ant').disabled = true;
    $('#ant-status').textContent = '正在读取 AntBrowser 环境…';
    try {
      const result = await api('/api/manage/ant/profiles');
      if (generation !== state.generation) return;
      state.antProfiles = result.profiles;
      state.antError = '';
      state.antScanning = false;
      renderAnt();
    } catch (error) {
      if (generation === state.generation) {
        state.antProfiles = [];
        state.antError = error.message;
        state.antScanning = false;
        renderAnt();
      }
    } finally {
      state.antScanning = false;
      $('#scan-ant').disabled = false;
    }
  }

  function renderAnt() {
    const list = $('#ant-list');
    list.replaceChildren();
    const hosts = state.data?.hosts || [];
    const query = ($('#ant-filter')?.value || '').trim().toLowerCase();
    let shown = 0;
    for (const profile of state.antProfiles) {
      const registered = hosts.find(h => h.antProfile?.profileId === profile.profileId);
      if (state.antScope === 'running' && !profile.running) continue;
      if (state.antScope === 'unregistered' && registered) continue;
      if (state.antScope === 'registered' && !registered) continue;
      if (query && ![profile.profileName, profile.profileId].join(' ').toLowerCase().includes(query)) continue;
      shown++;
      const safeProfileName = String(profile.profileName || 'Ant 环境')
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
        .replace(/\s+/g, ' ').trim() || 'Ant 环境';
      const card = node('article', undefined, 'detected-browser');
      card.dataset.antProfileId = profile.profileId;
      const text = node('div', undefined, 'detected-copy');
      text.append(
        node('strong', profile.profileName),
        node('small', `ID: ${profile.profileId}`, 'program-path'),
        node('small', `${profile.running ? 'Ant 中运行中' : '未启动'}${registered ? ` · 已接入为「${registered.name}」` : ' · 沿用原环境登录与代理'}`, 'muted'),
      );
      const choose = button(registered ? '查看配置' : '接入环境', () => {
        const discover = $('#discover-dialog');
        if (discover.open) discover.close();
        if (registered) {
          navigate('browsers');
          state.browserId = registered.id;
          $('#site-form').reset();
          $('#browser-settings').open = false;
          renderBrowsers();
          renderBrowser();
          $('#site-form input').focus();
          return;
        }
        const form = $('#register-form');
        form.elements.candidateId.value = '';
        form.elements.profileId.value = profile.profileId;
        let name = 'Ant · ' + safeProfileName;
        let count = 2;
        while (hosts.some(h => h.name === name)) name = 'Ant · ' + safeProfileName + ' ' + count++;
        form.elements.name.value = name.slice(0, 80);
        $('#register-title').textContent = '接入 Ant 环境';
        $('#register-program').textContent = `${profile.profileName} (${profile.profileId})`;
        $('#register-help').textContent = '使用 Ant 原有环境，不复制登录目录。同一环境分配给多位用户时，他们共享网站登录状态。';
        $('#register-error').hidden = true;
        $('#register-dialog').showModal();
        form.elements.name.focus();
      }, 'button small ' + (registered ? 'quiet' : 'primary'));
      const delBtn = button('删除', () => deleteAntProfile(profile, registered), 'button small danger');
      delBtn.title = '在 AntBrowser 中删除该实例（移入回收站）';
      const cardActions = node('div', undefined, 'detected-actions');
      cardActions.append(choose, delBtn);
      card.append(node('span', 'A', 'browser-icon'), text, cardActions);
      list.append(card);
    }
    if (state.antError) {
      $('#ant-status').textContent = state.antError;
    } else if (state.antProfiles.length) {
      $('#ant-status').textContent = `已连接 AntBrowser · 共 ${state.antProfiles.length} 个环境${shown !== state.antProfiles.length ? `（当前显示 ${shown} 个）` : ''}`;
    } else if (!state.antScanning && state.antInitialized) {
      $('#ant-status').textContent = '已连接 AntBrowser · 当前还没有任何实例';
    }
    if (!list.firstChild && state.antProfiles.length) {
      list.append(node('p', '没有匹配当前筛选条件的 Ant 环境。', 'empty'));
    } else if (!list.firstChild && !state.antScanning && state.antInitialized && !state.antError) {
      list.append(node('p', 'AntBrowser 中尚无实例，点击上方“＋ 新建 Ant 实例”即可直接创建。', 'empty'));
    }
  }

  function deleteAntProfile(profile, registeredHost) {
    const profileId = profile?.profileId;
    if (!profileId) return;
    const host = registeredHost || state.data?.hosts?.find(h => h.antProfile?.profileId === profileId);
    const displayName = profile.profileName || host?.name || profileId;
    const dependent = host ? (state.data?.resources || []).filter(site => site.hostId === host.id).length : 0;
    const activeCount = host
      ? (state.data?.assignments || []).filter(a => activeStatuses.includes(a.status) && a.hostId === host.id).length
      : 0;
    const runningInAnt = Boolean(profile.running || host?.online);
    const lines = [
      `确认在 AntBrowser 中删除实例「${displayName}」？`,
      '该实例会移入 AntBrowser 回收站（72 小时内可在 AntBrowser 中恢复）。',
    ];
    if (host) {
      lines.push(`同时会移除控制台接入「${host.name}」${dependent ? `及其下 ${dependent} 个网址与访问链接` : ''}。`);
    }
    if (runningInAnt) {
      lines.push('注意：该实例当前正在运行，确认后将先停止实例再删除。');
    }
    if (activeCount) {
      lines.push(`注意：当前有 ${activeCount} 个运行中共享会话，确认后将强制关闭。`);
    }
    if (!confirm(lines.join('\n\n'))) return;
    const runDelete = async (stopRunning) => {
      const params = new URLSearchParams();
      if (activeCount) params.set('force', 'true');
      if (stopRunning) params.set('stopRunning', 'true');
      const query = params.toString() ? `?${params.toString()}` : '';
      return api(`/api/manage/ant/profiles/${encodeURIComponent(profileId)}${query}`, { method: 'DELETE' });
    };
    void action(
      'delete-ant:' + profileId,
      async () => {
        let result;
        try {
          result = await runDelete(runningInAnt);
        } catch (error) {
          if (error.status === 409 && !runningInAnt && confirm(`Ant 实例「${displayName}」当前正在 AntBrowser 中运行。\n\n是否先停止该实例再删除（移入 Ant 回收站）？`)) {
            result = await runDelete(true);
          } else {
            throw error;
          }
        }
        if (state.antInitialized) await scanAnt();
        return result;
      },
      `已删除 Ant 实例「${displayName}」（已移入 Ant 回收站）。`,
    );
  }

  function splitTerms(text) {
    const seen = new Set();
    const out = [];
    for (const part of String(text || '').split(/[,，\r\n]+/)) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  }

  function buildAcceptLanguage(lang) {
    const primary = String(lang || '').trim();
    if (!primary) return '';
    const base = primary.split('-')[0];
    if (base && base.toLowerCase() !== primary.toLowerCase()) {
      return `${primary},${base};q=0.9`;
    }
    return primary;
  }

  function randomFingerprintSeed() {
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      return String(100_000_000 + (buf[0] % 3_900_000_000));
    }
    return String(100_000_000 + Math.floor(Math.random() * 3_900_000_000));
  }

  function buildFingerprintArgs(form, launchArgs = []) {
    const rawSeed = (form.elements.fpSeed?.value || '').trim();
    const seed = /^\d+$/.test(rawSeed) ? rawSeed : randomFingerprintSeed();
    const brand = form.elements.fpBrand.value.trim();
    const platform = form.elements.fpPlatform.value.trim();
    const lang = form.elements.fpLang.value.trim();
    const timezone = form.elements.fpTimezone.value.trim();
    const hardwareConcurrency = (form.elements.fpHardwareConcurrency?.value || '').trim();
    const windowSize = (form.elements.fpWindowSize?.value || '').trim();
    const hasCustomWindowSize = launchArgs.some(arg => arg.toLowerCase().startsWith('--window-size='));
    if (!rawSeed && !brand && !platform && !lang && !timezone && !hardwareConcurrency && !windowSize) return [];
    const args = [`--fingerprint=${seed}`];
    if (brand) args.push(`--fingerprint-brand=${brand}`);
    if (platform) args.push(`--fingerprint-platform=${platform}`);
    if (hardwareConcurrency) args.push(`--fingerprint-hardware-concurrency=${hardwareConcurrency}`);
    if (lang) {
      args.push(`--lang=${lang}`);
      const acceptLang = buildAcceptLanguage(lang);
      if (acceptLang) args.push(`--accept-lang=${acceptLang}`);
    }
    if (timezone) args.push(`--timezone=${timezone}`);
    if (windowSize && !hasCustomWindowSize) args.push(`--window-size=${windowSize}`);
    args.push(
      '--disable-non-proxied-udp',
      '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--fingerprinting-canvas-image-data-noise',
      '--fingerprinting-client-rects-noise',
    );
    return args;
  }

  function renderAntOptions() {
    const opts = state.antOptions || { available: false, proxies: [], groups: [], cores: [] };
    const proxySelect = $('#ant-proxy-select');
    const prevProxy = proxySelect.value;
    proxySelect.replaceChildren();
    const poolProxies = opts.proxies || [];
    if (poolProxies.length) {
      for (const proxy of poolProxies) {
        const label = proxy.groupName
          ? `[${proxy.groupName}] ${proxy.proxyName || proxy.proxyId}`
          : (proxy.proxyName || proxy.proxyId);
        proxySelect.add(new Option(label, proxy.proxyId));
      }
      if (poolProxies.some(p => p.proxyId === prevProxy)) {
        proxySelect.value = prevProxy;
      } else {
        const firstNonDirect = poolProxies.find(p => p.proxyId !== '__direct__');
        proxySelect.value = (firstNonDirect || poolProxies[0]).proxyId;
      }
    } else if (state.antOptionsLoading) {
      const loadingOption = new Option('正在读取 Ant 代理池…', '');
      loadingOption.disabled = true;
      proxySelect.add(loadingOption);
    }

    const groupSelect = $('#ant-group-select');
    const prevGroup = groupSelect.value;
    groupSelect.replaceChildren(new Option('未分组', ''));
    const groups = opts.groups || [];
    const groupById = new Map(groups.map(g => [g.groupId, g]));
    const formatGroupName = group => {
      const names = [group.groupName];
      const visited = new Set([group.groupId]);
      let parentId = group.parentId;
      while (parentId && groupById.has(parentId) && !visited.has(parentId)) {
        visited.add(parentId);
        const parent = groupById.get(parentId);
        names.unshift(parent.groupName);
        parentId = parent.parentId;
      }
      return names.join(' / ');
    };
    for (const group of groups) {
      groupSelect.add(new Option(formatGroupName(group), group.groupId));
    }
    if (groups.some(g => g.groupId === prevGroup)) groupSelect.value = prevGroup;

    const coreSelect = $('#ant-core-select');
    const prevCore = coreSelect.value;
    const cores = opts.cores || [];
    const defaultCore = cores.find(c => c.isDefault);
    coreSelect.replaceChildren(new Option(defaultCore ? `跟随 Ant 默认内核（${defaultCore.coreName}）` : '跟随 Ant 默认内核', ''));
    for (const core of cores) {
      coreSelect.add(new Option(core.coreName || core.coreId, core.coreId));
    }
    if (cores.some(c => c.coreId === prevCore)) coreSelect.value = prevCore;

    const status = $('#ant-options-status');
    if (state.antOptionsLoading) {
      status.textContent = '正在读取 AntBrowser 代理池、分组与内核列表…';
    } else if (opts.available) {
      status.textContent = `已读取 Ant 配置：${poolProxies.length} 个代理节点 · ${groups.length} 个分组 · ${cores.length} 个内核。`;
    } else {
      status.textContent = '未读取到本机 Ant 数据库目录，创建时将使用 Ant 默认内核，也可直接填写自定义代理地址。';
    }
    syncCreateAntUi();
  }

  function parseOptionalJsonObject(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return { ok: true, value: null };
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: '覆盖参数必须是 JSON 对象，例如 {"env":"prod"}' };
      }
      return { ok: true, value: Object.keys(parsed).length ? parsed : null };
    } catch {
      return { ok: false, error: '覆盖参数 JSON 格式无效，请检查括号与引号' };
    }
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  async function loadAntScripts(force = false) {
    if (state.antScriptsLoading || !state.authenticated || state.mode !== 'admin') return;
    if (state.antScriptsLoaded && !force) return;
    const generation = state.generation;
    state.antScriptsLoading = true;
    const refreshBtn = $('#refresh-ant-scripts');
    if (refreshBtn) refreshBtn.disabled = true;
    const activeBrowser = state.data?.hosts?.find(h => h.id === state.browserId);
    if (activeBrowser?.antProfile) renderAntAutomation(activeBrowser, true);
    try {
      const result = await api('/api/manage/ant/automation/scripts');
      if (generation !== state.generation) return;
      state.antScripts = Array.isArray(result?.scripts) ? result.scripts : [];
      state.antScriptsError = '';
      state.antScriptsLoaded = true;
    } catch (error) {
      if (generation !== state.generation) return;
      state.antScripts = [];
      state.antScriptsError = error.message;
      state.antScriptsLoaded = true;
    } finally {
      if (generation === state.generation) {
        state.antScriptsLoading = false;
        if (refreshBtn) refreshBtn.disabled = false;
        const currentBrowser = state.data?.hosts?.find(h => h.id === state.browserId);
        if (currentBrowser?.antProfile) {
          renderAntAutomation(currentBrowser, true);
          renderBrowser();
        }
      }
    }
  }

  async function runAntAutomationTarget({ hostId, resourceId = null, scriptId = null, scriptName = null, params = undefined, timeoutMs = undefined, label = '' }) {
    if (state.runningAutomationHosts.has(hostId)) {
      notice('该 Ant 实例已有自动化脚本正在执行，请稍候。', true);
      return;
    }
    const generation = state.generation;
    state.runningAutomationHosts.add(hostId);
    if (state.data) renderBrowser();
    const path = resourceId
      ? `/api/manage/resources/${resourceId}/automation/run`
      : `/api/manage/hosts/${hostId}/automation/run`;
    const body = {};
    if (scriptId) body.scriptId = scriptId;
    if (scriptName) body.scriptName = scriptName;
    if (params !== undefined && params !== null) body.params = params;
    if (Number.isInteger(timeoutMs) && timeoutMs > 0) body.timeoutMs = timeoutMs;
    try {
      const result = await post(path, body);
      if (generation !== state.generation || !state.authenticated) return;
      const run = result?.run;
      const title = run?.scriptName || label || run?.scriptId || '自动化脚本';
      const dur = formatDuration(run?.durationMs);
      if (result?.ok) {
        notice(`脚本「${title}」执行成功${dur ? `（${dur}）` : ''}${run?.summary ? `：${run.summary}` : '。'}`);
      } else {
        notice(`脚本「${title}」执行未成功：${run?.error || run?.summary || '请检查 AntBrowser 运行日志'}`, true);
      }
      await load(true);
    } catch (error) {
      if (generation === state.generation) notice(error.message, true);
    } finally {
      state.runningAutomationHosts.delete(hostId);
      if (generation === state.generation && state.data) renderBrowser();
    }
  }

  function populateScriptSelect(select, currentScriptId, currentScriptName, emptyLabel) {
    const previous = select.value;
    select.replaceChildren(new Option(emptyLabel, ''));
    const scripts = state.antScripts || [];
    const seen = new Set();
    for (const script of scripts) {
      seen.add(script.id);
      const suffix = [script.type, script.id].filter(Boolean).join(' · ');
      select.add(new Option(suffix ? `${script.name}（${suffix}）` : script.name, script.id));
    }
    if (currentScriptId && !seen.has(currentScriptId)) {
      select.add(new Option(`${currentScriptName || currentScriptId}（已绑定 · ${currentScriptId}）`, currentScriptId));
    }
    const desired = currentScriptId || previous;
    if (desired && [...select.options].some(opt => opt.value === desired)) {
      select.value = desired;
    }
  }

  function renderAntAutomation(browser, force = false) {
    const section = $('#ant-automation-section');
    const body = $('#ant-automation-body');
    const badge = $('#ant-automation-badge');
    if (!section || !body) return;
    if (!browser?.antProfile) {
      section.hidden = true;
      return;
    }
    section.hidden = false;
    if (!state.antScriptsLoaded && !state.antScriptsLoading) {
      void loadAntScripts(false);
    }
    const binding = browser.antAutomation || null;
    const isRunning = state.runningAutomationHosts.has(browser.id);
    const isEditing = !binding || state.editingHostAutomation.has(browser.id);
    badge.textContent = isRunning
      ? '执行中…'
      : binding
        ? `已绑定：${binding.scriptName || binding.scriptId}`
        : '未绑定';

    const renderKey = JSON.stringify({
      id: browser.id,
      binding,
      isRunning,
      isEditing,
      loading: state.antScriptsLoading,
      error: state.antScriptsError,
      scripts: state.antScripts.map(s => `${s.id}:${s.name}:${(s.paramKeys || []).join(',')}`),
    });
    if (!force && body.dataset.renderKey === renderKey) return;
    const activeEl = document.activeElement;
    const typingInBody = Boolean(
      activeEl &&
      body.contains(activeEl) &&
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName),
    );
    if (!force && body.dataset.browserId === browser.id && typingInBody) return;
    body.dataset.browserId = browser.id;
    body.dataset.renderKey = renderKey;
    body.replaceChildren();

    if (binding) {
      const card = node('div', undefined, 'automation-card');
      const head = node('div', undefined, 'section-heading compact');
      const info = node('div');
      info.append(
        node('strong', binding.scriptName || binding.scriptId),
        node(
          'small',
          `脚本 ID: ${binding.scriptId} · 超时 ${binding.timeoutMs ? `${Math.round(binding.timeoutMs / 1000)}s` : '默认 120s'} · ${binding.params ? '已配置覆盖参数' : '沿用 Ant 脚本默认参数'}`,
          'muted',
        ),
      );
      const actions = node('div', undefined, 'form-actions');
      const runBtn = button(
        isRunning ? '执行中…' : '▶ 一键执行',
        () => void runAntAutomationTarget({ hostId: browser.id, label: binding.scriptName || binding.scriptId }),
        'button primary small',
      );
      runBtn.disabled = isRunning;
      const editBtn = button(
        isEditing ? '收起设置' : '修改绑定',
        () => {
          if (state.editingHostAutomation.has(browser.id)) state.editingHostAutomation.delete(browser.id);
          else state.editingHostAutomation.add(browser.id);
          renderAntAutomation(browser, true);
        },
        'button quiet small',
      );
      const unbindBtn = button(
        '解绑',
        () => {
          if (!confirm(`解除「${browser.name}」与脚本「${binding.scriptName || binding.scriptId}」的绑定？不会删除 AntBrowser 中的原脚本。`)) return;
          void action('unbind-auto:' + browser.id, async () => {
            await patch('/api/manage/hosts/' + browser.id, { clearAntAutomation: true });
            state.editingHostAutomation.delete(browser.id);
          }, '已解除自动化脚本绑定。');
        },
        'button small danger',
      );
      unbindBtn.disabled = isRunning;
      actions.append(runBtn, editBtn, unbindBtn);
      head.append(info, actions);
      card.append(head);

      if (binding.lastRun) {
        const last = binding.lastRun;
        const ok = String(last.status || '').toLowerCase() === 'success';
        const runRow = node('div', undefined, 'automation-last-run');
        runRow.append(
          node('span', ok ? '最近成功' : '最近失败', 'status ' + (ok ? 'ready' : 'failed')),
          node('small', `${formatTime(last.finishedAt)}${last.durationMs ? ` · 耗时 ${formatDuration(last.durationMs)}` : ''}`, 'muted'),
        );
        if (last.summary) runRow.append(node('small', last.summary, 'automation-summary'));
        if (last.error) runRow.append(node('small', last.error, 'assignment-error'));
        card.append(runRow);
      }
      body.append(card);
    }

    if (isEditing) {
      const form = node('form', undefined, 'automation-bind-form');
      const statusText = state.antScriptsLoading
        ? '正在从本机 AntBrowser 读取自动化脚本列表…'
        : state.antScriptsError
          ? `未能读取 AntBrowser 脚本列表：${state.antScriptsError}（仍可手动填写脚本 ID 绑定）`
          : state.antScripts.length
            ? `已从 AntBrowser 读取 ${state.antScripts.length} 个自动化脚本，选择后可绑定或试运行。`
            : 'AntBrowser 当前暂无可用自动化脚本；可先在 AntBrowser 中新建脚本后点击“刷新脚本”，或手动填写脚本 ID。';
      form.append(node('p', statusText, 'muted status-line'));

      const grid = node('div', undefined, 'edit-form');
      const hasScripts = state.antScripts.length > 0;

      const scriptLabel = node('label', 'AntBrowser 自动化脚本');
      const scriptSelect = node('select');
      scriptSelect.name = 'scriptId';
      populateScriptSelect(
        scriptSelect,
        binding?.scriptId || '',
        binding?.scriptName || '',
        hasScripts ? '选择要绑定的 Ant 脚本…' : '暂无可选列表（请在下方手填脚本 ID）',
      );
      scriptLabel.append(scriptSelect);
      grid.append(scriptLabel);

      const timeoutLabel = node('label', '执行超时（秒，1–1800）');
      const timeoutInput = node('input');
      timeoutInput.name = 'timeoutSeconds';
      timeoutInput.type = 'number';
      timeoutInput.min = '1';
      timeoutInput.max = '1800';
      timeoutInput.value = String(binding?.timeoutMs ? Math.round(binding.timeoutMs / 1000) : 120);
      timeoutLabel.append(timeoutInput);
      grid.append(timeoutLabel);

      const manualLabel = node('label', '手动脚本 ID（可选，未在列表显示时填写）');
      manualLabel.className = 'full-span';
      manualLabel.hidden = hasScripts;
      const manualInput = node('input');
      manualInput.name = 'manualScriptId';
      manualInput.maxLength = 128;
      manualInput.placeholder = '例如：login-amazon';
      manualInput.value = !hasScripts ? (binding?.scriptId || '') : '';
      manualLabel.append(manualInput);
      grid.append(manualLabel);

      const scriptHint = node('p', '', 'muted field-hint full-span');
      const updateScriptHint = () => {
        const chosen = state.antScripts.find(s => s.id === scriptSelect.value);
        if (!chosen) {
          scriptHint.textContent = '';
          scriptHint.hidden = true;
          return;
        }
        const parts = [];
        if (chosen.description) parts.push(chosen.description);
        if (chosen.paramKeys?.length) {
          parts.push(`脚本内置参数键：${chosen.paramKeys.join(', ')}（敏感值保留在 AntBrowser，下方留空即直接沿用）`);
        }
        scriptHint.textContent = parts.join(' · ');
        scriptHint.hidden = !parts.length;
      };
      scriptSelect.addEventListener('change', updateScriptHint);
      updateScriptHint();
      grid.append(scriptHint);

      const paramsLabel = node('label', '覆盖参数 JSON（选填；留空则沿用 AntBrowser 脚本默认参数）');
      paramsLabel.className = 'full-span';
      const paramsInput = node('textarea');
      paramsInput.name = 'paramsJson';
      paramsInput.rows = 2;
      paramsInput.placeholder = '留空推荐（直接用 Ant 脚本内置参数）；需要覆盖时填 JSON 对象，例如 {"loginUrl":"https://..."}';
      paramsInput.value = binding?.params ? JSON.stringify(binding.params, null, 2) : '';
      paramsLabel.append(paramsInput);
      grid.append(paramsLabel);

      form.append(grid);

      const formError = node('p', '', 'inline-error');
      formError.hidden = true;
      form.append(formError);

      const resolveDraft = () => {
        const scriptId = (scriptSelect.value || manualInput.value || '').trim();
        if (!scriptId) {
          return { ok: false, error: '请选择或填写一个 AntBrowser 自动化脚本 ID' };
        }
        const parsedParams = parseOptionalJsonObject(paramsInput.value);
        if (!parsedParams.ok) return parsedParams;
        const seconds = Number(timeoutInput.value) || 120;
        if (seconds < 1 || seconds > 1800) {
          return { ok: false, error: '执行超时需在 1 至 1800 秒之间' };
        }
        const matched = state.antScripts.find(s => s.id === scriptId);
        const scriptName = matched?.name || (binding?.scriptId === scriptId ? binding.scriptName : scriptId);
        return {
          ok: true,
          scriptId,
          scriptName,
          params: parsedParams.value,
          timeoutMs: Math.round(seconds * 1000),
        };
      };

      const actions = node('div', undefined, 'form-actions');
      const saveBtn = node('button', '保存绑定', 'button primary small');
      saveBtn.type = 'submit';
      const tryRunBtn = button(isRunning ? '执行中…' : '试运行一次', () => {
        formError.hidden = true;
        const draft = resolveDraft();
        if (!draft.ok) {
          formError.textContent = draft.error;
          formError.hidden = false;
          return;
        }
        void runAntAutomationTarget({
          hostId: browser.id,
          scriptId: draft.scriptId,
          scriptName: draft.scriptName,
          params: draft.params,
          timeoutMs: draft.timeoutMs,
          label: draft.scriptName,
        });
      }, 'button small');
      tryRunBtn.disabled = isRunning;
      actions.append(saveBtn, tryRunBtn);
      if (binding) {
        actions.append(button('取消', () => {
          state.editingHostAutomation.delete(browser.id);
          renderAntAutomation(browser, true);
        }, 'button quiet small'));
      }
      form.append(actions);

      form.addEventListener('submit', e => {
        e.preventDefault();
        formError.hidden = true;
        const draft = resolveDraft();
        if (!draft.ok) {
          formError.textContent = draft.error;
          formError.hidden = false;
          return;
        }
        void action('bind-auto:' + browser.id, async () => {
          if (document.activeElement && body.contains(document.activeElement)) document.activeElement.blur();
          await patch('/api/manage/hosts/' + browser.id, {
            antAutomation: {
              scriptId: draft.scriptId,
              scriptName: draft.scriptName,
              params: draft.params,
              timeoutMs: draft.timeoutMs,
            },
          });
          state.editingHostAutomation.delete(browser.id);
        }, `已绑定自动化脚本「${draft.scriptName}」。`);
      });

      body.append(form);
    }
  }

  async function loadAntOptions() {
    if (!state.authenticated || state.mode !== 'admin') return;
    const generation = state.generation;
    state.antOptionsLoading = true;
    renderAntOptions();
    try {
      const result = await api('/api/manage/ant/options');
      if (generation !== state.generation) return;
      state.antOptions = {
        available: Boolean(result?.available),
        proxies: Array.isArray(result?.proxies) ? result.proxies : [],
        groups: Array.isArray(result?.groups) ? result.groups : [],
        cores: Array.isArray(result?.cores) ? result.cores : [],
      };
    } catch {
      if (generation !== state.generation) return;
      state.antOptions = { available: false, proxies: [], groups: [], cores: [] };
    } finally {
      if (generation === state.generation) {
        state.antOptionsLoading = false;
        renderAntOptions();
      }
    }
  }

  function syncCreateAntUi() {
    const form = $('#create-ant-form');
    if (!form) return;
    const proxyMode = $('#ant-proxy-mode').value;
    const hasPoolProxies = (state.antOptions?.proxies?.length || 0) > 0;
    const showProxySelect = proxyMode === 'pool' && (hasPoolProxies || state.antOptionsLoading);
    $('#ant-proxy-pool-wrap').hidden = proxyMode !== 'pool';
    $('#ant-proxy-select-wrap').hidden = !showProxySelect;
    $('#ant-proxy-manual-wrap').hidden = proxyMode !== 'pool' || showProxySelect;
    $('#ant-proxy-select').disabled = state.antOptionsLoading && !hasPoolProxies;
    $('#ant-proxy-custom-wrap').hidden = proxyMode !== 'custom';

    const register = $('#ant-create-register').checked;
    $('#ant-register-name-wrap').hidden = !register;
    $('#submit-create-ant').textContent = register ? '创建并接入' : '仅创建实例';

    const profileName = form.elements.profileName.value.trim();
    $('#ant-register-name').placeholder = profileName
      ? `留空默认使用「Ant · ${profileName}」`
      : '留空默认使用「Ant · 实例名称」';
  }

  function openCreateAnt() {
    const discover = $('#discover-dialog');
    if (discover.open) discover.close();
    const form = $('#create-ant-form');
    form.reset();
    $('#ant-create-register').checked = true;
    $('#ant-proxy-mode').value = 'pool';
    form.elements.restoreLastSession.value = 'disabled';
    form.elements.fpSeed.value = randomFingerprintSeed();
    form.elements.fpBrand.value = 'Chrome';
    form.elements.fpPlatform.value = 'windows';
    form.elements.fpLang.value = 'en-US';
    form.elements.fpTimezone.value = 'Asia/Singapore';
    form.elements.fpHardwareConcurrency.value = '8';
    form.elements.fpWindowSize.value = '1440,900';
    $('#create-ant-advanced').open = false;
    $('#create-ant-error').hidden = true;
    syncCreateAntUi();
    const dialog = $('#create-ant-dialog');
    if (!dialog.open) dialog.showModal();
    form.elements.profileName.focus();
    void loadAntOptions();
  }

  function render() {
    if (!state.data) return;
    state.mode === 'admin' ? renderAdmin() : renderUser();
  }

  function renderAdmin() {
    const data = state.data;
    const onlineHosts = data.hosts.filter(h => h.online).length;
    const enabledSites = data.resources.filter(r => r.enabled !== false).length;
    const grantCount = data.resources.reduce((n, r) => n + (r.accessLinks?.length || 0), 0);
    const activeCount = data.assignments.filter(a => activeStatuses.includes(a.status)).length;
    const attentionCount = data.assignments.filter(a => liveAlertStatuses.includes(a.status)).length;

    $('#metric-browsers').textContent = data.hosts.length;
    $('#metric-online').textContent = `${onlineHosts} 运行中`;
    $('#metric-active').textContent = activeCount;
    $('#metric-issues').textContent = attentionCount > 0 ? `${attentionCount} 等待重试` : '状态正常';
    $('#metric-issues').className = attentionCount > 0 ? 'alert' : 'muted';
    $('#metric-sites').textContent = data.resources.length;
    $('#metric-enabled-sites').textContent = `${enabledSites} 启用`;
    $('#metric-grants').textContent = grantCount;
    $('#metric-users-mini').textContent = `${data.users.length} 位用户`;

    $('#badge-browsers').textContent = data.hosts.length;
    $('#badge-sessions').textContent = attentionCount > 0 ? `${activeCount} · ${attentionCount}!` : String(activeCount);
    $('#badge-sessions').className = attentionCount > 0 ? 'nav-badge has-issues' : 'nav-badge';
    $('#badge-grants').textContent = grantCount;
    $('#badge-users').textContent = data.users.length;

    if (!data.hosts.some(h => h.id === state.browserId)) {
      state.browserId = data.hosts.find(h => h.online)?.id || data.hosts.find(h => h.localManaged)?.id || data.hosts[0]?.id || '';
    }

    // Prune stale selections
    const validHostIds = new Set(data.hosts.map(h => h.id));
    for (const id of [...state.selectedBrowsers]) if (!validHostIds.has(id)) state.selectedBrowsers.delete(id);
    const validUserIds = new Set(data.users.map(u => u.id));
    for (const id of [...state.batchUsers]) if (!validUserIds.has(id)) state.batchUsers.delete(id);
    for (const id of [...state.selectedUsers]) if (!validUserIds.has(id)) state.selectedUsers.delete(id);
    const validSiteIds = new Set(data.resources.filter(r => r.enabled !== false).map(r => r.id));
    for (const id of [...state.batchSites]) if (!validSiteIds.has(id)) state.batchSites.delete(id);

    renderBrowsers();
    renderBrowser();
    renderSessions($('#assignments-list'), true);
    renderUsers();
    options($('#assign-form select[name=userId]'), data.users, '选择用户');
    options($('#assign-form select[name=browserId]'), data.hosts, '选择浏览器');
    assignmentSites();
    options($('#grant-user-filter'), data.users, '全部用户');
    options($('#grant-browser-filter'), data.hosts, '全部浏览器');
    renderGrants();
    if (state.assignMode === 'batch') renderBatchAssign();

    if (!state.scanned) void scan();
    if (!state.antInitialized) void initAnt();
    else renderAnt();
  }

  function filteredBrowsers() {
    const query = ($('#browser-filter')?.value || '').trim().toLowerCase();
    return (state.data?.hosts || []).filter(browser => {
      if (state.browserScope === 'online' && !browser.online) return false;
      if (state.browserScope === 'ant' && !browser.antProfile) return false;
      if (state.browserScope === 'local' && browser.antProfile) return false;
      if (query) {
        const hay = [browser.name, browser.antProfile?.profileName, browser.antProfile?.profileId, browser.launchPath].join(' ').toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }

  function updateBrowserBulkUi() {
    const bar = $('#browser-bulk-bar');
    const toggle = $('#toggle-browser-bulk');
    if (bar) bar.hidden = !state.browserBulk;
    if (toggle) toggle.textContent = state.browserBulk ? '完成' : '清理';
    const delBtn = $('#browser-bulk-delete');
    if (delBtn) {
      delBtn.textContent = `删除所选 (${state.selectedBrowsers.size})`;
      delBtn.disabled = state.selectedBrowsers.size === 0;
    }
  }

  function renderBrowsers() {
    const list = $('#browser-list');
    list.replaceChildren();
    const hosts = state.data.hosts;
    const filtered = filteredBrowsers();
    $('#browser-count').textContent = filtered.length === hosts.length ? `${hosts.length} 个` : `${filtered.length} / ${hosts.length}`;
    updateBrowserBulkUi();
    for (const browser of filtered) {
      const siteCount = state.data.resources.filter(s => s.hostId === browser.id).length;
      const activeSessions = state.data.assignments.filter(a => a.hostId === browser.id && activeStatuses.includes(a.status)).length;
      const row = button('', () => {
        if (state.browserBulk) {
          if (state.selectedBrowsers.has(browser.id)) state.selectedBrowsers.delete(browser.id);
          else state.selectedBrowsers.add(browser.id);
          renderBrowsers();
          return;
        }
        if (state.browserId === browser.id) return;
        state.browserId = browser.id;
        $('#site-form').reset();
        $('#browser-settings').open = false;
        renderBrowsers();
        renderBrowser();
      }, 'browser-choice' + (browser.id === state.browserId ? ' selected' : ''));
      row.dataset.browserId = browser.id;
      const head = node('div', undefined, 'browser-choice-head');
      if (state.browserBulk) {
        const left = node('span', undefined, 'bulk-select-wrap');
        const box = node('input', undefined, 'bulk-check');
        box.type = 'checkbox';
        box.checked = state.selectedBrowsers.has(browser.id);
        box.addEventListener('click', e => e.stopPropagation());
        box.addEventListener('change', () => {
          if (box.checked) state.selectedBrowsers.add(browser.id);
          else state.selectedBrowsers.delete(browser.id);
          updateBrowserBulkUi();
        });
        left.append(box, node('strong', browser.name));
        head.append(left, node('span', '', 'online-dot' + (browser.online ? ' live' : '')));
      } else {
        head.append(node('strong', browser.name), node('span', '', 'online-dot' + (browser.online ? ' live' : '')));
      }
      const meta = `${browser.antProfile ? 'Ant' : browser.localManaged ? '本地' : '手动'} · ${siteCount} 网址${activeSessions ? ` · ${activeSessions} 运行中` : ''}`;
      row.append(head, node('small', meta));
      list.append(row);
    }
    if (!list.firstChild) {
      list.append(node('p', hosts.length ? '没有符合筛选条件的浏览器。' : '尚未接入任何浏览器。', 'empty'));
    }
  }

  function renderBrowser() {
    const browser = state.data.hosts.find(h => h.id === state.browserId);
    $('#browser-empty').hidden = Boolean(browser);
    $('#browser-workspace').hidden = !browser;
    if (!browser) return;

    $('#browser-name').textContent = browser.name;
    const providerPill = $('#browser-provider-pill');
    providerPill.textContent = browser.antProfile ? 'Ant 环境' : browser.localManaged ? '本地自动托管' : '手动配置';
    providerPill.className = 'provider-pill ' + (browser.antProfile ? 'ant' : browser.localManaged ? '' : 'manual');
    $('#browser-description').textContent = browser.antProfile
      ? `Ant 环境：${browser.antProfile.profileName}（${browser.antProfile.profileId}）。沿用原登录状态与代理。`
      : browser.localManaged
        ? `程序路径：${browser.launchPath || '未配置'} · 用户打开链接时自动启动并隔离登录目录。`
        : '旧配置浏览器，保留原有网址及访问链接。';
    const statusEl = $('#browser-status');
    statusEl.textContent = browser.online ? '在线运行中' : '按需启动';
    statusEl.className = 'status ' + (browser.online ? 'ready' : 'idle');
    $('#browser-heartbeat').textContent = browser.lastSeen ? formatRelative(browser.lastSeen) : '';
    const deleteBrowserBtn = $('#delete-selected-browser');
    if (deleteBrowserBtn) {
      deleteBrowserBtn.textContent = browser.antProfile ? '移除接入' : '删除浏览器';
      deleteBrowserBtn.className = browser.antProfile ? 'button quiet small' : 'button danger small';
      deleteBrowserBtn.onclick = () => remove('hosts', browser);
    }
    const deleteAntInstanceBtn = $('#delete-selected-ant-instance');
    if (deleteAntInstanceBtn) {
      deleteAntInstanceBtn.hidden = !browser.antProfile;
      deleteAntInstanceBtn.onclick = browser.antProfile
        ? () => {
          const liveProfile = state.antProfiles.find(p => p.profileId === browser.antProfile.profileId);
          deleteAntProfile(liveProfile || browser.antProfile, browser);
        }
        : null;
    }

    const settings = $('#browser-settings-content');
    const editingSettings = $('#browser-settings').open && settings.contains(document.activeElement);
    if (settings.dataset.browserId !== browser.id || (!$('#browser-settings').open && !editingSettings)) {
      settings.dataset.browserId = browser.id;
      settings.replaceChildren();
      const form = node('form', undefined, 'settings-form');
      const nameLabel = node('label', '注册名称');
      const nameInput = node('input');
      nameInput.name = 'name';
      nameInput.required = true;
      nameInput.maxLength = 80;
      nameInput.value = browser.name;
      nameLabel.append(nameInput);
      form.append(nameLabel);

      if (browser.antProfile) {
        const antLabel = node('label', 'Ant 环境 ID（由 AntBrowser 管理）');
        const antInput = node('input');
        antInput.readOnly = true;
        antInput.value = browser.antProfile.profileId;
        antLabel.append(antInput);
        form.append(antLabel);
      } else {
        const pathLabel = node('label', '浏览器程序路径');
        const pathInput = node('input');
        pathInput.name = 'launchPath';
        pathInput.placeholder = '例如：C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
        pathInput.value = browser.launchPath || '';
        pathLabel.append(pathInput);
        form.append(pathLabel);

        const argsLabel = node('label', '额外启动参数（每行一个，如 --headless=new、--proxy-server=...）');
        const argsInput = node('textarea');
        argsInput.name = 'launchArgs';
        argsInput.rows = 3;
        argsInput.placeholder = '每行一个启动参数，留空表示使用默认参数';
        argsInput.value = Array.isArray(browser.launchArgs) ? browser.launchArgs.join('\n') : '';
        argsLabel.append(argsInput);
        form.append(argsLabel);

        const chips = node('div', undefined, 'quick-chips');
        for (const flag of ['--headless=new', '--window-size=1440,900', '--disable-gpu']) {
          const chip = button(`+ ${flag}`, () => {
            const existing = argsInput.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
            if (!existing.includes(flag)) {
              existing.push(flag);
              argsInput.value = existing.join('\n');
            }
            argsInput.focus();
          }, 'quick-chip');
          chips.append(chip);
        }
        form.append(chips);
      }

      const actions = node('div', undefined, 'form-actions');
      const saveBtn = node('button', '保存配置', 'button primary small');
      saveBtn.type = 'submit';
      actions.append(
        saveBtn,
        button(
          browser.antProfile ? '移除接入' : '删除浏览器',
          () => remove('hosts', browser),
          browser.antProfile ? 'button small quiet' : 'button small danger',
        ),
      );
      if (browser.antProfile) {
        actions.append(
          button('删除 Ant 实例', () => {
            const liveProfile = state.antProfiles.find(p => p.profileId === browser.antProfile.profileId);
            deleteAntProfile(liveProfile || browser.antProfile, browser);
          }, 'button small danger'),
        );
      }
      form.append(actions);

      form.addEventListener('submit', e => {
        e.preventDefault();
        const payload = { name: form.elements.name.value };
        if (!browser.antProfile) {
          payload.launchPath = form.elements.launchPath.value.trim();
          payload.launchArgs = form.elements.launchArgs.value
            .split(/\r?\n/)
            .map(line => line.trim())
            .filter(Boolean);
        }
        void action('browser:' + browser.id, () => patch('/api/manage/hosts/' + browser.id, payload), '浏览器配置已保存。');
      });
      settings.append(form, node('small', '主机扩展连接密钥', 'muted'), secret(browser));
    }

    renderAntAutomation(browser);

    const windows = browser.windows || [];
    const occurrences = new Map();
    for (const current of windows) {
      if (current.assignmentId) occurrences.set(current.assignmentId, (occurrences.get(current.assignmentId) || 0) + 1);
    }
    $('#window-count').textContent = `${windows.length} 个窗口`;
    const windowList = $('#current-windows');
    windowList.replaceChildren();
    for (const current of windows) {
      const duplicate = current.assignmentId && occurrences.get(current.assignmentId) > 1;
      const row = node('article', undefined, 'window-card' + (duplicate ? ' duplicate' : ''));
      const heading = node('div', undefined, 'section-heading compact');
      const title = node('div');
      title.append(
        node('strong', current.assignmentId ? `${current.userName || '未知用户'} · ${current.resourceName || '未知网址'}` : '未托管现场窗口'),
        node('small', `窗口 #${current.windowId}${current.tabId ? ` · 标签 #${current.tabId}` : ''}${current.tabCount > 1 ? ` · ${current.tabCount} 页` : ''}`, 'muted'),
      );
      const statusText = current.assignmentId ? (labels[current.assignmentStatus] || current.state || '托管中') : '现场窗口';
      heading.append(title, node('span', statusText, 'status ' + (current.assignmentId ? (current.assignmentStatus || 'ready') : 'released')));
      row.append(heading, node('small', current.title || current.url || '无标题', 'window-title'), node('small', current.url || '无网址', 'site-url'));
      if (current.assignmentId && activeStatuses.includes(current.assignmentStatus)) {
        const actions = node('div', undefined, 'form-actions');
        actions.append(
          button('定位窗口', () => action('window-focus:' + current.assignmentId,
            () => post('/api/manage/assignments/' + current.assignmentId + '/focus', {}),
            '已发送定位窗口请求。'), 'button quiet small'),
          button('关闭此分享', () => action('window-release:' + current.assignmentId,
            () => post('/api/manage/assignments/' + current.assignmentId + '/release', {}),
            '已提交关闭，仅回收该分享窗口。'), 'button small danger'),
        );
        row.append(actions);
      }
      if (duplicate) row.append(node('small', '同一分享检测到多个窗口，请关闭多余窗口。', 'assignment-error'));
      windowList.append(row);
    }
    if (!windowList.firstChild) {
      windowList.append(node('p', browser.online ? '当前无打开窗口，等待分配或扩展上报。' : '浏览器处于待机状态，用户打开链接时将自动拉起。', 'empty'));
    }

    const sites = state.data.resources.filter(s => s.hostId === browser.id);
    const disabledSites = sites.filter(s => s.enabled === false).length;
    $('#site-count').textContent = `${sites.length} 个网址`;
    $('#clear-host-sites').hidden = sites.length === 0;
    $('#clear-disabled-sites').hidden = disabledSites === 0;
    const list = $('#site-list');
    const preservedEditors = new Map([...list.children].map(el => [el.dataset.siteId, el.querySelector('details.site-edit[open]')]));
    list.replaceChildren();
    for (const site of sites) {
      const activeForSite = state.data.assignments.filter(a => a.resourceId === site.id && activeStatuses.includes(a.status)).length;
      const row = node('article', undefined, 'site-card');
      row.dataset.siteId = site.id;
      const heading = node('div', undefined, 'section-heading compact');
      const title = node('div');
      title.append(node('strong', site.name), node('small', site.url, 'site-url'));
      const btnGroup = node('div', undefined, 'form-actions');
      if (browser.antProfile && site.antAutomation) {
        const hostRunning = state.runningAutomationHosts.has(browser.id);
        const runSiteBtn = button(
          hostRunning ? '执行中…' : '▶ 登录脚本',
          () => void runAntAutomationTarget({
            hostId: browser.id,
            resourceId: site.id,
            label: site.antAutomation.scriptName || site.antAutomation.scriptId,
          }),
          'button quiet small',
        );
        runSiteBtn.title = `一键在当前 Ant 实例运行脚本「${site.antAutomation.scriptName || site.antAutomation.scriptId}」`;
        runSiteBtn.disabled = hostRunning;
        btnGroup.append(runSiteBtn);
      }
      const allocate = button('分配给用户', () => {
        navigate('grants');
        setAssignMode('single');
        $('#assign-form select[name=browserId]').value = browser.id;
        assignmentSites();
        $('#assign-form select[name=siteId]').value = site.id;
        $('#assign-form select[name=userId]').focus();
      }, 'button small');
      allocate.disabled = site.enabled === false;
      btnGroup.append(allocate, button('删除', () => remove('resources', site), 'button small danger'));
      heading.append(title, btnGroup);

      const metaRow = node('div', undefined, 'site-meta-row');
      metaRow.append(
        node('span', site.enabled === false ? '已停用' : '已启用', 'status ' + (site.enabled === false ? 'disabled' : 'ready')),
        node('span', `${site.allowedUserIds.length} 位用户已分配`, 'count-chip'),
        node('span', `活跃会话 ${activeForSite} / ${site.capacity}`, 'count-chip'),
      );
      if (browser.antProfile && site.antAutomation) {
        metaRow.append(node('span', `脚本：${site.antAutomation.scriptName || site.antAutomation.scriptId}`, 'count-chip'));
        if (site.antAutomation.lastRun) {
          const ok = String(site.antAutomation.lastRun.status || '').toLowerCase() === 'success';
          metaRow.append(node('span', ok ? '脚本上次成功' : '脚本上次失败', 'status ' + (ok ? 'ready' : 'failed')));
        }
      }
      row.append(heading, metaRow);

      const preserved = preservedEditors.get(site.id);
      if (preserved) {
        const existingScriptSelect = preserved.querySelector('select[name=antScriptId]');
        if (existingScriptSelect && browser.antProfile) {
          populateScriptSelect(
            existingScriptSelect,
            existingScriptSelect.value || site.antAutomation?.scriptId || '',
            site.antAutomation?.scriptName || '',
            '不单独绑定（沿用实例默认脚本）',
          );
        }
        row.append(preserved);
      } else {
        const details = node('details', undefined, 'site-edit');
        details.append(node('summary', browser.antProfile ? '编辑网址、并发与自动化脚本' : '编辑网址与并发设置'));
        const form = node('form', undefined, 'edit-form');
        const lName = node('label', '网站名称');
        const iName = node('input'); iName.name = 'name'; iName.maxLength = 80; iName.required = true; iName.value = site.name; lName.append(iName);
        const lUrl = node('label', '网址');
        const iUrl = node('input'); iUrl.name = 'url'; iUrl.type = 'url'; iUrl.required = true; iUrl.value = site.url; lUrl.append(iUrl);
        const lCap = node('label', '同时可用会话数');
        const iCap = node('input'); iCap.name = 'capacity'; iCap.type = 'number'; iCap.min = '1'; iCap.max = '32'; iCap.required = true; iCap.value = site.capacity; lCap.append(iCap);
        const lEnabled = node('label', undefined, 'toggle');
        const iEnabled = node('input'); iEnabled.name = 'enabled'; iEnabled.type = 'checkbox'; iEnabled.checked = site.enabled !== false;
        lEnabled.append(iEnabled, document.createTextNode('启用网址（停用会立即关闭当前会话）'));
        form.append(lName, lUrl, lCap);
        if (browser.antProfile) {
          const lScript = node('label', '网址专属 Ant 自动化脚本（选填）');
          const sScript = node('select');
          sScript.name = 'antScriptId';
          populateScriptSelect(
            sScript,
            site.antAutomation?.scriptId || '',
            site.antAutomation?.scriptName || '',
            '不单独绑定（沿用实例默认脚本）',
          );
          lScript.append(sScript);
          const lParams = node('label', '脚本覆盖参数 JSON（选填，留空沿用脚本默认）');
          lParams.className = 'full-span';
          const tParams = node('textarea');
          tParams.name = 'antParamsJson';
          tParams.rows = 2;
          tParams.placeholder = '留空沿用 AntBrowser 脚本默认参数';
          tParams.value = site.antAutomation?.params ? JSON.stringify(site.antAutomation.params, null, 2) : '';
          lParams.append(tParams);
          form.append(lScript, lParams);
        }
        const formActions = node('div', undefined, 'form-actions');
        const save = node('button', '保存修改', 'button small primary'); save.type = 'submit';
        formActions.append(save, button('删除网址', () => remove('resources', site), 'button small danger'));
        form.append(lEnabled, formActions);
        form.addEventListener('submit', e => {
          e.preventDefault();
          const payload = {
            name: form.elements.name.value,
            url: form.elements.url.value,
            capacity: Number(form.elements.capacity.value),
            enabled: form.elements.enabled.checked,
          };
          if (browser.antProfile && form.elements.antScriptId) {
            const scriptId = form.elements.antScriptId.value.trim();
            if (scriptId) {
              const parsed = parseOptionalJsonObject(form.elements.antParamsJson?.value || '');
              if (!parsed.ok) {
                notice(parsed.error, true);
                return;
              }
              const matched = state.antScripts.find(s => s.id === scriptId);
              payload.antAutomation = {
                scriptId,
                scriptName: matched?.name || (site.antAutomation?.scriptId === scriptId ? site.antAutomation.scriptName : scriptId),
                params: parsed.value,
              };
            } else {
              payload.clearAntAutomation = true;
            }
          }
          void action('site:' + site.id, () => patch('/api/manage/resources/' + site.id, payload), '网址配置已更新。');
        });
        details.append(form);
        row.append(details);
      }
      list.append(row);
    }
    if (!sites.length) list.append(node('p', '为这个浏览器添加第一个网址，然后单条或批量分配给用户。', 'empty'));
  }

  function assignmentSites() {
    const form = $('#assign-form');
    const browserId = form.elements.browserId.value;
    const sites = state.data.resources.filter(s => s.hostId === browserId && s.enabled !== false);
    options(
      form.elements.siteId,
      sites,
      browserId ? (sites.length ? '选择网址' : '此浏览器尚无可分配网址') : '先选择浏览器',
      s => `${s.name} · ${s.url}`,
    );
    form.elements.siteId.disabled = !sites.length;
  }

  function updateBatchSummary() {
    const users = state.batchUsers.size;
    const sites = state.batchSites.size;
    const total = users * sites;
    const submit = $('#batch-submit');
    if (total === 0) {
      $('#batch-summary').textContent = '请选择至少 1 位用户和 1 个网址';
      submit.disabled = true;
    } else if (total > 256) {
      $('#batch-summary').textContent = `当前组合 ${users} × ${sites} = ${total} 条，超出单次 256 条上限`;
      submit.disabled = true;
    } else {
      $('#batch-summary').textContent = `将分配 ${users} 位用户 × ${sites} 个网址 = 共 ${total} 条访问链接`;
      submit.disabled = false;
    }
  }

  function renderBatchAssign() {
    const data = state.data;
    if (!data) return;
    const userQuery = ($('#batch-user-search')?.value || '').trim().toLowerCase();
    const usersList = $('#batch-users-list');
    usersList.replaceChildren();
    for (const user of data.users) {
      if (userQuery && !user.name.toLowerCase().includes(userQuery)) continue;
      const item = node('label', undefined, 'check-item');
      const box = node('input');
      box.type = 'checkbox';
      box.checked = state.batchUsers.has(user.id);
      box.addEventListener('change', () => {
        if (box.checked) state.batchUsers.add(user.id);
        else state.batchUsers.delete(user.id);
        updateBatchSummary();
      });
      const text = node('div', undefined, 'check-item-text');
      const count = data.resources.filter(s => s.allowedUserIds.includes(user.id)).length;
      text.append(node('span', user.name), node('small', `已有 ${count} 个网址`));
      item.append(box, text);
      usersList.append(item);
    }
    if (!usersList.firstChild) usersList.append(node('p', '暂无可选用户。', 'empty'));

    const siteQuery = ($('#batch-site-search')?.value || '').trim().toLowerCase();
    const sitesList = $('#batch-sites-list');
    sitesList.replaceChildren();
    for (const site of data.resources.filter(r => r.enabled !== false)) {
      const browser = data.hosts.find(h => h.id === site.hostId);
      const hay = [browser?.name, site.name, site.url].join(' ').toLowerCase();
      if (siteQuery && !hay.includes(siteQuery)) continue;
      const item = node('label', undefined, 'check-item');
      const box = node('input');
      box.type = 'checkbox';
      box.checked = state.batchSites.has(site.id);
      box.addEventListener('change', () => {
        if (box.checked) state.batchSites.add(site.id);
        else state.batchSites.delete(site.id);
        updateBatchSummary();
      });
      const text = node('div', undefined, 'check-item-text');
      text.append(node('span', `${browser?.name || '浏览器'} → ${site.name}`), node('small', site.url));
      item.append(box, text);
      sitesList.append(item);
    }
    if (!sitesList.firstChild) sitesList.append(node('p', '暂无已启用的网址。', 'empty'));
    updateBatchSummary();
  }

  function makeGrantCard(entry) {
    const { user, browser, site, grant } = entry;
    const row = node('article', undefined, 'grant-card');
    const heading = node('div', undefined, 'section-heading compact');
    const title = node('div');
    title.append(
      node('strong', user?.name || '已删除用户'),
      node('small', `${browser?.name || '浏览器'} → ${site.name}`, 'grant-route'),
    );
    const revokeBtn = button('收回分配', () => {
      if (!confirm(`收回“${user?.name || '该用户'}”对“${site.name}”的访问？旧链接会立即失效。`)) return;
      void action('grant:' + site.id + ':' + grant.userId,
        () => api(`/api/manage/grants/${site.id}/${grant.userId}`, { method: 'DELETE' }),
        '已收回分配，旧链接已失效。');
    }, 'button small danger');
    heading.append(title, revokeBtn);
    row.append(
      heading,
      node('small', site.url + (site.enabled === false ? ' · 已停用' : ''), 'site-url'),
      linkLine(grant.url),
    );
    return row;
  }

  function renderGrants() {
    const list = $('#grants-list');
    list.replaceChildren();
    const query = ($('#grant-filter')?.value || '').trim().toLowerCase();
    const userFilter = $('#grant-user-filter')?.value || '';
    const browserFilter = $('#grant-browser-filter')?.value || '';
    const createdUrl = $('#created-url').value;
    if (createdUrl && !state.data.resources.some(site => site.accessLinks?.some(g => g.url === createdUrl))) {
      clearCreatedLink();
    }

    const entries = [];
    for (const site of state.data.resources) {
      const browser = state.data.hosts.find(h => h.id === site.hostId);
      if (browserFilter && site.hostId !== browserFilter) continue;
      for (const grant of site.accessLinks || []) {
        if (userFilter && grant.userId !== userFilter) continue;
        const user = state.data.users.find(u => u.id === grant.userId);
        if (query && ![user?.name, browser?.name, site.name, site.url].join(' ').toLowerCase().includes(query)) continue;
        entries.push({ user, browser, site, grant });
      }
    }

    const revokeFilteredBtn = $('#revoke-filtered-grants');
    if (revokeFilteredBtn) {
      revokeFilteredBtn.hidden = entries.length === 0;
      revokeFilteredBtn.textContent = `收回当前列表 (${entries.length})`;
      revokeFilteredBtn.onclick = () => {
        if (!confirm(`批量收回当前列表中的全部 ${entries.length} 条访问链接？相关活跃会话会立即关闭，旧链接将全部失效。`)) return;
        const pairs = entries.map(item => ({ siteId: item.site.id, userId: item.grant.userId }));
        void action('cleanup-grants', () => post('/api/manage/grants/cleanup', { pairs }),
          r => `已批量收回 ${r?.revoked || 0} 条访问链接。`);
      };
    }

    if (!entries.length) {
      list.append(node('p', query || userFilter || browserFilter ? '没有符合筛选条件的访问链接。' : '尚未分配访问链接，在上方单条或批量生成第一个链接。', 'empty'));
      return;
    }

    if (state.grantGroup === 'flat') {
      for (const entry of entries) list.append(makeGrantCard(entry));
      return;
    }

    const groups = new Map();
    for (const entry of entries) {
      const key = state.grantGroup === 'user' ? (entry.user?.id || 'unknown') : (entry.browser?.id || 'unknown');
      const label = state.grantGroup === 'user'
        ? (entry.user?.name || '已删除用户')
        : (entry.browser?.name || '未知浏览器');
      if (!groups.has(key)) groups.set(key, { label, items: [] });
      groups.get(key).items.push(entry);
    }

    for (const group of groups.values()) {
      const section = node('div', undefined, 'grant-group');
      const head = node('div', undefined, 'grant-group-head');
      const left = node('div');
      left.append(node('strong', group.label), node('small', `${group.items.length} 条访问链接`, 'muted'));
      const copyBundle = group.items.map(item => `${item.site.name} (${item.browser?.name || '浏览器'}): ${item.grant.url}`).join('\n');
      const groupActions = node('div', undefined, 'form-actions');
      groupActions.append(
        copy(copyBundle, '复制本组全部'),
        button('收回本组全部', () => {
          if (!confirm(`收回「${group.label}」下全部 ${group.items.length} 条访问链接？旧链接会立即失效。`)) return;
          const pairs = group.items.map(item => ({ siteId: item.site.id, userId: item.grant.userId }));
          void action('cleanup-group:' + group.label, () => post('/api/manage/grants/cleanup', { pairs }),
            r => `已收回「${group.label}」下 ${r?.revoked || 0} 条访问链接。`);
        }, 'button small danger'),
      );
      head.append(left, groupActions);
      section.append(head);
      for (const entry of group.items) section.append(makeGrantCard(entry));
      list.append(section);
    }
  }

  function updateUserBulkUi() {
    const bar = $('#user-bulk-bar');
    const toggle = $('#toggle-user-bulk');
    if (bar) bar.hidden = !state.userBulk;
    if (toggle) toggle.textContent = state.userBulk ? '完成' : '批量清理';
    const count = state.selectedUsers.size;
    const delBtn = $('#user-bulk-delete');
    const revBtn = $('#user-bulk-revoke');
    if (delBtn) { delBtn.textContent = `删除所选用户 (${count})`; delBtn.disabled = count === 0; }
    if (revBtn) { revBtn.disabled = count === 0; }
  }

  function renderUsers() {
    const list = $('#users-list');
    const expanded = new Set([...list.querySelectorAll('details[open]')].map(el => el.dataset.userId));
    const query = ($('#user-search')?.value || '').trim().toLowerCase();
    const users = state.data.users;
    const unassignedCount = users.filter(u => !state.data.resources.some(r => r.allowedUserIds.includes(u.id))).length;
    const cleanUnassignedBtn = $('#cleanup-unassigned-users');
    if (cleanUnassignedBtn) {
      cleanUnassignedBtn.disabled = unassignedCount === 0;
      cleanUnassignedBtn.textContent = unassignedCount ? `清理未分配 (${unassignedCount})` : '清理未分配用户';
    }
    updateUserBulkUi();
    const filtered = users.filter(u => !query || u.name.toLowerCase().includes(query));
    list.replaceChildren();
    $('#user-count').textContent = filtered.length === users.length ? `${users.length} 位` : `${filtered.length} / ${users.length}`;

    for (const user of filtered) {
      const userGrants = [];
      for (const site of state.data.resources) {
        const link = (site.accessLinks || []).find(l => l.userId === user.id);
        if (link) userGrants.push({ site, browser: state.data.hosts.find(h => h.id === site.hostId), link });
      }
      const activeCount = state.data.assignments.filter(a => a.userId === user.id && activeStatuses.includes(a.status)).length;

      const row = node('article', undefined, 'user-card');
      const heading = node('div', undefined, 'section-heading compact');
      const title = node('div');
      if (state.userBulk) {
        const wrap = node('label', undefined, 'bulk-select-wrap');
        wrap.style.margin = '0';
        const box = node('input', undefined, 'bulk-check');
        box.type = 'checkbox';
        box.checked = state.selectedUsers.has(user.id);
        box.addEventListener('change', () => {
          if (box.checked) state.selectedUsers.add(user.id);
          else state.selectedUsers.delete(user.id);
          updateUserBulkUi();
        });
        wrap.append(box, node('strong', user.name));
        title.append(wrap);
      } else {
        title.append(node('strong', user.name));
      }
      title.append(node('small', `${userGrants.length} 个已分配网址${activeCount ? ` · ${activeCount} 个运行中会话` : ''}`, 'muted'));
      const actions = node('div', undefined, 'form-actions');
      actions.append(
        button('分配网址', () => {
          navigate('grants');
          setAssignMode('single');
          $('#assign-form select[name=userId]').value = user.id;
          $('#assign-form select[name=browserId]').focus();
        }, 'button quiet small'),
        button('删除', () => remove('users', user), 'button small danger'),
      );
      heading.append(title, actions);
      row.append(heading);

      if (userGrants.length) {
        const mini = node('div', undefined, 'user-links-mini');
        for (const item of userGrants) {
          const line = node('div', undefined, 'user-link-item');
          const info = node('div');
          info.append(node('strong', item.site.name), node('small', item.browser?.name || '浏览器', 'muted'));
          const btns = node('div', undefined, 'form-actions');
          const open = node('a', '打开', 'button quiet small');
          open.href = item.link.url;
          open.target = '_blank';
          open.rel = 'noopener';
          btns.append(
            copy(item.link.url, '复制'),
            open,
            button('收回', () => {
              if (!confirm(`收回“${user.name}”对“${item.site.name}”的访问？旧链接会立即失效。`)) return;
              void action(`user-revoke:${item.site.id}:${user.id}`,
                () => api(`/api/manage/grants/${item.site.id}/${user.id}`, { method: 'DELETE' }),
                '已收回访问权限。');
            }, 'button small danger'),
          );
          line.append(info, btns);
          mini.append(line);
        }
        row.append(mini);
      }

      const details = node('details');
      details.dataset.userId = user.id;
      details.open = expanded.has(user.id);
      details.append(node('summary', '重命名、用户后台与密钥'));

      const renameForm = node('form', undefined, 'user-rename-form');
      const renameInput = node('input');
      renameInput.name = 'name';
      renameInput.maxLength = 80;
      renameInput.required = true;
      renameInput.value = user.name;
      renameInput.setAttribute('aria-label', '重命名用户');
      const renameBtn = node('button', '保存名称', 'button small primary');
      renameBtn.type = 'submit';
      renameForm.append(renameInput, renameBtn);
      renameForm.addEventListener('submit', e => {
        e.preventDefault();
        void action('rename-user:' + user.id,
          () => patch('/api/manage/users/' + user.id, { name: renameInput.value }),
          '用户名称已更新。');
      });

      details.append(
        renameForm,
        node('small', '用户密钥', 'muted'),
        secret(user),
        node('small', '用户专属管理链接', 'muted'),
        linkLine(user.manageUrl),
      );
      row.append(details);
      list.append(row);
    }
    if (!list.firstChild) {
      list.append(node('p', users.length ? '没有匹配的用户。' : '先创建一个用户名称，再为他分配浏览器与网址。', 'empty'));
    }
  }

  function makeActiveSessionCard(session, admin) {
    const site = state.data.resources.find(s => s.id === session.resourceId);
    const user = state.data.users?.find(u => u.id === session.userId);
    const browser = state.data.hosts?.find(h => h.id === session.hostId);
    const isIssue = liveAlertStatuses.includes(session.status);
    const row = node('article', undefined, 'assignment ' + (isIssue ? 'is-issue' : 'is-active'));
    const main = node('div', undefined, 'assignment-main');
    const titleRow = node('div', undefined, 'assignment-title');
    titleRow.append(
      node('strong', `${admin ? (user?.name || '用户') + ' · ' : ''}${site?.name || '已删除网址'}`),
      node('span', labels[session.status] || session.status, 'status ' + session.status),
    );
    main.append(
      titleRow,
      node(
        'small',
        admin
          ? `${browser?.name || '浏览器'} · ${formatTime(session.updatedAt || session.createdAt)}`
          : formatTime(session.updatedAt || session.createdAt),
        'muted',
      ),
    );
    const controls = node('div', undefined, 'form-actions');
    const url = session.accessUrl || site?.accessUrl || site?.accessLinks?.find(l => l.userId === session.userId)?.url;
    if (admin) {
      controls.append(button('定位窗口', () => action('focus:' + session.id,
        () => post('/api/manage/assignments/' + session.id + '/focus', {}),
        '已发送定位窗口请求。'), 'button quiet small'));
    }
    if (url) {
      const a = node('a', '打开', 'button quiet small');
      a.href = url; a.target = '_blank'; a.rel = 'noopener';
      controls.append(a);
    }
    controls.append(button('关闭会话', () => action('session:' + session.id,
      () => post('/api/manage/assignments/' + session.id + '/release', {}),
      '会话正在关闭，用户的访问链接仍可继续使用。'), 'button small danger'));
    row.append(main, controls);
    if (session.error) {
      row.append(node('small', session.error.replaceAll('资源', '网址').replaceAll('主机', '浏览器'), 'assignment-error'));
    }
    return row;
  }

  function renderSessions(list, admin) {
    const all = [...(state.data.assignments || [])].reverse();
    if (!admin) {
      list.replaceChildren();
      for (const session of all.slice(0, 30)) {
        if (activeStatuses.includes(session.status)) {
          list.append(makeActiveSessionCard(session, false));
          continue;
        }
        const site = state.data.resources.find(s => s.id === session.resourceId);
        const row = node('article', undefined, 'assignment');
        const main = node('div', undefined, 'assignment-main');
        const titleRow = node('div', undefined, 'assignment-title');
        titleRow.append(
          node('strong', site?.name || '已删除网址'),
          node('span', labels[session.status] || session.status, 'status ' + session.status),
        );
        main.append(titleRow, node('small', formatTime(session.updatedAt || session.createdAt), 'muted'));
        const controls = node('div', undefined, 'form-actions');
        if (site && site.enabled !== false) {
          controls.append(button('重新打开', () => action('reopen:' + session.id,
            () => post('/api/manage/assignments/' + session.id + '/reopen', {}),
            '已触发重新打开会话。'), 'button small'));
        }
        row.append(main, controls);
        if (session.error) row.append(node('small', session.error.replaceAll('资源', '网址').replaceAll('主机', '浏览器'), 'assignment-error'));
        list.append(row);
      }
      if (!list.firstChild) list.append(node('p', '尚无会话记录。', 'empty'));
      return;
    }

    const activeList = all.filter(a => activeStatuses.includes(a.status));
    const historyAll = all.filter(a => !activeStatuses.includes(a.status));
    const failedList = historyAll.filter(a => a.status === 'failed');
    const releasedList = historyAll.filter(a => a.status === 'released');

    const activeContainer = $('#active-sessions-list');
    activeContainer.replaceChildren();
    $('#active-session-count').textContent = `${activeList.length} 个运行中`;
    $('#release-all-sessions').disabled = activeList.length === 0;
    for (const session of activeList) activeContainer.append(makeActiveSessionCard(session, true));
    if (!activeList.length) activeContainer.append(node('p', '当前没有运行中的会话。', 'empty'));

    $('#session-count-all').textContent = historyAll.length;
    $('#session-count-failed').textContent = failedList.length;
    $('#session-count-released').textContent = releasedList.length;
    $('#prune-failed-sessions').disabled = failedList.length === 0;
    $('#prune-history-sessions').disabled = historyAll.length === 0;

    const query = ($('#session-search')?.value || '').trim().toLowerCase();
    const filteredHistory = historyAll.filter(session => {
      if (state.sessionFilter === 'failed' && session.status !== 'failed') return false;
      if (state.sessionFilter === 'released' && session.status !== 'released') return false;
      if (query) {
        const site = state.data.resources.find(s => s.id === session.resourceId);
        const user = state.data.users?.find(u => u.id === session.userId);
        const browser = state.data.hosts?.find(h => h.id === session.hostId);
        const hay = [user?.name, browser?.name, site?.name, site?.url, session.status, labels[session.status], session.error].join(' ').toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    $('#assignment-count').textContent = `${filteredHistory.length} 条`;
    list.replaceChildren();
    const visible = filteredHistory.slice(0, state.historyLimit);
    for (const session of visible) {
      const site = state.data.resources.find(s => s.id === session.resourceId);
      const user = state.data.users?.find(u => u.id === session.userId);
      const browser = state.data.hosts?.find(h => h.id === session.hostId);
      const row = node('div', undefined, 'history-row' + (session.status === 'failed' ? ' is-failed' : ''));
      const meta = node('div', undefined, 'history-meta');
      meta.append(
        node('span', labels[session.status] || session.status, 'status ' + session.status),
        node('strong', `${user?.name || '用户'} · ${site?.name || '已删除网址'}`),
        node('span', `${browser?.name || '浏览器'} · ${formatTime(session.updatedAt || session.createdAt)}`, 'history-sub'),
      );
      const controls = node('div', undefined, 'form-actions');
      if (site && site.enabled !== false) {
        controls.append(button('重开', () => action('reopen:' + session.id,
          () => post('/api/manage/assignments/' + session.id + '/reopen', {}),
          '已触发重新打开会话。'), 'button quiet small'));
      }
      controls.append(button('移除', () => action('del-assignment:' + session.id,
        () => api('/api/manage/assignments/' + session.id, { method: 'DELETE' }),
        '已移除该条日志。'), 'button quiet small'));
      row.append(meta, controls);
      if (session.error) {
        row.append(node('div', session.error.replaceAll('资源', '网址').replaceAll('主机', '浏览器'), 'history-err'));
      }
      list.append(row);
    }

    if (!visible.length) {
      list.append(node('p', historyAll.length ? '当前筛选下没有匹配的历史日志。' : '暂无历史日志，一切很干净。', 'empty'));
    }
    const remaining = filteredHistory.length - visible.length;
    const moreWrap = $('#history-more-wrap');
    moreWrap.hidden = remaining <= 0;
    if (remaining > 0) {
      $('#history-load-more').textContent = `显示更多（剩余 ${remaining} 条）`;
    }
  }

  function renderUser() {
    const data = state.data;
    $('#user-title').textContent = (data.user?.name || '我') + '的访问链接';
    $('#user-token-value').textContent = data.user?.token || '';
    $('#user-key-copy').dataset.copyValue = data.user?.token || '';
    const list = $('#available-list');
    list.replaceChildren();
    for (const site of data.resources) {
      const row = node('article', undefined, 'grant-card');
      const heading = node('div', undefined, 'section-heading compact');
      const info = node('div');
      info.append(node('strong', site.name));
      heading.append(info, node('span', site.available === false ? '繁忙' : '可用', 'status ' + (site.available === false ? 'attention' : 'ready')));
      row.append(heading);
      if (site.accessUrl) {
        const open = node('a', '打开共享页面 →', 'button primary wide');
        open.href = site.accessUrl;
        open.target = '_blank';
        open.rel = 'noopener';
        row.append(open, linkLine(site.accessUrl));
      }
      list.append(row);
    }
    if (!list.firstChild) list.append(node('p', '管理员尚未为你分配网址。', 'empty'));
    renderSessions($('#my-assignments'), false);
  }

  function remove(kind, item) {
    const label = kind === 'hosts' ? '浏览器' : kind === 'resources' ? '网址' : '用户';
    const dependent = kind === 'hosts' ? state.data.resources.filter(site => site.hostId === item.id).length : 0;
    const activeCount = state.data.assignments.filter(a => activeStatuses.includes(a.status) && (
      kind === 'hosts' ? a.hostId === item.id
        : kind === 'resources' ? a.resourceId === item.id
          : a.userId === item.id
    )).length;
    const forceNote = activeCount ? `\n\n注意：当前有 ${activeCount} 个运行中会话，确认后将强制关闭这些会话并删除。` : '';
    const message = kind === 'hosts'
      ? (item.antProfile
        ? `移除“${item.name}”的接入${dependent ? `并删除其下 ${dependent} 个网址` : ''}？Ant 中的原环境和登录数据会保留。${forceNote}`
        : `删除浏览器“${item.name}”${dependent ? `及其下 ${dependent} 个网址` : ''}，并清理独立托管目录？${forceNote}`)
      : `删除${label}“${item.name}”及其相关访问链接？${forceNote}`;
    if (!confirm(message)) return;
    const query = activeCount ? '?force=true' : '';
    void action('delete:' + item.id,
      () => api('/api/manage/' + kind + '/' + item.id + query, { method: 'DELETE' }),
      `${label}已清理。`);
  }

  function setMode(mode) {
    state.mode = mode === 'user' ? 'user' : 'admin';
    document.querySelectorAll('[data-mode]').forEach(el => el.classList.toggle('selected', el.dataset.mode === state.mode));
  }

  function showApp() {
    $('#login-view').hidden = true;
    $('#app-view').hidden = false;
    $('#logout').hidden = state.noAuth;
    $('#user-logout').hidden = state.noAuth;
    $('#admin-panel').hidden = state.mode !== 'admin';
    $('#user-panel').hidden = state.mode !== 'user';
    $('#debug-toolbar').hidden = !state.noAuth;
    $('#who').textContent = state.noAuth ? '本机调试模式' : state.mode === 'admin' ? '管理员' : '用户';
    navigate(state.tab);
    void load(true);
  }

  function clearCreatedLink() {
    $('#created-link').hidden = true;
    $('#created-url').value = '';
    $('#created-link button').dataset.copyValue = '';
  }

  async function consumeLocalAuth() {
    const match = /^#local=([a-f0-9]{64})$/.exec(location.hash);
    if (!match) return null;
    const response = await fetch('/api/manage/local-auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: match[1] }),
      cache: 'no-store',
    });
    const value = await response.json().catch(() => null);
    history.replaceState(null, '', location.pathname + location.search);
    if (!response.ok || !value?.token) {
      throw new Error(value?.error || '本机管理会话已失效，请从系统托盘重新打开');
    }
    return value.token;
  }

  function consumeUserLink() {
    const match = /^#user=([a-f0-9]{64})$/.exec(location.hash);
    if (!match) return null;
    history.replaceState(null, '', location.pathname + location.search);
    return match[1];
  }

  function logout() {
    const wasUser = state.mode === 'user';
    state.generation++;
    state.authenticated = false;
    state.token = '';
    state.data = null;
    state.lastSignature = '';
    state.scanned = false;
    state.candidates = [];
    state.antInitialized = false;
    state.antError = '';
    state.antProfiles = [];
    state.antOptions = { available: false, proxies: [], groups: [], cores: [] };
    state.antOptionsLoading = false;
    state.antScripts = [];
    state.antScriptsLoaded = false;
    state.antScriptsLoading = false;
    state.antScriptsError = '';
    state.runningAutomationHosts.clear();
    state.editingHostAutomation.clear();
    state.batchUsers.clear();
    state.batchSites.clear();
    state.browserBulk = false;
    state.selectedBrowsers.clear();
    state.userBulk = false;
    state.selectedUsers.clear();
    $('#ant-settings-form').reset();
    $('#ant-list').replaceChildren();
    sessionStorage.removeItem('manage.token');
    sessionStorage.removeItem('manage.mode');
    if (wasUser) localStorage.removeItem('manage.user.token');
    $('#token').value = '';
    $('#user-token-value').textContent = '';
    if ($('#register-dialog').open) $('#register-dialog').close();
    if ($('#discover-dialog').open) $('#discover-dialog').close();
    if ($('#create-ant-dialog').open) $('#create-ant-dialog').close();
    $('#app-view').hidden = true;
    $('#login-view').hidden = false;
    $('#logout').hidden = true;
    $('#who').textContent = '';
    clearCreatedLink();
    $('#batch-result').hidden = true;
    for (const id of ['site-list', 'grants-list', 'users-list', 'browser-settings-content', 'available-list', 'assignments-list']) {
      $('#' + id)?.replaceChildren();
    }
  }

  // Event bindings
  $('#notice-close').onclick = () => notice('');
  $('#open-discover').onclick = () => openDiscover();
  $('#open-discover-side').onclick = () => openDiscover();
  $('#empty-open-discover').onclick = () => openDiscover();
  $('#close-discover').onclick = () => $('#discover-dialog').close();
  $('#open-create-ant').onclick = () => openCreateAnt();
  $('#empty-create-ant').onclick = () => openCreateAnt();
  $('#discover-create-ant').onclick = () => openCreateAnt();
  $('#close-create-ant').onclick = () => $('#create-ant-dialog').close();
  $('#cancel-create-ant').onclick = () => $('#create-ant-dialog').close();
  $('#refresh-ant-scripts').onclick = () => void loadAntScripts(true);
  $('#ant-proxy-mode').addEventListener('change', () => syncCreateAntUi());
  $('#ant-create-register').addEventListener('change', () => syncCreateAntUi());
  $('#create-ant-form input[name=profileName]').addEventListener('input', () => syncCreateAntUi());

  // Browser & site cleanup actions
  $('#toggle-browser-bulk').onclick = () => {
    state.browserBulk = !state.browserBulk;
    if (!state.browserBulk) state.selectedBrowsers.clear();
    if (state.data) renderBrowsers();
  };
  $('#browser-bulk-all').onclick = () => {
    const list = filteredBrowsers();
    const allSelected = list.length > 0 && list.every(b => state.selectedBrowsers.has(b.id));
    if (allSelected) list.forEach(b => state.selectedBrowsers.delete(b.id));
    else list.forEach(b => state.selectedBrowsers.add(b.id));
    renderBrowsers();
  };
  $('#browser-bulk-delete').onclick = () => {
    const ids = [...state.selectedBrowsers];
    if (!ids.length) return;
    if (!confirm(`批量删除选中的 ${ids.length} 个浏览器及其名下网址、访问链接？若含活跃会话将一并强制关闭，Ant 原环境数据保留。`)) return;
    void action('cleanup-hosts-selected', () => post('/api/manage/hosts/cleanup', { scope: 'selected', ids, force: true }),
      r => {
        state.selectedBrowsers.clear();
        state.browserBulk = false;
        return `已清理 ${r?.deleted || 0} 个浏览器。`;
      });
  };
  $('#browser-clean-empty').onclick = () => {
    const count = (state.data?.hosts || []).filter(h => !state.data.resources.some(r => r.hostId === h.id)).length;
    if (!count) { notice('当前没有未配置网址的空浏览器。'); return; }
    if (!confirm(`清理全部 ${count} 个未配置网址的空浏览器？`)) return;
    void action('cleanup-hosts-empty', () => post('/api/manage/hosts/cleanup', { scope: 'empty', force: false }),
      r => `已清理 ${r?.deleted || 0} 个空浏览器${r?.skipped ? `（跳过 ${r.skipped} 个有活跃会话的浏览器）` : ''}。`);
  };
  $('#browser-clean-idle').onclick = () => {
    const count = (state.data?.hosts || []).filter(h => !h.online && !state.data.assignments.some(a => a.hostId === h.id && activeStatuses.includes(a.status))).length;
    if (!count) { notice('当前没有离线且空闲的浏览器。'); return; }
    if (!confirm(`清理全部 ${count} 个离线且无活跃会话的浏览器（及其名下网址与链接）？`)) return;
    void action('cleanup-hosts-idle', () => post('/api/manage/hosts/cleanup', { scope: 'idle', force: false }),
      r => `已清理 ${r?.deleted || 0} 个离线空闲浏览器。`);
  };
  $('#clear-host-sites').onclick = () => {
    const browser = state.data?.hosts.find(h => h.id === state.browserId);
    if (!browser) return;
    const sites = state.data.resources.filter(r => r.hostId === browser.id);
    if (!sites.length) return;
    const activeCount = state.data.assignments.filter(a => a.hostId === browser.id && activeStatuses.includes(a.status)).length;
    if (!confirm(`清空「${browser.name}」下的全部 ${sites.length} 个网址及其访问链接？${activeCount ? `\n\n注意：将强制关闭 ${activeCount} 个活跃会话。` : ''}`)) return;
    void action('clear-host-sites:' + browser.id,
      () => post('/api/manage/resources/cleanup', { scope: 'host', hostId: browser.id, force: activeCount > 0 }),
      r => `已清空 ${r?.deleted || 0} 个网址。`);
  };
  $('#clear-disabled-sites').onclick = () => {
    const browser = state.data?.hosts.find(h => h.id === state.browserId);
    if (!browser) return;
    const disabled = state.data.resources.filter(r => r.hostId === browser.id && r.enabled === false);
    if (!disabled.length) return;
    if (!confirm(`清理「${browser.name}」下全部 ${disabled.length} 个已停用网址？`)) return;
    void action('clear-disabled-sites:' + browser.id,
      () => post('/api/manage/resources/cleanup', { scope: 'disabled', hostId: browser.id, force: true }),
      r => `已清理 ${r?.deleted || 0} 个已停用网址。`);
  };

  // User cleanup actions
  $('#toggle-user-bulk').onclick = () => {
    state.userBulk = !state.userBulk;
    if (!state.userBulk) state.selectedUsers.clear();
    if (state.data) renderUsers();
  };
  $('#user-bulk-all').onclick = () => {
    const query = ($('#user-search')?.value || '').trim().toLowerCase();
    const list = (state.data?.users || []).filter(u => !query || u.name.toLowerCase().includes(query));
    const allSelected = list.length > 0 && list.every(u => state.selectedUsers.has(u.id));
    if (allSelected) list.forEach(u => state.selectedUsers.delete(u.id));
    else list.forEach(u => state.selectedUsers.add(u.id));
    renderUsers();
  };
  $('#user-bulk-delete').onclick = () => {
    const ids = [...state.selectedUsers];
    if (!ids.length) return;
    if (!confirm(`批量删除选中的 ${ids.length} 位用户？其名下所有访问链接会失效，运行中会话将一并强制关闭。`)) return;
    void action('cleanup-users-selected', () => post('/api/manage/users/cleanup', { scope: 'selected', ids, force: true }),
      r => {
        state.selectedUsers.clear();
        state.userBulk = false;
        return `已删除 ${r?.deleted || 0} 位用户。`;
      });
  };
  $('#user-bulk-revoke').onclick = () => {
    const ids = new Set(state.selectedUsers);
    if (!ids.size) return;
    const pairs = [];
    for (const site of state.data?.resources || []) {
      for (const link of site.accessLinks || []) {
        if (ids.has(link.userId)) pairs.push({ siteId: site.id, userId: link.userId });
      }
    }
    if (!pairs.length) { notice('所选用户名下没有已分配的访问链接。'); return; }
    if (!confirm(`收回选中的 ${ids.size} 位用户名下全部 ${pairs.length} 条访问链接？`)) return;
    void action('cleanup-users-grants', () => post('/api/manage/grants/cleanup', { pairs }),
      r => `已收回 ${r?.revoked || 0} 条访问链接。`);
  };
  $('#cleanup-unassigned-users').onclick = () => {
    const count = (state.data?.users || []).filter(u => !state.data.resources.some(r => r.allowedUserIds.includes(u.id))).length;
    if (!count) { notice('当前没有未分配任何网址的空闲用户。'); return; }
    if (!confirm(`清理全部 ${count} 位未分配网址的用户？`)) return;
    void action('cleanup-users-unassigned', () => post('/api/manage/users/cleanup', { scope: 'unassigned', force: false }),
      r => `已清理 ${r?.deleted || 0} 位未分配用户${r?.skipped ? `（跳过 ${r.skipped} 位有活跃会话的用户）` : ''}。`);
  };

  document.querySelectorAll('[data-discover-tab]').forEach(el => {
    el.onclick = () => setDiscoverTab(el.dataset.discoverTab);
  });
  document.querySelectorAll('[data-assign-mode]').forEach(el => {
    el.onclick = () => setAssignMode(el.dataset.assignMode);
  });
  document.querySelectorAll('[data-browser-scope]').forEach(el => {
    el.onclick = () => {
      state.browserScope = el.dataset.browserScope;
      document.querySelectorAll('[data-browser-scope]').forEach(b => b.classList.toggle('selected', b === el));
      if (state.data) renderBrowsers();
    };
  });
  document.querySelectorAll('[data-ant-scope]').forEach(el => {
    el.onclick = () => {
      state.antScope = el.dataset.antScope;
      document.querySelectorAll('[data-ant-scope]').forEach(b => b.classList.toggle('selected', b === el));
      renderAnt();
    };
  });
  document.querySelectorAll('[data-session-filter]').forEach(el => {
    el.onclick = () => {
      state.sessionFilter = el.dataset.sessionFilter;
      state.historyLimit = HISTORY_PAGE_SIZE;
      document.querySelectorAll('[data-session-filter]').forEach(b => b.classList.toggle('selected', b === el));
      if (state.data) renderSessions($('#assignments-list'), true);
    };
  });
  $('#history-load-more').onclick = () => {
    state.historyLimit += HISTORY_PAGE_SIZE;
    if (state.data) renderSessions($('#assignments-list'), true);
  };
  document.querySelectorAll('[data-grant-group]').forEach(el => {
    el.onclick = () => {
      state.grantGroup = el.dataset.grantGroup;
      document.querySelectorAll('[data-grant-group]').forEach(b => b.classList.toggle('selected', b === el));
      if (state.data) renderGrants();
    };
  });
  document.querySelectorAll('[data-jump-tab]').forEach(el => {
    el.onclick = () => navigate(el.dataset.jumpTab);
  });

  $('#browser-filter').addEventListener('input', () => { if (state.data) renderBrowsers(); });
  $('#ant-filter').addEventListener('input', () => renderAnt());
  $('#session-search').addEventListener('input', () => {
    state.historyLimit = HISTORY_PAGE_SIZE;
    if (state.data) renderSessions($('#assignments-list'), true);
  });
  $('#grant-filter').addEventListener('input', () => { if (state.data) renderGrants(); });
  $('#grant-user-filter').addEventListener('change', () => { if (state.data) renderGrants(); });
  $('#grant-browser-filter').addEventListener('change', () => { if (state.data) renderGrants(); });
  $('#user-search').addEventListener('input', () => { if (state.data) renderUsers(); });
  $('#batch-user-search').addEventListener('input', () => renderBatchAssign());
  $('#batch-site-search').addEventListener('input', () => renderBatchAssign());

  $('#batch-users-all').onclick = () => {
    if (!state.data) return;
    const query = ($('#batch-user-search')?.value || '').trim().toLowerCase();
    for (const user of state.data.users) {
      if (!query || user.name.toLowerCase().includes(query)) state.batchUsers.add(user.id);
    }
    renderBatchAssign();
  };
  $('#batch-users-none').onclick = () => { state.batchUsers.clear(); renderBatchAssign(); };
  $('#batch-sites-all').onclick = () => {
    if (!state.data) return;
    const query = ($('#batch-site-search')?.value || '').trim().toLowerCase();
    for (const site of state.data.resources.filter(r => r.enabled !== false)) {
      const browser = state.data.hosts.find(h => h.id === site.hostId);
      if (!query || [browser?.name, site.name, site.url].join(' ').toLowerCase().includes(query)) state.batchSites.add(site.id);
    }
    renderBatchAssign();
  };
  $('#batch-sites-none').onclick = () => { state.batchSites.clear(); renderBatchAssign(); };

  $('#batch-assign-form').addEventListener('submit', async e => {
    e.preventDefault();
    const userIds = [...state.batchUsers];
    const siteIds = [...state.batchSites];
    if (!userIds.length || !siteIds.length) return;
    const submit = $('#batch-submit');
    const generation = state.generation;
    submit.disabled = true;
    const result = await action('batch-grant', () => post('/api/manage/grants/batch', { userIds, siteIds }),
      r => `批量分配完成，共生成 ${r?.count || 0} 条访问链接。`);
    if (result && generation === state.generation) {
      const lines = (result.created || []).map(item => {
        const user = state.data?.users.find(u => u.id === item.userId)?.name || '用户';
        const site = state.data?.resources.find(s => s.id === item.siteId)?.name || '网址';
        return `${user} · ${site}: ${item.accessUrl}`;
      });
      $('#batch-result-title').textContent = `批量分配完成 · 共 ${result.count} 条访问链接`;
      $('#batch-copy-all').dataset.copyValue = lines.join('\n');
      const box = $('#batch-result-list');
      box.replaceChildren();
      for (const line of lines) box.append(node('div', line, 'batch-result-row'));
      $('#batch-result').hidden = false;
    }
    updateBatchSummary();
  });

  $('#release-all-sessions').onclick = () => {
    const activeCount = (state.data?.assignments || []).filter(a => activeStatuses.includes(a.status)).length;
    if (!activeCount) return;
    if (!confirm(`关闭全部 ${activeCount} 个运行中会话？用户的访问链接仍会保留。`)) return;
    void action('release-all', () => post('/api/manage/assignments/release-all', {}),
      r => `已提交关闭 ${r?.released || 0} 个运行中会话。`);
  };

  $('#prune-failed-sessions').onclick = () => {
    if (!confirm('清空所有历史失败日志？正在运行的会话不受影响。')) return;
    void action('prune-failed', () => post('/api/manage/assignments/prune', { status: 'failed' }),
      r => `已清空 ${r?.removed || 0} 条失败日志。`);
  };

  $('#prune-history-sessions').onclick = () => {
    if (!confirm('清空所有已关闭与失败的历史日志？正在运行的会话不受影响。')) return;
    void action('prune-history', () => post('/api/manage/assignments/prune', { status: 'all' }),
      r => `已清空 ${r?.removed || 0} 条历史日志。`);
  };

  $('#login-form').addEventListener('submit', async e => {
    e.preventDefault();
    const generation = ++state.generation;
    state.token = $('#token').value.trim();
    $('#login-error').hidden = true;
    try {
      await api(state.mode === 'admin' ? '/api/manage/state' : '/api/manage/me');
      if (generation !== state.generation) return;
      sessionStorage.setItem('manage.token', state.token);
      sessionStorage.setItem('manage.mode', state.mode);
      if (state.mode === 'user') localStorage.setItem('manage.user.token', state.token);
      state.authenticated = true;
      $('#token').value = '';
      showApp();
    } catch (error) {
      if (generation === state.generation) {
        state.token = '';
        $('#login-error').textContent = error.message;
        $('#login-error').hidden = false;
      }
    }
  });

  $('#register-form').addEventListener('submit', async e => {
    e.preventDefault();
    const form = e.currentTarget;
    const submit = form.querySelector('.primary');
    const generation = state.generation;
    submit.disabled = true;
    $('#register-error').hidden = true;
    try {
      const ant = Boolean(form.elements.profileId.value);
      const browser = await post(
        ant ? '/api/manage/browsers/ant' : '/api/manage/browsers',
        ant ? { profileId: form.elements.profileId.value, name: form.elements.name.value } : Object.fromEntries(new FormData(form)),
      );
      if (generation !== state.generation) return;
      state.browserId = browser.id;
      $('#site-form').reset();
      $('#register-dialog').close();
      navigate('browsers');
      await load(true);
      if (generation === state.generation && state.authenticated) notice('浏览器已接入，现在可以为它添加网址。');
    } catch (error) {
      if (generation === state.generation) {
        $('#register-error').textContent = error.message;
        $('#register-error').hidden = false;
      }
    } finally {
      submit.disabled = false;
    }
  });

  $('#cancel-register').onclick = () => $('#register-dialog').close();
  $('#create-ant-form').addEventListener('submit', async e => {
    e.preventDefault();
    const form = e.currentTarget;
    const submit = $('#submit-create-ant');
    const errorEl = $('#create-ant-error');
    const generation = state.generation;
    errorEl.hidden = true;

    const profileName = form.elements.profileName.value.trim();
    if (!profileName) {
      errorEl.textContent = '请输入 Ant 实例名称';
      errorEl.hidden = false;
      form.elements.profileName.focus();
      return;
    }

    const proxyMode = $('#ant-proxy-mode').value;
    let proxyId = '';
    let proxyConfig = '';
    if (proxyMode === 'pool') {
      const hasPoolProxies = (state.antOptions?.proxies?.length || 0) > 0;
      proxyId = hasPoolProxies ? form.elements.proxyId.value.trim() : form.elements.manualProxyId.value.trim();
      if (!proxyId) {
        errorEl.textContent = '请选择或填写 Ant 代理池节点 ID';
        errorEl.hidden = false;
        return;
      }
    } else if (proxyMode === 'custom') {
      proxyConfig = form.elements.proxyConfig.value.trim();
      if (!proxyConfig) {
        errorEl.textContent = '请输入自定义代理地址';
        errorEl.hidden = false;
        form.elements.proxyConfig.focus();
        return;
      }
    }

    const launchArgs = form.elements.launchArgs.value
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
    const register = $('#ant-create-register').checked;
    const payload = {
      profileName,
      register,
      registerName: register ? form.elements.registerName.value.trim() : '',
      proxyId,
      proxyConfig,
      groupId: form.elements.groupId.value.trim(),
      coreId: form.elements.coreId.value.trim(),
      tags: splitTerms(form.elements.tags.value),
      keywords: splitTerms(form.elements.keywords.value),
      launchCode: form.elements.launchCode.value.trim(),
      restoreLastSession: form.elements.restoreLastSession.value.trim(),
      memoryLimitMb: Math.max(0, Math.floor(Number(form.elements.memoryLimitMb.value) || 0)),
      fingerprintArgs: buildFingerprintArgs(form, launchArgs),
      launchArgs,
    };

    submit.disabled = true;
    const originalText = submit.textContent;
    submit.textContent = '正在创建…';
    try {
      const result = await post('/api/manage/ant/profiles', payload);
      if (generation !== state.generation) return;
      $('#create-ant-dialog').close();
      form.reset();
      if (result.registered && result.host) {
        state.browserId = result.host.id;
        $('#site-form').reset();
        $('#browser-settings').open = false;
        navigate('browsers');
        await load(true);
        if (state.antInitialized) void scanAnt();
        if (generation === state.generation && state.authenticated) {
          notice(`已创建并接入 Ant 实例「${result.host.name}」，现在可以为它添加网址。`);
          $('#site-form input')?.focus();
        }
      } else {
        await load(true);
        if (generation !== state.generation || !state.authenticated) return;
        if (result.warning) {
          notice(result.warning, true);
        } else {
          const createdName = result.profile?.profileName || profileName;
          notice(`已在 AntBrowser 中创建实例「${createdName}」。`);
        }
        openDiscover('ant');
        void scanAnt();
      }
    } catch (error) {
      if (generation === state.generation) {
        errorEl.textContent = error.message;
        errorEl.hidden = false;
      }
    } finally {
      submit.disabled = false;
      syncCreateAntUi();
    }
  });
  $('#scan-ant').onclick = () => void scanAnt();
  $('#ant-settings-form').addEventListener('submit', async e => {
    e.preventDefault();
    const form = e.currentTarget;
    const generation = state.generation;
    const submit = form.querySelector('button');
    const body = { port: Number(form.elements.port.value), executablePath: form.elements.executablePath.value.trim() };
    if (form.elements.clearApiKey.checked) body.apiKey = '';
    else if (form.elements.apiKey.value) body.apiKey = form.elements.apiKey.value;
    submit.disabled = true;
    try {
      await patch('/api/manage/ant/settings', body);
      if (generation !== state.generation) return;
      form.elements.apiKey.value = '';
      form.elements.clearApiKey.checked = false;
      notice('AntBrowser 连接设置已保存。');
      await scanAnt();
    } catch (error) {
      if (generation === state.generation) notice(error.message, true);
    } finally {
      submit.disabled = false;
    }
  });

  $('#site-form').addEventListener('submit', async e => {
    e.preventDefault();
    const form = e.currentTarget;
    const id = state.browserId;
    const submit = form.querySelector('button');
    const generation = state.generation;
    submit.disabled = true;
    const raw = Object.fromEntries(new FormData(form));
    const payload = { name: raw.name, url: raw.url, capacity: Number(raw.capacity) || 1 };
    const result = await action('new-site:' + id, () => post('/api/manage/browsers/' + id + '/sites', payload), '网址已添加，可以直接分配给用户。');
    if (result && generation === state.generation && id === state.browserId) {
      form.reset();
      if (form.elements.capacity) form.elements.capacity.value = '1';
    }
    submit.disabled = false;
  });

  $('#user-form').addEventListener('submit', async e => {
    e.preventDefault();
    const form = e.currentTarget;
    const submit = form.querySelector('button');
    const generation = state.generation;
    submit.disabled = true;
    const result = await action('new-user', () => post('/api/manage/users', Object.fromEntries(new FormData(form))), '用户已创建。');
    if (result && generation === state.generation) form.reset();
    submit.disabled = false;
  });

  $('#assign-form').addEventListener('submit', async e => {
    e.preventDefault();
    const form = e.currentTarget;
    const submit = form.querySelector('button');
    const generation = state.generation;
    submit.disabled = true;
    const result = await action('grant', () => post('/api/manage/grants', Object.fromEntries(new FormData(form))), '已分配，把访问链接发给用户即可。');
    if (result && generation === state.generation) {
      $('#created-url').value = result.accessUrl;
      $('#created-link button').dataset.copyValue = result.accessUrl;
      $('#created-link').hidden = false;
    }
    submit.disabled = false;
  });

  $('#assign-form select[name=browserId]').addEventListener('change', () => {
    $('#assign-form select[name=siteId]').value = '';
    assignmentSites();
  });

  $('#scan-browsers').onclick = scan;
  $('#refresh').onclick = () => load(true);
  $('#user-refresh').onclick = () => load(true);
  $('#logout').onclick = logout;
  $('#user-logout').onclick = logout;

  document.querySelectorAll('[data-tab]').forEach(el => {
    el.onclick = () => navigate(el.dataset.tab);
  });
  document.querySelectorAll('[data-mode]').forEach(el => {
    el.onclick = () => {
      if (state.mode === el.dataset.mode) return;
      state.generation++;
      state.data = null;
      state.lastSignature = '';
      $('#token').value = '';
      setMode(el.dataset.mode);
      if (state.authenticated) showApp();
    };
  });
  $('#debug-user').onchange = e => {
    state.generation++;
    state.userId = e.target.value;
    state.lastSignature = '';
    void load(true);
  };

  document.addEventListener('click', async e => {
    const source = e.target.closest('[data-copy-value]');
    if (!source?.dataset.copyValue) return;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(source.dataset.copyValue);
      else {
        const input = node('textarea');
        input.value = source.dataset.copyValue;
        input.className = 'copy-buffer';
        document.body.append(input);
        input.select();
        try { if (!document.execCommand('copy')) throw Error('copy failed'); }
        finally { input.remove(); }
      }
      if (!source.dataset.copyLabel) source.dataset.copyLabel = source.textContent;
      source.textContent = '已复制 ✓';
      source.classList.add('copied');
      clearTimeout(source._copyTimer);
      source._copyTimer = setTimeout(() => {
        source.textContent = source.dataset.copyLabel || '复制';
        source.classList.remove('copied');
      }, 1500);
      notice('链接或密钥已复制。');
    } catch {
      notice('复制失败，请选中旁边的内容手动复制。', true);
    }
  });

  async function bootstrap() {
    try {
      const localToken = await consumeLocalAuth();
      if (localToken) {
        state.token = localToken;
        sessionStorage.setItem('manage.token', localToken);
        sessionStorage.setItem('manage.mode', 'admin');
      }
      const userToken = consumeUserLink();
      if (userToken) {
        state.token = userToken;
        state.mode = 'user';
        sessionStorage.setItem('manage.token', userToken);
        sessionStorage.setItem('manage.mode', 'user');
      } else {
        state.mode = sessionStorage.getItem('manage.mode') || state.mode;
        if (!state.token && state.mode === 'user') state.token = localStorage.getItem('manage.user.token') || '';
        if (!state.token && localStorage.getItem('manage.user.token')) {
          state.token = localStorage.getItem('manage.user.token');
          state.mode = 'user';
        }
      }
      const config = await api('/api/manage/config', {}, 'admin');
      state.noAuth = config.noAuth === true;
      $('#debug-help').hidden = !state.noAuth;
      $('#secure-help').hidden = state.noAuth;
      if (state.token && state.mode === 'user') {
        const me = await api('/api/manage/me', {}, 'user');
        state.userId = me.user?.id || state.userId;
        localStorage.setItem('manage.user.token', state.token);
        state.authenticated = true;
        setMode('user');
        showApp();
      } else if (state.noAuth) {
        state.token = '';
        state.authenticated = true;
        setMode('admin');
        showApp();
      } else {
        setMode(sessionStorage.getItem('manage.mode') || 'admin');
        if (state.token) {
          state.authenticated = true;
          showApp();
        }
      }
    } catch (error) {
      $('#login-error').textContent = error.message;
      $('#login-error').hidden = false;
    }
  }

  setInterval(() => { if (!document.hidden && state.authenticated) void load(false); }, 5000);
  void bootstrap();
})();
