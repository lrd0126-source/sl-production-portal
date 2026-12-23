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
const SNAPSHOT_JSON_URL = './data/daily-snapshots.json';
const LS_CKD_KEY = 'sl_psi_ckd_overrides_v2';
const LS_THEME_KEY = 'sl_psi_theme_v1';
const LS_COST_KEY = 'sl_psi_cost_cfg_v1';
const IDB_NAME = 'sl_psi_history_db_v1';
const IDB_STORE_SNAPS = 'daily_snapshots';
const IDB_STORE_META = 'meta_store';

// 하방 급감 이탈에서 제외할 품번 목록 (필요 시 여기에 품번 추가/삭제)
const DROP_EXCLUDED_PNS = new Set([
  'EAQ61400808',
  'EAQ61400814',
]);

let rawDataset = { meta: {}, dates: [], items: [] };
let monthLabels = { m12: '12월', m01: '1월', m02: '2월' };
let ckdOverrides = {};
let costConfig = { uph: 150, hourlyRateMan: 3.5 };

// 일자별 저장된 Live PLAN_LIST 스냅샷 맵: { 'YYYY-MM-DD': { date, fileName, savedAt, dates, pns } }
let dailySnapshots = {};

const state = {
  threshold: 0.30,
  compareBase: 'CKD',   // 'CKD' = (3M 물동 + CKD 발주) 합산 기준 | '3M' = 순수 3M 물동 기준
  useRatioAdj: true,
  statusFilter: 'ALL',  // ALL | SURGE | UNPLANNED | DROP | STOCKOUT | CKD_MANUAL
  claimFilter: '',      // '' | 'IMPOSSIBLE' | 'OVERTIME'
  catFilter: 'ALL',
  lineFilter: 'ALL',
  search: '',
  sortBy: 'PCT_ABS',
  selectedPn: 'EAD63647033',
  currentSnapDate: '',
  compareSnapDate: '',
  onlyDodChanged: false,
  chart1Mode: '3M',     // '3M' | 'DOD'
};

const fmt = (n) => Math.round(Number(n) || 0).toLocaleString('ko-KR');
const fmtSigned = (n) => {
  const r = Math.round(Number(n) || 0);
  if (r > 0) return '+' + r.toLocaleString('ko-KR');
  if (r < 0) return '−' + Math.abs(r).toLocaleString('ko-KR');
  return '0';
};

/* =========================================================================
 * 0. IndexedDB 영구 저장소 (매일 Live 스냅샷 + 1~2주 간격 3M 물동 보존)
 * ========================================================================= */
function openPsiDb() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) { resolve(null); return; }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(IDB_STORE_SNAPS)) {
        db.createObjectStore(IDB_STORE_SNAPS, { keyPath: 'date' });
      }
      if (!db.objectStoreNames.contains(IDB_STORE_META)) {
        db.createObjectStore(IDB_STORE_META, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGetAll(storeName) {
  try {
    const db = await openPsiDb();
    if (!db) return [];
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

async function idbPut(storeName, value) {
  try {
    const db = await openPsiDb();
    if (!db) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('IndexedDB 저장 실패:', e);
  }
}

async function idbDelete(storeName, key) {
  try {
    const db = await openPsiDb();
    if (!db) return;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.warn('IndexedDB 삭제 실패:', e);
  }
}

function getSortedSnapDates() {
  return Object.keys(dailySnapshots).sort(); // 오름차순 YYYY-MM-DD
}

function buildSnapshotFromRawDataset(ds) {
  const planDate = (ds.meta && ds.meta.planDate) || '2026-12-23';
  const pns = {};
  (ds.items || []).forEach((it) => {
    pns[it.pn] = {
      r: Math.round(it.r || 0),
      q: Math.round(it.q || 0),
      d: Array.isArray(it.d) ? it.d.map((v) => Math.round(v || 0)) : new Array(31).fill(0),
      lines: Array.isArray(it.lines) ? [...it.lines] : [],
      pod: Math.round(it.pod || 0),
      poo: Math.round(it.poo || 0),
      shd: Math.round(it.shd || 0),
      sho: Math.round(it.sho || 0),
    };
  });
  return {
    date: planDate,
    fileName: (ds.meta && ds.meta.f2Name) || `PLAN_LIST(${planDate})`,
    savedAt: planDate + 'T09:00:00',
    dates: ds.dates || [],
    pns,
  };
}

function applySnapshotToDataset(snapDate) {
  const snap = dailySnapshots[snapDate];
  if (!snap) return;

  if (Array.isArray(snap.dates) && snap.dates.length > 0) {
    rawDataset.dates = snap.dates;
  }
  rawDataset.meta = rawDataset.meta || {};
  rawDataset.meta.planDate = snap.date;
  rawDataset.meta.f2Name = snap.fileName || `PLAN_LIST(${snap.date})`;
  if (rawDataset.dates && rawDataset.dates.length >= 2) {
    rawDataset.meta.horizon = `${rawDataset.dates[0].label} ~ ${rawDataset.dates[rawDataset.dates.length - 1].label} (${rawDataset.dates.length}일)`;
  }

  const byPn = {};
  (rawDataset.items || []).forEach((it) => {
    byPn[it.pn] = {
      ...it,
      q: 0,
      r: 0,
      lines: [],
      d: new Array(rawDataset.dates.length || 31).fill(0),
    };
  });

  Object.entries(snap.pns || {}).forEach(([pn, rec]) => {
    if (!byPn[pn] && (!rec.r || rec.r === 0)) return;
    const cur = byPn[pn] || {
      pn, in3m: 0, cat: '3M외(돌발)', model: '-', part: '-', proj: '-', ratio: 1,
      m12: 0, m01: 0, m02: 0, m12a: 0, m01a: 0, m02a: 0,
      lines: [], q: 0, r: 0, pod: 0, poo: 0, shd: 0, sho: 0,
      d: new Array(rawDataset.dates.length || 31).fill(0), wh: [],
    };
    cur.q = Math.round(rec.q || 0);
    cur.r = Math.round(rec.r || 0);
    cur.d = Array.isArray(rec.d) ? rec.d.slice() : new Array(rawDataset.dates.length || 31).fill(0);
    cur.lines = Array.isArray(rec.lines) ? rec.lines.slice() : [];
    if (rec.pod !== undefined) cur.pod = rec.pod;
    if (rec.poo !== undefined) cur.poo = rec.poo;
    if (rec.shd !== undefined) cur.shd = rec.shd;
    if (rec.sho !== undefined) cur.sho = rec.sho;
    byPn[pn] = cur;
  });

  rawDataset.items = Object.values(byPn);
}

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
  const numVal = trimmed === '' ? 0 : Math.max(0, Math.round(Number(trimmed.replace(/,/g, ''))));
  if (!Number.isFinite(numVal)) return;

  if (numVal === 0) {
    if (ckdOverrides[pn]) {
      delete ckdOverrides[pn][monthKey];
      if (!hasAnyManualMonth(ckdOverrides[pn])) {
        delete ckdOverrides[pn];
      }
    }
  } else {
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
  return ['m12', 'm01', 'm02'].some((k) => typeof entry[k] === 'number' && Number.isFinite(entry[k]) && entry[k] > 0);
}

async function bootstrap() {
  initTheme();
  try {
    const [psiRes, ckdRes, snapRes] = await Promise.all([
      fetch(`${DATA_URL}?t=${Date.now()}`, { cache: 'no-store' }),
      fetch(`${CKD_JSON_URL}?t=${Date.now()}`, { cache: 'no-store' }).catch(() => null),
      fetch(`${SNAPSHOT_JSON_URL}?t=${Date.now()}`, { cache: 'no-store' }).catch(() => null),
    ]);

    if (!psiRes.ok) throw new Error(`데이터 로드 실패 (HTTP ${psiRes.status})`);
    rawDataset = await psiRes.json();

    // 1) 기본 psi-data.json을 초기 스냅샷(2026-12-23)으로 시드
    const baseSnap = buildSnapshotFromRawDataset(rawDataset);
    dailySnapshots = { [baseSnap.date]: baseSnap };

    // 2) GitHub 공유 daily-snapshots.json 병합
    if (snapRes && snapRes.ok) {
      const snapPayload = await snapRes.json();
      (snapPayload.snapshots || []).forEach((s) => {
        if (s && s.date && s.pns) dailySnapshots[s.date] = s;
      });
    }

    // 3) 브라우저 IndexedDB에 매일 누적 저장된 스냅샷 & 최신 3M 물동 불러오기
    const [savedSnaps, savedMeta] = await Promise.all([
      idbGetAll(IDB_STORE_SNAPS),
      idbGetAll(IDB_STORE_META),
    ]);
    savedSnaps.forEach((s) => {
      if (s && s.date && s.pns) dailySnapshots[s.date] = s;
    });

    const latest3m = savedMeta.find((m) => m.key === 'latest_3m');
    if (latest3m && latest3m.itemsByPn) {
      if (latest3m.monthLabels) monthLabels = { ...monthLabels, ...latest3m.monthLabels };
      if (latest3m.f1Name) rawDataset.meta.f1Name = latest3m.f1Name;
      const byPn = {};
      (rawDataset.items || []).forEach((it) => { byPn[it.pn] = it; });
      Object.entries(latest3m.itemsByPn).forEach(([pn, w]) => {
        byPn[pn] = { ...(byPn[pn] || { pn, lines: [], q: 0, r: 0, pod: 0, poo: 0, shd: 0, sho: 0, d: new Array(31).fill(0), wh: [] }), ...w };
      });
      rawDataset.items = Object.values(byPn);
    }

    // 4) 현재/비교 스냅샷 날짜 기본 선택 (최신일 vs 직전일)
    const datesAsc = getSortedSnapDates();
    state.currentSnapDate = datesAsc[datesAsc.length - 1] || baseSnap.date;
    state.compareSnapDate = datesAsc.length >= 2 ? datesAsc[datesAsc.length - 2] : '';
    applySnapshotToDataset(state.currentSnapDate);

    // 5) CKD 오버라이드 병합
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

    ckdOverrides = { ...repoOverrides };
    Object.entries(localOverrides).forEach(([pn, obj]) => {
      if (hasAnyManualMonth(obj)) {
        ckdOverrides[pn] = { ...(ckdOverrides[pn] || {}), ...obj };
      }
    });

    populateLineOptions();
    syncSnapshotSelectors();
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
    // 항상 발주비율(D열)이 적용된 수량만 사용 (미등록 돌발 품번은 비율 1.0)
    const ratio = it.in3m ? (Number(it.ratio) || 0) : 1;
    const factor = ratio;

    // 3M 이동물동 월별 수량 (발주비율 적용된 I·J·K열)
    const f12 = Math.round(it.m12a ?? ((it.m12 || 0) * factor));
    const f01 = Math.round(it.m01a ?? ((it.m01 || 0) * factor));
    const f02 = Math.round(it.m02a ?? ((it.m02 || 0) * factor));
    const forecast31 = Math.round(f12 * w1 + f01 * w2);

    // CKD 추가 발주수량(+가산): 수동 입력값이 있으면 3M 이동물동에 더해지고, 미입력(0) 시 3M 물동수량 유지!
    const ov = ckdOverrides[it.pn] || {};
    const man12 = typeof ov.m12 === 'number' && Number.isFinite(ov.m12) && ov.m12 > 0;
    const man01 = typeof ov.m01 === 'number' && Number.isFinite(ov.m01) && ov.m01 > 0;
    const man02 = typeof ov.m02 === 'number' && Number.isFinite(ov.m02) && ov.m02 > 0;
    const isCkdManual = man12 || man01 || man02;

    const ckdAdd12 = man12 ? ov.m12 : 0;
    const ckdAdd01 = man01 ? ov.m01 : 0;
    const ckdAdd02 = man02 ? ov.m02 : 0;
    const ckdAdd31 = Math.round(ckdAdd12 * w1 + ckdAdd01 * w2);

    // 총 기준물동 = 3M 이동물동 + CKD 추가 발주수량
    const ckd12 = f12 + ckdAdd12;
    const ckd01 = f01 + ckdAdd01;
    const ckd02 = f02 + ckdAdd02;
    const ckd31 = forecast31 + ckdAdd31;

    // 이탈 비교 기준 ((3M + CKD) 합산 기준 or 순수 3M 물동 기준)
    const activeBase31 = state.compareBase === 'CKD' ? ckd31 : forecast31;
    const activeM1 = state.compareBase === 'CKD' ? ckd12 : f12;
    const activeM2 = state.compareBase === 'CKD' ? ckd01 : f01;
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

    // 일자별 발주비율 적용 Live 계획 + 누적 Live vs 누적 3M/CKD 기준선 + 이탈 시작일 정밀 추적
    let rem = stockQ;
    let stockoutIdx = -1;
    let runLive = 0;
    let runBase = 0;
    const dailyScaled = [];
    const cumLive = [];
    const cumBase = [];
    let firstDevIdx = -1;
    let firstDevType = '';
    let breachTotalIdx = -1;

    (it.d || []).forEach((v, idx) => {
      const dv = Math.round(v * factor);
      dailyScaled.push(dv);
      runLive += dv;
      cumLive.push(runLive);

      const dt = dates[idx];
      const dayBasePace = dt && dt.month === firstMonth ? (activeM1 / 31) : (activeM2 / 31);
      runBase += dayBasePace;
      cumBase.push(Math.round(runBase));

      rem -= dv;
      if (stockoutIdx === -1 && dv > 0 && rem < 0) {
        stockoutIdx = idx;
      }

      // 3M 31일 총물동 100% 돌파 시점
      if (breachTotalIdx === -1 && activeBase31 > 0 && runLive > activeBase31) {
        breachTotalIdx = idx;
      }

      // 최초 계획 이탈 시작일 탐지
      if (firstDevIdx === -1) {
        if (status === 'UNPLANNED' && dv > 0) {
          firstDevIdx = idx;
          firstDevType = 'UNPLANNED';
        } else if (status === 'SURGE') {
          if (idx >= 2 && runBase > 0 && (runLive - runBase) / runBase >= th) {
            firstDevIdx = idx;
            firstDevType = 'SURGE_CUM';
          }
        } else if (status === 'DROP') {
          if (idx >= 4 && runBase > 0 && (runLive - runBase) / runBase <= -th) {
            firstDevIdx = idx;
            firstDevType = 'DROP_CUM';
          }
        }
      }
    });

    // 상방 급등인데 누적은 후반에만 넘고 초반 일일 스파이크가 먼저였다면 첫 급등일로 보조 탐지
    if (firstDevIdx === -1 && status === 'SURGE' && activeBase31 > 0) {
      const avgDay = activeBase31 / totalDays;
      const spikeIdx = dailyScaled.findIndex((dv) => dv > avgDay * (1 + th));
      if (spikeIdx >= 0) {
        firstDevIdx = spikeIdx;
        firstDevType = 'SURGE_DAY';
      }
    }

    if (stockQ <= 0 && live31 > 0 && stockoutIdx === -1) {
      stockoutIdx = dailyScaled.findIndex((v) => v > 0);
    }

    // 주차별 3M 물동 배포 이력(W40~W51) 중 최초 급변 주차(±15% 이상) 탐지
    const whScaled = (it.wh || []).map(([wk, eq31]) => [wk, Math.round(eq31 * factor)]);
    let firstWeekDev = null;
    if (whScaled.length >= 2) {
      const w0 = whScaled[0][1];
      for (let i = 1; i < whScaled.length; i++) {
        const [wk, val] = whScaled[i];
        const prevVal = whScaled[i - 1][1];
        const chgVsInit = w0 > 0 ? (val - w0) / w0 : (val > 0 ? 1 : 0);
        const chgVsPrev = prevVal > 0 ? (val - prevVal) / prevVal : (val > 0 ? 1 : 0);
        if (Math.abs(chgVsPrev) >= 0.15 || Math.abs(chgVsInit) >= 0.15) {
          firstWeekDev = {
            wk,
            val,
            prevVal,
            pctVsInit: chgVsInit,
            pctVsPrev: chgVsPrev,
          };
          break;
        }
      }
    }

    // 비교 기준일 스냅샷 대비 일일 Live 변동 (Day-over-Day)
    const compSnap = state.compareSnapDate ? dailySnapshots[state.compareSnapDate] : null;
    const prevRec = compSnap && compSnap.pns ? compSnap.pns[it.pn] : null;
    const hasCompare = Boolean(compSnap);
    const prevLive31 = prevRec ? Math.round((prevRec.r || 0) * factor) : 0;
    const prevStockQ = prevRec ? Math.round(prevRec.q || 0) : 0;
    const dodDiff = hasCompare ? (live31 - prevLive31) : 0;
    const dodPct = hasCompare ? (prevLive31 > 0 ? dodDiff / prevLive31 : (live31 > 0 ? 1 : 0)) : 0;
    const hasDodChange = hasCompare && dodDiff !== 0;

    // 비교 기준일의 일자(MM/DD)별 계획 수량 맵 (겹치는 날짜 일별 비교용)
    const prevDailyByLabel = {};
    if (compSnap && prevRec && Array.isArray(compSnap.dates) && Array.isArray(prevRec.d)) {
      compSnap.dates.forEach((dtObj, i) => {
        if (dtObj && dtObj.label) {
          prevDailyByLabel[dtObj.label] = Math.round((prevRec.d[i] || 0) * factor);
        }
      });
    }

    // [핵심 판정] 물동대로 준비했으나 Live 급변으로 인한 대응불가 / 잔업·특근비 청구 대상 판정
    const isPositiveShock = status === 'SURGE' || status === 'UNPLANNED' || (hasCompare && dodDiff > 0 && dodPct >= 0.2);
    const extraQty = isPositiveShock ? Math.max(diff > 0 ? diff : 0, dodDiff > 0 ? dodDiff : 0) : 0;
    const estHours = extraQty > 0 ? Math.max(1, Math.ceil(extraQty / Math.max(1, costConfig.uph))) : 0;
    const estCostMan = Math.round(estHours * costConfig.hourlyRateMan);

    let claimType = 'NORMAL';
    if (isPositiveShock && isStockout) {
      claimType = 'IMPOSSIBLE'; // 물동 초과/급변 + 보유 총재고 소진(결품) -> 대응불가(납기협의/긴급특송)
    } else if (isPositiveShock) {
      claimType = 'OVERTIME';   // 물동 초과/급변 대응을 위한 야간 잔업·주말 특근비 청구 대상
    } else if (status === 'DROP' && stockQ > live31) {
      claimType = 'REWORK';     // 물동대로 준비했으나 급감 -> 재고 체화·재작업 손실
    }

    return {
      ...it,
      ratio,
      factor,
      f12, f01, f02,
      forecast31,
      ckdAdd12, ckdAdd01, ckdAdd02, ckdAdd31,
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
      cumLive,
      cumBase,
      firstDevIdx,
      firstDevType,
      breachTotalIdx,
      whScaled,
      firstWeekDev,
      hasCompare,
      prevLive31,
      prevStockQ,
      dodDiff,
      dodPct,
      hasDodChange,
      prevDailyByLabel,
      claimType,
      extraQty,
      estHours,
      estCostMan,
    };
  });
}

/* =========================================================================
 * 3. 전체 화면 렌더링 & 일일 스냅샷 셀렉터 동기화
 * ========================================================================= */
function populateLineOptions() {
  const sel = document.getElementById('lineSelect');
  const lines = new Set();
  (rawDataset.items || []).forEach((it) => (it.lines || []).forEach((l) => { if (l) lines.add(l); }));
  const sorted = Array.from(lines).sort();
  sel.innerHTML = `<option value="ALL">전체 LINE (A열)</option>` +
    sorted.map((l) => `<option value="${l}">${l} 라인</option>`).join('');
}

function syncSnapshotSelectors() {
  const datesDesc = getSortedSnapDates().reverse();
  const topCnt = document.getElementById('snapshotCountTop');
  if (topCnt) topCnt.textContent = String(datesDesc.length);

  const curSel = document.getElementById('currentSnapSelect');
  const cmpSel = document.getElementById('compareSnapSelect');
  if (!curSel || !cmpSel) return;

  curSel.innerHTML = datesDesc.map((d, idx) => {
    const label = idx === 0 ? `${d} (최신)` : d;
    return `<option value="${d}" ${d === state.currentSnapDate ? 'selected' : ''}>${label}</option>`;
  }).join('');

  const compareChoices = datesDesc.filter((d) => d !== state.currentSnapDate);
  if (compareChoices.length === 0) {
    state.compareSnapDate = '';
    cmpSel.innerHTML = `<option value="">비교할 이전일 없음 (내일 엑셀 업로드 시 자동 비교)</option>`;
  } else {
    if (!state.compareSnapDate || state.compareSnapDate === state.currentSnapDate || !dailySnapshots[state.compareSnapDate]) {
      state.compareSnapDate = compareChoices[0];
    }
    cmpSel.innerHTML = `<option value="">비교 안 함</option>` + compareChoices.map((d, idx) => {
      const tag = idx === 0 ? `${d} (직전 저장일)` : d;
      return `<option value="${d}" ${d === state.compareSnapDate ? 'selected' : ''}>${tag}</option>`;
    }).join('');
  }
}

function renderAll() {
  const all = computeItems();
  const thPct = Math.round(state.threshold * 100);

  if (rawDataset.meta?.f1Name) {
    document.getElementById('loadedFilesBadge').textContent =
      `3M: ${rawDataset.meta.f1Name} · Live(${state.currentSnapDate}): ${rawDataset.meta.f2Name || ''}`;
  }

  // 일일 Live 비교분석 요약 바 갱신
  const dodBadge = document.getElementById('dodSummaryBadge');
  const dodFilterBtn = document.getElementById('filterDodChangedBtn');
  if (state.compareSnapDate && dailySnapshots[state.compareSnapDate]) {
    const upList = all.filter((x) => x.dodDiff > 0);
    const dnList = all.filter((x) => x.dodDiff < 0);
    const grossDod = all.reduce((s, x) => s + Math.abs(x.dodDiff), 0);
    const netDod = all.reduce((s, x) => s + x.dodDiff, 0);
    dodBadge.textContent =
      `${state.compareSnapDate} 대비: 상향 ${upList.length}건 · 하향 ${dnList.length}건 · 순변동 ${fmtSigned(netDod)}개 (총 흔들림 ${fmt(grossDod)}개)`;
    dodBadge.className = grossDod > 0 ? 'badge badge-warning mono' : 'badge badge-success mono';
    dodFilterBtn.disabled = false;
    dodFilterBtn.classList.toggle('btn-primary', state.onlyDodChanged);
    dodFilterBtn.textContent = state.onlyDodChanged
      ? `전일대비 변동품번 필터 ON (${upList.length + dnList.length}건)`
      : `전일대비 변동품번만 보기 (${upList.length + dnList.length}건)`;
  } else {
    state.onlyDodChanged = false;
    dodBadge.textContent = '현재 1일치 저장됨 · 내일 Live 엑셀을 올리면 전일 대비 변동이 자동 비교됩니다.';
    dodBadge.className = 'badge badge-neutral mono';
    dodFilterBtn.disabled = true;
    dodFilterBtn.classList.remove('btn-primary');
    dodFilterBtn.textContent = '전일대비 변동품번만 보기';
  }

  const surges = all.filter((x) => x.status === 'SURGE');
  const unplanned = all.filter((x) => x.status === 'UNPLANNED');
  const drops = all.filter((x) => x.status === 'DROP');
  const stockouts = all.filter((x) => x.isStockout);
  const urgentD7 = stockouts.filter((x) => x.stockoutIdx >= 0 && x.stockoutIdx <= 6);
  const manualCkds = all.filter((x) => x.isCkdManual);

  // 대응불가 & 잔업·특근 청구 대상 집계 바 갱신
  const impossibleList = all.filter((x) => x.claimType === 'IMPOSSIBLE');
  const overtimeList = all.filter((x) => x.claimType === 'OVERTIME');
  const claimTargets = [...impossibleList, ...overtimeList];
  const totalExtraQty = claimTargets.reduce((s, x) => s + x.extraQty, 0);
  const totalEstHours = claimTargets.reduce((s, x) => s + x.estHours, 0);
  const totalEstCost = claimTargets.reduce((s, x) => s + x.estCostMan, 0);

  const impCntEl = document.getElementById('verdictImpossibleCnt');
  const otCntEl = document.getElementById('verdictOvertimeCnt');
  const costSumEl = document.getElementById('verdictCostSummary');
  if (impCntEl) impCntEl.textContent = fmt(impossibleList.length);
  if (otCntEl) otCntEl.textContent = fmt(overtimeList.length);
  if (costSumEl) {
    costSumEl.textContent =
      `초과물량 +${fmt(totalExtraQty)}개 · 예상 추가공수 ${fmt(totalEstHours)}h · 예상 잔업·특근 청구비 ${fmt(totalEstCost)}만원`;
  }
  const impBtn = document.getElementById('filterImpossibleBtn');
  const otBtn = document.getElementById('filterOvertimeBtn');
  if (impBtn) impBtn.classList.toggle('btn-primary', state.claimFilter === 'IMPOSSIBLE');
  if (otBtn) otBtn.classList.toggle('btn-primary', state.claimFilter === 'OVERTIME');

  const sumBase = all.reduce((s, x) => s + x.activeBase31, 0);
  const sumLive = all.reduce((s, x) => s + x.live31, 0);
  const sumSurgeDiff = surges.reduce((s, x) => s + x.diff, 0);
  const sumUnplanned = unplanned.reduce((s, x) => s + x.live31, 0);
  const sumDropDiff = drops.reduce((s, x) => s + x.diff, 0);
  const sumShortage = stockouts.reduce((s, x) => s + x.balance, 0);

  const baseLabel = state.compareBase === 'CKD' ? '3M+CKD' : '3M기준';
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
    card.classList.toggle('active-card', !state.claimFilter && f === state.statusFilter);
  });

  // 필터링
  const filtered = all.filter((x) => {
    if (state.claimFilter && x.claimType !== state.claimFilter) return false;
    if (state.onlyDodChanged && !x.hasDodChange) return false;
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
      case 'LIVE_DOD_DIFF': {
        const d = Math.abs(b.dodDiff) - Math.abs(a.dodDiff);
        return d !== 0 ? d : pctAbsOf(b) - pctAbsOf(a);
      }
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

  const dates = rawDataset.dates || [];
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

    // 최초 이탈 시점 컬럼 텍스트
    let onsetHtml = `<span class="mono" style="font-size: 13px; color: var(--text-muted);">정상</span>`;
    if (x.status === 'DROP_EXCLUDED') {
      onsetHtml = `<span class="mono" style="font-size: 13px; color: var(--text-muted);">제외품번</span>`;
    } else if (x.firstDevIdx >= 0 && dates[x.firstDevIdx]) {
      const d = dates[x.firstDevIdx];
      if (x.status === 'SURGE') {
        const breachTxt = x.breachTotalIdx >= 0 && dates[x.breachTotalIdx]
          ? `<div style="font-size: 12px; color: var(--error); font-weight: 700;">${dates[x.breachTotalIdx].label} 총물동돌파</div>`
          : '';
        onsetHtml = `<div class="mono" style="font-size: 13.5px; font-weight: 800; color: var(--error);">${d.label}(${d.dow})~ 급등</div>${breachTxt}`;
      } else if (x.status === 'UNPLANNED') {
        onsetHtml = `<div class="mono" style="font-size: 13.5px; font-weight: 800; color: var(--warning);">${d.label}(${d.dow}) 첫투입</div>`;
      } else if (x.status === 'DROP') {
        onsetHtml = `<div class="mono" style="font-size: 13.5px; font-weight: 800; color: var(--drop);">${d.label}(${d.dow})~ 미달</div>`;
      }
    } else if (x.firstWeekDev) {
      onsetHtml = `<div class="mono" style="font-size: 13px; color: var(--text-muted);">${x.firstWeekDev.wk} 주간변동</div>`;
    }

    let stockSub = '';
    if (x.claimType === 'IMPOSSIBLE') {
      const dLbl = x.stockoutIdx >= 0 && dates[x.stockoutIdx] ? dates[x.stockoutIdx].label : '기간내';
      stockSub = `<span class="badge badge-error mono" style="font-size: 11px; padding: 1px 6px;">🚨 대응불가(${dLbl})</span>`;
    } else if (x.claimType === 'OVERTIME') {
      stockSub = `<span class="badge badge-warning mono" style="font-size: 11px; padding: 1px 6px;">💰 잔업청구 ~${fmt(x.estCostMan)}만</span>`;
    } else if (x.isStockout) {
      if (x.stockoutIdx >= 0 && x.stockoutIdx <= 6) {
        const dLbl = dates[x.stockoutIdx]?.label || `D+${x.stockoutIdx}`;
        stockSub = `<span class="mono" style="color: var(--error); font-weight: 700; font-size: 12.5px;">${dLbl}결품</span>`;
      } else {
        stockSub = `<span class="mono" style="color: var(--error); font-size: 12.5px; font-weight: 700;">${fmtSigned(x.balance)}</span>`;
      }
    } else if (x.status === 'DROP' && x.stockQ > x.live31 * 1.5 && x.stockQ > 1000) {
      stockSub = `<span class="mono" style="color: var(--drop); font-size: 12.5px; font-weight: 700;">과잉재고</span>`;
    } else {
      stockSub = `<span class="mono" style="color: var(--text-muted); font-size: 12.5px;">충분</span>`;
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
    const ratioPct = Math.round((x.ratio || 0) * 100);
    const ratioBadgeClass = ratioPct !== 100 ? 'badge-ckd' : 'badge-neutral';
    const ratioBadge = `<span class="badge ${ratioBadgeClass} mono" style="font-size: 11.5px; padding: 2px 6px;">비율 ${ratioPct}%</span>`;

    return `
      <div class="pn-row ${isSel ? 'active-row' : ''}" data-pn="${x.pn}">
        <div class="truncate">
          <div style="display: flex; align-items: center; gap: 6px;">
            <span class="mono truncate" style="font-weight: 800; font-size: 15px;">${x.pn}</span>
            ${ratioBadge}
          </div>
          <div class="truncate" style="font-size: 12.5px; color: var(--text-muted); margin-top: 2px;">${lineText} · ${x.model !== '0' ? x.model : x.cat}</div>
        </div>

        <div class="text-right mono">
          <div style="font-weight: 700; font-size: 15.5px;">${fmt(x.forecast31)}</div>
          <div style="font-size: 12px; color: var(--text-muted);">비율적용</div>
        </div>

        <div class="text-right">
          <button type="button" class="ckd-cell-btn mono ${x.isCkdManual ? 'is-manual' : ''}" data-focus-ckd="${x.pn}" title="클릭하여 월별 CKD 추가 발주수량 입력">
            <span style="font-weight: 800; font-size: 15.5px; color: ${x.isCkdManual ? 'var(--ckd)' : 'var(--text-muted)'};">
              ${x.isCkdManual ? `+${fmt(x.ckdAdd31)}` : '+0'}
            </span>
            <span style="font-size: 12px; color: ${x.isCkdManual ? 'var(--ckd)' : 'var(--text-muted)'};">
              ${x.isCkdManual ? `📌 합계 ${fmt(x.ckd31)}` : '물동유지 ✎'}
            </span>
          </button>
        </div>

        <div class="text-right mono">
          <div style="font-weight: 800; font-size: 15.5px;">${fmt(x.live31)}</div>
          ${x.hasCompare
            ? (x.dodDiff !== 0
              ? `<div style="font-size: 12px; font-weight: 800; color: ${x.dodDiff > 0 ? 'var(--error)' : 'var(--drop)'};">${x.dodDiff > 0 ? '▲' : '▼'} ${fmtSigned(x.dodDiff)}</div>`
              : `<div style="font-size: 12px; color: var(--text-muted);">전일동일</div>`)
            : `<div style="font-size: 12px; color: var(--text-muted);">비율적용</div>`
          }
        </div>

        <div style="display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 0 4px;">
          ${badgeHtml}
          <div class="diverge-track">
            <div class="diverge-zero"></div>
            ${isPos
              ? `<div class="diverge-fill" style="left: 50%; width: ${halfPct}%; background: ${barColor};"></div>`
              : `<div class="diverge-fill" style="left: ${50 - halfPct}%; width: ${halfPct}%; background: ${barColor};"></div>`
            }
          </div>
          <div class="mono" style="font-size: 13.5px; font-weight: 800; color: ${isPos ? (x.status === 'SURGE' || x.status === 'UNPLANNED' ? 'var(--error)' : 'var(--text-muted)') : 'var(--drop)'};">
            ${fmtSigned(x.diff)}개
          </div>
        </div>

        <div class="text-center">
          ${onsetHtml}
        </div>

        <div class="text-right mono">
          <div style="font-weight: 800; font-size: 15.5px;">${fmt(x.stockQ)}</div>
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

      // 품번 클릭 시 상단 그래프가 화면 위로 벗어나 있으면 부드럽게 보이도록 스크롤
      const topPanel = document.getElementById('selectedPnPanel');
      if (topPanel) {
        const rect = topPanel.getBoundingClientRect();
        if (rect.top < 50) {
          topPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }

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
 * 4. 선택 품번 상세 패널 (상단 이탈 타임라인 + 2열 그래프 + 월별 CKD 발주 입력)
 * ========================================================================= */
function renderDetailInspector(item) {
  const dates = rawDataset.dates || [];
  document.getElementById('detailPnTitle').textContent = item.pn;
  const lineStr = (item.lines && item.lines.length) ? item.lines.join(', ') : '미배정';
  const ratioPct = Math.round((item.ratio || 0) * 100);
  const ratioHtml = item.in3m
    ? `<span class="badge ${ratioPct !== 100 ? 'badge-ckd' : 'badge-neutral'} mono" style="margin-right: 6px;">발주비율 ${ratioPct}%</span>`
    : `<span class="badge badge-warning mono" style="margin-right: 6px;">3M 미등록 (100%)</span>`;

  document.getElementById('detailMetaBadges').innerHTML =
    `${ratioHtml}LINE: ${lineStr} · ${item.cat} (${item.model} / ${item.part})`;

  const badge = document.getElementById('detailStatusBadge');
  const summary = document.getElementById('detailAlertSummary');
  const baseName = state.compareBase === 'CKD'
    ? (item.isCkdManual ? '수동 CKD 발주기준' : 'CKD 발주기준(3M물동 유지)')
    : '3M 이동물동 기준';

  if (item.status === 'SURGE') {
    badge.className = 'badge badge-error';
    badge.textContent = `▲ 상방 급등 (+${Math.round(item.pct * 100)}%)`;
    summary.textContent = `발주비율(${ratioPct}%) 적용 ${baseName} ${fmt(item.activeBase31)}개 대비 데일리 Live ${fmt(item.live31)}개 (+${fmt(item.diff)}개 초과).`;
  } else if (item.status === 'UNPLANNED') {
    badge.className = 'badge badge-warning';
    badge.textContent = '⚡ 무계획 돌발 편성';
    summary.textContent = `${baseName}이 0개인 상태에서 데일리 Live 계획에 ${fmt(item.live31)}개가 돌발 편성되었습니다.`;
  } else if (item.status === 'DROP') {
    badge.className = 'badge badge-drop';
    badge.textContent = `▼ 하방 급감 (${Math.round(item.pct * 100)}%)`;
    summary.textContent = `발주비율(${ratioPct}%) 적용 ${baseName} ${fmt(item.activeBase31)}개 대비 데일리 Live ${fmt(item.live31)}개 (${fmtSigned(item.diff)}개 급감).`;
  } else if (item.status === 'DROP_EXCLUDED') {
    badge.className = 'badge badge-neutral';
    badge.textContent = `하방 급감 제외 품번 (${Math.round(item.pct * 100)}%)`;
    summary.textContent = `하방 급감 이탈 경보 제외 대상 품번(DROP_EXCLUDED_PNS)으로 설정되어 하방 집계에서 제외됩니다.`;
  } else {
    badge.className = 'badge badge-success';
    badge.textContent = `✓ 정상 범위 (${item.pct >= 0 ? '+' : ''}${Math.round(item.pct * 100)}%)`;
    summary.textContent = `발주비율(${ratioPct}%) 적용 ${baseName}(${fmt(item.activeBase31)}개) 허용 밴드(±${Math.round(state.threshold * 100)}%) 내 정상 운영 중.`;
  }

  document.getElementById('detPipeSummary').textContent =
    `해외 선적 ${fmt(item.sho)} / 잔량 ${fmt(item.poo)} · 국내 선적 ${fmt(item.shd)} / 잔량 ${fmt(item.pod)}`;

  const pill = document.getElementById('detailStockoutPill');
  if (item.isStockout) {
    const dday = item.stockoutIdx >= 0
      ? `${dates[item.stockoutIdx]?.label}(D+${item.stockoutIdx}일) 재고소진`
      : '기간 내 재고부족';
    pill.className = 'badge badge-error mono';
    pill.textContent = `총재고(Q) ${fmt(item.stockQ)}개 · 🚨 ${dday} (${fmtSigned(item.balance)}개)`;
  } else {
    pill.className = 'badge badge-success mono';
    pill.textContent = `총재고(Q) ${fmt(item.stockQ)}개 · 커버가능 (+${fmt(item.balance)}개)`;
  }

  // [핵심] 3개월 물동 대비 계획 이탈이 언제부터였는지 3대 타임라인 배너 렌더링
  const strip = document.getElementById('deviationTimelineStrip');
  const thPct = Math.round(state.threshold * 100);

  // Chip 1: 일자별 최초 이탈 시작일
  let c1Class = '';
  let c1Title = '① 일자별 계획 이탈 시작일';
  let c1Val = '허용범위(±' + thPct + '%) 내 정상';
  let c1Sub = '31일 구간 내 급격한 누적 이탈 시점 없음';

  if (item.firstDevIdx >= 0 && dates[item.firstDevIdx]) {
    const dt = dates[item.firstDevIdx];
    const cl = item.cumLive[item.firstDevIdx];
    const cb = item.cumBase[item.firstDevIdx];
    const cpct = cb > 0 ? Math.round(((cl - cb) / cb) * 100) : 100;
    if (item.status === 'SURGE') {
      c1Class = 'is-alert';
      c1Val = `${dt.label} (${dt.dow}) 부터 상방 이탈 시작`;
      c1Sub = `당일 시점 누적 Live ${fmt(cl)}개 vs 3M기준 ${fmt(cb)}개 (${cpct >= 0 ? '+' : ''}${cpct}%)`;
    } else if (item.status === 'UNPLANNED') {
      c1Class = 'is-warn';
      c1Val = `${dt.label} (${dt.dow}) 무계획 첫 편성`;
      c1Sub = `3M 물동 0개 상태에서 당일 ${fmt(item.dailyScaled[item.firstDevIdx])}개 투입 시작`;
    } else if (item.status === 'DROP') {
      c1Class = 'is-drop';
      c1Val = `${dt.label} (${dt.dow}) 부터 하방 미달 시작`;
      c1Sub = `당일 시점 누적 Live ${fmt(cl)}개 vs 3M기준 ${fmt(cb)}개 (${cpct}%)`;
    }
  }

  // Chip 2: 3M 31일 총물동 100% 돌파 / 최종 소화율 시점
  let c2Class = '';
  let c2Title = '② 3M 물동 총량 돌파 / 소화 시점';
  let c2Val = '';
  let c2Sub = '';
  if (item.breachTotalIdx >= 0 && dates[item.breachTotalIdx]) {
    const bdt = dates[item.breachTotalIdx];
    const remainDays = Math.max(0, (dates.length || 31) - 1 - item.breachTotalIdx);
    c2Class = 'is-alert';
    c2Val = `${bdt.label} (${bdt.dow}) 에 3M 총물동 100% 돌파!`;
    c2Sub = `31일 물동(${fmt(item.activeBase31)}개) 조기 소진 · 잔여 ${remainDays}일간 +${fmt(item.diff)}개 초과`;
  } else if (item.activeBase31 > 0) {
    const fillPct = Math.round((item.live31 / item.activeBase31) * 100);
    c2Class = item.status === 'DROP' ? 'is-drop' : '';
    c2Val = `31일 종료 시점 기준물동 ${fillPct}% 소화`;
    c2Sub = `Live ${fmt(item.live31)}개 / 3M기준 ${fmt(item.activeBase31)}개 (${fmtSigned(item.diff)}개)`;
  } else {
    c2Class = item.live31 > 0 ? 'is-warn' : '';
    c2Val = `3M 기준물동 0개 · Live ${fmt(item.live31)}개`;
    c2Sub = '신규 또는 3M 미반영 돌발 품번';
  }

  // Chip 3: 주차별 3M 배포 최초 변동 시점 (W40~W51)
  let c3Class = '';
  let c3Title = '③ 주간 3M 배포(W40~W51) 최초 급변 주차';
  let c3Val = '주차별 변동 안정 (±15% 이내)';
  let c3Sub = item.whScaled.length ? `${item.whScaled[0][0]}~${item.whScaled[item.whScaled.length - 1][0]} 이력 기준` : '과거 주간 배포 이력 없음';
  if (item.firstWeekDev) {
    const fw = item.firstWeekDev;
    const pInit = Math.round(fw.pctVsInit * 100);
    const pPrev = Math.round(fw.pctVsPrev * 100);
    c3Class = 'is-warn';
    c3Val = `${fw.wk} 배포부터 물동 급변 시작 (${pPrev >= 0 ? '+' : ''}${pPrev}%)`;
    c3Sub = `전주 ${fmt(fw.prevVal)}개 → ${fw.wk} ${fmt(fw.val)}개 (최초 대비 ${pInit >= 0 ? '+' : ''}${pInit}%)`;
  }

  strip.innerHTML = `
    <div class="timeline-chip ${c1Class}">
      <span style="font-size: 12.5px; font-weight: 700; color: var(--text-muted);">${c1Title}</span>
      <strong class="mono" style="font-size: 15px;">${c1Val}</strong>
      <span class="mono" style="font-size: 12.5px; color: var(--text-secondary);">${c1Sub}</span>
    </div>
    <div class="timeline-chip ${c2Class}">
      <span style="font-size: 12.5px; font-weight: 700; color: var(--text-muted);">${c2Title}</span>
      <strong class="mono" style="font-size: 15px;">${c2Val}</strong>
      <span class="mono" style="font-size: 12.5px; color: var(--text-secondary);">${c2Sub}</span>
    </div>
    <div class="timeline-chip ${c3Class}">
      <span style="font-size: 12.5px; font-weight: 700; color: var(--text-muted);">${c3Title}</span>
      <strong class="mono" style="font-size: 15px;">${c3Val}</strong>
      <span class="mono" style="font-size: 12.5px; color: var(--text-secondary);">${c3Sub}</span>
    </div>
  `;

  document.getElementById('detQuickNums').textContent =
    `31일환산: 3M ${fmt(item.forecast31)} + CKD ${fmt(item.ckdAdd31)} = 총기준 ${fmt(item.ckd31)} · Live ${fmt(item.live31)}`;

  // 월별 CKD 추가 발주수량 3칸 입력 UI 렌더링 (12월 / 1월 / 2월 — 3M 물동에 +가산)
  const monthSpecs = [
    { key: 'm12', label: monthLabels.m12 || '12월', addVal: item.ckdAdd12, fVal: item.f12, totalVal: item.ckd12, isMan: item.man12 },
    { key: 'm01', label: monthLabels.m01 || '1월', addVal: item.ckdAdd01, fVal: item.f01, totalVal: item.ckd01, isMan: item.man01 },
    { key: 'm02', label: monthLabels.m02 || '2월', addVal: item.ckdAdd02, fVal: item.f02, totalVal: item.ckd02, isMan: item.man02 },
  ];

  const ckdBox = document.getElementById('ckdMonthInputs');
  ckdBox.innerHTML = monthSpecs.map((m) => `
    <div class="ckd-month-card ${m.isMan ? 'manual-locked' : ''}">
      <div style="display: flex; align-items: center; justify-content: space-between; font-size: 13.5px;">
        <span style="font-weight: 800;">${m.label} CKD 추가 발주</span>
        <span class="badge ${m.isMan ? 'badge-ckd' : 'badge-neutral'}" style="font-size: 12px; padding: 2px 7px;">
          ${m.isMan ? `📌 +${fmt(m.addVal)} 고정` : '미입력 (물동유지)'}
        </span>
      </div>
      <div class="ckd-input-row">
        <input type="number" min="0" step="1" data-month-key="${m.key}" value="${Math.round(m.addVal)}"
          class="ckd-num-input mono" aria-label="${m.label} CKD 추가 발주수량" placeholder="0" />
        ${m.isMan ? `<button type="button" class="mini-reset-btn" data-reset-month="${m.key}" title="0으로 초기화 (3M 물동유지)">↺ 0</button>` : ''}
      </div>
      <div class="mono" style="font-size: 13px; color: var(--text-muted); display: flex; justify-content: space-between;">
        <span>3M ${fmt(m.fVal)} + CKD ${fmt(m.addVal)}</span>
        <span style="color: ${m.isMan ? 'var(--ckd)' : 'var(--text-secondary)'}; font-weight: 800;">= 총 ${fmt(m.totalVal)}개</span>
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

  renderPnDailyHistory(item);
  renderDailyChart(item);
  renderPnWaterfall(item);
}

function renderPnDailyHistory(item) {
  const strip = document.getElementById('pnDailyHistoryStrip');
  const badge = document.getElementById('pnDodDetailBadge');
  if (!strip) return;

  const datesAsc = getSortedSnapDates();
  if (badge) {
    if (item.hasCompare) {
      const pTxt = item.prevLive31 > 0 ? `${item.dodPct >= 0 ? '+' : ''}${Math.round(item.dodPct * 100)}%` : '신규';
      badge.textContent =
        `${state.compareSnapDate} (${fmt(item.prevLive31)}개) → ${state.currentSnapDate} (${fmt(item.live31)}개) · 변동 ${fmtSigned(item.dodDiff)}개 (${pTxt})`;
      badge.style.color = item.dodDiff > 0 ? 'var(--error)' : (item.dodDiff < 0 ? 'var(--drop)' : 'var(--text-muted)');
      badge.style.fontWeight = item.dodDiff !== 0 ? '800' : '500';
    } else {
      badge.textContent = '내일 새 PLAN_LIST 엑셀을 올리면 일자별 변화 카드가 여기 누적됩니다.';
      badge.style.color = 'var(--text-muted)';
      badge.style.fontWeight = '500';
    }
  }

  let prevVal = null;
  strip.innerHTML = datesAsc.map((dt) => {
    const snap = dailySnapshots[dt];
    const rec = snap && snap.pns ? snap.pns[item.pn] : null;
    const val = rec ? Math.round((rec.r || 0) * item.factor) : 0;
    const qVal = rec ? Math.round(rec.q || 0) : 0;
    const delta = prevVal !== null ? val - prevVal : 0;
    const hasPrev = prevVal !== null;
    prevVal = val;

    const isCur = dt === state.currentSnapDate;
    const isCmp = dt === state.compareSnapDate;
    const cls = isCur ? 'is-current' : (isCmp ? 'is-compare' : '');
    const roleTag = isCur ? '현재기준' : (isCmp ? '비교일' : '클릭비교');
    const deltaHtml = hasPrev
      ? (delta !== 0
        ? `<span style="color: ${delta > 0 ? 'var(--error)' : 'var(--drop)'}; font-weight: 800;">${delta > 0 ? '▲' : '▼'} ${fmtSigned(delta)}</span>`
        : `<span style="color: var(--text-muted);">변동 0</span>`)
      : `<span style="color: var(--text-muted);">최초저장</span>`;

    return `
      <div class="hist-day-chip ${cls}" data-hist-date="${dt}" title="클릭하면 ${dt}을 비교 기준일로 선택합니다.">
        <div style="display: flex; align-items: center; justify-content: space-between; font-size: 11.5px;">
          <strong class="mono">${dt.slice(5)}</strong>
          <span style="font-size: 10.5px; color: ${isCur ? 'var(--primary)' : (isCmp ? 'var(--warning)' : 'var(--text-muted)')}; font-weight: 700;">${roleTag}</span>
        </div>
        <div class="mono" style="font-size: 15px; font-weight: 800;">${fmt(val)}개</div>
        <div class="mono" style="font-size: 11.5px; display: flex; justify-content: space-between; gap: 6px;">
          ${deltaHtml}
          <span style="color: var(--text-muted);">Q ${fmt(qVal)}</span>
        </div>
      </div>
    `;
  }).join('');

  strip.querySelectorAll('[data-hist-date]').forEach((el) => {
    el.addEventListener('click', () => {
      const clickedDate = el.getAttribute('data-hist-date');
      if (clickedDate !== state.currentSnapDate) {
        state.compareSnapDate = clickedDate;
        state.chart1Mode = 'DOD';
        syncSnapshotSelectors();
        renderAll();
      }
    });
  });
}

/* =========================================================================
 * 5. 차트 1(3M 물동 대비 일자별 이탈 시점 OR 이전일 Live 일별 비교) & 차트 2(주간 워터폴)
 * ========================================================================= */
function renderDailyChart(item) {
  const svg = document.getElementById('dailyChartSvg');
  const hoverBar = document.getElementById('dailyHoverInfo');
  const titleEl = document.getElementById('chart1Title');
  const subEl = document.getElementById('chart1Subtitle');
  const btn3m = document.getElementById('chart1Mode3mBtn');
  const btnDod = document.getElementById('chart1ModeDodBtn');

  if (btn3m && btnDod) {
    btn3m.classList.toggle('active', state.chart1Mode === '3M');
    btnDod.classList.toggle('active', state.chart1Mode === 'DOD');
  }

  const dates = rawDataset.dates || [];
  const n = dates.length || 31;
  const W = 700, H = 250;
  const padL = 52, padR = 24, padT = 30, padB = 42;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const colW = plotW / n;

  // [모드 B] 이전일 Live vs 현재일 Live 일자별 비교분석 차트
  if (state.chart1Mode === 'DOD') {
    if (titleEl) titleEl.textContent = `① 일자별 Live 계획 비교 (${state.compareSnapDate || '비교일 없음'} vs ${state.currentSnapDate})`;
    if (subEl) {
      subEl.innerHTML = item.hasCompare
        ? `회색(이전일 ${state.compareSnapDate}) 대비 <strong style="color: var(--error)">빨강(증량)</strong> · <strong style="color: var(--drop)">파랑(감량)</strong>으로 어느 날짜 계획이 바뀌었는지 바로 보여줍니다.`
        : `비교할 이전 날짜 스냅샷이 아직 없습니다. 내일 새 PLAN_LIST 엑셀을 업로드하면 자동 비교됩니다.`;
    }

    if (!item.hasCompare) {
      svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" font-size="14" font-weight="700" fill="var(--text-muted)">저장된 이전 날짜가 없습니다. [+ 엑셀 업데이트]로 다음 날 Live 파일을 올려주세요.</text>`;
      hoverBar.innerHTML = `<span>현재 저장된 기준일: <strong>${state.currentSnapDate}</strong> (1일치)</span>`;
      return;
    }

    const prevArr = dates.map((dt) => item.prevDailyByLabel[dt.label] ?? 0);
    const maxV = Math.max(10, ...item.dailyScaled, ...prevArr) * 1.18;
    const yV = (v) => padT + plotH - (Math.max(0, v) / maxV) * plotH;
    const pairW = Math.max(4, colW * 0.36);

    let html = '';
    for (let g = 0; g <= 4; g++) {
      const val = (maxV / 4) * g;
      const gy = yV(val);
      html += `
        <line x1="${padL}" y1="${gy}" x2="${W - padR}" y2="${gy}" stroke="var(--border)" stroke-width="1" />
        <text x="${padL - 6}" y="${gy + 4}" text-anchor="end" font-size="11.5" fill="var(--text-muted)">${fmt(val)}</text>
      `;
    }

    let maxDeltaIdx = -1;
    let maxDeltaAbs = 0;
    item.dailyScaled.forEach((curV, i) => {
      const prevV = prevArr[i];
      const delta = curV - prevV;
      if (Math.abs(delta) > maxDeltaAbs) {
        maxDeltaAbs = Math.abs(delta);
        maxDeltaIdx = i;
      }

      const cx = padL + i * colW + colW / 2;
      const dt = dates[i] || { label: `D${i + 1}`, dow: '' };
      const curColor = delta > 0 ? 'var(--error)' : (delta < 0 ? 'var(--drop)' : 'var(--primary)');

      const prevY = yV(prevV);
      const prevH = prevV > 0 ? Math.max(3, padT + plotH - prevY) : 0;
      const curY = yV(curV);
      const curH = curV > 0 ? Math.max(3, padT + plotH - curY) : 0;

      html += `
        <g class="daily-col" data-day-idx="${i}" style="cursor: pointer;">
          <rect x="${padL + i * colW}" y="${padT}" width="${colW}" height="${plotH + padB}" fill="transparent" />
          ${dt.isWeekend ? `<rect x="${padL + i * colW}" y="${padT}" width="${colW}" height="${plotH}" fill="var(--surface-tint)" />` : ''}
          ${prevH > 0 ? `<rect x="${cx - pairW - 0.5}" y="${prevY}" width="${pairW}" height="${prevH}" rx="2" fill="var(--text-muted)" fill-opacity="0.4" />` : ''}
          ${curH > 0 ? `<rect x="${cx + 0.5}" y="${curY}" width="${pairW}" height="${curH}" rx="2" fill="${curColor}" />` : ''}
          ${(i % 3 === 0 || i === n - 1) ? `
            <text x="${cx}" y="${padT + plotH + 16}" text-anchor="middle" font-size="11.5" fill="var(--text-muted)">${dt.label}</text>
            <text x="${cx}" y="${padT + plotH + 30}" text-anchor="middle" font-size="11" fill="var(--text-muted)">${dt.dow}</text>
          ` : ''}
        </g>
      `;
    });

    if (maxDeltaIdx >= 0 && maxDeltaAbs > 0) {
      const mx = padL + maxDeltaIdx * colW + colW / 2;
      const dVal = item.dailyScaled[maxDeltaIdx] - prevArr[maxDeltaIdx];
      const ml = dates[maxDeltaIdx]?.label || '';
      const clr = dVal > 0 ? 'var(--error)' : 'var(--drop)';
      const anchor = mx > W * 0.72 ? 'end' : (mx < W * 0.24 ? 'start' : 'middle');
      html += `
        <line x1="${mx}" y1="${padT}" x2="${mx}" y2="${padT + plotH}" stroke="${clr}" stroke-width="1.3" stroke-dasharray="3 3" pointer-events="none" />
        <text x="${mx}" y="${padT - 8}" text-anchor="${anchor}" font-size="12" font-weight="800" fill="${clr}">
          최대변동 ${ml} (${fmtSigned(dVal)}개)
        </text>
      `;
    }

    svg.innerHTML = html;

    const renderDodHover = (idx) => {
      const dt = dates[idx] || { label: '', dow: '' };
      const prevV = prevArr[idx] || 0;
      const curV = item.dailyScaled[idx] || 0;
      const d = curV - prevV;
      const clr = d > 0 ? 'var(--error)' : (d < 0 ? 'var(--drop)' : 'var(--text-secondary)');
      hoverBar.innerHTML = `
        <strong>${dt.label} (${dt.dow})</strong>
        <span>이전일(${state.compareSnapDate}): <strong>${fmt(prevV)}개</strong></span>
        <span>현재일(${state.currentSnapDate}): <strong>${fmt(curV)}개</strong></span>
        <span style="color: ${clr}; font-weight: 800;">일별 변동 ${fmtSigned(d)}개</span>
      `;
    };
    renderDodHover(maxDeltaIdx >= 0 ? maxDeltaIdx : 0);
    svg.querySelectorAll('.daily-col').forEach((g) => {
      g.addEventListener('mouseenter', () => renderDodHover(Number(g.getAttribute('data-day-idx'))));
    });
    return;
  }

  // [모드 A] 기본: 3M 물동 대비 일자별 계획 이탈 시점 추적
  if (titleEl) titleEl.textContent = `① 3M 물동 대비 일자별 계획 이탈 시점 추적 (${dates[0]?.label || ''} ~ ${dates[n - 1]?.label || ''})`;
  if (subEl) subEl.innerHTML = `누적 Live 계획선이 3M 물동 기준선에서 <strong>언제부터·얼마나</strong> 벗어나는지 상세히 표시합니다.`;

  const maxCum = Math.max(10, item.activeBase31, ...item.cumLive, ...item.cumBase) * 1.14;
  const maxDaily = Math.max(10, ...item.dailyScaled);
  const yCum = (v) => padT + plotH - (Math.max(0, v) / maxCum) * plotH;
  const barMaxH = plotH * 0.36;
  const barW = Math.max(5, colW * 0.56);

  let html = '';

  // 수평 그리드
  for (let g = 0; g <= 4; g++) {
    const val = (maxCum / 4) * g;
    const gy = yCum(val);
    html += `
      <line x1="${padL}" y1="${gy}" x2="${W - padR}" y2="${gy}" stroke="var(--border)" stroke-width="1" />
      <text x="${padL - 6}" y="${gy + 4}" text-anchor="end" font-size="11" fill="var(--text-muted)">${fmt(val)}</text>
    `;
  }

  // 3M/CKD 31일 총물동 100% 수평 한계선
  if (item.activeBase31 > 0) {
    const yTotal = yCum(item.activeBase31);
    html += `
      <line x1="${padL}" y1="${yTotal}" x2="${W - padR}" y2="${yTotal}" stroke="var(--warning)" stroke-opacity="0.65" stroke-width="1.2" stroke-dasharray="3 3" />
      <text x="${padL + 5}" y="${Math.max(13, yTotal - 5)}" font-size="11" font-weight="700" fill="var(--warning)">
        3M 31일 총물동 (${fmt(item.activeBase31)}개)
      </text>
    `;
  }

  // 누적 Live와 누적 3M 사이의 이탈 면적 음영 (이탈 시작일 이후 강조)
  const areaColor = item.diff >= 0 ? 'var(--error)' : 'var(--drop)';
  const startShadeIdx = item.firstDevIdx >= 0 ? item.firstDevIdx : 0;
  if (n > 1 && (item.status === 'SURGE' || item.status === 'DROP' || item.status === 'UNPLANNED')) {
    const topPts = [];
    const botPts = [];
    for (let i = startShadeIdx; i < n; i++) {
      const cx = (padL + i * colW + colW / 2).toFixed(1);
      topPts.push(`${cx},${yCum(item.cumLive[i]).toFixed(1)}`);
      botPts.unshift(`${cx},${yCum(item.cumBase[i]).toFixed(1)}`);
    }
    html += `<polygon points="${topPts.concat(botPts).join(' ')}" fill="${areaColor}" fill-opacity="0.13" pointer-events="none" />`;
  }

  // 하단 일별 Live 계획 막대 + X축 날짜 + 인터랙티브 호버 영역
  item.dailyScaled.forEach((dv, i) => {
    const cx = padL + i * colW + colW / 2;
    const bx = cx - barW / 2;
    const bh = dv > 0 ? Math.max(3, (dv / maxDaily) * barMaxH) : 0;
    const by = padT + plotH - bh;
    const dt = dates[i] || { label: `D${i + 1}`, dow: '' };
    const isAfterDev = item.firstDevIdx >= 0 && i >= item.firstDevIdx;
    const barFill = isAfterDev && item.status === 'SURGE'
      ? 'var(--error)'
      : (isAfterDev && item.status === 'DROP' ? 'var(--drop)' : 'var(--primary)');

    html += `
      <g class="daily-col" data-day-idx="${i}" style="cursor: pointer;">
        <rect x="${padL + i * colW}" y="${padT}" width="${colW}" height="${plotH + padB}" fill="transparent" />
        ${dt.isWeekend ? `<rect x="${padL + i * colW}" y="${padT}" width="${colW}" height="${plotH}" fill="var(--surface-tint)" />` : ''}
        ${dv > 0 ? `<rect x="${bx}" y="${by}" width="${barW}" height="${bh}" rx="2" fill="${barFill}" fill-opacity="0.32" />` : ''}
        ${(i % 3 === 0 || i === n - 1) ? `
          <text x="${cx}" y="${padT + plotH + 16}" text-anchor="middle" font-size="11" fill="var(--text-muted)">${dt.label}</text>
          <text x="${cx}" y="${padT + plotH + 29}" text-anchor="middle" font-size="10.5" fill="var(--text-muted)">${dt.dow}</text>
        ` : ''}
      </g>
    `;
  });

  // 누적 3M/CKD 물동 기준선 (점선)
  const basePts = item.cumBase.map((v, i) => `${(padL + i * colW + colW / 2).toFixed(1)},${yCum(v).toFixed(1)}`).join(' ');
  html += `<polyline fill="none" stroke="var(--warning)" stroke-width="2" stroke-dasharray="6 4" points="${basePts}" pointer-events="none" />`;

  // 누적 데일리 Live 계획선 (실선)
  const liveLineColor = item.status === 'SURGE' || item.status === 'UNPLANNED'
    ? 'var(--error)'
    : (item.status === 'DROP' ? 'var(--drop)' : 'var(--primary)');
  const livePts = item.cumLive.map((v, i) => `${(padL + i * colW + colW / 2).toFixed(1)},${yCum(v).toFixed(1)}`).join(' ');
  html += `<polyline fill="none" stroke="${liveLineColor}" stroke-width="2.6" points="${livePts}" pointer-events="none" />`;

  // 마커 1: 최초 이탈 시작일 핀
  if (item.firstDevIdx >= 0 && item.firstDevIdx < n) {
    const fx = padL + item.firstDevIdx * colW + colW / 2;
    const fy = yCum(item.cumLive[item.firstDevIdx]);
    const fl = dates[item.firstDevIdx]?.label || '';
    const fAnchor = fx > W * 0.72 ? 'end' : (fx < W * 0.24 ? 'start' : 'middle');
    const pinColor = item.status === 'DROP' ? 'var(--drop)' : (item.status === 'UNPLANNED' ? 'var(--warning)' : 'var(--error)');
    html += `
      <line x1="${fx}" y1="${padT}" x2="${fx}" y2="${padT + plotH}" stroke="${pinColor}" stroke-width="1.4" stroke-dasharray="3 3" pointer-events="none" />
      <circle cx="${fx}" cy="${fy}" r="4.5" fill="${pinColor}" stroke="var(--surface)" stroke-width="1.5" pointer-events="none" />
      <text x="${fx}" y="${padT - 8}" text-anchor="${fAnchor}" font-size="11.5" font-weight="800" fill="${pinColor}">
        📍 ${fl} 이탈시작
      </text>
    `;
  }

  // 마커 2: 3M 31일 총물동 100% 돌파일 핀 (이탈시작일과 3일 이상 떨어져 있을 때 별도 라벨)
  if (item.breachTotalIdx >= 0 && item.breachTotalIdx < n) {
    const bx = padL + item.breachTotalIdx * colW + colW / 2;
    const by = yCum(item.cumLive[item.breachTotalIdx]);
    const bl = dates[item.breachTotalIdx]?.label || '';
    const closeToFirst = item.firstDevIdx >= 0 && Math.abs(item.breachTotalIdx - item.firstDevIdx) < 4;
    const bAnchor = bx > W * 0.7 ? 'end' : 'middle';
    html += `
      <circle cx="${bx}" cy="${by}" r="5" fill="var(--error)" stroke="var(--surface)" stroke-width="1.8" pointer-events="none" />
      <text x="${bx}" y="${closeToFirst ? Math.max(padT + 14, by - 10) : padT - 8}" text-anchor="${bAnchor}" font-size="11.5" font-weight="800" fill="var(--error)">
        🔥 ${bl} 총물동돌파
      </text>
    `;
  }

  svg.innerHTML = html;

  const defaultIdx = item.firstDevIdx >= 0 ? item.firstDevIdx : n - 1;
  const renderHoverText = (idx) => {
    const dt = dates[idx] || { label: '', dow: '' };
    const dv = item.dailyScaled[idx] || 0;
    const cl = item.cumLive[idx] || 0;
    const cb = item.cumBase[idx] || 0;
    const cdiff = cl - cb;
    const cpct = cb > 0 ? Math.round((cdiff / cb) * 100) : (cl > 0 ? 100 : 0);
    const clr = cdiff > 0 ? 'var(--error)' : (cdiff < 0 ? 'var(--drop)' : 'var(--text-secondary)');
    hoverBar.innerHTML = `
      <strong>${dt.label} (${dt.dow})</strong>
      <span>당일 Live: <strong>${fmt(dv)}개</strong></span>
      <span>누적 Live <strong>${fmt(cl)}</strong> vs 누적 3M <strong>${fmt(cb)}</strong></span>
      <span style="color: ${clr}; font-weight: 800;">누적이탈 ${fmtSigned(cdiff)}개 (${cpct >= 0 ? '+' : ''}${cpct}%)</span>
    `;
  };
  renderHoverText(defaultIdx);

  svg.querySelectorAll('.daily-col').forEach((g) => {
    g.addEventListener('mouseenter', () => {
      renderHoverText(Number(g.getAttribute('data-day-idx')));
    });
  });
}

function renderPnWaterfall(item) {
  const svg = document.getElementById('pnWaterfallSvg');
  const headline = document.getElementById('wfVolatilityHeadline');
  const W = 620, H = 250;
  const padL = 22, padR = 22, padT = 34, padB = 54;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const wh = item.whScaled || [];
  const steps = [];

  if (!wh.length) {
    steps.push({ label: '3M 물동', sub: '미등록(0)', type: 'initial', val: 0, start: 0, end: 0, run: 0, pctStr: '' });
    if (item.isCkdManual && item.ckd31 !== 0) {
      steps.push({ label: 'CKD 발주', sub: '📌수동입력', type: 'ckd', val: item.ckd31, start: 0, end: item.ckd31, run: item.ckd31, pctStr: '' });
    }
    const prev = steps[steps.length - 1].run;
    steps.push({ label: 'Live 이탈', sub: '돌발편성', type: 'delta', val: item.live31 - prev, start: prev, end: item.live31, run: item.live31, isLive: true, pctStr: '돌발' });
    steps.push({ label: '현재 Live', sub: '31일 계획', type: 'final', val: item.live31, start: 0, end: item.live31, run: item.live31, pctStr: '' });
  } else {
    const initWk = wh[0];
    steps.push({ label: `${initWk[0]} 최초`, sub: '3M 기준', type: 'initial', val: initWk[1], start: 0, end: initWk[1], run: initWk[1], pctStr: '' });
    let prev = initWk[1];

    const mids = wh.slice(1);
    mids.forEach(([wk, val], idx) => {
      const delta = val - prev;
      const isLast3m = idx === mids.length - 1;
      if (delta !== 0 || isLast3m) {
        const p = prev > 0 ? Math.round((delta / prev) * 100) : 0;
        steps.push({
          label: `${wk} 배포`,
          sub: delta === 0 ? '유지' : `${p >= 0 ? '+' : ''}${p}%`,
          type: 'delta',
          val: delta,
          start: prev,
          end: val,
          run: val,
        });
        prev = val;
      }
    });

    while (steps.length > 5) {
      const s1 = steps[1];
      const s2 = steps[2];
      const mergedDelta = s1.val + s2.val;
      const p = s1.start > 0 ? Math.round((mergedDelta / s1.start) * 100) : 0;
      steps.splice(1, 2, {
        label: s2.label,
        sub: `${p >= 0 ? '+' : ''}${p}%`,
        type: 'delta',
        val: mergedDelta,
        start: s1.start,
        end: s2.end,
        run: s2.run,
      });
    }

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
    const livePct = prev > 0 ? Math.round((liveDelta / prev) * 100) : 100;
    steps.push({
      label: 'Live 이탈',
      sub: `${livePct >= 0 ? '+' : ''}${livePct}%`,
      type: 'delta',
      val: liveDelta,
      start: prev,
      end: item.live31,
      run: item.live31,
      isLive: true,
    });

    steps.push({
      label: '현재 Live',
      sub: '비율적용',
      type: 'final',
      val: item.live31,
      start: 0,
      end: item.live31,
      run: item.live31,
    });
  }

  const initVal = steps[0].val;
  const netChange = item.live31 - initVal;
  const netPct = initVal > 0 ? Math.round((netChange / initVal) * 100) : 100;
  const grossSwing = steps.filter((s) => s.type === 'delta').reduce((acc, s) => acc + Math.abs(s.val), 0);
  headline.innerHTML =
    `최초(${steps[0].label}) 대비 <strong>${netPct >= 0 ? '+' : ''}${netPct}% (${fmtSigned(netChange)}개)</strong> · 주간 변동 포함 누적 흔들림 <strong style="color: var(--error)">${fmt(grossSwing)}개</strong>`;

  const maxY = Math.max(10, ...steps.flatMap((s) => [s.start, s.end])) * 1.18;
  const yOf = (v) => padT + plotH - (Math.max(0, v) / maxY) * plotH;
  const colW = plotW / steps.length;
  const barW = Math.min(48, colW * 0.56);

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
        <text x="${cx}" y="${labelY}" text-anchor="middle" font-size="11" font-weight="700" fill="${txtColor}">${valText}</text>
        <text x="${cx}" y="${padT + plotH + 17}" text-anchor="middle" font-size="11" font-weight="${s.isLive || s.type === 'ckd' ? '700' : '600'}" fill="${s.isLive ? 'var(--error)' : (s.type === 'ckd' ? 'var(--ckd)' : 'var(--text)')}">${s.label}</text>
        <text x="${cx}" y="${padT + plotH + 33}" text-anchor="middle" font-size="11" font-weight="${s.isLive ? '700' : '500'}" fill="${s.isLive ? 'var(--error)' : 'var(--text-muted)'}">${s.sub}</text>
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

function extractDateFromFilename(fileName) {
  const m = String(fileName || '').match(/(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return new Date().toISOString().slice(0, 10);
}

function buildDatesMetaFromStart(startDateStr, count = 31) {
  const parts = String(startDateStr || '').split('-').map(Number);
  const base = parts.length === 3 ? new Date(parts[0], parts[1] - 1, parts[2]) : new Date();
  const wkKr = ['일', '월', '화', '수', '목', '금', '토'];
  const dateCols = ['T','U','V','W','X','Y','Z','AA','AB','AC','AD','AE','AF','AG','AH','AI','AJ','AK','AL','AM','AN','AO','AP','AQ','AR','AS','AT','AU','AV','AW','AX'];
  const out = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(base.getTime());
    d.setDate(base.getDate() + i);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    out.push({
      col: dateCols[i] || `C${i}`,
      label: `${mm}/${dd}`,
      dow: wkKr[d.getDay()],
      isWeekend: d.getDay() === 0 || d.getDay() === 6,
      month: d.getMonth() + 1,
    });
  }
  return out;
}

async function handleCustomExcelUpload() {
  const f3m = document.getElementById('file3mInput').files[0];
  const fLive = document.getElementById('fileLiveInput').files[0];
  const dateInputVal = (document.getElementById('livePlanDateInput')?.value || '').trim();
  const msg = document.getElementById('uploadStatusMsg');
  if (!f3m && !fLive) {
    msg.textContent = '업로드할 엑셀(.xlsx) 파일을 선택해 주세요.';
    return;
  }
  msg.textContent = '엑셀 파싱 및 이력 저장 중... (수동 입력된 CKD 발주수량은 유지됩니다)';
  try {
    const byPn = {};
    rawDataset.items.forEach((it) => { byPn[it.pn] = JSON.parse(JSON.stringify(it)); });

    // 1) 1~2주 간격 3M 이동물동 업데이트 + IndexedDB 보존
    if (f3m) {
      const { sheetName, rows } = await parseXlsxSheet(f3m, true);
      if (rows[1]) {
        if (rows[1].E) monthLabels.m12 = String(rows[1].E).trim();
        if (rows[1].F) monthLabels.m01 = String(rows[1].F).trim();
        if (rows[1].G) monthLabels.m02 = String(rows[1].G).trim();
      }
      const saved3mByPn = {};
      Object.entries(rows).forEach(([rStr, row]) => {
        const r = Number(rStr);
        if (r <= 1) return;
        const pn = String(row.A || '').trim().toUpperCase();
        if (!pn || pn === 'P/NO') return;
        const ratio = Number(row.D) || 0;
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
        saved3mByPn[pn] = {
          in3m: 1, model: cur.model, part: cur.part, ratio,
          m12, m01, m02, m12a, m01a, m02a,
        };
      });
      rawDataset.meta.f1Name = `${f3m.name} (${sheetName})`;
      await idbPut(IDB_STORE_META, {
        key: 'latest_3m',
        f1Name: rawDataset.meta.f1Name,
        monthLabels: { ...monthLabels },
        updatedAt: new Date().toISOString(),
        itemsByPn: saved3mByPn,
      });
    }

    // 2) 매일 업데이트하는 PLAN_LIST Live 계획 -> 기준일자별 스냅샷 자동 저장!
    if (fLive) {
      const { rows } = await parseXlsxSheet(fLive, false);
      const dateCols = ['T','U','V','W','X','Y','Z','AA','AB','AC','AD','AE','AF','AG','AH','AI','AJ','AK','AL','AM','AN','AO','AP','AQ','AR','AS','AT','AU','AV','AW','AX'];
      const snapDate = dateInputVal || extractDateFromFilename(fLive.name);
      const datesMeta = buildDatesMetaFromStart(snapDate, dateCols.length);

      const snapPns = {};
      Object.entries(rows).forEach(([rStr, row]) => {
        const r = Number(rStr);
        if (r <= 2) return;
        const pn = String(row.B || '').trim().toUpperCase();
        if (!pn || pn === 'GRAND TOTAL') return;
        const planR = Math.round(Number(row.R) || 0);
        const stockQ = Math.round(Number(row.Q) || 0);
        const ln = String(row.A || '').trim();

        const rec = snapPns[pn] || {
          r: 0, q: 0, d: new Array(dateCols.length).fill(0), lines: [],
          pod: 0, poo: 0, shd: 0, sho: 0,
        };
        if (ln && ln !== '재고' && !rec.lines.includes(ln)) rec.lines.push(ln);
        rec.q += stockQ;
        rec.r += planR;
        rec.pod += Math.round((Number(row.C) || 0) + (Number(row.D) || 0) + (Number(row.G) || 0));
        rec.poo += Math.round((Number(row.E) || 0) + (Number(row.F) || 0));
        rec.shd += Math.round((Number(row.M) || 0) + (Number(row.N) || 0));
        rec.sho += Math.round((Number(row.O) || 0) + (Number(row.P) || 0));
        dateCols.forEach((c, idx) => { rec.d[idx] += Math.round(Number(row[c]) || 0); });
        snapPns[pn] = rec;
      });

      const newSnapshot = {
        date: snapDate,
        fileName: fLive.name,
        savedAt: new Date().toISOString(),
        dates: datesMeta,
        pns: snapPns,
      };

      const prevCurrentDate = state.currentSnapDate;
      dailySnapshots[snapDate] = newSnapshot;
      await idbPut(IDB_STORE_SNAPS, newSnapshot);

      rawDataset.items = Object.values(byPn);
      state.currentSnapDate = snapDate;
      if (prevCurrentDate && prevCurrentDate !== snapDate && dailySnapshots[prevCurrentDate]) {
        state.compareSnapDate = prevCurrentDate;
      }
      applySnapshotToDataset(snapDate);
    } else {
      rawDataset.items = Object.values(byPn);
    }

    populateLineOptions();
    syncSnapshotSelectors();
    renderAll();
    document.getElementById('uploadModal').classList.add('hidden');
    msg.textContent = '';
  } catch (err) {
    msg.textContent = '파싱 오류: ' + err.message;
  }
}

/* =========================================================================
 * 7-B. 일일 Live 스냅샷 이력 관리 모달 & JSON 백업/복원
 * ========================================================================= */
function renderSnapshotModalList() {
  const box = document.getElementById('snapshotListBox');
  const datesDesc = getSortedSnapDates().reverse();
  if (!box) return;

  if (!datesDesc.length) {
    box.innerHTML = `<div style="padding: 18px; text-align: center; color: var(--text-muted);">저장된 일일 스냅샷이 없습니다.</div>`;
    return;
  }

  box.innerHTML = datesDesc.map((dt) => {
    const s = dailySnapshots[dt];
    const pnsObj = s.pns || {};
    const pnCnt = Object.keys(pnsObj).length;
    const sumR = Object.values(pnsObj).reduce((acc, v) => acc + (v.r || 0), 0);
    const sumQ = Object.values(pnsObj).reduce((acc, v) => acc + (v.q || 0), 0);
    const isCur = dt === state.currentSnapDate;
    const isCmp = dt === state.compareSnapDate;

    return `
      <div style="display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--border);">
        <div style="display: flex; flex-direction: column; gap: 2px;">
          <div style="display: flex; align-items: center; gap: 6px;">
            <strong class="mono" style="font-size: 14px;">${dt}</strong>
            ${isCur ? `<span class="badge badge-ckd">현재 보기</span>` : ''}
            ${isCmp ? `<span class="badge badge-warning">비교 기준일</span>` : ''}
          </div>
          <div class="mono" style="font-size: 12px; color: var(--text-muted);">
            ${s.fileName || ''} · ${pnCnt}개 품번 · 원계획 ${fmt(sumR)} · 총재고 ${fmt(sumQ)}
          </div>
        </div>
        <div style="display: flex; align-items: center; gap: 6px;">
          ${!isCur ? `<button type="button" class="mini-reset-btn" data-snap-use-cur="${dt}">현재로 보기</button>` : ''}
          ${!isCur && !isCmp ? `<button type="button" class="mini-reset-btn" data-snap-use-cmp="${dt}">비교일 지정</button>` : ''}
          ${datesDesc.length > 1 ? `<button type="button" class="mini-reset-btn" data-snap-del="${dt}">삭제</button>` : ''}
        </div>
      </div>
    `;
  }).join('');

  box.querySelectorAll('[data-snap-use-cur]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.currentSnapDate = btn.getAttribute('data-snap-use-cur');
      applySnapshotToDataset(state.currentSnapDate);
      populateLineOptions();
      syncSnapshotSelectors();
      renderSnapshotModalList();
      renderAll();
    });
  });

  box.querySelectorAll('[data-snap-use-cmp]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.compareSnapDate = btn.getAttribute('data-snap-use-cmp');
      syncSnapshotSelectors();
      renderSnapshotModalList();
      renderAll();
    });
  });

  box.querySelectorAll('[data-snap-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = btn.getAttribute('data-snap-del');
      delete dailySnapshots[target];
      await idbDelete(IDB_STORE_SNAPS, target);
      const remain = getSortedSnapDates();
      if (state.currentSnapDate === target) {
        state.currentSnapDate = remain[remain.length - 1] || '';
        if (state.currentSnapDate) applySnapshotToDataset(state.currentSnapDate);
      }
      if (state.compareSnapDate === target) state.compareSnapDate = '';
      syncSnapshotSelectors();
      renderSnapshotModalList();
      renderAll();
    });
  });
}

function exportSnapshotsJson() {
  const payload = {
    updatedAt: new Date().toISOString().slice(0, 10),
    snapshots: getSortedSnapDates().map((d) => dailySnapshots[d]),
  };
  const blob = new Blob([JSON.stringify(payload)], { type: 'application/json;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `daily-snapshots-${payload.updatedAt}.json`;
  a.click();
  URL.revokeObjectURL(url);
  document.getElementById('snapshotModalMsg').textContent = `총 ${payload.snapshots.length}일치 이력이 JSON으로 백업되었습니다.`;
}

async function importSnapshotsJson(file) {
  const msg = document.getElementById('snapshotModalMsg');
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    const list = Array.isArray(data.snapshots) ? data.snapshots : [];
    let added = 0;
    for (const s of list) {
      if (s && s.date && s.pns) {
        dailySnapshots[s.date] = s;
        await idbPut(IDB_STORE_SNAPS, s);
        added++;
      }
    }
    const datesAsc = getSortedSnapDates();
    if (datesAsc.length) {
      state.currentSnapDate = datesAsc[datesAsc.length - 1];
      state.compareSnapDate = datesAsc.length >= 2 ? datesAsc[datesAsc.length - 2] : '';
      applySnapshotToDataset(state.currentSnapDate);
    }
    populateLineOptions();
    syncSnapshotSelectors();
    renderSnapshotModalList();
    renderAll();
    msg.textContent = `${added}일치 일일 스냅샷 이력을 불러와 저장했습니다.`;
  } catch (err) {
    msg.textContent = `백업 불러오기 오류: ${err.message}`;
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

// 일일 Live 비교분석 바 & 차트 ① 모드 전환 이벤트
document.getElementById('currentSnapSelect').addEventListener('change', (e) => {
  state.currentSnapDate = e.target.value;
  applySnapshotToDataset(state.currentSnapDate);
  populateLineOptions();
  syncSnapshotSelectors();
  renderAll();
});

document.getElementById('compareSnapSelect').addEventListener('change', (e) => {
  state.compareSnapDate = e.target.value;
  renderAll();
});

document.getElementById('filterDodChangedBtn').addEventListener('click', () => {
  state.onlyDodChanged = !state.onlyDodChanged;
  if (state.onlyDodChanged) {
    state.sortBy = 'LIVE_DOD_DIFF';
    const sortEl = document.getElementById('sortSelect');
    if (sortEl) sortEl.value = 'LIVE_DOD_DIFF';
  }
  renderAll();
});

document.getElementById('chart1Mode3mBtn').addEventListener('click', () => {
  state.chart1Mode = '3M';
  renderAll();
});

document.getElementById('chart1ModeDodBtn').addEventListener('click', () => {
  state.chart1Mode = 'DOD';
  renderAll();
});

// 스냅샷 이력 관리 모달 이벤트
document.getElementById('openSnapshotModalBtn').addEventListener('click', () => {
  renderSnapshotModalList();
  document.getElementById('snapshotModalMsg').textContent = '';
  document.getElementById('snapshotModal').classList.remove('hidden');
});
document.getElementById('closeSnapshotModalBtn').addEventListener('click', () => {
  document.getElementById('snapshotModal').classList.add('hidden');
});
document.getElementById('exportSnapshotsBtn').addEventListener('click', exportSnapshotsJson);
document.getElementById('importSnapshotsInput').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) importSnapshotsJson(f);
  e.target.value = '';
});

// 엑셀 업로드 & CSV 내보내기
document.getElementById('fileLiveInput').addEventListener('change', (e) => {
  const f = e.target.files[0];
  if (f) {
    const dtInp = document.getElementById('livePlanDateInput');
    if (dtInp) dtInp.value = extractDateFromFilename(f.name);
  }
});

document.getElementById('openUploadBtn').addEventListener('click', () => {
  const dtInp = document.getElementById('livePlanDateInput');
  if (dtInp && !dtInp.value) dtInp.value = new Date().toISOString().slice(0, 10);
  document.getElementById('uploadModal').classList.remove('hidden');
});
document.getElementById('closeUploadBtn').addEventListener('click', () => {
  document.getElementById('uploadModal').classList.add('hidden');
});
document.getElementById('applyUploadBtn').addEventListener('click', handleCustomExcelUpload);
document.getElementById('exportCsvBtn').addEventListener('click', exportCsv);

/* =========================================================================
 * 7-C. 고객사 제출용 [대응불가 & 잔업·특근비 청구 근거 리포트]
 * ========================================================================= */
function loadCostConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(LS_COST_KEY) || 'null');
    if (saved && Number(saved.uph) > 0 && Number(saved.hourlyRateMan) > 0) {
      costConfig = { uph: Number(saved.uph), hourlyRateMan: Number(saved.hourlyRateMan) };
    }
  } catch { /* ignore */ }
}

function getClaimReportItems() {
  const all = computeItems();
  return all
    .filter((x) => x.claimType === 'IMPOSSIBLE' || x.claimType === 'OVERTIME')
    .sort((a, b) => {
      if (a.claimType !== b.claimType) return a.claimType === 'IMPOSSIBLE' ? -1 : 1;
      return b.pct - a.pct || b.extraQty - a.extraQty;
    });
}

function renderClaimReportModal() {
  const uphInp = document.getElementById('cfgUphInput');
  const rateInp = document.getElementById('cfgRateInput');
  if (uphInp) uphInp.value = String(costConfig.uph);
  if (rateInp) rateInp.value = String(costConfig.hourlyRateMan);

  const items = getClaimReportItems();
  const dates = rawDataset.dates || [];
  const impItems = items.filter((x) => x.claimType === 'IMPOSSIBLE');
  const otItems = items.filter((x) => x.claimType === 'OVERTIME');
  const sumExtra = items.reduce((s, x) => s + x.extraQty, 0);
  const sumHours = items.reduce((s, x) => s + x.estHours, 0);
  const sumCost = items.reduce((s, x) => s + x.estCostMan, 0);

  document.getElementById('claimReportMeta').textContent =
    `기준일: ${state.currentSnapDate} · 3M 물동: ${rawDataset.meta?.f1Name || ''} · 경보 기준: ±${Math.round(state.threshold * 100)}% · 산출 단가: UPH ${costConfig.uph}개/h × ${costConfig.hourlyRateMan}만원/h`;

  document.getElementById('claimReportKpiSummary').innerHTML = `
    <div class="timeline-chip is-alert">
      <span style="font-size: 12px; font-weight: 700; color: var(--error);">🚨 대응불가 (물동초과 + 재고소진)</span>
      <strong class="mono" style="font-size: 18px; color: var(--error);">${fmt(impItems.length)}개 품번</strong>
      <span style="font-size: 12px; color: var(--text-secondary);">납기 조정 또는 해외 긴급선적비 청구 필요</span>
    </div>
    <div class="timeline-chip is-warn">
      <span style="font-size: 12px; font-weight: 700; color: var(--warning);">💰 잔업·특근비 청구 대상</span>
      <strong class="mono" style="font-size: 18px; color: var(--warning);">${fmt(otItems.length)}개 품번</strong>
      <span style="font-size: 12px; color: var(--text-secondary);">총 초과물량 +${fmt(sumExtra)}개 대응 투입</span>
    </div>
    <div class="timeline-chip is-alert">
      <span style="font-size: 12px; font-weight: 700; color: var(--error);">예상 추가공수 &amp; 청구 금액</span>
      <strong class="mono" style="font-size: 18px; color: var(--error);">${fmt(sumCost)}만원 (${fmt(sumHours)}h)</strong>
      <span style="font-size: 12px; color: var(--text-secondary);">사내 UPH·단가 기준 실시간 산출</span>
    </div>
  `;

  const tbody = document.getElementById('claimReportTableBody');
  if (!items.length) {
    tbody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 20px; color: var(--text-muted);">현재 설정된 이탈 기준(±${Math.round(state.threshold * 100)}%)을 초과한 대응불가·청구 대상 품번이 없습니다.</td></tr>`;
    return;
  }

  tbody.innerHTML = items.map((x) => {
    const isImp = x.claimType === 'IMPOSSIBLE';
    const vBadge = isImp
      ? `<span class="badge badge-error">🚨 대응불가</span>`
      : `<span class="badge badge-warning">💰 잔업·특근</span>`;
    const onset = x.firstDevIdx >= 0 && dates[x.firstDevIdx]
      ? `${dates[x.firstDevIdx].label}(${dates[x.firstDevIdx].dow})~`
      : '-';
    const ddayNote = isImp && x.stockoutIdx >= 0 && dates[x.stockoutIdx]
      ? ` <strong style="color:var(--error)">(${dates[x.stockoutIdx].label}결품)</strong>`
      : '';
    const pctStr = x.activeBase31 > 0 ? `+${Math.round(x.pct * 100)}%` : '돌발';

    return `
      <tr>
        <td>${vBadge}</td>
        <td><strong>${x.pn}</strong> <span style="color: var(--text-muted)">(${(x.lines || []).join(',') || '-'})</span></td>
        <td class="num">${Math.round((x.ratio || 0) * 100)}%</td>
        <td class="num">${fmt(x.activeBase31)}</td>
        <td class="num"><strong>${fmt(x.live31)}</strong></td>
        <td class="num" style="color: var(--error); font-weight: 700;">+${fmt(x.extraQty)} (${pctStr})</td>
        <td>${onset}${ddayNote}</td>
        <td class="num">${fmt(x.stockQ)}</td>
        <td class="num">${fmt(x.estHours)}h</td>
        <td class="num" style="font-weight: 800; color: var(--error);">${fmt(x.estCostMan)}만원</td>
      </tr>
    `;
  }).join('');
}

async function copyClaimSummaryText() {
  const items = getClaimReportItems();
  const dates = rawDataset.dates || [];
  const imp = items.filter((x) => x.claimType === 'IMPOSSIBLE');
  const ot = items.filter((x) => x.claimType === 'OVERTIME');
  const sumExtra = items.reduce((s, x) => s + x.extraQty, 0);
  const sumHours = items.reduce((s, x) => s + x.estHours, 0);
  const sumCost = items.reduce((s, x) => s + x.estCostMan, 0);

  const lines = [
    `[SL전자 생산팀] 3M 이동물동 대비 Live 계획 급변 — 대응불가 및 잔업·특근비 협의 요청 (${state.currentSnapDate} 기준)`,
    ``,
    `1. 요약`,
    `- 대응불가(물동초과 + 보유재고 소진): ${imp.length}개 품번 (납기 협의 또는 해외 긴급선적 필요)`,
    `- 잔업·특근비 청구 대상(물동초과/급변): ${ot.length}개 품번`,
    `- 총 초과물량: +${fmt(sumExtra)}개 / 예상 추가공수: ${fmt(sumHours)}h / 예상 잔업·특근비: ${fmt(sumCost)}만원 (UPH ${costConfig.uph}, ${costConfig.hourlyRateMan}만원/h 기준)`,
    ``,
    `2. 주요 대상 품번 (상위 15건)`,
    ...items.slice(0, 15).map((x, idx) => {
      const tag = x.claimType === 'IMPOSSIBLE' ? '[대응불가]' : '[잔업·특근]';
      const onset = x.firstDevIdx >= 0 && dates[x.firstDevIdx] ? dates[x.firstDevIdx].label : '-';
      const pctStr = x.activeBase31 > 0 ? `+${Math.round(x.pct * 100)}%` : '무계획돌발';
      return `${idx + 1}. ${tag} ${x.pn} (${(x.lines || []).join(',') || '-'}, 비율 ${Math.round((x.ratio || 0) * 100)}%) | 3M+CKD ${fmt(x.activeBase31)} → Live ${fmt(x.live31)} (+${fmt(x.extraQty)}, ${pctStr}, ${onset}부터 이탈) | 총재고 ${fmt(x.stockQ)} | 예상 ${x.estHours}h / ${fmt(x.estCostMan)}만원`;
    }),
  ];

  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    document.getElementById('claimCopyMsg').textContent = '메일·메신저용 요약 텍스트가 클립보드에 복사되었습니다!';
  } catch {
    document.getElementById('claimCopyMsg').textContent = '복사 권한이 없어 인쇄/PDF 저장을 이용해 주세요.';
  }
}

// 대응불가 / 잔업·특근 필터 & 고객사 청구 리포트 모달 이벤트
document.getElementById('filterImpossibleBtn').addEventListener('click', () => {
  state.claimFilter = state.claimFilter === 'IMPOSSIBLE' ? '' : 'IMPOSSIBLE';
  if (state.claimFilter) {
    state.sortBy = 'SURGE_PCT';
    document.getElementById('sortSelect').value = 'SURGE_PCT';
  }
  renderAll();
});

document.getElementById('filterOvertimeBtn').addEventListener('click', () => {
  state.claimFilter = state.claimFilter === 'OVERTIME' ? '' : 'OVERTIME';
  if (state.claimFilter) {
    state.sortBy = 'SURGE_PCT';
    document.getElementById('sortSelect').value = 'SURGE_PCT';
  }
  renderAll();
});

const openClaimReport = () => {
  renderClaimReportModal();
  document.getElementById('claimCopyMsg').textContent = '';
  document.getElementById('claimReportModal').classList.remove('hidden');
};
document.getElementById('openClaimReportBtn').addEventListener('click', openClaimReport);
document.getElementById('openClaimReportBtn2').addEventListener('click', openClaimReport);
document.getElementById('closeClaimReportBtn').addEventListener('click', () => {
  document.getElementById('claimReportModal').classList.add('hidden');
});
document.getElementById('applyCostCfgBtn').addEventListener('click', () => {
  const uph = Number(document.getElementById('cfgUphInput').value);
  const rate = Number(document.getElementById('cfgRateInput').value);
  if (uph > 0 && rate > 0) {
    costConfig = { uph, hourlyRateMan: rate };
    localStorage.setItem(LS_COST_KEY, JSON.stringify(costConfig));
    renderAll();
    renderClaimReportModal();
    document.getElementById('claimCopyMsg').textContent = `단가(UPH ${uph}, ${rate}만원/h)가 저장·반영되었습니다.`;
  }
});
document.getElementById('printClaimReportBtn').addEventListener('click', () => window.print());
document.getElementById('copyClaimTextBtn').addEventListener('click', copyClaimSummaryText);

// 기존 KPI 카드 클릭 시 claimFilter 해제
document.querySelectorAll('[data-status-filter]').forEach((card) => {
  card.addEventListener('click', () => { state.claimFilter = ''; renderAll(); });
});

loadCostConfig();
bootstrap();
