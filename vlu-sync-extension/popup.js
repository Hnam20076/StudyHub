const termButtonsEl = document.getElementById('term-buttons');
const yearSelectEl = document.getElementById('year-select');
const savedListEl = document.getElementById('saved-semesters-list');
const toggleAutoEl = document.getElementById('toggle-auto-sync');
const btnSync = document.getElementById('btn-sync-now');
const statusEl = document.getElementById('status-text');

let selectedTerm = 'HK2';
let selectedYear = '';

function formatTime(iso) {
  if (!iso) return 'Chưa rõ';
  return new Date(iso).toLocaleString('vi-VN', {
    hour: '2-digit',
    minute: '2-digit',
    day: '2-digit',
    month: '2-digit'
  });
}

function updateSyncButtonLabel() {
  btnSync.textContent = `🔄 Đồng bộ ${selectedTerm} ngay`;
}

function renderTermButtons(terms) {
  const list = Array.isArray(terms) && terms.length > 0
    ? terms
    : [
        { code: 'HK1', label: 'HK1' },
        { code: 'HK2', label: 'HK2' },
        { code: 'HK3', label: 'HK3' }
      ];

  termButtonsEl.innerHTML = '';
  list.forEach((t) => {
    const code = t.code || t;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `term-btn ${code === selectedTerm ? 'active' : ''}`;
    btn.textContent = code;
    btn.title = t.label || code;
    btn.addEventListener('click', () => {
      selectedTerm = code;
      chrome.storage.local.set({ selectedTerm });
      renderTermButtons(list);
      updateSyncButtonLabel();
    });
    termButtonsEl.appendChild(btn);
  });
}

function renderYearOptions(years) {
  yearSelectEl.innerHTML = '<option value="">Năm học: Tự động theo cổng VLU</option>';
  (years || []).forEach((y) => {
    const opt = document.createElement('option');
    opt.value = y.value || y.label;
    opt.textContent = `Năm học: ${y.label}`;
    if (opt.value === selectedYear) opt.selected = true;
    yearSelectEl.appendChild(opt);
  });
}

function renderSavedSemesters(syncedSemesters = {}, activeSemesterKey = null) {
  const entries = Object.values(syncedSemesters).sort(
    (a, b) => new Date(b.lastSyncAt || 0) - new Date(a.lastSyncAt || 0)
  );

  if (entries.length === 0) {
    savedListEl.innerHTML = '<div style="color:#64748b; font-size:11px;">Chưa có học kỳ nào được lưu. Chọn HK phía trên rồi bấm Đồng bộ!</div>';
    return;
  }

  savedListEl.innerHTML = '';
  entries.forEach((entry) => {
    const isActive = entry.semesterKey === activeSemesterKey;
    const row = document.createElement('div');
    row.className = `sem-item ${isActive ? 'active-sem' : ''}`;

    const left = document.createElement('div');
    const title = document.createElement('div');
    title.style.fontWeight = '700';
    title.style.fontSize = '12px';
    title.textContent = entry.semesterLabel || entry.termCode;

    const meta = document.createElement('div');
    meta.className = 'sem-meta';
    meta.textContent = `${entry.totalWeeks || 0} tuần • ${entry.totalSessions || 0} buổi • ${formatTime(entry.lastSyncAt)}`;

    left.appendChild(title);
    left.appendChild(meta);

    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'apply-btn';
    applyBtn.textContent = isActive ? 'Đang dùng' : 'Áp dụng';
    if (isActive) {
      applyBtn.style.background = '#059669';
    }
    applyBtn.addEventListener('click', () => {
      chrome.runtime.sendMessage({ action: 'APPLY_SAVED_SEMESTER', semesterKey: entry.semesterKey }, (res) => {
        if (res && res.ok) {
          statusEl.textContent = `✅ Đã chuyển StudyHub sang ${entry.semesterLabel}!`;
          loadState();
        }
      });
    });

    row.appendChild(left);
    row.appendChild(applyBtn);
    savedListEl.appendChild(row);
  });
}

function loadState() {
  chrome.storage.local.get(
    {
      selectedTerm: 'HK2',
      selectedYear: '',
      autoSyncEnabled: true,
      syncedSemesters: {},
      activeSemesterKey: null,
      vluMeta: null
    },
    (state) => {
      selectedTerm = state.selectedTerm || 'HK2';
      selectedYear = state.selectedYear || '';
      toggleAutoEl.checked = Boolean(state.autoSyncEnabled);
      renderTermButtons(state.vluMeta && state.vluMeta.terms);
      renderYearOptions(state.vluMeta && state.vluMeta.years);
      renderSavedSemesters(state.syncedSemesters, state.activeSemesterKey);
      updateSyncButtonLabel();
    }
  );
}

loadState();

yearSelectEl.addEventListener('change', () => {
  selectedYear = yearSelectEl.value;
  chrome.storage.local.set({ selectedYear });
});

toggleAutoEl.addEventListener('change', () => {
  chrome.runtime.sendMessage({ action: 'SET_AUTO_SYNC', enabled: toggleAutoEl.checked });
});

btnSync.addEventListener('click', () => {
  btnSync.disabled = true;
  statusEl.textContent = `⏳ Đang kết nối tới cổng VLU để lấy ${selectedTerm}...`;
  chrome.runtime.sendMessage({
    action: 'REQUEST_VLU_SYNC',
    targetTerm: selectedTerm,
    targetYear: selectedYear || null
  });
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || !msg.type) return;
  if (msg.type === 'STUDYHUB_VLU_SYNC_PROGRESS') {
    statusEl.textContent = `⏳ ${msg.message}`;
  } else if (msg.type === 'STUDYHUB_VLU_SYNC_DATA') {
    btnSync.disabled = false;
    const label = msg.payload?.semesterLabel || selectedTerm;
    const count = msg.payload?.totalWeeksWithSchedule || 0;
    statusEl.textContent = `✅ Đã đồng bộ xong ${label} (${count} tuần)!`;
    loadState();
  } else if (msg.type === 'STUDYHUB_VLU_SYNC_ERROR') {
    btnSync.disabled = false;
    statusEl.textContent = `❌ ${msg.message}`;
  }
});
