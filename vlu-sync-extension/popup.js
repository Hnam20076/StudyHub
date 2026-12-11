const lastSyncEl = document.getElementById('last-sync');
const toggleAutoEl = document.getElementById('toggle-auto-sync');
const btnSync = document.getElementById('btn-sync-now');
const statusEl = document.getElementById('status-text');

function formatTime(iso) {
  if (!iso) return 'Chưa đồng bộ';
  return new Date(iso).toLocaleString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit'
  });
}

chrome.storage.local.get({ lastSyncAt: null, autoSyncEnabled: true }, ({ lastSyncAt, autoSyncEnabled }) => {
  lastSyncEl.textContent = formatTime(lastSyncAt);
  toggleAutoEl.checked = Boolean(autoSyncEnabled);
});

toggleAutoEl.addEventListener('change', () => {
  chrome.runtime.sendMessage({ action: 'SET_AUTO_SYNC', enabled: toggleAutoEl.checked });
});

btnSync.addEventListener('click', () => {
  btnSync.disabled = true;
  statusEl.textContent = '⏳ Đang kết nối tới online.vlu.edu.vn...';
  chrome.runtime.sendMessage({ action: 'REQUEST_VLU_SYNC' });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return;
  if (msg.type === 'STUDYHUB_VLU_SYNC_PROGRESS') {
    statusEl.textContent = `⏳ ${msg.message}`;
  } else if (msg.type === 'STUDYHUB_VLU_SYNC_DATA') {
    btnSync.disabled = false;
    const count = msg.payload?.totalWeeksWithSchedule || 0;
    statusEl.textContent = `✅ Đã đồng bộ xong ${count} tuần sang StudyHub!`;
    lastSyncEl.textContent = formatTime(msg.payload?.extractedAt || new Date().toISOString());
  } else if (msg.type === 'STUDYHUB_VLU_SYNC_ERROR') {
    btnSync.disabled = false;
    statusEl.textContent = `❌ ${msg.message}`;
  }
});
