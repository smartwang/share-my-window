// The server may deliver a command repeatedly until it receives a result.
// Keep enough local state to make tab creation and release idempotent.
export class ManagedHost {
  constructor(io) {
    this.io = io;
    this.jobs = new Map();
    this.ignoredTabs = new Set();
    this.busy = false;
    this.error = '';
    this.saveChain = Promise.resolve();
  }

  async restore(saved = []) {
    for (const raw of Array.isArray(saved) ? saved : []) {
      if (!raw || typeof raw.assignmentId !== 'string'
        || (!Number.isInteger(raw.tabId) && !Number.isInteger(raw.windowId))) continue;
      this.jobs.set(raw.assignmentId, {
        assignmentId: raw.assignmentId,
        windowId: Number.isInteger(raw.windowId) ? raw.windowId : null,
        tabId: Number.isInteger(raw.tabId) ? raw.tabId : null,
        command: raw.command || {
          id: raw.commandId,
          type: 'create',
          assignmentId: raw.assignmentId,
          url: raw.url,
        },
        config: raw.config || null,
        state: raw.state === 'active' || raw.result?.status === 'ready' ? 'stale' : raw.state || 'created',
        result: raw.state === 'active' || raw.result?.status === 'ready' ? null : raw.result || null,
        error: raw.error || '',
        retryAt: Number.isFinite(raw.retryAt) ? raw.retryAt : 0,
        title: raw.title || '',
        url: raw.url || raw.command?.url || '',
      });
    }
  }

  snapshot() {
    return [...this.jobs.values()].map(job => ({
      assignmentId: job.assignmentId,
      windowId: job.windowId,
      tabId: job.tabId,
      command: job.command,
      config: job.config,
      state: job.state,
      result: job.result,
      error: job.error,
      retryAt: job.retryAt || 0,
      title: job.title || '',
      url: job.url || job.command?.url || '',
    }));
  }

  windowSnapshot() {
    return [...this.jobs.values()]
      .filter(job => Number.isInteger(job.windowId))
      .map(job => ({
        assignmentId: job.assignmentId,
        windowId: job.windowId,
        tabId: job.tabId,
        title: job.title || '',
        url: job.url || job.command?.url || '',
        state: job.state,
        tabCount: 1,
      }));
  }

  async save() {
    const snapshot = this.snapshot();
    const task = this.saveChain.catch(() => {}).then(() => this.io.persist(snapshot));
    this.saveChain = task;
    await task;
  }

  async refresh() {
    if (!this.io.inspect) return;
    let changed = false;
    for (const job of this.jobs.values()) {
      if (!Number.isInteger(job.tabId)) continue;
      const tab = await this.io.inspect(job.tabId);
      if (!tab) {
        if (job.state !== 'lost') {
          job.state = 'lost';
          job.error = '托管标签页已关闭。';
          changed = true;
        }
        continue;
      }
      if (job.windowId !== tab.windowId || job.title !== (tab.title || '') || job.url !== (tab.url || '')) {
        job.windowId = Number.isInteger(tab.windowId) ? tab.windowId : job.windowId;
        job.title = tab.title || '';
        job.url = tab.url || job.url;
        changed = true;
      }
    }
    if (changed) await this.save();
  }

  async report(config, command, result) {
    return this.io.result(config, command, result);
  }

  async execute(config, command, authorize = false) {
    let job = this.jobs.get(command.assignmentId);

    if (command.type === 'release') {
      if (job) {
        job.state = 'releasing';
        await this.save();
        await this.io.close(job.tabId);
      }
      await this.report(config, command, { ok: true, status: 'released' });
      this.jobs.delete(command.assignmentId);
      await this.save();
      return;
    }

    if (command.type === 'focus') {
      if (!job || !Number.isInteger(job.windowId)) {
        await this.report(config, command, { ok: false, status: 'failed', error: '托管窗口已不存在。' });
        return;
      }
      await this.io.focus(job.windowId);
      await this.report(config, command, { ok: true, status: 'focused' });
      return;
    }
    if (command.type !== 'create') throw new Error('未知托管命令。');
    if (!job) {
      job = {
        assignmentId: command.assignmentId,
        windowId: null,
        tabId: null,
        command,
        config,
        state: 'creating',
        result: null,
        error: '',
        title: '',
        url: command.url || '',
      };
      this.jobs.set(command.assignmentId, job);
      const created = await this.io.create(command.url, config, command.assignmentId, async binding => {
        job.windowId = binding.windowId;
        job.tabId = binding.tabId;
        job.state = 'created';
        await this.save();
      });
      job.windowId = created.windowId ?? job.windowId;
      job.tabId = created.tab?.id ?? created.id ?? job.tabId;
      job.title = created.tab?.title || job.title;
      job.url = created.tab?.url || job.url;
      if (!Number.isInteger(job.tabId)) throw new Error('托管标签页创建后无法识别。');
      await this.save();
    } else {
      job.command = command;
      job.config = config;
      job.url = command.url || job.url;
    }

    if (job.result) {
      await this.report(config, command, job.result);
      return;
    }
    if (job.state === 'attention' && !authorize && job.retryAt > Date.now()) {
      await this.report(config, command, {
        ok: false,
        status: 'attention',
        needsAttention: true,
        error: job.error,
      });
      return;
    }
    if (!Number.isInteger(job.tabId)) {
      const created = await this.io.create(command.url, config, command.assignmentId, async binding => {
        job.windowId = binding.windowId;
        job.tabId = binding.tabId;
        job.state = 'created';
        await this.save();
      });
      job.windowId = created.windowId ?? job.windowId;
      job.tabId = created.tab?.id ?? created.id ?? job.tabId;
      job.title = created.tab?.title || job.title;
      job.url = created.tab?.url || job.url;
      await this.save();
    }

    let room;
    try {
      room = await this.io.start(job.tabId, config, command.assignmentId);
    } catch (error) {
      const needsAttention = error?.needsAttention === true;
      job.state = needsAttention ? 'attention' : 'failed';
      job.retryAt = needsAttention ? Date.now() + 15000 : 0;
      job.error = needsAttention ? `需要在主机浏览器中完成授权后重试：${error.message}` : `托管任务启动失败：${error.message}`;
      await this.save();
      await this.report(config, command, {
        ok: false,
        status: needsAttention ? 'attention' : 'failed',
        needsAttention,
        error: job.error,
      });
      return;
    }
    job.result = { ok: true, status: 'ready', roomId: room.room, hostToken: room.hostToken };
    job.state = 'active';
    job.error = '';
    job.retryAt = 0;
    await this.save();
    await this.report(config, command, job.result);
  }

  async poll(config) {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.refresh();
      let staleChanged = false;
      for (const job of [...this.jobs.values()]) {
        if (!['stale', 'lost'].includes(job.state)) continue;
        await this.report(job.config || config, job.command, {
          ok: false,
          status: 'lost',
          error: job.error || '扩展重新启动，旧托管媒体会话已失效。',
        });
        await this.io.close(job.tabId);
        this.jobs.delete(job.assignmentId);
        staleChanged = true;
      }
      if (staleChanged) await this.save();
      const windows = this.io.windows
        ? await this.io.windows(this.windowSnapshot())
        : this.windowSnapshot();
      const reply = await this.io.poll(config, windows);
      for (const command of reply.commands || []) await this.execute(config, command);
      this.error = '';
    } catch (error) {
      this.error = error.message;
    } finally {
      this.busy = false;
    }
  }

  async authorize(tabId) {
    if (this.busy) throw new Error('主机正在处理任务，请稍后重试。');
    const job = [...this.jobs.values()].find(value => value.tabId === tabId);
    if (!job) throw new Error('当前标签页不是托管任务标签页。');
    if (job.state !== 'attention') throw new Error('当前标签页没有等待处理的授权。');
    this.busy = true;
    try {
      await this.execute(job.config, job.command, true);
    } finally {
      this.busy = false;
    }
  }

  ignoreTab(tabId) {
    this.ignoredTabs.add(tabId);
  }

  async forgetTab(tabId) {
    const assignmentIds = [...this.jobs.values()]
      .filter(job => job.tabId === tabId)
      .map(job => job.assignmentId);
    const ignored = this.ignoredTabs.delete(tabId);
    for (const assignmentId of assignmentIds) {
      const job = this.jobs.get(assignmentId);
      if (!ignored && job?.config && job.command) {
        await this.report(job.config, job.command, {
          ok: false,
          status: 'lost',
          error: '托管标签页被关闭。',
        }).catch(() => {});
      }
      this.jobs.delete(assignmentId);
    }
    if (assignmentIds.length) await this.save();
  }

  status() {
    return {
      error: this.error,
      jobs: [...this.jobs.values()].map(job => ({
        assignmentId: job.assignmentId,
        windowId: job.windowId,
        tabId: job.tabId,
        title: job.title || '',
        url: job.url || job.command?.url || '',
        state: job.state,
        error: job.error,
      })),
    };
  }
}
