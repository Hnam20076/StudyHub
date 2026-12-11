/**
 * StudyHub VLU Sync — Background Service Worker (Manifest V3)
 * Coordinates real-time schedule sync between online.vlu.edu.vn and StudyHub tabs.
 */

const VLU_SCHEDULES_URL = 'https://online.vlu.edu.vn/Home/Schedules';
const STUDYHUB_URL_PATTERNS = [
  'https://hnam20076.github.io/StudyHub*',
  'http://127.0.0.1/*',
  'http://localhost/*'
];
const AUTO_SYNC_ALARM = 'studyhub_vlu_auto_sync';

let isSyncing = false;

// Setup periodic auto-sync alarm when enabled
chrome.runtime.onInstalled.addListener(async () => {
  const { autoSyncEnabled } = await chrome.storage.local.get({ autoSyncEnabled: true });
  configureAutoSyncAlarm(autoSyncEnabled);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AUTO_SYNC_ALARM) {
    startVluSync({ silent: true });
  }
});

function configureAutoSyncAlarm(enabled) {
  chrome.alarms.clear(AUTO_SYNC_ALARM, () => {
    if (enabled) {
      chrome.alarms.create(AUTO_SYNC_ALARM, { periodInMinutes: 360 }); // Every 6 hours
    }
  });
}

async function broadcastToStudyHubTabs(message) {
  for (const pattern of STUDYHUB_URL_PATTERNS) {
    try {
      const tabs = await chrome.tabs.query({ url: pattern });
      for (const tab of tabs) {
        chrome.tabs.sendMessage(tab.id, message).catch(() => {});
      }
    } catch (_) {}
  }
}

function broadcastStatus(message) {
  broadcastToStudyHubTabs(message);
  chrome.runtime.sendMessage(message).catch(() => {});
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (tab) => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve(tab);
    };

    const listener = (updatedId, info, tab) => {
      if (updatedId === tabId && info.status === 'complete') {
        finish(tab);
      }
    };

    chrome.tabs.onUpdated.addListener(listener);
    const timer = setTimeout(() => {
      chrome.tabs.get(tabId).then(finish).catch(() => finish(null));
    }, timeoutMs);
  });
}

async function startVluSync({ silent = false } = {}) {
  if (isSyncing) {
    broadcastStatus({
      type: 'STUDYHUB_VLU_SYNC_PROGRESS',
      message: 'Đang có tiến trình đồng bộ khác đang chạy...',
      current: 0,
      total: 0
    });
    return;
  }

  isSyncing = true;
  let createdTabId = null;

  try {
    broadcastStatus({
      type: 'STUDYHUB_VLU_SYNC_PROGRESS',
      message: 'Đang mở kết nối tới cổng đào tạo VLU...',
      current: 1,
      total: 20
    });

    // Find an existing VLU Schedules tab or open one in background
    const existingTabs = await chrome.tabs.query({ url: 'https://online.vlu.edu.vn/Home/Schedules*' });
    let targetTab = existingTabs[0] || null;

    if (!targetTab) {
      targetTab = await chrome.tabs.create({ url: VLU_SCHEDULES_URL, active: false });
      createdTabId = targetTab.id;
      targetTab = await waitForTabComplete(targetTab.id, 25000);
    }

    if (!targetTab || !targetTab.id) {
      throw new Error('Không thể mở trang Cổng đào tạo VLU.');
    }

    // Check if redirected to login page (Microsoft SSO / VLU Login)
    const currentTab = await chrome.tabs.get(targetTab.id);
    const currentUrl = currentTab.url || '';
    if (!currentUrl.includes('/Home/Schedules')) {
      if (!silent) {
        // Bring login tab to foreground so user can sign in
        await chrome.tabs.update(targetTab.id, { active: true });
        createdTabId = null; // Don't auto-close login tab
      }
      throw new Error('Bạn chưa đăng nhập cổng VLU. Hãy đăng nhập trên tab vừa mở rồi bấm Đồng bộ lại!');
    }

    // Wait briefly for content script to be ready
    await new Promise((r) => setTimeout(r, 1000));

    // Request extraction from content-vlu.js
    const response = await chrome.tabs.sendMessage(targetTab.id, { action: 'EXTRACT_VLU_SCHEDULE' });

    if (!response || !response.ok || !response.payload) {
      throw new Error((response && response.error) || 'Không đọc được dữ liệu thời khóa biểu từ VLU.');
    }

    // Persist latest synced payload
    await chrome.storage.local.set({
      lastVluPayload: response.payload,
      lastSyncAt: response.payload.extractedAt || new Date().toISOString()
    });

    // Push immediately to all open StudyHub tabs
    broadcastStatus({
      type: 'STUDYHUB_VLU_SYNC_DATA',
      payload: response.payload
    });
  } catch (err) {
    if (!silent) {
      broadcastStatus({
        type: 'STUDYHUB_VLU_SYNC_ERROR',
        message: err.message || 'Đồng bộ VLU thất bại.'
      });
    }
  } finally {
    if (createdTabId) {
      chrome.tabs.remove(createdTabId).catch(() => {});
    }
    isSyncing = false;
  }
}

// Listen for messages from StudyHub content script, VLU content script, and Popup
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.action === 'REQUEST_VLU_SYNC') {
    startVluSync({ silent: false });
    sendResponse({ started: true });
    return true;
  }

  if (msg.action === 'VLU_EXTRACT_PROGRESS') {
    broadcastStatus({
      type: 'STUDYHUB_VLU_SYNC_PROGRESS',
      message: msg.message,
      current: msg.current,
      total: msg.total
    });
    return;
  }

  if (msg.action === 'VLU_DIRECT_PUSH' && msg.payload) {
    chrome.storage.local.set({
      lastVluPayload: msg.payload,
      lastSyncAt: msg.payload.extractedAt || new Date().toISOString()
    }).then(() => {
      broadcastStatus({
        type: 'STUDYHUB_VLU_SYNC_DATA',
        payload: msg.payload
      });
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.action === 'SET_AUTO_SYNC') {
    const enabled = Boolean(msg.enabled);
    chrome.storage.local.set({ autoSyncEnabled: enabled }).then(() => {
      configureAutoSyncAlarm(enabled);
      sendResponse({ ok: true, enabled });
    });
    return true;
  }
});
