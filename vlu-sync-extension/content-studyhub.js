/**
 * StudyHub VLU Sync — Content Script for StudyHub Web App
 * Bridges window.postMessage <-> chrome.runtime so StudyHub receives VLU updates
 * and can request specific semesters (HK1, HK2, HK3, ...) in real time.
 */

(() => {
  const EXT_VERSION = chrome.runtime.getManifest().version || '1.1.0';

  function announceConnected() {
    chrome.storage.local.get(['syncedSemesters', 'activeSemesterKey', 'vluMeta'], (data) => {
      const savedList = Object.values(data.syncedSemesters || {}).map((s) => ({
        semesterKey: s.semesterKey,
        termCode: s.termCode,
        yearText: s.yearText,
        semesterLabel: s.semesterLabel,
        totalWeeks: s.totalWeeks,
        totalSessions: s.totalSessions,
        lastSyncAt: s.lastSyncAt
      }));
      window.postMessage(
        {
          type: 'STUDYHUB_VLU_EXT_PONG',
          version: EXT_VERSION,
          savedSemesters: savedList,
          activeSemesterKey: data.activeSemesterKey || null,
          vluMeta: data.vluMeta || null
        },
        '*'
      );
    });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'STUDYHUB_VLU_EXT_PING') {
      announceConnected();
    } else if (msg.type === 'STUDYHUB_VLU_EXT_REQUEST_SYNC') {
      chrome.runtime.sendMessage({
        action: 'REQUEST_VLU_SYNC',
        targetTerm: msg.targetTerm || null,
        targetYear: msg.targetYear || null
      }).catch(() => {});
    } else if (msg.type === 'STUDYHUB_VLU_EXT_APPLY_SEMESTER' && msg.semesterKey) {
      chrome.runtime.sendMessage({
        action: 'APPLY_SAVED_SEMESTER',
        semesterKey: msg.semesterKey
      }).catch(() => {});
    }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object' || !msg.type) return;
    if (msg.type.startsWith('STUDYHUB_VLU_')) {
      window.postMessage(msg, '*');
      if (msg.type === 'STUDYHUB_VLU_SYNC_DATA') {
        announceConnected();
      }
    }
  });

  announceConnected();
  chrome.storage.local.get(['lastVluPayload'], ({ lastVluPayload }) => {
    if (lastVluPayload && Array.isArray(lastVluPayload.weeks) && lastVluPayload.weeks.length > 0) {
      window.postMessage(
        {
          type: 'STUDYHUB_VLU_SYNC_DATA',
          payload: lastVluPayload,
          isAutoCheck: true
        },
        '*'
      );
    }
  });
})();
