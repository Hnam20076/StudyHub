/**
 * StudyHub VLU Sync — Content Script for online.vlu.edu.vn/Home/Schedules
 * Features:
 * - Supports selecting and distinguishing semesters (HK1, HK2, HK3, ...) + Academic Year
 * - Rowspan & Colspan-aware HTML table parser (zero column shift!)
 * - Automatically switches #TermID / #YearStudy and waits for #Week list to reload
 * - Skips empty weeks (only includes sessions containing periods / số tiết)
 * - Floating 1-click HK1 / HK2 / HK3 + Sync bar directly on VLU portal
 */

(() => {
  if (window.__STUDYHUB_VLU_CONTENT_LOADED__) return;
  window.__STUDYHUB_VLU_CONTENT_LOADED__ = true;

  const MIN_WAIT_MS = 3500;
  const MAX_WAIT_MS = 9000;
  const PERIOD_REGEX = /(?:số\s*)?tiết\s*[:.]?\s*\d+(?:\s*[-–>,]\s*\d+)?/i;
  const ONLY_LABEL_REGEX = /^tiết\s*\d+$/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function getYearSelect() {
    return (
      document.querySelector('#YearStudy, select[name="YearStudy"], select[id*="Year" i]') ||
      [...document.querySelectorAll('select')].find((s) =>
        [...s.options].some((o) => /^\d{4}\s*-\s*\d{4}$/.test(o.text.trim()))
      )
    );
  }

  function getTermSelect() {
    return (
      document.querySelector('#TermID, select[name="TermID"], select[id*="Term" i]') ||
      [...document.querySelectorAll('select')].find((s) =>
        [...s.options].some((o) => /học\s*kỳ|hk\s*0?[1-4]/i.test(o.text) || /^hk0?[1-4]$/i.test(o.value))
      )
    );
  }

  function getWeekSelect() {
    return (
      document.querySelector('#Week, select[name="Week"], select[id*="Week" i]') ||
      [...document.querySelectorAll('select')].find((s) =>
        [...s.options].some((o) => /tuần|week|\d{2}\/\d{2}\/\d{4}/i.test(o.text))
      )
    );
  }

  function normalizeTermCode(rawVal, rawText) {
    const val = (rawVal || '').trim().toUpperCase();
    const txt = (rawText || '').normalize('NFC').trim().toLowerCase();
    const numMatch = val.match(/(\d+)/) || txt.match(/(\d+)/);
    if (numMatch) {
      return `HK${parseInt(numMatch[1], 10)}`;
    }
    if (txt.includes('hè')) return 'HK3';
    return val || 'HK1';
  }

  function getAvailableTermsAndYears() {
    const termSelect = getTermSelect();
    const yearSelect = getYearSelect();

    const terms = termSelect
      ? [...termSelect.options]
          .filter((o) => o.value && o.value.trim() !== '')
          .map((o) => ({
            code: normalizeTermCode(o.value, o.text),
            value: o.value,
            label: o.text.normalize('NFC').trim()
          }))
      : [
          { code: 'HK1', value: 'HK01', label: 'Học kỳ 1' },
          { code: 'HK2', value: 'HK02', label: 'Học kỳ 2' },
          { code: 'HK3', value: 'HK03', label: 'Học kỳ 3' }
        ];

    const years = yearSelect
      ? [...yearSelect.options]
          .filter((o) => o.value && o.value.trim() !== '')
          .map((o) => ({
            value: o.value,
            label: o.text.normalize('NFC').trim()
          }))
      : [];

    const activeTerm = termSelect && termSelect.selectedOptions[0]
      ? normalizeTermCode(termSelect.value, termSelect.selectedOptions[0].text)
      : 'HK2';

    const activeYear = yearSelect && yearSelect.selectedOptions[0]
      ? yearSelect.selectedOptions[0].text.trim()
      : '';

    return { terms, years, activeTerm, activeYear };
  }

  function findMatchingOption(selectEl, targetCodeOrValue) {
    if (!selectEl || !targetCodeOrValue) return null;
    const target = String(targetCodeOrValue).trim();
    const targetUpper = target.toUpperCase();
    const numMatch = targetUpper.match(/(\d+)/);
    const targetNum = numMatch ? parseInt(numMatch[1], 10) : null;

    const opts = [...selectEl.options];
    // 1. Exact value match
    let found = opts.find((o) => o.value.trim().toUpperCase() === targetUpper);
    if (found) return found;

    // 2. Normalized term code match (HK1 <-> HK01 <-> Học kỳ 1)
    if (targetNum !== null) {
      found = opts.find((o) => normalizeTermCode(o.value, o.text) === `HK${targetNum}`);
      if (found) return found;
    }

    // 3. Text contains target
    found = opts.find((o) => o.text.normalize('NFC').toLowerCase().includes(target.toLowerCase()));
    return found || null;
  }

  function triggerSelectChange(selectEl) {
    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    if (window.jQuery) {
      window.jQuery(selectEl).trigger('change');
    }
  }

  async function waitForWeeksReload(prevWeeksSig, maxWaitMs = 6000) {
    const start = Date.now();
    await sleep(1200);
    while (Date.now() - start < maxWaitMs) {
      const ws = getWeekSelect();
      const loadingEl = document.querySelector('.loading, #loading, .spinner, .blockUI');
      const isLoadingVisible = loadingEl && loadingEl.offsetParent !== null;
      const curSig = ws ? [...ws.options].map((o) => `${o.value}:${o.text}`).join('|') : '';
      if (!isLoadingVisible && curSig && curSig !== prevWeeksSig) {
        await sleep(500);
        return;
      }
      await sleep(300);
    }
  }

  function getScheduleTable() {
    const tables = [...document.querySelectorAll('table')];
    return (
      tables.find((t) => /thứ\s*2/i.test(t.innerText)) ||
      tables.sort((a, b) => b.querySelectorAll('td').length - a.querySelectorAll('td').length)[0]
    );
  }

  async function waitForTableUpdate(prevHtml) {
    const start = Date.now();
    await sleep(MIN_WAIT_MS);

    while (Date.now() - start < MAX_WAIT_MS) {
      const loadingEl = document.querySelector('.loading, #loading, .spinner, .blockUI');
      const isLoadingVisible = loadingEl && loadingEl.offsetParent !== null;
      const currentTable = getScheduleTable();
      const unchanged = currentTable && currentTable.innerHTML === prevHtml;

      if (!isLoadingVisible && (!unchanged || Date.now() - start >= 6000)) {
        break;
      }
      await sleep(350);
    }
  }

  function extractBlocksFromCell(td) {
    const candidates = [...td.querySelectorAll('div, li, p')].filter((el) => {
      const txt = (el.innerText || '').trim();
      if (!PERIOD_REGEX.test(txt) || ONLY_LABEL_REGEX.test(txt)) return false;
      const hasMatchingChild = [...el.querySelectorAll('div, li, p')].some((child) => {
        const cTxt = (child.innerText || '').trim();
        return PERIOD_REGEX.test(cTxt) && !ONLY_LABEL_REGEX.test(cTxt);
      });
      return !hasMatchingChild;
    });

    if (candidates.length > 0) {
      return candidates.map((el) => el.innerText.trim());
    }

    const fullText = (td.innerText || '').trim();
    if (PERIOD_REGEX.test(fullText) && !ONLY_LABEL_REGEX.test(fullText)) {
      return [fullText];
    }
    return [];
  }

  function parseSession(rawText, dayHeader, shiftLabel) {
    const cleanRaw = rawText.normalize('NFC');
    const lines = cleanRaw.split(/\n+/).map((l) => l.trim()).filter(Boolean);
    const periodMatch = cleanRaw.match(PERIOD_REGEX);
    const roomMatch = cleanRaw.match(/phòng\s*[:.]?\s*([^\n]+)/i);
    const teacherMatch = cleanRaw.match(/(?:gv|giảng viên)\s*[:.]?\s*([^\n]+)/i);

    let giangVien = teacherMatch ? teacherMatch[1].trim() : '';
    if (!giangVien || giangVien === ':') giangVien = '';

    return {
      thu: (dayHeader || '').normalize('NFC').trim(),
      buoi: (shiftLabel || '').normalize('NFC').trim(),
      monHoc: (lines[0] || '').normalize('NFC').trim(),
      soTiet: periodMatch ? periodMatch[0].trim() : '',
      phong: roomMatch ? roomMatch[1].trim() : '',
      giangVien,
      rawText: cleanRaw
    };
  }

  /**
   * Rowspan & Colspan-aware schedule table parser
   */
  function parseTableWithRowspan(table) {
    const rows = [...table.querySelectorAll('tr')];
    if (rows.length < 2) return { sessions: [], dateRange: null };

    const grid = [];
    for (let r = 0; r < rows.length; r++) {
      if (!grid[r]) grid[r] = [];
      let colIdx = 0;
      const cells = [...rows[r].querySelectorAll('th, td')];
      for (const cell of cells) {
        while (grid[r][colIdx]) colIdx++;
        const rSpan = Math.max(1, parseInt(cell.getAttribute('rowspan') || '1', 10));
        const cSpan = Math.max(1, parseInt(cell.getAttribute('colspan') || '1', 10));

        for (let dr = 0; dr < rSpan; dr++) {
          if (!grid[r + dr]) grid[r + dr] = [];
          for (let dc = 0; dc < cSpan; dc++) {
            grid[r + dr][colIdx + dc] = { cell, isOrigin: dr === 0 && dc === 0 };
          }
        }
        colIdx += cSpan;
      }
    }

    const headerRow = grid[0] || [];
    const headerTexts = headerRow.map((entry) => (entry ? entry.cell.innerText.normalize('NFC').trim() : ''));

    const headerDates = headerTexts
      .map((h) => {
        const m = h.match(/(\d{2}\/\d{2}\/\d{4})/);
        return m ? m[1] : null;
      })
      .filter(Boolean);
    const dateRange =
      headerDates.length >= 2 ? `${headerDates[0]} - ${headerDates[headerDates.length - 1]}` : null;

    const sessions = [];
    for (let r = 1; r < grid.length; r++) {
      const rowSlots = grid[r] || [];
      const shiftLabel = rowSlots[0] ? rowSlots[0].cell.innerText.trim() : '';

      for (let c = 1; c < rowSlots.length; c++) {
        const slot = rowSlots[c];
        if (!slot || !slot.isOrigin) continue;

        const blocks = extractBlocksFromCell(slot.cell);
        if (blocks.length === 0) continue;

        const dayHeader = headerTexts[c] || `Thứ ${c + 1}`;
        for (const blockText of blocks) {
          sessions.push(parseSession(blockText, dayHeader, shiftLabel));
        }
      }
    }

    return { sessions, dateRange };
  }

  function detectSemesterInfo() {
    const yearEl = getYearSelect();
    const termEl = getTermSelect();
    const yearText = yearEl && yearEl.selectedOptions[0] ? yearEl.selectedOptions[0].text.normalize('NFC').trim() : '';
    const termText = termEl && termEl.selectedOptions[0] ? termEl.selectedOptions[0].text.normalize('NFC').trim() : '';
    const termCode = termEl && termEl.selectedOptions[0]
      ? normalizeTermCode(termEl.value, termText)
      : 'HK2';

    const semesterLabel = termText && yearText
      ? `${termText} • ${yearText}`
      : (termText || yearText || `${termCode}`);

    const semesterKey = `${yearText || 'current'}__${termCode}`;
    return { yearText, termText, termCode, semesterLabel, semesterKey };
  }

  async function extractAllWeeks({ targetTerm = null, targetYear = null, onProgress = null } = {}) {
    // 1. Switch Academic Year if explicitly requested
    const yearSelect = getYearSelect();
    if (targetYear && yearSelect) {
      const yearOpt = findMatchingOption(yearSelect, targetYear);
      if (yearOpt && yearSelect.value !== yearOpt.value) {
        const wsBefore = getWeekSelect();
        const prevSig = wsBefore ? [...wsBefore.options].map((o) => `${o.value}:${o.text}`).join('|') : '';
        if (onProgress) onProgress(`Đang chuyển sang năm học ${yearOpt.text.trim()}...`, 0, 1);
        yearSelect.value = yearOpt.value;
        triggerSelectChange(yearSelect);
        await waitForWeeksReload(prevSig);
      }
    }

    // 2. Switch Semester / Term if explicitly requested (e.g. HK1, HK2, HK3)
    const termSelect = getTermSelect();
    if (targetTerm && targetTerm !== 'current' && termSelect) {
      const termOpt = findMatchingOption(termSelect, targetTerm);
      if (!termOpt) {
        throw new Error(`Không tìm thấy học kỳ "${targetTerm}" trong danh sách trên cổng VLU.`);
      }
      if (termSelect.value !== termOpt.value) {
        const wsBefore = getWeekSelect();
        const prevSig = wsBefore ? [...wsBefore.options].map((o) => `${o.value}:${o.text}`).join('|') : '';
        if (onProgress) onProgress(`Đang chuyển sang ${termOpt.text.trim()}...`, 0, 1);
        termSelect.value = termOpt.value;
        triggerSelectChange(termSelect);
        await waitForWeeksReload(prevSig);
      }
    }

    // Save detected terms/years metadata so popup stays up to date
    const meta = getAvailableTermsAndYears();
    chrome.runtime.sendMessage({ action: 'VLU_SAVE_META', meta }).catch(() => {});

    const weekSelect = getWeekSelect();
    if (!weekSelect) {
      throw new Error('Không tìm thấy danh sách Tuần học trên trang VLU.');
    }

    const semInfo = detectSemesterInfo();
    const weekOptions = [...weekSelect.options].filter((o) => o.value && o.value.trim() !== '');
    const originalWeekValue = weekSelect.value;
    const weeks = [];
    const skippedEmptyWeeks = [];

    for (let i = 0; i < weekOptions.length; i++) {
      const opt = weekOptions[i];
      const weekLabel = opt.text.trim();
      const prevTable = getScheduleTable();
      const prevHtml = prevTable ? prevTable.innerHTML : '';

      if (onProgress) {
        onProgress(`[${semInfo.termCode}] Đang đọc Tuần ${weekLabel} (${i + 1}/${weekOptions.length})...`, i + 1, weekOptions.length);
      }

      weekSelect.value = opt.value;
      triggerSelectChange(weekSelect);
      await waitForTableUpdate(prevHtml);

      const scheduleTable = getScheduleTable();
      const { sessions, dateRange } = scheduleTable ? parseTableWithRowspan(scheduleTable) : { sessions: [], dateRange: null };

      const optDateMatch = weekLabel.match(/(\d{2}\/\d{2}\/\d{4}\s*-\s*\d{2}\/\d{2}\/\d{4})/);
      const finalDateRange = dateRange || (optDateMatch ? optDateMatch[1] : null);

      if (sessions.length === 0) {
        skippedEmptyWeeks.push(weekLabel);
      } else {
        weeks.push({
          weekValue: opt.value,
          weekLabel,
          dateRange: finalDateRange,
          totalSessions: sessions.length,
          sessions
        });
      }
    }

    // Restore original week selection
    if (originalWeekValue) {
      weekSelect.value = originalWeekValue;
      triggerSelectChange(weekSelect);
    }

    if (weeks.length === 0) {
      throw new Error(`${semInfo.semesterLabel} hiện chưa có buổi học nào có số tiết.`);
    }

    return {
      extractedAt: new Date().toISOString(),
      semesterKey: semInfo.semesterKey,
      termCode: semInfo.termCode,
      yearText: semInfo.yearText,
      semesterLabel: semInfo.semesterLabel,
      totalWeeksWithSchedule: weeks.length,
      skippedEmptyWeeks,
      weeks
    };
  }

  // Publish detected terms/years on page load
  setTimeout(() => {
    const meta = getAvailableTermsAndYears();
    chrome.runtime.sendMessage({ action: 'VLU_SAVE_META', meta }).catch(() => {});
  }, 1500);

  // Listen for extraction requests from background.js
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.action === 'EXTRACT_VLU_SCHEDULE') {
      extractAllWeeks({
        targetTerm: msg.targetTerm || null,
        targetYear: msg.targetYear || null,
        onProgress: (message, current, total) => {
          chrome.runtime.sendMessage({
            action: 'VLU_EXTRACT_PROGRESS',
            message,
            current,
            total
          }).catch(() => {});
        }
      })
        .then((payload) => sendResponse({ ok: true, payload }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }

    if (msg && msg.action === 'GET_VLU_META') {
      sendResponse({ ok: true, meta: getAvailableTermsAndYears() });
      return true;
    }
  });

  // Inject floating HK1/HK2/HK3 + Sync bar directly on VLU Schedules page
  function injectFloatingSyncBar() {
    if (document.getElementById('studyhub-vlu-float-bar')) return;

    const meta = getAvailableTermsAndYears();
    let selectedTerm = meta.activeTerm || 'HK2';

    const bar = document.createElement('div');
    bar.id = 'studyhub-vlu-float-bar';
    Object.assign(bar.style, {
      position: 'fixed',
      bottom: '20px',
      right: '20px',
      zIndex: '999999',
      display: 'flex',
      alignItems: 'center',
      gap: '6px',
      padding: '6px 8px',
      borderRadius: '14px',
      background: '#0f172a',
      border: '1px solid #334155',
      boxShadow: '0 10px 28px rgba(15, 23, 42, 0.35)',
      fontFamily: 'system-ui, -apple-system, sans-serif'
    });

    const termBtns = [];
    const termCodes = meta.terms.length > 0 ? meta.terms.map((t) => t.code) : ['HK1', 'HK2', 'HK3'];

    const updateBtnStyles = () => {
      termBtns.forEach(({ code, el }) => {
        const isActive = code === selectedTerm;
        el.style.background = isActive ? '#4f46e5' : '#1e293b';
        el.style.color = isActive ? '#ffffff' : '#cbd5e1';
        el.style.borderColor = isActive ? '#6366f1' : '#334155';
      });
    };

    termCodes.forEach((code) => {
      const tb = document.createElement('button');
      tb.type = 'button';
      tb.textContent = code;
      Object.assign(tb.style, {
        padding: '6px 10px',
        borderRadius: '9px',
        border: '1px solid #334155',
        fontSize: '12px',
        fontWeight: '700',
        cursor: 'pointer',
        transition: 'all 0.15s'
      });
      tb.addEventListener('click', () => {
        selectedTerm = code;
        updateBtnStyles();
      });
      termBtns.push({ code, el: tb });
      bar.appendChild(tb);
    });

    updateBtnStyles();

    const syncBtn = document.createElement('button');
    syncBtn.type = 'button';
    syncBtn.textContent = '🔄 Đồng bộ StudyHub';
    Object.assign(syncBtn.style, {
      padding: '7px 14px',
      borderRadius: '9px',
      border: 'none',
      background: 'linear-gradient(135deg, #059669, #10b981)',
      color: '#ffffff',
      fontWeight: '700',
      fontSize: '12.5px',
      cursor: 'pointer',
      whiteSpace: 'nowrap'
    });

    syncBtn.addEventListener('click', async () => {
      if (syncBtn.disabled) return;
      syncBtn.disabled = true;
      syncBtn.style.opacity = '0.85';
      try {
        const payload = await extractAllWeeks({
          targetTerm: selectedTerm,
          onProgress: (message) => {
            syncBtn.textContent = `⏳ ${message}`;
          }
        });
        await chrome.runtime.sendMessage({ action: 'VLU_DIRECT_PUSH', payload });
        syncBtn.textContent = `✅ Đã đồng bộ ${payload.termCode} (${payload.totalWeeksWithSchedule} tuần)!`;
        setTimeout(() => {
          syncBtn.textContent = '🔄 Đồng bộ StudyHub';
          syncBtn.disabled = false;
          syncBtn.style.opacity = '1';
        }, 3500);
      } catch (err) {
        syncBtn.textContent = `❌ ${err.message}`;
        setTimeout(() => {
          syncBtn.textContent = '🔄 Đồng bộ StudyHub';
          syncBtn.disabled = false;
          syncBtn.style.opacity = '1';
        }, 4500);
      }
    });

    bar.appendChild(syncBtn);
    document.body.appendChild(bar);
  }

  injectFloatingSyncBar();
})();
