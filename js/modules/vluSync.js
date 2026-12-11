/**
 * StudyHub VLU Real-Time Sync Module
 * Handles communication with the StudyHub VLU Sync Chrome/Edge Extension,
 * parses VLU schedule payloads (both from Extension and manual JSON import),
 * and updates IndexedDB schedules/subjects/week-ranges in real time without
 * touching user notes, mindmaps, tasks, exams, or grades.
 */

import { getAll, saveItem, deleteItem, getSetting, setSetting } from '../db.js';
import { SUBJECT_COLORS, escapeHtml } from '../utils/helpers.js';
import { openModal } from '../components/modal.js';
import { showToast } from '../components/toast.js';

// Official VLU period schedule (Tiết 1 -> Tiết 15)
const VLU_PERIOD_START = {
  1: '07:00', 2: '07:50', 3: '08:40',
  4: '09:30', 5: '10:20', 6: '11:10',
  7: '13:00', 8: '13:50', 9: '14:40',
  10: '15:30', 11: '16:20', 12: '17:10',
  13: '18:00', 14: '18:50', 15: '19:40'
};

const VLU_PERIOD_END = {
  1: '07:45', 2: '08:35', 3: '09:15',
  4: '10:15', 5: '11:05', 6: '11:45',
  7: '13:45', 8: '14:35', 9: '15:15',
  10: '16:15', 11: '17:00', 12: '17:45',
  13: '18:45', 14: '19:35', 15: '20:25'
};

let extensionConnected = false;
let extensionVersion = null;
let extensionSavedSemesters = [];
let extensionActiveSemesterKey = null;
let extensionAvailableTerms = null;
let selectedSyncTerm = 'HK2';
let bridgeInitialized = false;
let onSyncedCallback = null;
let activeSyncModalUpdater = null;

export function isVluExtensionConnected() {
  return extensionConnected;
}

/**
 * Parse period string like "Tiết: 1-3" or "Tiết 7-11" -> { label, startTime, endTime }
 */
function parsePeriodTimes(soTietStr) {
  const cleaned = (soTietStr || '').normalize('NFC').replace(/^(?:số\s*)?tiết\s*[:.]?\s*/i, '').trim();
  const rangeMatch = cleaned.match(/(\d+)\s*[-–>,]\s*(\d+)/);
  if (rangeMatch) {
    const pStart = parseInt(rangeMatch[1], 10);
    const pEnd = parseInt(rangeMatch[2], 10);
    return {
      period: `Tiết ${pStart}-${pEnd}`,
      startTime: VLU_PERIOD_START[pStart] || '07:00',
      endTime: VLU_PERIOD_END[pEnd] || '09:15'
    };
  }
  const singleMatch = cleaned.match(/(\d+)/);
  if (singleMatch) {
    const p = parseInt(singleMatch[1], 10);
    return {
      period: `Tiết ${p}`,
      startTime: VLU_PERIOD_START[p] || '07:00',
      endTime: VLU_PERIOD_END[p] || '07:45'
    };
  }
  return { period: cleaned || 'Tiết 1-3', startTime: '07:00', endTime: '09:15' };
}

/**
 * Parse Vietnamese day header ("Thứ 4", "Thứ 5 (15/02/2027)", "Chủ nhật") -> 2..8
 */
function parseDayOfWeek(thuStr) {
  const norm = (thuStr || '').normalize('NFC').toLowerCase();
  if (norm.includes('chủ nhật') || norm.includes('cn')) return 8;
  const m = norm.match(/thứ\s*(\d)/i) || norm.match(/\b([2-7])\b/);
  if (m) {
    const num = parseInt(m[1], 10);
    if (num >= 2 && num <= 7) return num;
  }
  return 2;
}

/**
 * Assign deterministic colors per subject code
 */
function getColorForIndex(idx) {
  const palette = ['amber', 'indigo', 'rose', 'purple', 'emerald', 'sky', 'teal', 'orange'];
  return palette[idx % palette.length];
}

function resolveSemesterId(payload, fallback = null) {
  const candidates = [payload?.termCode, payload?.semesterId, payload?.semesterLabel, fallback];
  for (const raw of candidates) {
    if (!raw) continue;
    const str = String(raw).normalize('NFC').trim();
    const m = str.match(/(?:hk|học\s*kỳ)\s*0?(\d+)/i);
    if (m) return `HK${parseInt(m[1], 10)}`;
    if (/hè/i.test(str)) return 'HK3';
  }
  return 'HK2';
}

/**
 * Parse raw VLU JSON payload into StudyHub schedules, subjects, weekDateRanges, and semesterLabel
 */
export function parseVluPayloadToStudyHub(payload, fallbackSemesterId = null) {
  if (!payload || !Array.isArray(payload.weeks) || payload.weeks.length === 0) {
    throw new Error('Dữ liệu TKB VLU không hợp lệ hoặc không có tuần học nào.');
  }

  const semesterId = resolveSemesterId(payload, fallbackSemesterId);
  const subjectColorMap = new Map();
  const subjectsMap = new Map();
  const schedules = [];
  const weekDateRanges = {};
  let colorCounter = 0;

  payload.weeks.forEach((wk, idx) => {
    const weekNum = idx + 1;
    const vluWeek = wk.weekLabel ? String(wk.weekLabel).trim() : String(weekNum);

    if (wk.dateRange && /\d{2}\/\d{2}\/\d{4}\s*-\s*\d{2}\/\d{2}\/\d{4}/.test(wk.dateRange)) {
      weekDateRanges[weekNum] = wk.dateRange.trim();
    }

    (wk.sessions || []).forEach((s, sIdx) => {
      const monRaw = (s.monHoc || '').normalize('NFC').replace(/^-?\s*Môn\s*:\s*/i, '').trim();
      const m = monRaw.match(/^(.+?)\s*\(([^)]+)\)$/);
      const subjectName = m ? m[1].trim() : (monRaw || 'Môn học');
      const subjectCode = m ? m[2].trim() : (s.subjectCode || '');

      const rawText = (s.rawText || '').normalize('NFC');
      const lhpMatch = rawText.match(/-?\s*Mã\s*LHP\s*:\s*([^\n]+)/i);
      const classCode = lhpMatch ? lhpMatch[1].trim() : (s.classCode || '');

      const { period, startTime, endTime } = parsePeriodTimes(s.soTiet || s.period);
      const room = (s.phong || s.room || '').normalize('NFC').trim();
      let lecturer = (s.giangVien || s.lecturer || '').normalize('NFC').trim();
      if (!lecturer || lecturer === ':' || lecturer === '-') {
        lecturer = 'Chưa cập nhật';
      }

      const dayOfWeek = typeof s.dayOfWeek === 'number' ? s.dayOfWeek : parseDayOfWeek(s.thu);

      const colorKey = subjectCode || subjectName;
      if (!subjectColorMap.has(colorKey)) {
        subjectColorMap.set(colorKey, getColorForIndex(colorCounter++));
      }
      const color = subjectColorMap.get(colorKey);

      const slug = (subjectCode || `sub${sIdx}`).replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
      const noteParts = [];
      if (classCode) noteParts.push(`Lớp: ${classCode}`);
      if (room === 'MS-TEAMS' || room === 'E-LEARNING') noteParts.push(`Học trực tuyến (${room})`);
      if (vluWeek) noteParts.push(`Tuần VLU ${vluWeek}`);

      schedules.push({
        id: `tkb_${semesterId.toLowerCase()}_w${weekNum}_${slug}_${dayOfWeek}_${sIdx}`,
        semester: semesterId,
        week: weekNum,
        vluWeek: Number(vluWeek) || weekNum,
        subjectName,
        subjectCode,
        classCode,
        dayOfWeek,
        period,
        startTime,
        endTime,
        room,
        lecturer,
        color,
        notes: noteParts.join(' • ')
      });

      if (subjectCode && !subjectsMap.has(subjectCode)) {
        subjectsMap.set(subjectCode, {
          id: `sub_${subjectCode}`,
          code: subjectCode,
          name: subjectName,
          credits: 3,
          lecturer,
          color,
          description: `Đồng bộ tự động từ cổng đào tạo VLU (${semesterId} • ${classCode || subjectCode}).`,
          goals: 'A',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });
      }
    });
  });

  const semesterLabel = (payload.semesterLabel || '').normalize('NFC').trim() || `${semesterId.replace(/^HK/i, 'Học kỳ ')} • 2026-2027`;

  return {
    semesterId,
    schedules,
    subjects: Array.from(subjectsMap.values()),
    weekDateRanges: Object.keys(weekDateRanges).length > 0 ? weekDateRanges : null,
    semesterLabel,
    totalWeeks: payload.weeks.length,
    extractedAt: payload.extractedAt || new Date().toISOString()
  };
}

/**
 * Apply parsed VLU sync payload into IndexedDB safely (ONLY replaces the synced semester, preserving all other semesters!)
 */
export async function applyVluSyncPayload(payload, fallbackSemesterId = null) {
  const parsed = parseVluPayloadToStudyHub(payload, fallbackSemesterId);

  // 1. Replace ONLY schedules belonging to parsed.semesterId (keep HK1/HK2/HK3 separate!)
  const existingSchedules = await getAll('schedules');
  for (const item of existingSchedules) {
    if ((item.semester || 'HK2') === parsed.semesterId) {
      await deleteItem('schedules', item.id);
    }
  }
  for (const item of parsed.schedules) {
    await saveItem('schedules', item);
  }

  // 2. Safely upsert new subjects without overwriting/deleting user's existing subjects
  const existingSubjects = await getAll('subjects');
  const existingCodes = new Set(existingSubjects.map(s => s.code));
  for (const sub of parsed.subjects) {
    if (!existingCodes.has(sub.code)) {
      await saveItem('subjects', sub);
    }
  }

  // 3. Persist per-semester metadata in settings
  const savedConfigs = (await getSetting('schedule_semester_configs')) || {};
  const existingSemCfg = savedConfigs[parsed.semesterId] || {};
  savedConfigs[parsed.semesterId] = {
    id: parsed.semesterId,
    shortLabel: parsed.semesterId.replace(/^HK/i, 'Học kỳ '),
    label: parsed.semesterLabel || existingSemCfg.label || parsed.semesterId,
    weekDateRanges: parsed.weekDateRanges
      ? { ...(existingSemCfg.weekDateRanges || {}), ...parsed.weekDateRanges }
      : (existingSemCfg.weekDateRanges || {})
  };
  await setSetting('schedule_semester_configs', savedConfigs);

  const syncTime = parsed.extractedAt || new Date().toISOString();
  await setSetting('vlu_last_sync_at', syncTime);
  await setSetting('db_initialized', true);

  if (typeof onSyncedCallback === 'function') {
    await onSyncedCallback(parsed);
  }

  return parsed;
}

/**
 * Initialize message bridge between StudyHub and Chrome Extension
 */
export function initVluSyncBridge(onSynced) {
  onSyncedCallback = onSynced;
  if (bridgeInitialized) return;
  bridgeInitialized = true;

  window.addEventListener('message', async (event) => {
    if (event.source !== window && event.origin !== 'https://online.vlu.edu.vn') return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || !msg.type) return;

    if (msg.type === 'STUDYHUB_VLU_EXT_PONG') {
      extensionConnected = true;
      extensionVersion = msg.version || '1.1.0';
      if (Array.isArray(msg.savedSemesters)) {
        extensionSavedSemesters = msg.savedSemesters;
      }
      if (msg.activeSemesterKey) {
        extensionActiveSemesterKey = msg.activeSemesterKey;
      }
      if (msg.vluMeta && Array.isArray(msg.vluMeta.terms) && msg.vluMeta.terms.length > 0) {
        extensionAvailableTerms = msg.vluMeta.terms;
      }
      if (activeSyncModalUpdater) {
        activeSyncModalUpdater({
          type: 'connected',
          version: extensionVersion,
          savedSemesters: extensionSavedSemesters,
          activeSemesterKey: extensionActiveSemesterKey,
          availableTerms: extensionAvailableTerms
        });
      }
      return;
    }

    if (msg.type === 'STUDYHUB_VLU_SYNC_PROGRESS') {
      if (activeSyncModalUpdater) {
        activeSyncModalUpdater({ type: 'progress', message: msg.message, current: msg.current, total: msg.total });
      }
      return;
    }

    if (msg.type === 'STUDYHUB_VLU_SYNC_ERROR') {
      if (activeSyncModalUpdater) {
        activeSyncModalUpdater({ type: 'error', message: msg.message, needLogin: msg.needLogin });
      }
      showToast(msg.message || 'Lỗi đồng bộ từ cổng VLU', 'error', 5000);
      return;
    }

    if (msg.type === 'STUDYHUB_VLU_SYNC_DATA' && msg.payload) {
      try {
        // Avoid re-applying identical cached payload from Extension on page load
        const lastSync = await getSetting('vlu_last_sync_at');
        if (msg.isAutoCheck && lastSync && msg.payload.extractedAt && lastSync === msg.payload.extractedAt) {
          return;
        }

        const result = await applyVluSyncPayload(msg.payload);
        if (activeSyncModalUpdater) {
          activeSyncModalUpdater({
            type: 'done',
            message: `Đã đồng bộ thành công ${result.schedules.length} buổi học (${result.totalWeeks} tuần)!`
          });
        }
        showToast(`✅ Đã đồng bộ ${result.schedules.length} buổi học mới nhất từ cổng VLU!`, 'success', 4500);
      } catch (err) {
        console.error('VLU Sync apply error:', err);
        if (activeSyncModalUpdater) {
          activeSyncModalUpdater({ type: 'error', message: err.message });
        }
        showToast('Không thể áp dụng dữ liệu VLU: ' + err.message, 'error');
      }
    }
  });

  // Ping Extension on startup
  window.postMessage({ type: 'STUDYHUB_VLU_EXT_PING' }, '*');
}

/**
 * Trigger Extension sync for a specific semester (HK1, HK2, HK3, ...)
 */
export function requestVluExtensionSync(targetTerm = selectedSyncTerm) {
  window.postMessage({ type: 'STUDYHUB_VLU_EXT_REQUEST_SYNC', targetTerm }, '*');
}

/**
 * Switch StudyHub to an already-synced semester cached in the Extension
 */
export function applySavedVluSemester(semesterKey) {
  window.postMessage({ type: 'STUDYHUB_VLU_EXT_APPLY_SEMESTER', semesterKey }, '*');
}

/**
 * Open VLU Real-Time Sync Modal
 */
export async function openVluSyncModal(initialSemesterId = null) {
  if (initialSemesterId) {
    selectedSyncTerm = initialSemesterId;
  }
  // Re-ping extension in case it was just enabled
  window.postMessage({ type: 'STUDYHUB_VLU_EXT_PING' }, '*');

  const lastSyncIso = await getSetting('vlu_last_sync_at');
  const lastSyncText = lastSyncIso
    ? new Date(lastSyncIso).toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' })
    : 'Chưa đồng bộ trực tiếp';

  const modalHtml = `
    <div class="p-6">
      <div class="flex items-center justify-between pb-3 mb-4 border-b border-slate-100 dark:border-slate-800">
        <div class="flex items-center gap-2.5">
          <div class="w-9 h-9 rounded-xl bg-emerald-100 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
            <i data-lucide="refresh-cw" class="w-5 h-5"></i>
          </div>
          <div>
            <h3 class="text-base md:text-lg font-bold text-slate-900 dark:text-white">Đồng bộ Thời khóa biểu VLU</h3>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">Lấy trực tiếp từ online.vlu.edu.vn • Không lưu mật khẩu</p>
          </div>
        </div>
        <button id="btn-close-vlu-modal" class="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition">
          <i data-lucide="x" class="w-5 h-5"></i>
        </button>
      </div>

      <!-- Sync Status Card -->
      <div class="rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-800/60 p-4 mb-4">
        <div class="flex items-center justify-between gap-2 mb-2">
          <span class="text-xs font-semibold text-slate-600 dark:text-slate-300">Trạng thái Extension VLU Sync</span>
          <span id="vlu-ext-badge" class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
            extensionConnected
              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/80 dark:text-emerald-300'
              : 'bg-amber-100 text-amber-700 dark:bg-amber-950/80 dark:text-amber-300'
          }">
            <span class="w-2 h-2 rounded-full ${extensionConnected ? 'bg-emerald-500' : 'bg-amber-500'}"></span>
            ${extensionConnected ? `Đã kết nối (v${escapeHtml(extensionVersion || '1.0.0')})` : 'Chưa cài Extension'}
          </span>
        </div>
        <div class="text-xs text-slate-500 dark:text-slate-400">
          Lần đồng bộ gần nhất: <strong id="vlu-last-sync-text" class="text-slate-700 dark:text-slate-200">${escapeHtml(lastSyncText)}</strong>
        </div>

        <!-- Live Progress Box -->
        <div id="vlu-sync-progress-box" class="hidden mt-3 pt-3 border-t border-slate-200 dark:border-slate-700">
          <div class="flex items-center justify-between text-xs mb-1.5">
            <span id="vlu-sync-status-msg" class="font-medium text-indigo-600 dark:text-indigo-400">Đang kết nối cổng VLU...</span>
            <span id="vlu-sync-percent" class="font-mono text-[11px] font-bold text-slate-500">0%</span>
          </div>
          <div class="w-full h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
            <div id="vlu-sync-bar" class="h-full bg-indigo-600 transition-all duration-300" style="width: 5%"></div>
          </div>
        </div>
      </div>

      <!-- Option 1: Semester Picker + One-Click Extension Sync -->
      <div class="mb-4">
        <div class="text-xs font-semibold text-slate-600 dark:text-slate-300 mb-2">Chọn học kỳ cần đồng bộ:</div>
        <div id="vlu-modal-term-picker" class="flex flex-wrap gap-2 mb-3"></div>

        <button id="btn-trigger-vlu-ext-sync" class="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-[0.99] text-white font-semibold text-sm shadow-sm transition cursor-pointer">
          <i data-lucide="refresh-cw" class="w-4 h-4"></i>
          <span id="btn-trigger-vlu-sync-label">Đồng bộ trực tiếp ${escapeHtml(selectedSyncTerm)} từ cổng VLU ngay</span>
        </button>

        <!-- Saved Separate Semesters from Extension -->
        <div id="vlu-modal-saved-semesters" class="hidden mt-3 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
          <div class="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
            Các học kỳ đã lưu riêng biệt (chuyển nhanh):
          </div>
          <div id="vlu-modal-saved-list" class="space-y-1.5"></div>
        </div>

        <div id="vlu-ext-install-guide" class="${extensionConnected ? 'hidden' : ''} mt-3 p-3.5 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-100 dark:border-indigo-900/50 text-xs text-slate-600 dark:text-slate-300 space-y-1.5">
          <div class="font-bold text-indigo-700 dark:text-indigo-300 flex items-center gap-1.5">
            <i data-lucide="puzzle" class="w-3.5 h-3.5"></i>
            Cách bật đồng bộ tự động (chỉ làm 1 lần):
          </div>
          <ol class="list-decimal pl-4 space-y-1 text-[11px]">
            <li>Mở <code>chrome://extensions</code> (hoặc <code>edge://extensions</code>) và bật <strong>Developer mode</strong>.</li>
            <li>Bấm <strong>Load unpacked</strong> → chọn thư mục <code>vlu-sync-extension</code> trong project StudyHub.</li>
            <li>Đăng nhập <a href="https://online.vlu.edu.vn/Home/Schedules" target="_blank" class="text-indigo-600 dark:text-indigo-400 underline font-semibold">online.vlu.edu.vn/Home/Schedules</a> rồi bấm nút <strong>Đồng bộ</strong> ở trên!</li>
          </ol>
        </div>
      </div>

      <!-- Option 2: Direct JSON File Import (Works on Mobile & Desktop without Extension) -->
      <div class="pt-4 border-t border-slate-100 dark:border-slate-800">
        <div class="text-xs font-bold text-slate-700 dark:text-slate-200 mb-2 flex items-center gap-1.5">
          <i data-lucide="file-json" class="w-4 h-4 text-indigo-500"></i>
          Hoặc nạp nhanh file JSON từ VLU (không cần Extension):
        </div>
        <label for="input-vlu-json-file" class="flex flex-col items-center justify-center gap-1.5 p-4 rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-700 hover:border-indigo-500 dark:hover:border-indigo-400 bg-white dark:bg-slate-900/50 cursor-pointer transition text-center">
          <i data-lucide="upload-cloud" class="w-6 h-6 text-indigo-500"></i>
          <span class="text-xs font-semibold text-slate-700 dark:text-slate-200">Chọn file <code>tkb_hk2_vlu.json</code> (hoặc học kỳ mới)</span>
          <span class="text-[11px] text-slate-400">Chỉ cập nhật TKB & môn học, giữ nguyên 100% ghi chú và điểm số</span>
        </label>
        <input type="file" id="input-vlu-json-file" accept=".json" class="hidden" />
      </div>
    </div>
  `;

  const modal = openModal(modalHtml, {
    size: 'max-w-lg',
    onClose: () => {
      activeSyncModalUpdater = null;
    }
  });
  const wrapper = modal.wrapper;

  const badgeEl = wrapper.querySelector('#vlu-ext-badge');
  const guideEl = wrapper.querySelector('#vlu-ext-install-guide');
  const progressBox = wrapper.querySelector('#vlu-sync-progress-box');
  const statusMsg = wrapper.querySelector('#vlu-sync-status-msg');
  const percentEl = wrapper.querySelector('#vlu-sync-percent');
  const barEl = wrapper.querySelector('#vlu-sync-bar');
  const btnSync = wrapper.querySelector('#btn-trigger-vlu-ext-sync');
  const btnSyncLabel = wrapper.querySelector('#btn-trigger-vlu-sync-label');
  const termPickerEl = wrapper.querySelector('#vlu-modal-term-picker');
  const savedBoxEl = wrapper.querySelector('#vlu-modal-saved-semesters');
  const savedListEl = wrapper.querySelector('#vlu-modal-saved-list');

  const renderTermPicker = (terms) => {
    if (!termPickerEl) return;
    const list = Array.isArray(terms) && terms.length > 0
      ? terms.map(t => t.code || t)
      : ['HK1', 'HK2', 'HK3'];

    termPickerEl.innerHTML = list.map(code => {
      const isActive = code === selectedSyncTerm;
      return `
        <button type="button" data-term="${escapeHtml(code)}" class="btn-vlu-term-pick flex-1 min-w-[68px] px-3 py-1.5 rounded-xl text-xs font-bold border transition cursor-pointer ${
          isActive
            ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
            : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-indigo-400'
        }">
          ${escapeHtml(code)}
        </button>
      `;
    }).join('');

    termPickerEl.querySelectorAll('.btn-vlu-term-pick').forEach(btn => {
      btn.addEventListener('click', () => {
        selectedSyncTerm = btn.getAttribute('data-term') || 'HK2';
        renderTermPicker(terms);
        if (btnSyncLabel) {
          btnSyncLabel.textContent = `Đồng bộ trực tiếp ${selectedSyncTerm} từ cổng VLU ngay`;
        }
      });
    });
  };

  const renderSavedSemestersList = (list, activeKey) => {
    if (!savedBoxEl || !savedListEl) return;
    if (!Array.isArray(list) || list.length === 0) {
      savedBoxEl.classList.add('hidden');
      return;
    }
    savedBoxEl.classList.remove('hidden');
    savedListEl.innerHTML = list.map(s => {
      const isActive = s.semesterKey === activeKey;
      return `
        <div class="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-white dark:bg-slate-900 border ${isActive ? 'border-emerald-400' : 'border-slate-200 dark:border-slate-700'}">
          <div class="min-w-0">
            <div class="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHtml(s.semesterLabel || s.termCode)}</div>
            <div class="text-[10px] text-slate-400">${s.totalWeeks || 0} tuần • ${s.totalSessions || 0} buổi</div>
          </div>
          <button type="button" data-sem-key="${escapeHtml(s.semesterKey)}" class="btn-apply-saved-sem px-2.5 py-1 rounded-lg text-[11px] font-bold transition cursor-pointer ${
            isActive
              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
              : 'bg-indigo-600 hover:bg-indigo-700 text-white'
          }">
            ${isActive ? 'Đang dùng' : 'Chuyển sang'}
          </button>
        </div>
      `;
    }).join('');

    savedListEl.querySelectorAll('.btn-apply-saved-sem').forEach(btn => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-sem-key');
        if (key) applySavedVluSemester(key);
      });
    });
  };

  renderTermPicker(extensionAvailableTerms);
  renderSavedSemestersList(extensionSavedSemesters, extensionActiveSemesterKey);

  activeSyncModalUpdater = (evt) => {
    if (evt.type === 'connected') {
      if (badgeEl) {
        badgeEl.className = 'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-950/80 dark:text-emerald-300';
        badgeEl.innerHTML = `<span class="w-2 h-2 rounded-full bg-emerald-500"></span>Đã kết nối (v${escapeHtml(evt.version || '1.1.0')})`;
      }
      if (guideEl) guideEl.classList.add('hidden');
      if (evt.availableTerms) renderTermPicker(evt.availableTerms);
      if (evt.savedSemesters) renderSavedSemestersList(evt.savedSemesters, evt.activeSemesterKey);
    } else if (evt.type === 'progress') {
      if (progressBox) progressBox.classList.remove('hidden');
      if (statusMsg) statusMsg.textContent = evt.message || 'Đang tải thời khóa biểu...';
      if (evt.total && evt.total > 0) {
        const pct = Math.min(100, Math.round((evt.current / evt.total) * 100));
        if (percentEl) percentEl.textContent = `${pct}%`;
        if (barEl) barEl.style.width = `${Math.max(5, pct)}%`;
      }
    } else if (evt.type === 'done') {
      if (progressBox) progressBox.classList.remove('hidden');
      if (statusMsg) {
        statusMsg.className = 'font-semibold text-emerald-600 dark:text-emerald-400';
        statusMsg.textContent = evt.message;
      }
      if (percentEl) percentEl.textContent = '100%';
      if (barEl) barEl.style.width = '100%';
      if (btnSync) btnSync.disabled = false;
      setTimeout(() => modal.close(), 1200);
    } else if (evt.type === 'error') {
      if (progressBox) progressBox.classList.remove('hidden');
      if (statusMsg) {
        statusMsg.className = 'font-semibold text-rose-600 dark:text-rose-400';
        statusMsg.textContent = evt.message || 'Đồng bộ thất bại.';
      }
      if (btnSync) btnSync.disabled = false;
    }
  };

  wrapper.querySelector('#btn-close-vlu-modal')?.addEventListener('click', () => modal.close());

  btnSync?.addEventListener('click', () => {
    if (!extensionConnected) {
      showToast('Chưa phát hiện Extension StudyHub VLU Sync. Hãy cài theo hướng dẫn bên dưới hoặc nạp file JSON!', 'warning', 4500);
      if (guideEl) guideEl.classList.remove('hidden');
      return;
    }
    btnSync.disabled = true;
    if (progressBox) progressBox.classList.remove('hidden');
    if (statusMsg) {
      statusMsg.className = 'font-medium text-indigo-600 dark:text-indigo-400';
      statusMsg.textContent = `Đang mở kết nối tới cổng VLU để lấy ${selectedSyncTerm}...`;
    }
    if (barEl) barEl.style.width = '8%';
    requestVluExtensionSync(selectedSyncTerm);
  });

  const fileInput = wrapper.querySelector('#input-vlu-json-file');
  fileInput?.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = async (ev) => {
      try {
        const json = JSON.parse(ev.target.result);
        const result = await applyVluSyncPayload(json, selectedSyncTerm);
        showToast(`✅ Đã cập nhật ${result.semesterId}: ${result.schedules.length} buổi học (${result.totalWeeks} tuần)!`, 'success', 4500);
        modal.close();
      } catch (err) {
        console.error('Import VLU JSON error:', err);
        showToast('File JSON không đúng định dạng TKB VLU: ' + err.message, 'error');
      } finally {
        fileInput.value = '';
      }
    };
    reader.readAsText(file);
  });

  if (window.lucide) {
    window.lucide.createIcons({ root: wrapper });
  }
}
