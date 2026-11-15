'use strict';

const app = document.querySelector('#app');
const state = {
  loading: false,
  connected: false,
  error: null,
  standards: [],
  records: []
};
let activeRequests = 0;

const SERVER_UNREACHABLE = '로컬 서버에 연결하지 못했습니다. 터미널에서 npm.cmd start(macOS: npm start)가 켜져 있는지 확인하세요.';

async function api(path, options = {}) {
  activeRequests += 1;
  state.loading = true;
  renderConnection();

  try {
    let response;
    try {
      response = await fetch(path, options);
    } catch {
      throw new Error(SERVER_UNREACHABLE);
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error('서버 응답을 읽을 수 없습니다.');
    }

    if (!response.ok) {
      const error = new Error(data.error || `HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }

    state.connected = true;
    state.error = null;
    return data;
  } catch (error) {
    if (!(error.status >= 400 && error.status < 500)) {
      state.error = error.message;
    }
    throw error;
  } finally {
    activeRequests -= 1;
    state.loading = activeRequests > 0;
    renderConnection();
  }
}

function renderConnection() {
  const connection = app.querySelector('.connection-status');
  let label = '연결 대기';
  let appearance = 'waiting';
  if (state.loading && !state.connected) {
    label = '연결 확인 중...';
    appearance = 'loading';
  } else if (state.error) {
    label = `조회 실패 (${state.error})`;
    appearance = 'error';
  } else if (state.connected) {
    label = '데이터 연결됨';
    appearance = 'connected';
  }

  if (connection) {
    connection.className = `connection-status ${appearance}`;
    connection.textContent = label;
  }

  const notice = app.querySelector('.notice-line');
  if (notice) {
    if (state.loading) {
      notice.textContent = '처리 중...';
      notice.className = 'notice-line loading';
    } else if (state.error) {
      notice.textContent = `오류: ${state.error}`;
      notice.className = 'notice-line error';
    } else {
      notice.textContent = '';
      notice.className = 'notice-line';
    }
  }
}

function renderStandardsTable() {
  const section = app.querySelector('.standards-section');
  if (!section) return;

  const table = document.createElement('table');
  table.className = 'standards-table';

  const headers = ['항목', '분류', '추가 확인 조건', '판단 보류 조건', '원문 인용'];
  const thead = document.createElement('thead');
  const headerRow = document.createElement('tr');
  for (const label of headers) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = label;
    headerRow.append(th);
  }
  thead.append(headerRow);
  table.append(thead);

  const tbody = document.createElement('tbody');
  for (const standard of state.standards) {
    const row = document.createElement('tr');
    const values = [
      `${standard.id || ''} · ${standard.name || ''}`,
      standard.category === 'quality' ? '택배 발송 확인' : '산업안전',
      standard.hazard_condition || '',
      standard.hold_condition || '',
      `"${standard.canonical_quote || ''}"`
    ];
    for (const value of values) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    tbody.append(row);
  }
  table.append(tbody);

  const wrapper = document.createElement('div');
  wrapper.className = 'standards-table-wrap';
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-label', '확인 기준 표');
  wrapper.setAttribute('tabindex', '0');
  wrapper.append(table);
  section.append(wrapper);
}

function formatRecordDate(value) {
  if (!value) return '일시 미상';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '일시 미상';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(date);
  const part = (type) => parts.find((entry) => entry.type === type)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

function renderRecordsTable() {
  const section = app.querySelector('.records-section');
  if (!section) return;

  const records = [...state.records].sort((left, right) => {
    const leftDate = Date.parse(left.created_at) || 0;
    const rightDate = Date.parse(right.created_at) || 0;
    return rightDate - leftDate;
  });

  if (records.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-message';
    empty.textContent = '등록된 사건이 없습니다. 새 사건을 등록하세요.';
    section.append(empty);
    return;
  }

  const table = document.createElement('table');
  table.className = 'records-table';
  const headers = ['상태', '사건 번호', '장소', '분류', '사진 수', '등록일'];
  const thead = document.createElement('thead');
  const headerRow = document.createElement('tr');
  for (const label of headers) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = label;
    headerRow.append(cell);
  }
  thead.append(headerRow);
  table.append(thead);

  const tbody = document.createElement('tbody');
  for (const record of records) {
    const row = document.createElement('tr');
    const values = [
      record.queue === 'awaiting_review' ? '검토 대기' : '상태 미상',
      record.record_id || '',
      record.location || '',
      record.category === 'safety' ? '산업안전' : '택배 발송 확인',
      `${Number(record.image_count) || 0}장`,
      formatRecordDate(record.created_at)
    ];
    for (const value of values) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    tbody.append(row);
  }
  table.append(tbody);

  const wrapper = document.createElement('div');
  wrapper.className = 'records-table-wrap';
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-label', '사건 목록 표');
  wrapper.setAttribute('tabindex', '0');
  wrapper.append(table);
  section.append(wrapper);
}

function render() {
  const screen = window.location.hash.slice(1);
  const isModels = screen === 'models';
  const isRecords = screen === 'records';

  app.innerHTML = `
    <header class="site-header">
      <a class="brand" href="#dashboard" aria-label="현장 리스크 대시보드 홈">
        <img src="/assets/factory-logo.png" alt="" width="44" height="44">
        <span>현장 리스크 대시보드</span>
      </a>
      <div class="connection-status waiting" role="status" aria-live="polite">연결 대기</div>
    </header>
    <main class="page">
      ${isModels ? '<nav class="breadcrumb"><a href="#dashboard">← 홈으로</a><span aria-current="page">확인 기준</span></nav>' : ''}
      ${isRecords ? '<nav class="breadcrumb"><a href="#dashboard">← 홈으로</a><span aria-current="page">사건 목록</span></nav>' : ''}
      <div class="notice-line" role="status" aria-live="polite"></div>
      <section class="page-content" aria-labelledby="page-title">
        ${isRecords ? `
          <div class="page-heading">
            <h1 id="page-title">사건 목록</h1>
            <a class="home-button" href="#dashboard">← 홈으로</a>
          </div>
          <section class="records-section" aria-label="전체 사건"></section>
        ` : isModels ? `
          <div class="page-heading">
            <div>
              <h1 id="page-title">확인 기준</h1>
              <p class="page-description">물류창고에서 구매자에게 택배를 보내기 전 확인할 발송·산업안전 기준입니다. 사진만으로 주문 일치나 배송 완료를 확정하지 않습니다.</p>
            </div>
            <a class="home-button" href="#dashboard">← 홈으로</a>
          </div>
          <section class="standards-section" aria-labelledby="standards-title">
            <h2 id="standards-title">택배 발송·산업안전 기준</h2>
          </section>
        ` : `
          <div class="page-heading">
            <h1 id="page-title">현장 리스크 확인</h1>
            <a class="home-button" href="#records">전체 사건</a>
          </div>
          <a class="criteria-link" href="#models">확인 기준 보기</a>
        `}
      </section>
    </main>
  `;
  renderConnection();
  if (isModels) renderStandardsTable();
  if (isRecords) renderRecordsTable();
}

let recordsLoaded = false;

async function loadRecords() {
  try {
    const data = await api('/api/records');
    state.records = Array.isArray(data.records) ? data.records : [];
    recordsLoaded = true;
    if (window.location.hash.slice(1) === 'records') render();
  } catch {
    state.records = [];
    recordsLoaded = false;
  }
}

window.addEventListener('hashchange', () => {
  const previousScreen = document.body.dataset.screen;
  const nextScreen = window.location.hash.slice(1);
  render();
  if (nextScreen === 'records' && !recordsLoaded) loadRecords();
  document.body.dataset.screen = nextScreen;
  if (previousScreen !== nextScreen) {
    window.scrollTo(0, 0);
  }
});

const initialScreen = window.location.hash.slice(1);
if (!['dashboard', 'models', 'records'].includes(initialScreen)) {
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#dashboard`);
}
document.body.dataset.screen = window.location.hash.slice(1);
render();
if (window.location.hash.slice(1) === 'records') loadRecords();

api('/api/standards')
  .then((data) => {
    state.standards = Array.isArray(data.standards) ? data.standards : [];
    if (window.location.hash.slice(1) === 'models') {
      render();
    }
  })
  .catch(() => {
    // 기준 목록은 이후 화면에서 사용합니다. 요청 오류는 연결 상태에 표시합니다.
  });