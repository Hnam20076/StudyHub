/**
 * StudyHub VLU Sync — Background Service Worker (Manifest V3)
 * Distinguishes and stores multiple semesters (HK1, HK2, HK3, ...) separately,
 * and coordinates real-time schedule sync between online.vlu.edu.vn and StudyHub tabs.
 */

const VLU_SCHEDULES_URL = 'https://online.vlu.edu.vn/Home/Schedules';
const STUDYHUB_URL_PATTERNS = [
  'https://hnam20076.github.io/StudyHub*',
  'http://127.0.0.1/*',
  'http://localhost/*'
];
const AUTO_SYNC_ALARM = 'studyhub_vlu_auto_sync';

let isSyncing = false;

chrome.runtime.onInstalled.addListener(async () => {
  const { autoSyncEnabled } = await chrome.storage.local.get({ autoSyncEnabled: true });
  configureAutoSyncAlarm(autoSyncEnabled);
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === AUTO_SYNC_ALARM) {
    const { selectedTerm, selectedYear } = await chrome.storage.local.get({
      selectedTerm: 'HK2',
      selectedYear: ''
    });
    startVluSync({ silent: true, targetTerm: selectedTerm, targetYear: selectedYear });
  }
});

function configureAutoSyncAlarm(enabled) {
  chrome.alarms.clear(AUTO_SYNC_ALARM, () => {
    if (enabled) {
      chrome.alarms.create(AUTO_SYNC_ALARM, { periodInMinutes: 360 });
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

async function saveSemesterPayload(payload) {
  const { syncedSemesters = {} } = await chrome.storage.local.get({ syncedSemesters: {} });
  const semKey = payload.semesterKey || `${payload.yearText || 'current'}__${payload.termCode || 'HK2'}`;

  syncedSemesters[semKey] = {
    semesterKey: semKey,
    termCode: payload.termCode || 'HK2',
    yearText: payload.yearText || '',
    semesterLabel: payload.semesterLabel || semKey,
    totalWeeks: payload.totalWeeksWithSchedule || (payload.weeks ? payload.weeks.length : 0),
    totalSessions: (payload.weeks || []).reduce((acc, w) => acc + (w.sessions ? w.sessions.length : 0), 0),
    lastSyncAt: payload.extractedAt || new Date().toISOString(),
    payload
  };

  await chrome.storage.local.set({
    syncedSemesters,
    activeSemesterKey: semKey,
    selectedTerm: payload.termCode || 'HK2',
    lastVluPayload: payload,
    lastSyncAt: payload.extractedAt || new Date().toISOString()
  });

  return syncedSemesters[semKey];
}

async function startVluSync({ silent = false, targetTerm = null, targetYear = null } = {}) {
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
    const labelTerm = targetTerm && targetTerm !== 'current' ? ` (${targetTerm})` : '';
    broadcastStatus({
      type: 'STUDYHUB_VLU_SYNC_PROGRESS',
      message: `Đang mở kết nối tới cổng đào tạo VLU${labelTerm}...`,
      current: 1,
      total: 20
    });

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

    const currentTab = await chrome.tabs.get(targetTab.id);
    const currentUrl = currentTab.url || '';
    if (!currentUrl.includes('/Home/Schedules')) {
      if (!silent) {
        await chrome.tabs.update(targetTab.id, { active: true });
        createdTabId = null;
      }
      throw new Error('Bạn chưa đăng nhập cổng VLU. Hãy đăng nhập trên tab vừa mở rồi bấm Đồng bộ lại!');
    }

    await new Promise((r) => setTimeout(r, 1000));

    const response = await chrome.tabs.sendMessage(targetTab.id, {
      action: 'EXTRACT_VLU_SCHEDULE',
      targetTerm: targetTerm || null,
      targetYear: targetYear || null
    });

    if (!response || !response.ok || !response.payload) {
      throw new Error((response && response.error) || 'Không đọc được dữ liệu thời khóa biểu từ VLU.');
    }

    await saveSemesterPayload(response.payload);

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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.action === 'REQUEST_VLU_SYNC') {
    const targetTerm = msg.targetTerm || null;
    const targetYear = msg.targetYear || null;
    if (targetTerm) {
      chrome.storage.local.set({ selectedTerm: targetTerm });
    }
    startVluSync({ silent: false, targetTerm, targetYear });
    sendResponse({ started: true });
    return true;
  }

  if (msg.action === 'APPLY_SAVED_SEMESTER' && msg.semesterKey) {
    chrome.storage.local.get({ syncedSemesters: {} }, ({ syncedSemesters }) => {
      const entry = syncedSemesters[msg.semesterKey];
      if (!entry || !entry.payload) {
        sendResponse({ ok: false, error: 'Chưa có dữ liệu cho học kỳ này.' });
        return;
      }
      chrome.storage.local.set({
        activeSemesterKey: msg.semesterKey,
        selectedTerm: entry.termCode,
        lastVluPayload: entry.payload,
        lastSyncAt: entry.lastSyncAt
      }).then(() => {
        broadcastStatus({
          type: 'STUDYHUB_VLU_SYNC_DATA',
          payload: entry.payload
        });
        sendResponse({ ok: true });
      });
    });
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

  if (msg.action === 'VLU_SAVE_META' && msg.meta) {
    chrome.storage.local.set({ vluMeta: msg.meta });
    return;
  }

  if (msg.action === 'VLU_DIRECT_PUSH' && msg.payload) {
    saveSemesterPayload(msg.payload).then(() => {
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
