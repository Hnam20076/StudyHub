/**
 * StudyHub VLU Sync — Content Script for online.vlu.edu.vn/Home/Schedules
 * Features:
 * - Rowspan & Colspan-aware HTML table parser (zero column shift!)
 * - Automatic detection of week date ranges and semester label
 * - Skips empty weeks (only includes sessions containing periods / số tiết)
 * - Floating 1-click "Đồng bộ sang StudyHub" button on VLU portal
 */

(() => {
  if (window.__STUDYHUB_VLU_CONTENT_LOADED__) return;
  window.__STUDYHUB_VLU_CONTENT_LOADED__ = true;

  const MIN_WAIT_MS = 3500;
  const MAX_WAIT_MS = 9000;
  const PERIOD_REGEX = /(?:số\s*)?tiết\s*[:.]?\s*\d+(?:\s*[-–>,]\s*\d+)?/i;
  const ONLY_LABEL_REGEX = /^tiết\s*\d+$/i;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
   * Prevents column shifting when multi-period classes span multiple rows!
   */
  function parseTableWithRowspan(table) {
    const rows = [...table.querySelectorAll('tr')];
    if (rows.length < 2) return { sessions: [], dateRange: null };

    // Build 2D occupancy matrix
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

    // Header row (column 0 is period/shift label, columns 1..7 are Thứ 2..Chủ nhật)
    const headerRow = grid[0] || [];
    const headerTexts = headerRow.map((entry) => (entry ? entry.cell.innerText.normalize('NFC').trim() : ''));

    // Try extracting exact week date range from headers (e.g. "Thứ 2 (11/01/2027)" .. "Chủ nhật (17/01/2027)")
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

  function detectSemesterLabel() {
    const yearEl = document.querySelector('#YearStudy, select[name="YearStudy"], select[id*="Year" i]');
    const termEl = document.querySelector('#TermID, select[name="TermID"], select[id*="Term" i]');
    const yearText = yearEl && yearEl.selectedOptions[0] ? yearEl.selectedOptions[0].text.trim() : '';
    const termText = termEl && termEl.selectedOptions[0] ? termEl.selectedOptions[0].text.trim() : '';
    if (termText && yearText) return `${termText} • ${yearText}`;
    return termText || yearText || 'Học kỳ 2 • 2026-2027';
  }

  async function extractAllWeeks(onProgress) {
    const weekSelect =
      document.querySelector('#Week, select[name="Week"], select[id*="Week" i]') ||
      [...document.querySelectorAll('select')].find((s) =>
        [...s.options].some((o) => /tuần|week|\d{2}\/\d{2}\/\d{4}/i.test(o.text))
      );

    if (!weekSelect) {
      throw new Error('Không tìm thấy danh sách Tuần học trên trang VLU.');
    }

    const weekOptions = [...weekSelect.options].filter((o) => o.value && o.value.trim() !== '');
    const originalWeekValue = weekSelect.value;
    const semesterLabel = detectSemesterLabel();
    const weeks = [];
    const skippedEmptyWeeks = [];

    for (let i = 0; i < weekOptions.length; i++) {
      const opt = weekOptions[i];
      const weekLabel = opt.text.trim();
      const prevTable = getScheduleTable();
      const prevHtml = prevTable ? prevTable.innerHTML : '';

      if (onProgress) {
        onProgress(`Đang đọc Tuần ${weekLabel} (${i + 1}/${weekOptions.length})...`, i + 1, weekOptions.length);
      }

      weekSelect.value = opt.value;
      weekSelect.dispatchEvent(new Event('change', { bubbles: true }));
      if (window.jQuery) {
        window.jQuery(weekSelect).trigger('change');
      }

      await waitForTableUpdate(prevHtml);

      const scheduleTable = getScheduleTable();
      const { sessions, dateRange } = scheduleTable ? parseTableWithRowspan(scheduleTable) : { sessions: [], dateRange: null };

      // Also check if option text itself contains a date range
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

    // Restore user's previously selected week
    if (originalWeekValue) {
      weekSelect.value = originalWeekValue;
      weekSelect.dispatchEvent(new Event('change', { bubbles: true }));
    }

    return {
      extractedAt: new Date().toISOString(),
      semesterLabel,
      totalWeeksWithSchedule: weeks.length,
      skippedEmptyWeeks,
      weeks
    };
  }

  // Listen for extraction requests from background.js
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.action === 'EXTRACT_VLU_SCHEDULE') {
      extractAllWeeks((message, current, total) => {
        chrome.runtime.sendMessage({
          action: 'VLU_EXTRACT_PROGRESS',
          message,
          current,
          total
        }).catch(() => {});
      })
        .then((payload) => sendResponse({ ok: true, payload }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true; // Keep message channel open for async response
    }
  });

  // Inject floating "Đồng bộ sang StudyHub" button directly on VLU Schedules page
  function injectFloatingSyncButton() {
    if (document.getElementById('studyhub-vlu-float-btn')) return;

    const btn = document.createElement('button');
    btn.id = 'studyhub-vlu-float-btn';
    btn.type = 'button';
    btn.textContent = '🔄 Đồng bộ sang StudyHub';
    Object.assign(btn.style, {
      position: 'fixed',
      bottom: '20px',
      right: '20px',
      zIndex: '999999',
      padding: '10px 16px',
      borderRadius: '12px',
      border: 'none',
      background: 'linear-gradient(135deg, #4f46e5, #059669)',
      color: '#ffffff',
      fontWeight: '700',
      fontSize: '13px',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      boxShadow: '0 8px 24px rgba(15, 23, 42, 0.25)',
      cursor: 'pointer'
    });

    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      btn.style.opacity = '0.85';
      try {
        const payload = await extractAllWeeks((message) => {
          btn.textContent = `⏳ ${message}`;
        });
        await chrome.runtime.sendMessage({ action: 'VLU_DIRECT_PUSH', payload });
        btn.textContent = `✅ Đã đồng bộ ${payload.totalWeeksWithSchedule} tuần sang StudyHub!`;
        setTimeout(() => {
          btn.textContent = '🔄 Đồng bộ sang StudyHub';
          btn.disabled = false;
          btn.style.opacity = '1';
        }, 3500);
      } catch (err) {
        btn.textContent = `❌ Lỗi: ${err.message}`;
        setTimeout(() => {
          btn.textContent = '🔄 Đồng bộ sang StudyHub';
          btn.disabled = false;
          btn.style.opacity = '1';
        }, 4000);
      }
    });

    document.body.appendChild(btn);
  }

  injectFloatingSyncButton();
})();
