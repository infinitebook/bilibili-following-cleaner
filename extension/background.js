const DASHBOARD_URL = chrome.runtime.getURL("dashboard.html");
let opening = false;

async function openOrFocusDashboard() {
  const contexts = await chrome.runtime.getContexts?.({
    contextTypes: ["TAB"],
    documentUrls: [DASHBOARD_URL]
  }).catch(() => []);

  const existing = contexts?.find(ctx => Number.isInteger(ctx.tabId) && ctx.tabId >= 0);
  if (existing) {
    try {
      await chrome.tabs.update(existing.tabId, { active: true });
      if (Number.isInteger(existing.windowId)) {
        await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      }
      return;
    } catch {
      // Tab may have just closed; fall through to creating a new tab.
    }
  }

  await chrome.tabs.create({ url: DASHBOARD_URL });
}

chrome.action.onClicked.addListener(async () => {
  if (opening) return;
  opening = true;
  try {
    await openOrFocusDashboard();
  } finally {
    opening = false;
  }
});
