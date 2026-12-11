/**
 * StudyHub VLU Sync — Content Script for StudyHub Web App
 * Bridges window.postMessage <-> chrome.runtime so StudyHub receives VLU updates in real time.
 */

(() => {
  const EXT_VERSION = chrome.runtime.getManifest().version || '1.0.0';

  function announceConnected() {
    window.postMessage({ type: 'STUDYHUB_VLU_EXT_PONG', version: EXT_VERSION }, '*');
  }

  // Forward messages from StudyHub web page to Extension background
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'STUDYHUB_VLU_EXT_PING') {
      announceConnected();
    } else if (msg.type === 'STUDYHUB_VLU_EXT_REQUEST_SYNC') {
      chrome.runtime.sendMessage({ action: 'REQUEST_VLU_SYNC' }).catch(() => {});
    }
  });

  // Forward real-time messages from Extension background to StudyHub web page
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== 'object' || !msg.type) return;
    if (msg.type.startsWith('STUDYHUB_VLU_')) {
      window.postMessage(msg, '*');
    }
  });

  // Announce presence & auto-deliver any newer cached VLU payload on load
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
