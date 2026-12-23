/**
 * SL전자 생산팀 - 3M 이동물동 · CKD 발주 · 데일리 Live 이탈 감지 & 총재고(Q열) 현황판
 *
 * [핵심 규칙]
 * 1. 각 품번(B열 P/NO)별 월간 CKD 발주수량(12월, 1월, 2월)을 수동 입력할 수 있습니다.
 * 2. 수동으로 다음 발주수량을 바꾸기 전까지는:
 *    - 수동 입력된 품번·월: 입력된 CKD 발주수량을 계속 고정 유지 (새 엑셀 업로드 시에도 유지)
 *    - 미입력 품번·월: 자동으로 3개월 이동물동 수량을 유지
 */

const DATA_URL = './data/psi-data.json';
const CKD_JSON_URL = './data/ckd-orders.json';
const LS_CKD_KEY = 'sl_psi_ckd_overrides_v1';
const LS_THEME_KEY = 'sl_psi_theme_v1';

// 하방 급감 이탈에서 제외할 품번 목록 (필요 시 여기에 품번 추가/삭제)
const DROP_EXCLUDED_PNS = new Set([
  'EAQ61400808',
  'EAQ61400814',
]);

let rawDataset = { meta: {}, dates: [], items: [] };
let monthLabels = { m12: '12월', m01: '1월', m02: '2월' };

// 품번별 수동 CKD 발주수량 저장소: { [pn]: { m12?: number, m01?: number, m02?: number, updatedAt?: string } }
let ckdOverrides = {};

const state = {
  threshold: 0.30,
  compareBase: 'CKD',   // 'CKD' = CKD발주수량 기준(미입력시 3M물동 동일) | '3M' = 순수 3M물동 기준
  useRatioAdj: false,   // false = 원수량(엑셀 R·Q열 직결) | true = 발주비율(D열) 반영
  statusFilter: 'ALL',  // ALL | SURGE | UNPLANNED | DROP | STOCKOUT | CKD_MANUAL
  catFilter: 'ALL',
  lineFilter: 'ALL',
  search: '',
  sortBy: 'PCT_ABS',
  selectedPn: 'EAD63647033',
};

const fmt = (n) => Math.round(Number(n) || 0).toLocaleString('ko-KR');
const fmtSigned = (n) => {
  const r = Math.round(Number(n) || 0);
  if (r > 0) return '+' + r.toLocaleString('ko-KR');
  if (r < 0) return '−' + Math.abs(r).toLocaleString('ko-KR');
  return '0';
};

/* =========================================================================
 * 1. 초기화 및 CKD 오버라이드 로드/저장
 * ========================================================================= */
function initTheme() {
  const saved = localStorage.getItem(LS_THEME_KEY);
  if (saved === 'dark') {
    document.documentElement.setAttribute('data-theme', 'dark');
    document.getElementById('themeToggleBtn').textContent = '라이트모드';
  }
}

function toggleTheme() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  if (isDark) {
    document.documentElement.removeAttribute('data-theme');
    localStorage.setItem(LS_THEME_KEY, 'light');
    document.getElementById('themeToggleBtn').textContent = '다크모드';
  } else {
    document.documentElement.setAttribute('data-theme', 'dark');
    localStorage.setItem(LS_THEME_KEY, 'dark');
    document.getElementById('themeToggleBtn').textContent = '라이트모드';
  }
  renderAll();
}

function saveLocalCkdOverrides() {
  try {
    localStorage.setItem(LS_CKD_KEY, JSON.stringify(ckdOverrides));
  } catch (e) {
    console.warn('localStorage 저장 실패:', e);
  }
}

function setManualCkd(pn, monthKey, rawValue) {
  const trimmed = String(rawValue ?? '').trim();
  if (trimmed === '') {
    // 빈 값 입력 시 해당 월 수동고정 해제 -> 3M 물동수량 자동 유지로 복귀
    if (ckdOverrides[pn]) {
      delete ckdOverrides[pn][monthKey];
      if (!hasAnyManualMonth(ckdOverrides[pn])) {
        delete ckdOverrides[pn];
      }
    }
  } else {
    const numVal = Math.max(0, Math.round(Number(trimmed.replace(/,/g, ''))));
    if (!Number.isFinite(numVal)) return;
    if (!ckdOverrides[pn]) ckdOverrides[pn] = {};
    ckdOverrides[pn][monthKey] = numVal;
    ckdOverrides[pn].updatedAt = new Date().toISOString().slice(0, 10);
  }
  saveLocalCkdOverrides();
  renderAll();
}

function resetPnCkd(pn, monthKey = null) {
  if (!ckdOverrides[pn]) return;
  if (monthKey) {
    delete ckdOverrides[pn][monthKey];
    if (!hasAnyManualMonth(ckdOverrides[pn])) delete ckdOverrides[pn];
  } else {
    delete ckdOverrides[pn];
  }
  saveLocalCkdOverrides();
  renderAll();
}

function hasAnyManualMonth(entry) {
  if (!entry) return false;
  return ['m12', 'm01', 'm02'].some((k) => typeof entry[k] === 'number' && Number.isFinite(entry[k]));
}

async function bootstrap() {
  initTheme();
  try {
    const [psiRes, ckdRes] = await Promise.all([
      fetch(`${DATA_URL}?t=${Date.now()}`, { cache: 'no-store' }),
      fetch(`${CKD_JSON_URL}?t=${Date.now()}`, { cache: 'no-store' }).catch(() => null),
    ]);

    if (!psiRes.ok) throw new Error(`데이터 로드 실패 (HTTP ${psiRes.status})`);
    rawDataset = await psiRes.json();

    let repoOverrides = {};
    if (ckdRes && ckdRes.ok) {
      const ckdPayload = await ckdRes.json();
      if (ckdPayload.monthLabels) monthLabels = { ...monthLabels, ...ckdPayload.monthLabels };
      repoOverrides = ckdPayload.overrides || {};
    }

    let localOverrides = {};
    try {
      localOverrides = JSON.parse(localStorage.getItem(LS_CKD_KEY) || '{}') || {};
    } catch {
      localOverrides = {};
    }

    // GitHub ckd-orders.json 기본값 위에 브라우저 수동입력값 병합
    ckdOverrides = { ...repoOverrides };
    Object.entries(localOverrides).forEach(([pn, obj]) => {
      if (hasAnyManualMonth(obj)) {
        ckdOverrides[pn] = { ...(ckdOverrides[pn] || {}), ...obj };
      }
    });

    populateLineOptions();
    renderAll();
  } catch (err) {
    document.getElementById('loadedFilesBadge').textContent = `데이터 로드 오류: ${err.message}`;
  }
}

/* =========================================================================
 * 2. 품번별 3M 물동 · CKD 발주(미입력시 물동유지) · Live 이탈 · 재고소진일 계산
 * ========================================================================= */
function computeItems() {
  const th = state.threshold;
  const adj = state.useRatioAdj;

  // 현재 31일 창(예: 12/23~01/22 -> 당월 9일, 익월 22일) 비중 자동 계산
  const dates = rawDataset.dates || [];
  const totalDays = dates.length || 31;
  const firstMonth = dates[0]?.month ?? 12;
  const m1Days = dates.filter((d) => d.month === firstMonth).length || 9;
  const m2Days = Math.max(0, totalDays - m1Days);
  const w1 = m1Days / totalDays;
  const w2 = m2Days / totalDays;

  return (rawDataset.items || []).map((it) => {
    const factor = adj && it.in3m && it.ratio > 0 ? it.ratio : 1;

    // 3M 이동물동 월별 수량
    const f12 = adj ? it.m12a : it.m12;
    const f01 = adj ? it.m01a : it.m01;
    const f02 = adj ? it.m02a : it.m02;
    const forecast31 = Math.round(f12 * w1 + f01 * w2);

    // CKD 발주수량: 수동 입력값이 있으면 고정 유지, 없으면 3M 물동수량 유지!
    const ov = ckdOverrides[it.pn] || {};
    const man12 = typeof ov.m12 === 'number' && Number.isFinite(ov.m12);
    const man01 = typeof ov.m01 === 'number' && Number.isFinite(ov.m01);
    const man02 = typeof ov.m02 === 'number' && Number.isFinite(ov.m02);
    const isCkdManual = man12 || man01 || man02;

    const ckd12 = man12 ? ov.m12 : f12;
    const ckd01 = man01 ? ov.m01 : f01;
    const ckd02 = man02 ? ov.m02 : f02;
    const ckd31 = Math.round(ckd12 * w1 + ckd01 * w2);

    // 이탈 비교 기준 (CKD 발주 기준 or 순수 3M 물동 기준)
    const activeBase31 = state.compareBase === 'CKD' ? ckd31 : forecast31;
    const live31 = Math.round((it.r || 0) * factor);
    const stockQ = Math.round(it.q || 0);

    const diff = live31 - activeBase31;
    const pct = activeBase31 > 0 ? diff / activeBase31 : (live31 > 0 ? 9.99 : 0);

    const isDropExcluded = DROP_EXCLUDED_PNS.has(it.pn);
    let status = 'NORMAL';
    if (activeBase31 === 0 && live31 > 0) {
      status = 'UNPLANNED';
    } else if (activeBase31 > 0 && pct >= th) {
      status = 'SURGE';
    } else if (activeBase31 > 0 && pct <= -th) {
      status = isDropExcluded ? 'DROP_EXCLUDED' : 'DROP';
    }

    const balance = stockQ - live31;
    const isStockout = live31 > 0 && balance < 0;

    let rem = stockQ;
    let stockoutIdx = -1;
    const dailyScaled = (it.d || []).map((v, idx) => {
      const dv = Math.round(v * factor);
      rem -= dv;
      if (stockoutIdx === -1 && dv > 0 && rem < 0) {
        stockoutIdx = idx;
      }
      return dv;
    });
    if (stockQ <= 0 && live31 > 0 && stockoutIdx === -1) {
      stockoutIdx = dailyScaled.findIndex((v) => v > 0);
    }

    return {
      ...it,
      factor,
      f12, f01, f02,
      forecast31,
      ckd12, ckd01, ckd02,
      man12, man01, man02,
      isCkdManual,
      ckd31,
      activeBase31,
      live31,
      stockQ,
      diff,
      absDiff: Math.abs(diff),
      pct,
      status,
      balance,
      isStockout,
      stockoutIdx,
      dailyScaled,
    };
  });
}

/* =========================================================================
 * 3. 전체 화면 렌더링
 * ========================================================================= */
function populateLineOptions() {
  const sel = document.getElementById('lineSelect');
  const lines = new Set();
  (rawDataset.items || []).forEach((it) => (it.lines || []).forEach((l) => { if (l) lines.add(l); }));
  const sorted = Array.from(lines).sort();
  sel.innerHTML = `<option value="ALL">전체 LINE (A열)</option>` +
    sorted.map((l) => `<option value="${l}">${l} 라인</option>`).join('');
}

function renderAll() {
  const all = computeItems();
  const thPct = Math.round(state.threshold * 100);

  if (rawDataset.meta?.f1Name) {
    document.getElementById('loadedFilesBadge').textContent =
      `실데이터: ${rawDataset.meta.f1Name} × ${rawDataset.meta.f2Name} (${rawDataset.meta.horizon || '31일'})`;
  }

  const surges = all.filter((x) => x.status === 'SURGE');
  const unplanned = all.filter((x) => x.status === 'UNPLANNED');
  const drops = all.filter((x) => x.status === 'DROP');
  const stockouts = all.filter((x) => x.isStockout);
  const urgentD7 = stockouts.filter((x) => x.stockoutIdx >= 0 && x.stockoutIdx <= 6);
  const manualCkds = all.filter((x) => x.isCkdManual);

  const sumBase = all.reduce((s, x) => s + x.activeBase31, 0);
  const sumLive = all.reduce((s, x) => s + x.live31, 0);
  const sumSurgeDiff = surges.reduce((s, x) => s + x.diff, 0);
  const sumUnplanned = unplanned.reduce((s, x) => s + x.live31, 0);
  const sumDropDiff = drops.reduce((s, x) => s + x.diff, 0);
  const sumShortage = stockouts.reduce((s, x) => s + x.balance, 0);

  const baseLabel = state.compareBase === 'CKD' ? 'CKD기준' : '3M기준';
  document.getElementById('kpiAllCount').textContent = `${fmt(all.length)}개`;
  document.getElementById('kpiAllSub').textContent = `${baseLabel} ${fmt(sumBase)} → Live ${fmt(sumLive)}`;

  document.getElementById('kpiSurgeThresh').textContent = `+${thPct}%↑`;
  document.getElementById('kpiSurgeCount').textContent = `${fmt(surges.length)}개`;
  document.getElementById('kpiSurgeSub').textContent = `초과 +${fmt(sumSurgeDiff)}개 (잔업·특근)`;

  document.getElementById('kpiUnplannedCount').textContent = `${fmt(unplanned.length)}개`;
  document.getElementById('kpiUnplannedSub').textContent = `돌발 Live +${fmt(sumUnplanned)}개`;

  document.getElementById('kpiDropThresh').textContent = `-${thPct}%↓`;
  document.getElementById('kpiDropCount').textContent = `${fmt(drops.length)}개`;
  document.getElementById('kpiDropSub').textContent = `감량 ${fmtSigned(sumDropDiff)}개 (체화위험)`;

  document.getElementById('kpiStockoutCount').textContent = `${fmt(stockouts.length)}개`;
  document.getElementById('kpiUrgentD7').textContent = `7일내 ${fmt(urgentD7.length)}건`;
  document.getElementById('kpiStockoutSub').textContent = `부족합계 ${fmtSigned(sumShortage)}개`;

  document.getElementById('kpiCkdManualCount').textContent = `${fmt(manualCkds.length)}개`;
  document.getElementById('manualCkdCountTop').textContent = String(manualCkds.length);
  document.getElementById('kpiCkdManualSub').textContent =
    manualCkds.length > 0
      ? `수동고정 ${fmt(manualCkds.length)}건 · 나머지 물동유지`
      : `전 품번 3M 물동수량 자동 유지 중`;

  document.querySelectorAll('[data-status-filter]').forEach((card) => {
    const f = card.getAttribute('data-status-filter');
    card.classList.toggle('active-card', f === state.statusFilter);
  });

  // 필터링
  const filtered = all.filter((x) => {
    if (state.statusFilter === 'SURGE' && x.status !== 'SURGE') return false;
    if (state.statusFilter === 'UNPLANNED' && x.status !== 'UNPLANNED') return false;
    if (state.statusFilter === 'DROP' && x.status !== 'DROP') return false;
    if (state.statusFilter === 'STOCKOUT' && !x.isStockout) return false;
    if (state.statusFilter === 'CKD_MANUAL' && !x.isCkdManual) return false;
    if (state.catFilter !== 'ALL' && x.cat !== state.catFilter) return false;
    if (state.lineFilter !== 'ALL' && !(x.lines || []).includes(state.lineFilter)) return false;
    if (state.search) {
      const q = state.search.toUpperCase();
      const hay = `${x.pn} ${x.model} ${x.part} ${x.proj} ${(x.lines || []).join(' ')}`.toUpperCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  // 정렬 (기본: 퍼센테이지 % 순)
  filtered.sort((a, b) => {
    const pctAbsOf = (x) => (x.status === 'DROP_EXCLUDED' ? 0 : Math.abs(x.pct));
    switch (state.sortBy) {
      case 'SURGE_PCT': {
        const d = b.pct - a.pct;
        return Math.abs(d) > 1e-6 ? d : b.diff - a.diff;
      }
      case 'DROP_PCT': {
        const d = a.pct - b.pct;
        return Math.abs(d) > 1e-6 ? d : a.diff - b.diff;
      }
      case 'ABS_DIFF':
        return b.absDiff - a.absDiff;
      case 'SHORTAGE':
        return a.balance - b.balance;
      case 'DDAY': {
        const da = a.stockoutIdx === -1 ? 999 : a.stockoutIdx;
        const db = b.stockoutIdx === -1 ? 999 : b.stockoutIdx;
        return da !== db ? da - db : a.balance - b.balance;
      }
      case 'CKD_MANUAL': {
        if (a.isCkdManual !== b.isCkdManual) return a.isCkdManual ? -1 : 1;
        return pctAbsOf(b) - pctAbsOf(a) || b.absDiff - a.absDiff;
      }
      case 'PCT_ABS':
      default: {
        const d = pctAbsOf(b) - pctAbsOf(a);
        return Math.abs(d) > 1e-6 ? d : b.absDiff - a.absDiff;
      }
    }
  });

  document.getElementById('filteredCountLabel').textContent = `조건 일치 ${fmt(filtered.length)}건`;

  let selectedItem = all.find((x) => x.pn === state.selectedPn);
  if (!selectedItem && filtered.length > 0) {
    selectedItem = filtered[0];
    state.selectedPn = selectedItem.pn;
  } else if (!selectedItem && all.length > 0) {
    selectedItem = all[0];
    state.selectedPn = selectedItem.pn;
  }

  renderPnList(filtered);
  if (selectedItem) {
    renderDetailInspector(selectedItem);
  }
}

function renderPnList(list) {
  const container = document.getElementById('pnListContainer');
  if (!list.length) {
    container.innerHTML = `<div style="padding: 36px 16px; text-align: center; color: var(--text-muted);">조건에 일치하는 품번이 없습니다.</div>`;
    return;
  }

  const maxAbsDiff = Math.max(1000, ...list.slice(0, 50).map((x) => x.absDiff));

  container.innerHTML = list.map((x) => {
    const isSel = x.pn === state.selectedPn;
    let badgeHtml = '';
    if (x.status === 'SURGE') {
      badgeHtml = `<span class="badge badge-error mono">▲ +${Math.round(x.pct * 100)}%</span>`;
    } else if (x.status === 'UNPLANNED') {
      badgeHtml = `<span class="badge badge-warning mono">⚡ 돌발</span>`;
    } else if (x.status === 'DROP') {
      badgeHtml = `<span class="badge badge-drop mono">▼ ${Math.round(x.pct * 100)}%</span>`;
    } else if (x.status === 'DROP_EXCLUDED') {
      badgeHtml = `<span class="badge badge-neutral mono">하방제외</span>`;
    } else {
      const sp = x.activeBase31 > 0 ? `${x.pct >= 0 ? '+' : ''}${Math.round(x.pct * 100)}%` : '0%';
      badgeHtml = `<span class="badge badge-neutral mono">${sp}</span>`;
    }

    let stockSub = '';
    if (x.isStockout) {
      if (x.stockoutIdx >= 0 && x.stockoutIdx <= 6) {
        const dLbl = rawDataset.dates[x.stockoutIdx]?.label || `D+${x.stockoutIdx}`;
        stockSub = `<span class="mono" style="color: var(--error); font-weight: 700; font-size: 11px;">${dLbl}결품</span>`;
      } else {
        stockSub = `<span class="mono" style="color: var(--error); font-size: 11px;">${fmtSigned(x.balance)}</span>`;
      }
    } else if (x.status === 'DROP' && x.stockQ > x.live31 * 1.5 && x.stockQ > 1000) {
      stockSub = `<span class="mono" style="color: var(--drop); font-size: 11px;">과잉재고</span>`;
    } else {
      stockSub = `<span class="mono" style="color: var(--text-muted); font-size: 11px;">충분</span>`;
    }

    const useQtyBar = state.sortBy === 'ABS_DIFF';
    const barRatio = useQtyBar
      ? Math.min(1, Math.sqrt(x.absDiff / maxAbsDiff))
      : Math.min(1, Math.abs(x.pct) / 2.0);
    const halfPct = Math.round(barRatio * 50);
    const isPos = x.diff >= 0;
    const barColor = x.status === 'UNPLANNED'
      ? 'var(--warning)'
      : (x.status === 'DROP_EXCLUDED'
        ? 'var(--text-muted)'
        : (isPos ? (x.status === 'SURGE' ? 'var(--error)' : 'var(--text-muted)') : 'var(--drop)'));

    const lineText = (x.lines && x.lines.length) ? x.lines.join(',') : '미배정';
    const ratioNote = (x.in3m && x.ratio > 0 && x.ratio !== 1) ? ` · ${Math.round(x.ratio * 100)}%` : '';

    return `
      <div class="pn-row ${isSel ? 'active-row' : ''}" data-pn="${x.pn}">
        <div class="truncate">
          <div class="mono truncate" style="font-weight: 800; font-size: 12.5px;">${x.pn}</div>
          <div class="truncate" style="font-size: 11px; color: var(--text-muted);">${lineText} · ${x.model !== '0' ? x.model : x.cat}${ratioNote}</div>
        </div>

        <div class="text-right mono">
          <div style="font-weight: 600;">${fmt(x.forecast31)}</div>
          <div style="font-size: 10.5px; color: var(--text-muted);">31일환산</div>
        </div>

        <div class="text-right">
          <button type="button" class="ckd-cell-btn mono ${x.isCkdManual ? 'is-manual' : ''}" data-focus-ckd="${x.pn}" title="클릭하여 우측 월별 CKD 발주수량 입력">
            <span style="font-weight: 800; color: ${x.isCkdManual ? 'var(--ckd)' : 'var(--text)'};">${fmt(x.ckd31)}</span>
            <span style="font-size: 10.5px; color: ${x.isCkdManual ? 'var(--ckd)' : 'var(--text-muted)'};">
              ${x.isCkdManual ? '📌 수동고정' : '물동유지 ✎'}
            </span>
          </button>
        </div>

        <div class="text-right mono">
          <div style="font-weight: 800;">${fmt(x.live31)}</div>
          <div style="font-size: 10.5px; color: var(--text-muted);">R열 합계</div>
        </div>

        <div style="display: flex; flex-direction: column; align-items: center; gap: 3px; padding: 0 3px;">
          ${badgeHtml}
          <div class="diverge-track">
            <div class="diverge-zero"></div>
            ${isPos
              ? `<div class="diverge-fill" style="left: 50%; width: ${halfPct}%; background: ${barColor};"></div>`
              : `<div class="diverge-fill" style="left: ${50 - halfPct}%; width: ${halfPct}%; background: ${barColor};"></div>`
            }
          </div>
          <div class="mono" style="font-size: 11px; font-weight: 700; color: ${isPos ? (x.status === 'SURGE' || x.status === 'UNPLANNED' ? 'var(--error)' : 'var(--text-muted)') : 'var(--drop)'};">
            ${fmtSigned(x.diff)}개
          </div>
        </div>

        <div class="text-right mono">
          <div style="font-weight: 700;">${fmt(x.stockQ)}</div>
          <div>${stockSub}</div>
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('.pn-row').forEach((rowEl) => {
    rowEl.addEventListener('click', (e) => {
      const focusBtn = e.target.closest('[data-focus-ckd]');
      state.selectedPn = rowEl.getAttribute('data-pn');
      renderAll();
      if (focusBtn) {
        const firstInp = document.querySelector('#ckdMonthInputs input[data-month-key="m12"]');
        if (firstInp) {
          firstInp.focus();
          firstInp.select();
        }
      }
    });
  });
}

/* =========================================================================
 * 4. 선택 품번 상세 패널 (월별 CKD 발주 입력 + 일별 소진 차트 + 주간 워터폴)
 * ========================================================================= */
function renderDetailInspector(item) {
  document.getElementById('detailPnTitle').textContent = item.pn;
  const lineStr = (item.lines && item.lines.length) ? item.lines.join(', ') : '미배정';
  const ratioStr = item.in3m ? `발주비율 ${Math.round(item.ratio * 100)}%` : '3M 미등록';
  document.getElementById('detailMetaBadges').textContent =
    `LINE: ${lineStr} · ${item.cat} (${item.model} / ${item.part}) · ${ratioStr}`;

  const badge = document.getElementById('detailStatusBadge');
  const summary = document.getElementById('detailAlertSummary');
  const baseName = state.compareBase === 'CKD'
    ? (item.isCkdManual ? '수동 CKD 발주기준' : 'CKD 발주기준(3M물동 유지)')
    : '3M 이동물동 기준';

  if (item.status === 'SURGE') {
    badge.className = 'badge badge-error';
    badge.textContent = `▲ 상방 급등 (+${Math.round(item.pct * 100)}%)`;
    summary.textContent = `${baseName}(${fmt(item.activeBase31)}개) 대비 데일리 Live 계획이 +${fmt(item.diff)}개 초과 편성되었습니다. CKD 긴급 입하·잔업·특근 점검이 필요합니다.`;
  } else if (item.status === 'UNPLANNED') {
    badge.className = 'badge badge-warning';
    badge.textContent = '⚡ 무계획 돌발 편성';
    summary.textContent = `${baseName}이 0개인 상태에서 데일리 Live 계획에 ${fmt(item.live31)}개가 돌발 잡혔습니다.`;
  } else if (item.status === 'DROP') {
    badge.className = 'badge badge-drop';
    badge.textContent = `▼ 하방 급감 (${Math.round(item.pct * 100)}%)`;
    summary.textContent = `${baseName}(${fmt(item.activeBase31)}개) 대비 데일리 Live 계획이 ${fmtSigned(item.diff)}개 급감했습니다. 기발주 CKD 및 보유재고(${fmt(item.stockQ)}개) 과잉·체화 위험이 있습니다.`;
  } else if (item.status === 'DROP_EXCLUDED') {
    badge.className = 'badge badge-neutral';
    badge.textContent = `하방 급감 제외 품번 (${Math.round(item.pct * 100)}%)`;
    summary.textContent = `하방 급감 이탈 경보 제외 대상 품번(DROP_EXCLUDED_PNS)으로 설정되어 하방 급감 집계에서 제외됩니다.`;
  } else {
    badge.className = 'badge badge-success';
    badge.textContent = `✓ 정상 범위 (${item.pct >= 0 ? '+' : ''}${Math.round(item.pct * 100)}%)`;
    summary.textContent = `${baseName} 허용 범위(±${Math.round(state.threshold * 100)}%) 내에서 안정적으로 운영 중입니다.`;
  }

  const pill = document.getElementById('detailStockoutPill');
  if (item.isStockout) {
    const dday = item.stockoutIdx >= 0
      ? `${rawDataset.dates[item.stockoutIdx]?.label}(D+${item.stockoutIdx}일) 재고소진`
      : '기간 내 재고부족';
    pill.className = 'badge badge-error mono';
    pill.textContent = `🚨 ${dday} (${fmtSigned(item.balance)}개)`;
  } else {
    pill.className = 'badge badge-success mono';
    pill.textContent = `✓ 총재고 커버 가능 (여유 +${fmt(item.balance)}개)`;
  }

  // 월별 CKD 발주수량 3칸 입력 UI 렌더링 (12월 / 1월 / 2월)
  const monthSpecs = [
    { key: 'm12', label: monthLabels.m12 || '12월', ckdVal: item.ckd12, fVal: item.f12, isMan: item.man12 },
    { key: 'm01', label: monthLabels.m01 || '1월', ckdVal: item.ckd01, fVal: item.f01, isMan: item.man01 },
    { key: 'm02', label: monthLabels.m02 || '2월', ckdVal: item.ckd02, fVal: item.f02, isMan: item.man02 },
  ];

  const ckdBox = document.getElementById('ckdMonthInputs');
  ckdBox.innerHTML = monthSpecs.map((m) => `
    <div class="ckd-month-card ${m.isMan ? 'manual-locked' : ''}">
      <div style="display: flex; align-items: center; justify-content: space-between; font-size: 11.5px;">
        <span style="font-weight: 700;">${m.label} CKD 발주수량</span>
        <span class="badge ${m.isMan ? 'badge-ckd' : 'badge-neutral'}" style="font-size: 10.5px; padding: 1px 6px;">
          ${m.isMan ? '📌 수동고정' : '물동수량 유지'}
        </span>
      </div>
      <div class="ckd-input-row">
        <input type="number" min="0" step="1" data-month-key="${m.key}" value="${Math.round(m.ckdVal)}"
          class="ckd-num-input mono" aria-label="${m.label} CKD 발주수량" />
        ${m.isMan ? `<button type="button" class="mini-reset-btn" data-reset-month="${m.key}" title="3M 물동수량으로 복원">↺ 복원</button>` : ''}
      </div>
      <div class="mono" style="font-size: 11px; color: var(--text-muted); display: flex; justify-content: space-between;">
        <span>3M ${m.label} 물동: ${fmt(m.fVal)}개</span>
        ${m.isMan ? `<span style="color: var(--ckd); font-weight: 700;">(${fmtSigned(m.ckdVal - m.fVal)})</span>` : ''}
      </div>
    </div>
  `).join('');

  ckdBox.querySelectorAll('input[data-month-key]').forEach((inp) => {
    const mKey = inp.getAttribute('data-month-key');
    inp.addEventListener('change', () => {
      setManualCkd(item.pn, mKey, inp.value);
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        setManualCkd(item.pn, mKey, inp.value);
      }
    });
  });

  ckdBox.querySelectorAll('button[data-reset-month]').forEach((btn) => {
    btn.addEventListener('click', () => {
      resetPnCkd(item.pn, btn.getAttribute('data-reset-month'));
    });
  });

  document.getElementById('resetCurrentPnCkdBtn').onclick = () => resetPnCkd(item.pn);

  // 하단 4개 핵심 지표 카드
  document.getElementById('det3mVal').textContent = `${fmt(item.forecast31)}개`;
  document.getElementById('det3mSub').textContent =
    `${monthLabels.m12} ${fmt(item.f12)} · ${monthLabels.m01} ${fmt(item.f01)} · ${monthLabels.m02} ${fmt(item.f02)}`;

  document.getElementById('detCkdVal').textContent = `${fmt(item.ckd31)}개`;
  document.getElementById('detCkdSub').textContent = item.isCkdManual
    ? `📌 수동고정 (3M 대비 ${fmtSigned(item.ckd31 - item.forecast31)}개)`
    : '3M 물동수량 자동 유지 중';

  const activeDays = item.dailyScaled.filter((v) => v > 0).length;
  const maxDaily = Math.max(0, ...item.dailyScaled);
  document.getElementById('detLiveVal').textContent = `${fmt(item.live31)}개`;
  document.getElementById('detLiveSub').textContent = `가동 ${activeDays}일 · 일최대 ${fmt(maxDaily)}개`;

  document.getElementById('detStockVal').textContent = `${fmt(item.stockQ)}개`;
  const balEl = document.getElementById('detBalanceSub');
  balEl.textContent = `과부족(Q−Live): ${fmtSigned(item.balance)}개`;
  balEl.style.color = item.balance < 0 ? 'var(--error)' : 'var(--success)';
  balEl.style.fontWeight = '700';

  document.getElementById('detPipeOvs').textContent =
    `해외법인(필리핀·베트남): 선적중 ${fmt(item.sho)}개 / 발주잔량 ${fmt(item.poo)}개`;
  document.getElementById('detPipeDom').textContent =
    `국내·외주(서초·한화·협력사): 선적중 ${fmt(item.shd)}개 / 발주잔량 ${fmt(item.pod)}개`;

  renderDailyChart(item);
  renderPnWaterfall(item);
}

/* =========================================================================
 * 5. 차트 1(일자별 Live + CKD/3M 기준선 + 총재고 소진) & 차트 2(주간 워터폴)
 * ========================================================================= */
function renderDailyChart(item) {
  const svg = document.getElementById('dailyChartSvg');
  const dates = rawDataset.dates || [];
  const n = dates.length || 31;
  const W = 740, H = 250;
  const padL = 46, padR = 48, padT = 26, padB = 44;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const dailyAvg3m = item.forecast31 / n;
  const dailyAvgCkd = item.ckd31 / n;
  const activeAvg = item.activeBase31 / n;
  const upperBand = activeAvg * (1 + state.threshold);
  const maxBar = Math.max(10, dailyAvg3m * 1.35, dailyAvgCkd * 1.35, ...item.dailyScaled) * 1.15;

  let rem = item.stockQ;
  const remSeries = item.dailyScaled.map((dv) => {
    rem -= dv;
    return rem;
  });
  const maxStock = Math.max(10, item.stockQ, ...remSeries) * 1.1;
  const minStock = Math.min(0, ...remSeries);
  const stockSpan = Math.max(10, maxStock - minStock);

  const yBar = (v) => padT + plotH - (Math.max(0, v) / maxBar) * plotH;
  const yStock = (v) => padT + plotH - ((v - minStock) / stockSpan) * plotH;
  const colW = plotW / n;
  const barW = Math.max(6, colW * 0.64);

  let html = '';

  for (let g = 0; g <= 3; g++) {
    const val = (maxBar / 3) * g;
    const gy = yBar(val);
    html += `
      <line x1="${padL}" y1="${gy}" x2="${W - padR}" y2="${gy}" stroke="var(--border)" stroke-width="1" />
      <text x="${padL - 6}" y="${gy + 4}" text-anchor="end" font-size="11.5" fill="var(--text-muted)">${fmt(val)}</text>
    `;
  }

  if (minStock < 0) {
    const zy = yStock(0);
    html += `<line x1="${padL}" y1="${zy}" x2="${W - padR}" y2="${zy}" stroke="var(--error)" stroke-opacity="0.35" stroke-width="1" stroke-dasharray="2 2" />`;
  }

  // 3M 일평균 점선
  if (dailyAvg3m > 0) {
    const y3m = yBar(dailyAvg3m);
    html += `
      <line x1="${padL}" y1="${y3m}" x2="${W - padR}" y2="${y3m}" stroke="var(--warning)" stroke-width="1.5" stroke-dasharray="5 3" />
      <text x="${padL + 6}" y="${Math.max(13, y3m - 4)}" font-size="11.5" font-weight="700" fill="var(--warning)">
        3M 일평균 (${fmt(dailyAvg3m)}/일)
      </text>
    `;
  }

  // 수동 CKD 입력 시 CKD 일평균 실선 추가 표시
  if (item.isCkdManual && dailyAvgCkd > 0 && Math.round(dailyAvgCkd) !== Math.round(dailyAvg3m)) {
    const yCkd = yBar(dailyAvgCkd);
    html += `
      <line x1="${padL}" y1="${yCkd}" x2="${W - padR}" y2="${yCkd}" stroke="var(--ckd)" stroke-width="1.8" stroke-dasharray="8 2" />
      <text x="${W - padR - 6}" y="${Math.max(13, yCkd - 4)}" text-anchor="end" font-size="11.5" font-weight="700" fill="var(--ckd)">
        📌 CKD 발주 일평균 (${fmt(dailyAvgCkd)}/일)
      </text>
    `;
  }

  // 일자별 Live 막대
  item.dailyScaled.forEach((dv, i) => {
    const cx = padL + i * colW + colW / 2;
    const bx = cx - barW / 2;
    const by = yBar(dv);
    const bh = Math.max(dv > 0 ? 3 : 0, padT + plotH - by);
    const isSpike = (activeAvg > 0 && dv > upperBand) || (activeAvg === 0 && dv > 0);
    const fill = isSpike ? 'var(--error)' : 'var(--primary)';
    const dt = dates[i] || { label: `D${i + 1}`, dow: '' };

    html += `
      <g class="daily-col" data-day-idx="${i}" style="cursor: pointer;">
        <rect x="${padL + i * colW}" y="${padT}" width="${colW}" height="${plotH + padB}" fill="transparent" />
        ${dt.isWeekend ? `<rect x="${padL + i * colW}" y="${padT}" width="${colW}" height="${plotH}" fill="var(--surface-tint)" />` : ''}
        ${dv > 0 ? `<rect x="${bx}" y="${by}" width="${barW}" height="${bh}" rx="2.5" fill="${fill}" />` : ''}
        ${(i % 3 === 0 || i === n - 1) ? `
          <text x="${cx}" y="${padT + plotH + 16}" text-anchor="middle" font-size="11.5" fill="var(--text-muted)">${dt.label}</text>
          <text x="${cx}" y="${padT + plotH + 30}" text-anchor="middle" font-size="11" fill="var(--text-muted)">${dt.dow}</text>
        ` : ''}
      </g>
    `;
  });

  // 총재고(Q) 소진 곡선
  const pts = remSeries.map((rv, i) => {
    const cx = padL + i * colW + colW / 2;
    return `${cx.toFixed(1)},${yStock(rv).toFixed(1)}`;
  }).join(' ');
  html += `<polyline fill="none" stroke="var(--success)" stroke-width="2.2" points="${pts}" pointer-events="none" />`;

  html += `
    <text x="${W - padR + 5}" y="${yStock(item.stockQ) + 4}" font-size="11.5" font-weight="700" fill="var(--success)">${fmt(item.stockQ)}</text>
    <text x="${W - padR + 5}" y="${yStock(remSeries[n - 1]) + 4}" font-size="11.5" font-weight="700" fill="${remSeries[n - 1] < 0 ? 'var(--error)' : 'var(--success)'}">${fmt(remSeries[n - 1])}</text>
  `;

  if (item.stockoutIdx >= 0 && item.stockoutIdx < n) {
    const sx = padL + item.stockoutIdx * colW + colW / 2;
    const sy = yStock(remSeries[item.stockoutIdx]);
    const sLbl = dates[item.stockoutIdx]?.label || '';
    const anchor = sx > W * 0.68 ? 'end' : (sx < W * 0.25 ? 'start' : 'middle');
    html += `
      <line x1="${sx}" y1="${padT}" x2="${sx}" y2="${padT + plotH}" stroke="var(--error)" stroke-width="1.5" stroke-dasharray="3 3" pointer-events="none" />
      <circle cx="${sx}" cy="${sy}" r="4.5" fill="var(--error)" stroke="var(--surface)" stroke-width="1.5" pointer-events="none" />
      <text x="${sx}" y="${padT - 7}" text-anchor="${anchor}" font-size="12" font-weight="700" fill="var(--error)">
        🚨 ${sLbl} 총재고 소진
      </text>
    `;
  }

  svg.innerHTML = html;

  const hoverBar = document.getElementById('dailyHoverInfo');
  svg.querySelectorAll('.daily-col').forEach((g) => {
    g.addEventListener('mouseenter', () => {
      const idx = Number(g.getAttribute('data-day-idx'));
      const dt = dates[idx] || { label: '', dow: '' };
      const dv = item.dailyScaled[idx];
      const rv = remSeries[idx];
      const vsBase = dv - Math.round(activeAvg);
      hoverBar.innerHTML = `
        <strong>${dt.label} (${dt.dow})</strong>
        <span>당일 Live: <strong>${fmt(dv)}개</strong> (기준 일평균 대비 ${fmtSigned(vsBase)}개)</span>
        <span style="color: ${rv < 0 ? 'var(--error)' : 'var(--success)'}; font-weight: 700;">예상 잔여 총재고: ${fmt(rv)}개</span>
      `;
    });
  });
}

function renderPnWaterfall(item) {
  const svg = document.getElementById('pnWaterfallSvg');
  const headline = document.getElementById('wfVolatilityHeadline');
  const W = 740, H = 240;
  const padL = 24, padR = 24, padT = 30, padB = 52;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const wh = (item.wh || []).map(([wk, eq31]) => [wk, Math.round(eq31 * item.factor)]);
  const steps = [];

  if (!wh.length) {
    steps.push({ label: '3M 물동', sub: '미등록(0)', type: 'initial', val: 0, start: 0, end: 0, run: 0 });
    if (item.isCkdManual && item.ckd31 !== 0) {
      steps.push({ label: 'CKD 발주', sub: '📌수동입력', type: 'ckd', val: item.ckd31, start: 0, end: item.ckd31, run: item.ckd31 });
    }
    const prev = steps[steps.length - 1].run;
    steps.push({ label: '당일 Live', sub: '돌발편성', type: 'delta', val: item.live31 - prev, start: prev, end: item.live31, run: item.live31, isLive: true });
    steps.push({ label: '최종 Live', sub: '31일 합계', type: 'final', val: item.live31, start: 0, end: item.live31, run: item.live31 });
  } else {
    const initWk = wh[0];
    steps.push({ label: `${initWk[0]} 최초`, sub: '3M 기준', type: 'initial', val: initWk[1], start: 0, end: initWk[1], run: initWk[1] });
    let prev = initWk[1];

    const mids = wh.slice(1);
    mids.forEach(([wk, val], idx) => {
      const delta = val - prev;
      const isLast3m = idx === mids.length - 1;
      if (delta !== 0 || isLast3m) {
        steps.push({ label: `${wk} 배포`, sub: delta === 0 ? '유지' : '주간변경', type: 'delta', val: delta, start: prev, end: val, run: val });
        prev = val;
      }
    });

    while (steps.length > 5) {
      const s1 = steps[1];
      const s2 = steps[2];
      steps.splice(1, 2, {
        label: s2.label,
        sub: '누적조정',
        type: 'delta',
        val: s1.val + s2.val,
        start: s1.start,
        end: s2.end,
        run: s2.run,
      });
    }

    // 수동 CKD 조정이 있는 경우 워터폴 중간 다리로 표시
    if (item.isCkdManual && item.ckd31 !== prev) {
      const ckdDelta = item.ckd31 - prev;
      steps.push({
        label: 'CKD 발주',
        sub: '📌수동고정',
        type: 'ckd',
        val: ckdDelta,
        start: prev,
        end: item.ckd31,
        run: item.ckd31,
      });
      prev = item.ckd31;
    }

    const liveDelta = item.live31 - prev;
    steps.push({
      label: 'Live 이탈',
      sub: item.isCkdManual ? 'CKD대비' : 'W51대비',
      type: 'delta',
      val: liveDelta,
      start: prev,
      end: item.live31,
      run: item.live31,
      isLive: true,
    });

    steps.push({
      label: '현재 Live',
      sub: '31일 계획',
      type: 'final',
      val: item.live31,
      start: 0,
      end: item.live31,
      run: item.live31,
    });
  }

  const initVal = steps[0].val;
  const netChange = item.live31 - initVal;
  const grossSwing = steps.filter((s) => s.type === 'delta').reduce((acc, s) => acc + Math.abs(s.val), 0);
  headline.innerHTML =
    `최초(${steps[0].label}) 대비 순변동은 <strong>${fmtSigned(netChange)}개</strong>이지만, 주간 변경 + Live 이탈로 <strong style="color: var(--error)">실제 흔들린 누적 물량은 ${fmt(grossSwing)}개</strong>입니다.`;

  const maxY = Math.max(10, ...steps.flatMap((s) => [s.start, s.end])) * 1.16;
  const yOf = (v) => padT + plotH - (Math.max(0, v) / maxY) * plotH;
  const colW = plotW / steps.length;
  const barW = Math.min(54, colW * 0.58);

  let html = '';
  for (let g = 0; g <= 3; g++) {
    const gy = yOf((maxY / 3) * g);
    html += `<line x1="${padL}" y1="${gy}" x2="${W - padR}" y2="${gy}" stroke="var(--border)" stroke-width="1" />`;
  }

  steps.forEach((s, i) => {
    const cx = padL + i * colW + colW / 2;
    const bx = cx - barW / 2;
    const y1 = yOf(Math.max(s.start, s.end));
    const y2 = yOf(Math.min(s.start, s.end));
    const bh = Math.max(4, y2 - y1);

    if (i < steps.length - 1) {
      const nextCx = padL + (i + 1) * colW + colW / 2;
      const nextBx = nextCx - barW / 2;
      const cy = yOf(s.run);
      html += `<line x1="${bx + barW}" y1="${cy}" x2="${nextBx}" y2="${cy}" stroke="var(--border-strong)" stroke-width="1.2" stroke-dasharray="3 3" />`;
    }

    let fill = 'var(--chart-init)';
    let txtColor = 'var(--text)';
    let valText = fmt(s.val);

    if (s.type === 'initial') {
      fill = 'var(--chart-init)';
    } else if (s.type === 'final') {
      fill = 'var(--primary)';
    } else if (s.type === 'ckd') {
      fill = 'var(--ckd)';
      txtColor = 'var(--ckd)';
      valText = fmtSigned(s.val);
    } else if (s.val > 0) {
      fill = s.isLive ? 'var(--error)' : 'var(--warning)';
      txtColor = fill;
      valText = '+' + fmt(s.val);
    } else if (s.val < 0) {
      fill = 'var(--drop)';
      txtColor = 'var(--drop)';
      valText = '−' + fmt(Math.abs(s.val));
    } else {
      fill = 'var(--border-strong)';
      txtColor = 'var(--text-muted)';
      valText = '0';
    }

    const labelY = s.val < 0 ? Math.min(padT + plotH - 4, y2 + 14) : Math.max(14, y1 - 6);

    html += `
      <g>
        ${s.isLive ? `<rect x="${cx - colW / 2 + 3}" y="${padT - 16}" width="${colW - 6}" height="${plotH + 20}" rx="6" fill="var(--error)" fill-opacity="0.07" stroke="var(--error)" stroke-opacity="0.3" stroke-dasharray="3 3" />` : ''}
        <rect x="${bx}" y="${y1}" width="${barW}" height="${bh}" rx="4" fill="${fill}" />
        <text x="${cx}" y="${labelY}" text-anchor="middle" font-size="11.5" font-weight="700" fill="${txtColor}">${valText}</text>
        <text x="${cx}" y="${padT + plotH + 17}" text-anchor="middle" font-size="11.5" font-weight="${s.isLive || s.type === 'ckd' ? '700' : '600'}" fill="${s.isLive ? 'var(--error)' : (s.type === 'ckd' ? 'var(--ckd)' : 'var(--text)')}">${s.label}</text>
        <text x="${cx}" y="${padT + plotH + 33}" text-anchor="middle" font-size="11" fill="var(--text-muted)">${s.sub}</text>
      </g>
    `;
  });

  svg.innerHTML = html;
}

/* =========================================================================
 * 6. CKD 일괄관리 모달 & CSV / JSON 내보내기
 * ========================================================================= */
function buildCkdOrdersPayload() {
  return {
    updatedAt: new Date().toISOString().slice(0, 10),
    monthLabels,
    note: '수동으로 입력·고정된 품번별 월간 CKD 발주수량만 저장됩니다. 여기에 등록되지 않은 품번·월은 자동으로 3개월 이동물동 수량을 유지합니다.',
    overrides: ckdOverrides,
  };
}

function renderCkdModalList() {
  const box = document.getElementById('ckdManualListBox');
  const entries = Object.entries(ckdOverrides).filter(([, v]) => hasAnyManualMonth(v));
  if (!entries.length) {
    box.innerHTML = `<div style="color: var(--text-muted); padding: 12px; text-align: center;">현재 수동 고정된 품번이 없습니다. (전 품번 3M 물동수량 자동 유지 중)</div>`;
    return;
  }

  box.innerHTML = entries.map(([pn, ov]) => {
    const parts = [];
    if (typeof ov.m12 === 'number') parts.push(`${monthLabels.m12}: ${fmt(ov.m12)}`);
    if (typeof ov.m01 === 'number') parts.push(`${monthLabels.m01}: ${fmt(ov.m01)}`);
    if (typeof ov.m02 === 'number') parts.push(`${monthLabels.m02}: ${fmt(ov.m02)}`);
    return `
      <div style="display: flex; align-items: center; justify-content: space-between; padding: 5px 6px; border-bottom: 1px solid var(--border);">
        <div class="mono">
          <strong>${pn}</strong>
          <span style="color: var(--ckd); margin-left: 8px;">${parts.join(' · ')}</span>
        </div>
        <button type="button" class="mini-reset-btn" data-modal-del-pn="${pn}">물동복원</button>
      </div>
    `;
  }).join('');

  box.querySelectorAll('[data-modal-del-pn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      resetPnCkd(btn.getAttribute('data-modal-del-pn'));
      renderCkdModalList();
    });
  });
}

function applyBulkCkdPaste() {
  const raw = document.getElementById('ckdBulkPasteInput').value || '';
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let count = 0;

  lines.forEach((line) => {
    const cols = line.split(/[\t,]+/).map((c) => c.trim());
    const pn = (cols[0] || '').toUpperCase();
    if (!pn || pn === 'P/NO' || pn === '품번') return;
    if (!ckdOverrides[pn]) ckdOverrides[pn] = {};

    ['m12', 'm01', 'm02'].forEach((mKey, idx) => {
      const valStr = cols[idx + 1];
      if (valStr !== undefined && valStr !== '') {
        const num = Math.round(Number(valStr.replace(/,/g, '')));
        if (Number.isFinite(num) && num >= 0) {
          ckdOverrides[pn][mKey] = num;
        }
      }
    });

    if (hasAnyManualMonth(ckdOverrides[pn])) {
      ckdOverrides[pn].updatedAt = new Date().toISOString().slice(0, 10);
      count++;
    } else {
      delete ckdOverrides[pn];
    }
  });

  saveLocalCkdOverrides();
  renderCkdModalList();
  renderAll();
  document.getElementById('ckdModalMsg').textContent = `${count}개 품번의 CKD 수동 발주수량이 반영되었습니다.`;
}

function exportCsv() {
  const all = computeItems().sort((a, b) => b.absDiff - a.absDiff);
  const header = [
    '상태', 'P/NO(B열)', 'LINE(A열)', '구분', '모델', '발주비율',
    `3M_${monthLabels.m12}`, `3M_${monthLabels.m01}`, `3M_${monthLabels.m02}`, '3M_31일환산',
    'CKD입력상태', `CKD_${monthLabels.m12}`, `CKD_${monthLabels.m01}`, `CKD_${monthLabels.m02}`, 'CKD_31일환산',
    'Live계획(31일)', '기준대비이탈수량', '이탈률(%)', '총재고(Q열)', '과부족(Q-Live)', '재고소진예정일',
  ];

  const stMap = { SURGE: '상방급등', UNPLANNED: '무계획돌발', DROP: '하방급감', NORMAL: '정상' };
  const rows = all.map((x) => {
    const dday = x.isStockout && x.stockoutIdx >= 0
      ? (rawDataset.dates[x.stockoutIdx]?.label || '부족')
      : (x.isStockout ? '부족' : '충분');
    return [
      stMap[x.status] || x.status,
      x.pn,
      (x.lines || []).join('/'),
      x.cat,
      x.model,
      x.ratio,
      x.f12, x.f01, x.f02, x.forecast31,
      x.isCkdManual ? '수동고정' : '물동유지',
      x.ckd12, x.ckd01, x.ckd02, x.ckd31,
      x.live31,
      x.diff,
      (x.pct * 100).toFixed(1) + '%',
      x.stockQ,
      x.balance,
      dday,
    ].map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',');
  });

  const csv = '\uFEFF' + [header.join(','), ...rows].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `SL전자_3M물동_CKD_Live이탈현황_${rawDataset.meta?.planDate || 'export'}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

/* =========================================================================
 * 7. 브라우저 내장 .xlsx 파서 (수동 고정된 CKD 수량은 그대로 보존!)
 * ========================================================================= */
async function unzipXlsxEntries(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  const bytes = new Uint8Array(arrayBuffer);
  const entries = {};
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('유효한 .xlsx 파일이 아닙니다.');
  const cdCount = view.getUint16(eocd + 10, true);
  let ptr = view.getUint32(eocd + 16, true);
  const dec = new TextDecoder('utf-8');

  for (let i = 0; i < cdCount; i++) {
    if (view.getUint32(ptr, true) !== 0x02014b50) break;
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOff = view.getUint32(ptr + 42, true);
    const name = dec.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    if (!name.endsWith('.xml') && !name.endsWith('.rels')) continue;
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const slice = bytes.subarray(dataStart, dataStart + compSize);

    if (method === 0) {
      entries[name] = dec.decode(slice);
    } else if (method === 8) {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(slice);
      writer.close();
      const buf = await new Response(ds.readable).arrayBuffer();
      entries[name] = dec.decode(buf);
    }
  }
  return entries;
}

async function parseXlsxSheet(file, preferLatestWeek = false) {
  const entries = await unzipXlsxEntries(await file.arrayBuffer());
  const parser = new DOMParser();
  const shared = [];
  if (entries['xl/sharedStrings.xml']) {
    const sdoc = parser.parseFromString(entries['xl/sharedStrings.xml'], 'application/xml');
    sdoc.querySelectorAll('si').forEach((si) => {
      let txt = '';
      si.querySelectorAll('t').forEach((t) => { txt += t.textContent || ''; });
      shared.push(txt);
    });
  }
  const wbDoc = parser.parseFromString(entries['xl/workbook.xml'], 'application/xml');
  const relDoc = parser.parseFromString(entries['xl/_rels/workbook.xml.rels'], 'application/xml');
  const relMap = {};
  relDoc.querySelectorAll('Relationship').forEach((r) => {
    relMap[r.getAttribute('Id')] = r.getAttribute('Target');
  });

  let chosenTarget = null;
  let chosenName = '';
  wbDoc.querySelectorAll('sheet').forEach((sh) => {
    const nm = sh.getAttribute('name') || '';
    const rid = sh.getAttribute('r:id') || sh.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
    let tgt = relMap[rid] || '';
    if (tgt && !tgt.startsWith('xl/')) tgt = 'xl/' + tgt.replace(/^\/+/, '');
    if (!chosenTarget) { chosenTarget = tgt; chosenName = nm; }
    if (preferLatestWeek && nm.includes('주차') && nm.includes('물동') && !chosenName.includes('주차')) {
      chosenTarget = tgt; chosenName = nm;
    }
  });

  const shDoc = parser.parseFromString(entries[chosenTarget], 'application/xml');
  const rows = {};
  shDoc.querySelectorAll('row').forEach((rEl) => {
    const rnum = Number(rEl.getAttribute('r'));
    const obj = {};
    rEl.querySelectorAll('c').forEach((cEl) => {
      const ref = cEl.getAttribute('r') || '';
      const col = (ref.match(/^[A-Z]+/) || [''])[0];
      const t = cEl.getAttribute('t');
      const vEl = cEl.querySelector('v');
      if (!vEl) return;
      obj[col] = t === 's' ? (shared[Number(vEl.textContent)] ?? '') : vEl.textContent;
    });
    if (Object.keys(obj).length) rows[rnum] = obj;
  });
  return { sheetName: chosenName, rows };
}

async function handleCustomExcelUpload() {
  const f3m = document.getElementById('file3mInput').files[0];
  const fLive = document.getElementById('fileLiveInput').files[0];
  const msg = document.getElementById('uploadStatusMsg');
  if (!f3m && !fLive) {
    msg.textContent = '업로드할 엑셀(.xlsx) 파일을 선택해 주세요.';
    return;
  }
  msg.textContent = '엑셀 파싱 중... (수동 입력된 CKD 발주수량은 유지됩니다)';
  try {
    const byPn = {};
    rawDataset.items.forEach((it) => { byPn[it.pn] = JSON.parse(JSON.stringify(it)); });

    if (f3m) {
      const { sheetName, rows } = await parseXlsxSheet(f3m, true);
      if (rows[1]) {
        if (rows[1].E) monthLabels.m12 = String(rows[1].E).trim();
        if (rows[1].F) monthLabels.m01 = String(rows[1].F).trim();
        if (rows[1].G) monthLabels.m02 = String(rows[1].G).trim();
      }
      Object.entries(rows).forEach(([rStr, row]) => {
        const r = Number(rStr);
        if (r <= 1) return;
        const pn = String(row.A || '').trim().toUpperCase();
        if (!pn || pn === 'P/NO') return;
        const ratio = Number(row.D) || 1;
        const m12 = Math.round(Number(row.E) || 0);
        const m01 = Math.round(Number(row.F) || 0);
        const m02 = Math.round(Number(row.G) || 0);
        const m12a = Math.round(Number(row.I) || m12 * ratio);
        const m01a = Math.round(Number(row.J) || m01 * ratio);
        const m02a = Math.round(Number(row.K) || m02 * ratio);
        const cur = byPn[pn] || {
          pn, cat: '세탁기·건조기', lines: [], q: 0, r: 0, pod: 0, poo: 0, shd: 0, sho: 0,
          d: new Array(31).fill(0), wh: [],
        };
        cur.in3m = 1;
        cur.model = row.B || cur.model || '-';
        cur.part = row.C || cur.part || '-';
        cur.ratio = ratio;
        cur.m12 = m12; cur.m01 = m01; cur.m02 = m02;
        cur.m12a = m12a; cur.m01a = m01a; cur.m02a = m02a;
        byPn[pn] = cur;
      });
      rawDataset.meta.f1Name = `${f3m.name} (${sheetName})`;
    }

    if (fLive) {
      const { rows } = await parseXlsxSheet(fLive, false);
      const dateCols = ['T','U','V','W','X','Y','Z','AA','AB','AC','AD','AE','AF','AG','AH','AI','AJ','AK','AL','AM','AN','AO','AP','AQ','AR','AS','AT','AU','AV','AW','AX'];
      Object.values(byPn).forEach((it) => {
        it.q = 0; it.r = 0; it.lines = []; it.d = new Array(31).fill(0);
      });
      Object.entries(rows).forEach(([rStr, row]) => {
        const r = Number(rStr);
        if (r <= 2) return;
        const pn = String(row.B || '').trim().toUpperCase();
        if (!pn || pn === 'GRAND TOTAL') return;
        const planR = Math.round(Number(row.R) || 0);
        const stockQ = Math.round(Number(row.Q) || 0);
        if (!byPn[pn] && planR === 0) return;
        const cur = byPn[pn] || {
          pn, in3m: 0, cat: '3M외(돌발)', model: '-', part: '-', proj: '-', ratio: 1,
          m12: 0, m01: 0, m02: 0, m12a: 0, m01a: 0, m02a: 0,
          lines: [], q: 0, r: 0, pod: 0, poo: 0, shd: 0, sho: 0, d: new Array(31).fill(0), wh: [],
        };
        const ln = String(row.A || '').trim();
        if (ln && ln !== '재고' && !cur.lines.includes(ln)) cur.lines.push(ln);
        cur.q += stockQ;
        cur.r += planR;
        dateCols.forEach((c, idx) => { cur.d[idx] += Math.round(Number(row[c]) || 0); });
        byPn[pn] = cur;
      });
      rawDataset.meta.f2Name = fLive.name;
    }

    rawDataset.items = Object.values(byPn);
    populateLineOptions();
    renderAll();
    document.getElementById('uploadModal').classList.add('hidden');
    msg.textContent = '';
  } catch (err) {
    msg.textContent = '파싱 오류: ' + err.message;
  }
}

/* =========================================================================
 * 8. 이벤트 바인딩
 * ========================================================================= */
document.getElementById('themeToggleBtn').addEventListener('click', toggleTheme);

document.getElementById('searchInput').addEventListener('input', (e) => {
  state.search = e.target.value.trim();
  renderAll();
});

document.querySelectorAll('#catFilterGroup button').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.catFilter = btn.getAttribute('data-cat');
    document.querySelectorAll('#catFilterGroup button').forEach((b) => b.classList.toggle('active', b === btn));
    renderAll();
  });
});

document.getElementById('lineSelect').addEventListener('change', (e) => {
  state.lineFilter = e.target.value;
  renderAll();
});

document.getElementById('baseCkdBtn').addEventListener('click', () => {
  state.compareBase = 'CKD';
  document.getElementById('baseCkdBtn').classList.add('active');
  document.getElementById('base3mBtn').classList.remove('active');
  renderAll();
});

document.getElementById('base3mBtn').addEventListener('click', () => {
  state.compareBase = '3M';
  document.getElementById('base3mBtn').classList.add('active');
  document.getElementById('baseCkdBtn').classList.remove('active');
  renderAll();
});

document.getElementById('modeRawBtn').addEventListener('click', () => {
  state.useRatioAdj = false;
  document.getElementById('modeRawBtn').classList.add('active');
  document.getElementById('modeAdjBtn').classList.remove('active');
  renderAll();
});

document.getElementById('modeAdjBtn').addEventListener('click', () => {
  state.useRatioAdj = true;
  document.getElementById('modeAdjBtn').classList.add('active');
  document.getElementById('modeRawBtn').classList.remove('active');
  renderAll();
});

document.getElementById('thresholdSelect').addEventListener('change', (e) => {
  state.threshold = Number(e.target.value);
  renderAll();
});

document.getElementById('sortSelect').addEventListener('change', (e) => {
  state.sortBy = e.target.value;
  renderAll();
});

document.querySelectorAll('[data-status-filter]').forEach((card) => {
  card.addEventListener('click', () => {
    const nextFilter = card.getAttribute('data-status-filter');
    state.statusFilter = nextFilter;
    if (nextFilter === 'SURGE') {
      state.sortBy = 'SURGE_PCT';
    } else if (nextFilter === 'DROP') {
      state.sortBy = 'DROP_PCT';
    } else if (nextFilter === 'ALL' || nextFilter === 'UNPLANNED') {
      state.sortBy = 'PCT_ABS';
    } else if (nextFilter === 'STOCKOUT') {
      state.sortBy = 'DDAY';
    } else if (nextFilter === 'CKD_MANUAL') {
      state.sortBy = 'CKD_MANUAL';
    }
    const sortEl = document.getElementById('sortSelect');
    if (sortEl) sortEl.value = state.sortBy;
    renderAll();
  });
});

// CKD 일괄관리 모달 이벤트
document.getElementById('openCkdModalBtn').addEventListener('click', () => {
  renderCkdModalList();
  document.getElementById('ckdModalMsg').textContent = '';
  document.getElementById('ckdModal').classList.remove('hidden');
});
document.getElementById('closeCkdModalBtn').addEventListener('click', () => {
  document.getElementById('ckdModal').classList.add('hidden');
});
document.getElementById('applyCkdBulkBtn').addEventListener('click', applyBulkCkdPaste);
document.getElementById('clearAllCkdBtn').addEventListener('click', () => {
  ckdOverrides = {};
  saveLocalCkdOverrides();
  renderCkdModalList();
  renderAll();
  document.getElementById('ckdModalMsg').textContent = '전 품번이 3M 이동물동 수량 유지 상태로 복원되었습니다.';
});

document.getElementById('copyCkdJsonBtn').addEventListener('click', async () => {
  const jsonStr = JSON.stringify(buildCkdOrdersPayload(), null, 2);
  try {
    await navigator.clipboard.writeText(jsonStr);
    document.getElementById('ckdModalMsg').textContent = 'ckd-orders.json 내용이 클립보드에 복사되었습니다!';
  } catch {
    document.getElementById('ckdModalMsg').textContent = '복사 권한이 없어 다운로드 버튼을 이용해 주세요.';
  }
});

document.getElementById('downloadCkdJsonBtn').addEventListener('click', () => {
  const jsonStr = JSON.stringify(buildCkdOrdersPayload(), null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'ckd-orders.json';
  a.click();
  URL.revokeObjectURL(url);
});

// 엑셀 업로드 & CSV 내보내기
document.getElementById('openUploadBtn').addEventListener('click', () => {
  document.getElementById('uploadModal').classList.remove('hidden');
});
document.getElementById('closeUploadBtn').addEventListener('click', () => {
  document.getElementById('uploadModal').classList.add('hidden');
});
document.getElementById('applyUploadBtn').addEventListener('click', handleCustomExcelUpload);
document.getElementById('exportCsvBtn').addEventListener('click', exportCsv);

bootstrap();
