const isStartup = (tab, url) => Boolean(url && (tab.pendingUrl || tab.url) === url);

export async function openManagedTab(browser, url, startupUrl, onBound = async () => {}) {
  if (startupUrl) {
    for (const tab of await browser.tabs.query({})) {
      if (!isStartup(tab, startupUrl)) continue;
      const window = await browser.windows.get(tab.windowId, { populate: true }).catch(() => null);
      if (window?.type === 'normal' && window.tabs?.length === 1 && isStartup(window.tabs[0], startupUrl)) {
        await onBound({ windowId: tab.windowId, tabId: tab.id, reused: true });
        const updated = await browser.tabs.update(tab.id, { url, active: true });
        return { tab: updated, windowId: tab.windowId, reused: true };
      }
    }
  }
  const window = await browser.windows.create({ url, focused: false, type: 'normal' });
  const tab = window.tabs?.[0];
  if (!Number.isInteger(tab?.id)) throw new Error('无法创建托管浏览器窗口。');
  const windowId = Number.isInteger(window.id) ? window.id : tab.windowId;
  if (!Number.isInteger(windowId)) throw new Error('无法识别托管浏览器窗口。');
  await onBound({ windowId, tabId: tab.id, reused: false });
  return { tab, windowId, reused: false };
}

export async function cleanStartupTabs(browser, startupUrl, managedTabIds) {
  if (!startupUrl || !managedTabIds.length) return;
  const tabs = await browser.tabs.query({});
  // Keep the startup window alive until an actual managed page exists.
  if (!tabs.some(tab => managedTabIds.includes(tab.id))) return;
  for (const tab of tabs) {
    if (managedTabIds.includes(tab.id) || !isStartup(tab, startupUrl)) continue;
    const current = await browser.tabs.get(tab.id).catch(() => null);
    if (current && isStartup(current, startupUrl)) await browser.tabs.remove(tab.id).catch(() => {});
  }
}
