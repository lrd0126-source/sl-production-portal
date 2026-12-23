const DATA_URL = './data/programs.json';

const state = {
  programs: [],
  viewMode: 'card',
  search: '',
  category: '',
  type: '',
  status: '',
};

const els = {
  portalTitle: document.getElementById('portalTitle'),
  portalSubtitle: document.getElementById('portalSubtitle'),
  totalCountBadge: document.getElementById('totalCountBadge'),
  kpiTotal: document.getElementById('kpiTotal'),
  kpiActive: document.getElementById('kpiActive'),
  kpiDev: document.getElementById('kpiDev'),
  kpiMaint: document.getElementById('kpiMaint'),
  searchInput: document.getElementById('searchInput'),
  categoryFilter: document.getElementById('categoryFilter'),
  typeFilter: document.getElementById('typeFilter'),
  statusFilter: document.getElementById('statusFilter'),
  cardViewBtn: document.getElementById('cardViewBtn'),
  tableViewBtn: document.getElementById('tableViewBtn'),
  cardView: document.getElementById('cardView'),
  tableView: document.getElementById('tableView'),
  tableBody: document.getElementById('tableBody'),
  emptyState: document.getElementById('emptyState'),
  statusMessage: document.getElementById('statusMessage'),
  refreshBtn: document.getElementById('refreshBtn'),
  resetFiltersBtn: document.getElementById('resetFiltersBtn'),
  detailModal: document.getElementById('detailModal'),
  detailBadges: document.getElementById('detailBadges'),
  detailTitle: document.getElementById('detailTitle'),
  detailMeta: document.getElementById('detailMeta'),
  detailSummary: document.getElementById('detailSummary'),
  detailDescription: document.getElementById('detailDescription'),
  detailNotesWrap: document.getElementById('detailNotesWrap'),
  detailNotes: document.getElementById('detailNotes'),
  detailUrlWrap: document.getElementById('detailUrlWrap'),
  detailUrlText: document.getElementById('detailUrlText'),
  detailActionBtn: document.getElementById('detailActionBtn'),
  openAddModalBtn: document.getElementById('openAddModalBtn'),
  addModal: document.getElementById('addModal'),
  addProgramForm: document.getElementById('addProgramForm'),
  generatedJson: document.getElementById('generatedJson'),
  copyJsonBtn: document.getElementById('copyJsonBtn'),
};

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function getStatusBadgeClass(status) {
  if (status === '운영중') return 'badge-status-active';
  if (status === '개발 운영중') return 'badge-status-dev-active';
  if (status === '개발중') return 'badge-status-dev';
  if (status === '점검중') return 'badge-status-maint';
  return 'badge-status-default';
}

function getActionLabel(program) {
  if (program.type === '다운로드') return '파일 받기';
  return '열기';
}

function showBanner(message, isError = false) {
  els.statusMessage.textContent = message;
  els.statusMessage.classList.toggle('error', isError);
  els.statusMessage.classList.remove('hidden');
}

function hideBanner() {
  els.statusMessage.classList.add('hidden');
}

async function loadPrograms(showFeedback = false) {
  if (showFeedback) {
    showBanner('최신 데이터를 불러오는 중입니다...');
  }
  try {
    const res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const payload = await res.json();
    if (payload.portalTitle) {
      els.portalTitle.textContent = payload.portalTitle;
      document.title = payload.portalTitle;
    }
    if (payload.portalSubtitle) {
      els.portalSubtitle.textContent = payload.portalSubtitle;
    }
    state.programs = Array.isArray(payload.programs) ? payload.programs : [];
    populateFilters();
    updateStats();
    render();
    hideBanner();
  } catch (err) {
    showBanner(
      `프로그램 목록(data/programs.json)을 불러오지 못했습니다. (${err.message})`,
      true
    );
  }
}

function populateSelect(selectEl, defaultLabel, values, currentValue) {
  const unique = [...new Set(values.filter(Boolean))];
  selectEl.innerHTML = `<option value="">${escapeHtml(defaultLabel)}</option>`;
  unique.forEach((val) => {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = val;
    if (val === currentValue) opt.selected = true;
    selectEl.appendChild(opt);
  });
}

function populateFilters() {
  populateSelect(
    els.categoryFilter,
    '전체 분류',
    state.programs.map((p) => p.category),
    state.category
  );
  populateSelect(
    els.typeFilter,
    '전체 유형',
    state.programs.map((p) => p.type),
    state.type
  );
  populateSelect(
    els.statusFilter,
    '전체 상태',
    state.programs.map((p) => p.status),
    state.status
  );
}

function updateStats() {
  const total = state.programs.length;
  const active = state.programs.filter((p) => p.status === '운영중').length;
  const dev = state.programs.filter((p) => p.status === '개발중' || p.status === '개발 운영중').length;
  const maint = state.programs.filter((p) => p.status === '점검중').length;

  els.totalCountBadge.textContent = `${total}건`;
  els.kpiTotal.textContent = String(total);
  els.kpiActive.textContent = String(active);
  els.kpiDev.textContent = String(dev);
  els.kpiMaint.textContent = String(maint);
}

function getFilteredPrograms() {
  const q = state.search.trim().toLowerCase();
  return state.programs.filter((p) => {
    if (state.category && p.category !== state.category) return false;
    if (state.type && p.type !== state.type) return false;
    if (state.status && p.status !== state.status) return false;
    if (!q) return true;

    const haystack = [
      p.title,
      p.summary,
      p.description,
      p.developer,
      p.category,
      p.type,
      p.status,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}

function renderActionButton(program) {
  const label = getActionLabel(program);
  const url = (program.url || '').trim();
  if (!url) {
    return `<button type="button" class="btn btn-disabled" aria-disabled="true" title="data/programs.json에 URL을 등록하면 활성화됩니다">${escapeHtml(label)}</button>`;
  }
  const downloadAttr = program.type === '다운로드' ? ' download' : '';
  return `<a class="btn btn-navy" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer"${downloadAttr}>${escapeHtml(label)}</a>`;
}

function renderCards(items) {
  els.cardView.innerHTML = items
    .map(
      (p) => `
      <article class="program-card">
        <div class="card-badges">
          <span class="badge badge-category">${escapeHtml(p.category)} / ${escapeHtml(p.type)}</span>
          <span class="badge ${getStatusBadgeClass(p.status)}">${escapeHtml(p.status)}</span>
        </div>
        <h3 class="card-title">${escapeHtml(p.title)}</h3>
        <p class="card-dev">개발자: ${escapeHtml(p.developer)}</p>
        <p class="card-summary">${escapeHtml(p.summary)}</p>
        <div class="card-footer">
          <span class="card-date">${escapeHtml(p.updatedAt)}</span>
          <div class="card-actions">
            <button type="button" class="btn btn-outline" data-detail-id="${escapeHtml(p.id)}">상세보기</button>
            ${renderActionButton(p)}
          </div>
        </div>
      </article>
    `
    )
    .join('');
}

function renderTable(items) {
  els.tableBody.innerHTML = items
    .map(
      (p) => `
      <tr>
        <td><span class="badge badge-category">${escapeHtml(p.category)} / ${escapeHtml(p.type)}</span></td>
        <td><span class="badge ${getStatusBadgeClass(p.status)}">${escapeHtml(p.status)}</span></td>
        <td class="table-title">${escapeHtml(p.title)}</td>
        <td class="table-summary">${escapeHtml(p.summary)}</td>
        <td>${escapeHtml(p.developer)}</td>
        <td>${escapeHtml(p.updatedAt)}</td>
        <td class="col-actions">
          <button type="button" class="btn btn-outline btn-sm" data-detail-id="${escapeHtml(p.id)}">상세보기</button>
          ${renderActionButton(p)}
        </td>
      </tr>
    `
    )
    .join('');
}

function render() {
  const filtered = getFilteredPrograms();
  const isEmpty = filtered.length === 0;

  els.emptyState.classList.toggle('hidden', !isEmpty);
  els.cardView.classList.toggle('hidden', isEmpty || state.viewMode !== 'card');
  els.tableView.classList.toggle('hidden', isEmpty || state.viewMode !== 'table');

  if (!isEmpty) {
    renderCards(filtered);
    renderTable(filtered);
  }
}

function openDetailModal(programId) {
  const program = state.programs.find((p) => p.id === programId);
  if (!program) return;

  els.detailBadges.innerHTML = `
    <span class="badge badge-category">${escapeHtml(program.category)} / ${escapeHtml(program.type)}</span>
    <span class="badge ${getStatusBadgeClass(program.status)}">${escapeHtml(program.status)}</span>
  `;
  els.detailTitle.textContent = program.title;
  els.detailMeta.textContent = `개발자: ${program.developer} · 등록/수정일: ${program.updatedAt}`;
  els.detailSummary.textContent = program.summary || '-';
  els.detailDescription.textContent = program.description || program.summary || '-';

  if (program.notes) {
    els.detailNotes.textContent = program.notes;
    els.detailNotesWrap.classList.remove('hidden');
  } else {
    els.detailNotesWrap.classList.add('hidden');
  }

  const url = (program.url || '').trim();
  if (url) {
    els.detailUrlText.textContent = url;
    els.detailUrlWrap.classList.remove('hidden');
    els.detailActionBtn.href = url;
    els.detailActionBtn.textContent = getActionLabel(program);
    els.detailActionBtn.classList.remove('btn-disabled');
    els.detailActionBtn.removeAttribute('aria-disabled');
  } else {
    els.detailUrlText.textContent = '아직 등록되지 않았습니다. (data/programs.json의 url 필드에 입력)';
    els.detailUrlWrap.classList.remove('hidden');
    els.detailActionBtn.removeAttribute('href');
    els.detailActionBtn.textContent = '링크 미등록';
    els.detailActionBtn.classList.add('btn-disabled');
    els.detailActionBtn.setAttribute('aria-disabled', 'true');
  }

  els.detailModal.classList.remove('hidden');
}

function buildDraftProgram() {
  const fd = new FormData(els.addProgramForm);
  const title = (fd.get('title') || '').toString().trim();
  const slugBase = title
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, '-')
    .replace(/^-+|-+$/g, '');

  return {
    id: slugBase || `program-${Date.now()}`,
    category: (fd.get('category') || '').toString().trim() || '기타',
    type: (fd.get('type') || '웹').toString(),
    status: (fd.get('status') || '운영중').toString(),
    title: title || '새 프로그램',
    developer: (fd.get('developer') || '').toString().trim() || '미입력',
    summary: (fd.get('summary') || '').toString().trim() || '',
    description:
      (fd.get('description') || '').toString().trim() ||
      (fd.get('summary') || '').toString().trim() ||
      '',
    updatedAt:
      (fd.get('updatedAt') || '').toString() ||
      new Date().toISOString().slice(0, 10),
    url: (fd.get('url') || '').toString().trim(),
    notes: (fd.get('notes') || '').toString().trim(),
  };
}

function updateJsonPreview() {
  const draft = buildDraftProgram();
  els.generatedJson.textContent = JSON.stringify(draft, null, 2);
}

function openAddModal() {
  const dateInput = els.addProgramForm.querySelector('input[name="updatedAt"]');
  if (dateInput && !dateInput.value) {
    dateInput.value = new Date().toISOString().slice(0, 10);
  }
  updateJsonPreview();
  els.addModal.classList.remove('hidden');
}

function closeModal(modalId) {
  const el = document.getElementById(modalId);
  if (el) el.classList.add('hidden');
}

// Event Listeners
els.searchInput.addEventListener('input', (e) => {
  state.search = e.target.value;
  render();
});

els.categoryFilter.addEventListener('change', (e) => {
  state.category = e.target.value;
  render();
});

els.typeFilter.addEventListener('change', (e) => {
  state.type = e.target.value;
  render();
});

els.statusFilter.addEventListener('change', (e) => {
  state.status = e.target.value;
  render();
});

els.cardViewBtn.addEventListener('click', () => {
  state.viewMode = 'card';
  els.cardViewBtn.classList.add('active');
  els.tableViewBtn.classList.remove('active');
  render();
});

els.tableViewBtn.addEventListener('click', () => {
  state.viewMode = 'table';
  els.tableViewBtn.classList.add('active');
  els.cardViewBtn.classList.remove('active');
  render();
});

els.refreshBtn.addEventListener('click', () => {
  loadPrograms(true);
});

els.resetFiltersBtn.addEventListener('click', () => {
  state.search = '';
  state.category = '';
  state.type = '';
  state.status = '';
  els.searchInput.value = '';
  els.categoryFilter.value = '';
  els.typeFilter.value = '';
  els.statusFilter.value = '';
  render();
});

document.addEventListener('click', (e) => {
  const detailBtn = e.target.closest('[data-detail-id]');
  if (detailBtn) {
    openDetailModal(detailBtn.getAttribute('data-detail-id'));
    return;
  }

  const closeBtn = e.target.closest('[data-close-modal]');
  if (closeBtn) {
    closeModal(closeBtn.getAttribute('data-close-modal'));
    return;
  }

  if (e.target.classList.contains('modal-backdrop')) {
    e.target.classList.add('hidden');
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    els.detailModal.classList.add('hidden');
    els.addModal.classList.add('hidden');
  }
});

els.openAddModalBtn.addEventListener('click', openAddModal);

els.addProgramForm.addEventListener('input', updateJsonPreview);

els.copyJsonBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(els.generatedJson.textContent);
    els.copyJsonBtn.textContent = '복사 완료!';
    setTimeout(() => {
      els.copyJsonBtn.textContent = 'JSON 복사';
    }, 1800);
  } catch {
    els.copyJsonBtn.textContent = '직접 드래그해 복사하세요';
  }
});

els.addProgramForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const draft = buildDraftProgram();
  state.programs.unshift(draft);
  populateFilters();
  updateStats();
  render();
  closeModal('addModal');
  showBanner(
    `"${draft.title}" 항목이 현재 화면에 미리보기로 추가되었습니다. 팀 전체에 반영하려면 생성된 JSON을 GitHub의 data/programs.json에 커밋하세요.`
  );
});

loadPrograms();
