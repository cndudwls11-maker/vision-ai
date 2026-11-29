'use strict';

const app = document.querySelector('#app');
const state = {
  loading: false,
  connected: false,
  error: null,
  standards: [],
  standardsLoaded: false,
  records: [],
  reviewCount: null,
  queueCounts: null,
  reviewFilterActive: false,
  recordDetail: null,
  recordDetailError: null,
  integrationStatus: null,
  integrationModes: null,
  setupRequired: false
};
let activeRequests = 0;
let formRequest = null;
let formError = null;
let formErrorScreen = null;
let successNotice = null;
let successTimer = null;
let selectionNotice = null;
let selectionNoticeTimer = null;
let editRequest = null;
let editError = null;
let editErrorTimer = null;
let reviewRequest = null;
let reviewError = null;
let reviewErrorTimer = null;
let actionRequest = null;
let actionError = null;
let actionErrorTimer = null;
let pendingDetail = null;
let workflowStep = null;
let selectedStandardId = 'C-01';
const evidenceJobs = new Map();
const evidencePollers = new Map();
const latestEvidenceJobs = new Map();
const evidenceJobGenerations = new Map();
// 사진 판독(Gemini) 요청도 기준 확인처럼 사건마다 따로 기다립니다.
const aiJobs = new Map();
const aiPollers = new Map();
const latestAiJobs = new Map();
const aiJobGenerations = new Map();
const AI_TIMEOUT_RETRY = 'Gemini 응답이 늦거나 연결이 끊겨 AI 초안을 받지 못했습니다. Gemini가 붐빌 때 생길 수 있습니다. 3분쯤 뒤 이 사건을 다시 열어 AI 초안이 없으면 다시 요청해 주세요.';
const UNREADABLE_PHOTO = '사진 내용을 확인할 수 없습니다.';
const unreadablePhotoRecords = new Set();
const ACTIVE_JOBS_KEY = 'vision_active_jobs';
let storedActiveJobs = [];
let notificationStartup = Promise.resolve();
try {
  const saved = JSON.parse(sessionStorage.getItem(ACTIVE_JOBS_KEY) || '[]');
  if (Array.isArray(saved)) storedActiveJobs = saved.filter((job) => job && typeof job === 'object');
} catch {
  // 탭 저장 공간을 사용할 수 없으면 서버 작업 목록으로 복구합니다.
}
let notificationJobs = [];
let notificationsOpen = false;
let notificationRevision = 0;
let notificationRefreshInProgress = false;
let resultNavigation = null;
const acknowledgingJobs = new Set();
let repositoryImagesLoaded = false;
let repositoryImagesAvailable = false;
let repositoryImagesPromise = null;
let repositoryImages = [];
let repositoryImagesError = null;
const PROVENANCE_MARK = '[Repository Images:';

const SERVER_UNREACHABLE = '로컬 서버에 연결하지 못했습니다. 터미널에서 npm.cmd start(macOS: npm start)가 켜져 있는지 확인하세요.';

function currentScreen() {
  return window.location.hash.slice(1).split('?')[0];
}

function currentRecordId() {
  const match = currentScreen().match(/^records\/([^/]+)(?:\/(?:edit|review|action))?$/);
  if (!match || match[1] === 'new') return null;
  try { return decodeURIComponent(match[1]); } catch { return match[1]; }
}

function saveActiveJobs() {
  try {
    const jobs = [...evidenceJobs.entries()].map(([recordId, job]) => ({
      job_id: job.jobId || job.job_id || null,
      job_type: 'evidence_check',
      record_id: recordId,
      standard_id: job.standardId || job.standard_id || '',
      request_id: job.request_id || '',
      requested_at: job.requestedAt || job.created_at || ''
    })).concat([...aiJobs.entries()].map(([recordId, job]) => ({
      job_id: job.jobId || job.job_id || null,
      job_type: 'analyze',
      record_id: recordId,
      request_id: job.request_id || '',
      requested_at: job.requestedAt || job.created_at || ''
    })));
    sessionStorage.setItem(ACTIVE_JOBS_KEY, JSON.stringify(jobs));
    storedActiveJobs = jobs;
  } catch {
    // 탭 저장 공간이 차단되어도 현재 화면의 확인은 계속합니다.
  }
}

function earlierRequestTime(first, second) {
  const times = [first, second].map((value) => Date.parse(value)).filter(Number.isFinite);
  return times.length ? new Date(Math.min(...times)).toISOString() : '';
}

function elapsedText(value) {
  const start = Date.parse(value);
  if (!Number.isFinite(start)) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
  return seconds < 60 ? `${seconds}초 지남` : `${Math.floor(seconds / 60)}분 ${seconds % 60}초 지남`;
}

function appendElapsed(container, value) {
  if (!elapsedText(value)) return;
  const elapsed = document.createElement('span');
  elapsed.className = 'request-elapsed';
  elapsed.dataset.elapsedSince = value;
  elapsed.textContent = elapsedText(value);
  container.append(' ', elapsed);
}

function tickElapsed() {
  app.querySelectorAll('[data-elapsed-since]').forEach((element) => {
    element.textContent = elapsedText(element.dataset.elapsedSince);
  });
}

function reconcileActiveJobs(jobs) {
  const savedJobs = storedActiveJobs;
  for (const job of jobs) {
    if (job.job_type === 'analyze') {
      reconcileAiJob(job, savedJobs);
      continue;
    }
    if (job.job_type !== 'evidence_check') continue;
    const saved = savedJobs.find((item) => (item.job_id && item.job_id === job.job_id)
      || (item.request_id && item.request_id === job.request_id));
    const current = evidenceJobs.get(job.record_id);
    if (!['queued', 'running'].includes(job.status)) {
      if (current && (current.jobId === job.job_id || current.request_id === job.request_id)) {
        evidenceJobs.delete(job.record_id);
        clearTimeout(evidencePollers.get(job.record_id));
        evidencePollers.delete(job.record_id);
        latestEvidenceJobs.set(job.record_id, job);
        syncEvidenceButton(job.record_id);
        renderEvidenceStatus(job.record_id);
        if (job.status === 'succeeded') refreshEvidenceResult(job.record_id);
      }
      continue;
    }
    if (current && current.jobId !== job.job_id && current.request_id !== job.request_id) continue;
    const requestedAt = earlierRequestTime(current?.requestedAt || saved?.requested_at, job.created_at);
    evidenceJobs.set(job.record_id, { ...job, jobId: job.job_id, standardId: job.standard_id, requestedAt });
    latestEvidenceJobs.set(job.record_id, job);
    startEvidencePolling(job.record_id, 2000);
    syncEvidenceButton(job.record_id);
    renderEvidenceStatus(job.record_id);
  }
  saveActiveJobs();
}

// 알림 목록에 담는 작업 종류: 기준 확인 작업과 판독 작업입니다.
const NOTIFICATION_JOB_TYPES = ['evidence_check', 'analyze'];

// 보내는 중인 요청(아직 작업 번호가 없는 것)을 기준 확인·판독 모두 모읍니다.
function sendingNotificationItems() {
  return [
    ...[...evidenceJobs.entries()].filter(([, job]) => job.status === 'sending')
      .map(([recordId]) => ({ status: 'sending', job_type: 'evidence_check', record_id: recordId })),
    ...[...aiJobs.entries()].filter(([, job]) => job.status === 'sending')
      .map(([recordId]) => ({ status: 'sending', job_type: 'analyze', record_id: recordId }))
  ];
}

// 알림 제목은 작업의 job_type으로 고르고, 설명은 기준 확인 알림과 같은 문장을 씁니다.
function notificationMessages(job) {
  const descriptions = {
    sending: '요청을 보내고 있어요.',
    queued: '요청을 접수했습니다. 순서가 되면 분석을 시작합니다.',
    running: '분석 결과를 기다리고 있어요. 다른 사건을 확인해도 됩니다. 준비되면 사이트에서 알려드릴게요.',
    succeeded: '분석이 완료되어 결과를 확인할 수 있습니다.',
    interrupted: '처리가 중단됐습니다. 저장된 결과를 확인해 주세요.'
  };
  if (job.job_type === 'analyze') {
    if (job.status === 'interrupted' && job.error?.code === 'NETWORK_TIMEOUT') {
      return ['AI 초안 요청이 중단됐습니다', AI_TIMEOUT_RETRY];
    }
    const titles = {
      sending: 'AI 초안 요청 전송 중...',
      queued: 'AI 초안 요청 접수',
      running: 'AI 초안 분석 중',
      succeeded: 'AI 초안이 준비됐습니다.',
      failed: 'AI 초안 생성 실패',
      interrupted: '처리가 중단됐습니다'
    };
    const failed = job.error?.message || 'Gemini 사진 설명을 받지 못했습니다. 잠시 뒤 다시 요청하세요.';
    return titles[job.status]
      ? [titles[job.status], job.status === 'failed' ? failed : descriptions[job.status]]
      : ['AI 초안 요청', '요청 상태를 확인할 수 없습니다.'];
  }
  const titles = {
    sending: '기준 근거 대조 요청 전송 중...',
    queued: '기준 근거 대조 접수',
    running: '기준 근거 대조 중',
    succeeded: '기준 근거 대조가 완료됐습니다.',
    failed: '기준 근거 대조 실패',
    interrupted: '처리가 중단됐습니다'
  };
  const failed = job.error?.message || '기준 확인에 실패했습니다.';
  return titles[job.status]
    ? [titles[job.status], job.status === 'failed' ? failed : descriptions[job.status]]
    : ['기준 근거 대조', '요청 상태를 확인할 수 없습니다.'];
}

function renderNotificationList() {
  const list = app.querySelector('.notification-list');
  if (!list) return;
  const jobs = notificationJobs.filter((job) => NOTIFICATION_JOB_TYPES.includes(job.job_type) && !job.acknowledged);
  const sending = sendingNotificationItems();
  list.replaceChildren();
  if (!jobs.length && !sending.length) {
    const empty = document.createElement('p');
    empty.className = 'notification-empty';
    empty.textContent = '새로운 요청 알림이 없습니다.';
    list.append(empty);
    return;
  }
  const items = [...jobs, ...sending];
  for (const job of items) {
    const [title, description] = notificationMessages(job);
    const item = document.createElement('article');
    item.className = 'notification-item';
    const heading = document.createElement('h3');
    heading.textContent = title;
    const record = document.createElement('p');
    record.className = 'notification-record';
    record.textContent = `사건 ${job.record_id || ''}`;
    const message = document.createElement('p');
    message.textContent = description;
    item.append(heading, record, message);
    if (['queued', 'running'].includes(job.status)) {
      const active = (job.job_type === 'analyze' ? aiJobs : evidenceJobs).get(job.record_id);
      appendElapsed(message, active?.jobId === job.job_id ? active.requestedAt : job.created_at);
    }
    if (job.job_id && ['succeeded', 'failed', 'interrupted'].includes(job.status)) {
      const actions = document.createElement('div');
      actions.className = 'notification-item-actions';
      if (job.status === 'succeeded') {
        const view = document.createElement('button');
        view.type = 'button';
        view.textContent = '결과 보기';
        view.disabled = acknowledgingJobs.has(job.job_id);
        view.addEventListener('click', () => viewNotificationResult(job));
        actions.append(view);
      }
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.textContent = '닫기';
      dismiss.disabled = acknowledgingJobs.has(job.job_id);
      dismiss.addEventListener('click', () => acknowledgeNotification(job));
      actions.append(dismiss);
      item.append(actions);
    }
    list.append(item);
  }
}

function renderNotificationControls() {
  const toggle = app.querySelector('#request-notifications-toggle');
  const panel = app.querySelector('#request-notifications-panel');
  const count = app.querySelector('.notification-count');
  if (!toggle || !panel || !count) return;
  const total = notificationJobs.filter((job) => NOTIFICATION_JOB_TYPES.includes(job.job_type) && !job.acknowledged).length
    + sendingNotificationItems().length;
  count.hidden = total === 0;
  count.textContent = total ? String(total) : '';
  toggle.setAttribute('aria-expanded', String(notificationsOpen));
  toggle.setAttribute('aria-label', total ? `요청 알림 ${total}개` : '요청 알림');
  panel.hidden = !notificationsOpen;
  renderNotificationList();
}

function setNotificationsOpen(open, restoreFocus = false) {
  notificationsOpen = open;
  renderNotificationControls();
  if (restoreFocus) app.querySelector('#request-notifications-toggle')?.focus();
}

async function loadNotificationJobs() {
  if (notificationRefreshInProgress) return;
  notificationRefreshInProgress = true;
  const revision = notificationRevision;
  try {
    const response = await fetch('/api/jobs');
    if (!response.ok) return;
    const data = await response.json();
    if (Array.isArray(data.jobs) && revision === notificationRevision) {
      notificationJobs = data.jobs;
      reconcileActiveJobs(data.jobs);
      renderNotificationControls();
    }
  } catch {
    // 알림을 읽지 못해도 다른 화면은 그대로 이용합니다.
  } finally {
    notificationRefreshInProgress = false;
  }
}

async function acknowledgeNotification(job) {
  if (!job.job_id || acknowledgingJobs.has(job.job_id)) return false;
  acknowledgingJobs.add(job.job_id);
  renderNotificationControls();
  try {
    const response = await fetch(`/api/jobs/${encodeURIComponent(job.job_id)}/ack`, { method: 'POST' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '알림을 닫지 못했습니다.');
    notificationRevision += 1;
    notificationJobs = notificationJobs.map((item) => item.job_id === job.job_id ? data.job : item);
    const latestJobs = job.job_type === 'analyze' ? latestAiJobs : latestEvidenceJobs;
    const latest = latestJobs.get(job.record_id);
    if (latest?.job_id === job.job_id || latest?.jobId === job.job_id) latest.acknowledged = true;
    if (job.job_type === 'analyze') renderAiStatus(job.record_id);
    else renderEvidenceStatus(job.record_id);
    return true;
  } catch (error) {
    showSelectionNotice(error.message || '알림을 닫지 못했습니다.');
    return false;
  } finally {
    acknowledgingJobs.delete(job.job_id);
    renderNotificationControls();
  }
}

async function viewNotificationResult(job) {
  if (!job.record_id || !job.job_id) return;
  try {
    const response = await fetch(`/api/records/${encodeURIComponent(job.record_id)}`);
    const detail = await response.json();
    if (!response.ok || detail.record?.record_id !== job.record_id) throw new Error(detail.error || '사건을 불러오지 못했습니다.');
    await notificationStartup;
    const screen = `records/${encodeURIComponent(job.record_id)}`;
    resultNavigation = { job, detail, screen };
    if (job.job_type !== 'analyze') {
      const waiting = evidenceJobs.get(job.record_id);
      selectedStandardId = waiting?.standardId || waiting?.standard_id || job.standard_id || 'C-01';
    }
    setNotificationsOpen(false);
    if (currentScreen() === screen) {
      state.recordDetail = detail;
      state.recordDetailError = null;
      render();
      finishResultNavigation();
    } else {
      window.location.hash = `#${screen}`;
    }
  } catch (error) {
    resultNavigation = null;
    showSelectionNotice(error.message || '사건을 불러오지 못했습니다.');
  }
}

function finishResultNavigation() {
  if (!resultNavigation || currentScreen() !== resultNavigation.screen || state.recordDetail?.record?.record_id !== resultNavigation.job.record_id) return;
  const job = resultNavigation.job;
  resultNavigation = null;
  // 판독 결과를 보러 왔으면 사진 설명 칸을 펼쳐 둡니다.
  if (job.job_type === 'analyze') openAiDetails(job.record_id);
  acknowledgeNotification(job);
}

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
      // 저장소 스위치가 live인데 Apps Script 웹앱 주소가 없으면 머리말에 "설정 필요"를 보여 줍니다.
      if (data?.status === 'setup_required' || response.status === 503) state.setupRequired = true;
      const error = new Error(data.error || `HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }

    state.connected = true;
    state.error = null;
    state.setupRequired = false;
    return data;
  } catch (error) {
    if (!(error.status >= 400 && error.status < 500)) {
      state.error = error.message;
      state.connected = false;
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
  } else if (state.setupRequired) {
    label = '설정 필요 (GAS Web App 배포 대기)';
    appearance = 'setup';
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
    } else if (actionError && actionError.screen === currentScreen()) {
      notice.textContent = actionError.direct ? actionError.message : `저장 실패: ${actionError.message}`;
      notice.className = 'notice-line error';
    } else if (reviewError && reviewError.screen === currentScreen()) {
      notice.textContent = `저장 실패: ${reviewError.message}`;
      notice.className = 'notice-line error';
    } else if (editError && editError.screen === currentScreen()) {
      notice.textContent = `수정 실패: ${editError.message}`;
      notice.className = 'notice-line error';
    } else if (state.error && !state.setupRequired) {
      notice.textContent = `오류: ${state.error}`;
      notice.className = 'notice-line error';
    } else if (selectionNotice) {
      notice.textContent = selectionNotice;
      notice.className = 'notice-line error';
    } else if (formError && formErrorScreen === currentScreen()) {
      notice.textContent = `오류: ${formError}`;
      notice.className = 'notice-line error';
    } else if (successNotice) {
      notice.textContent = successNotice;
      notice.className = 'notice-line success';
    } else if (state.integrationStatus) {
      // 연동 상태는 세 칸으로 나눠 늘 보여 줍니다(문서 기준은 live가 아닌 것이 있을 때만이지만 사용자 부탁으로 live일 때도 보여 줍니다).
      const modes = state.integrationModes;
      const label = (mode) => (mode === 'off' ? '꺼짐' : mode);
      const texts = [
        `저장소 ${modes.storage === 'mock' ? '로컬 저장' : 'Google 시트'}`,
        `Gemini ${label(modes.gemini)}`,
        `NotebookLM ${label(modes.notebooklm)}`
      ];
      const parts = [document.createTextNode('연동 상태: ')];
      texts.forEach((text, index) => {
        if (index > 0) parts.push(document.createTextNode(' · '));
        const tag = document.createElement('span');
        tag.className = 'integration-tag';
        tag.textContent = text;
        parts.push(tag);
      });
      notice.replaceChildren(...parts);
      notice.className = 'notice-line integration-status';
    } else {
      notice.textContent = '';
      notice.className = 'notice-line';
    }
  }
}

function showSelectionNotice(message) {
  selectionNotice = message;
  clearTimeout(selectionNoticeTimer);
  selectionNoticeTimer = setTimeout(() => {
    selectionNotice = null;
    renderConnection();
  }, 4000);
  renderConnection();
  const notice = app.querySelector('.notice-line');
  if (notice && notice.textContent === message) notice.scrollIntoView({ block: 'nearest' });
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

function visibleMemo(value) {
  return String(value || '').split(PROVENANCE_MARK)[0].trim();
}

function recordStatus(record) {
  const summary = record.review_summary;
  const labels = { additional_check: '추가 확인', awaiting_review: '검토 대기', confirmed_risk: '대응 필요' };
  if (!summary) return '상태 미상';
  return labels[summary.queue] || (summary.queue === null ? (summary.completion_recorded_after_review ? '완료 기록 있음' : (summary.review?.decision || '상태 미상')) : '상태 미상');
}

function createStatusBadge(record) {
  const label = recordStatus(record);
  const colors = { '추가 확인': 'additional', '대응 필요': 'risk', '검토 대기': 'waiting', '완료 기록 있음': 'waiting', '해당 없음': 'waiting', '기준 충족': 'satisfied' };
  const badge = document.createElement('span');
  badge.className = `record-status-badge ${colors[label] || 'unknown'}`;
  badge.textContent = label;
  return badge;
}

function recordCheckReason(summary) {
  if (!summary) return '';
  const review = summary.review;
  if (summary.queue === 'awaiting_review') return '사진과 사건 정보를 확인하고 판단을 남겨주세요';
  if (summary.queue === 'confirmed_risk') return '확인된 위험의 대응 기록을 확인하세요';
  if (summary.queue === 'additional_check') {
    if (summary.context_changed?.after_review) return '판단 후 정보가 바뀌어 다시 확인해야 합니다';
    if (summary.context_changed?.after_action) return '조치 후 정보가 바뀌어 다시 확인해야 합니다';
    // 판단 기록에 적은 내용이 없으면 사진 설명의 추가 확인 글을 씁니다.
    if (review?.decision === '판단 보류') return review.basis || review.followup_note || summary.ai?.additional_checks || '판단 보류된 사건으로 추가 확인이 필요합니다';
    return summary.ai?.additional_checks || '추가 확인이 필요한 사건입니다';
  }
  if (summary.queue === null) {
    if (summary.completion_recorded_after_review === true) return '대응 조치 완료가 확인된 사건입니다';
    return review?.basis || '확인이 완료된 사건입니다';
  }
  return '';
}

function homeEvidenceLabel(record) {
  const summary = record.review_summary || {};
  const evidence = summary.evidence;
  if (!evidence) return '근거 미확인';
  if (summary.context_changed?.after_evidence || evidence.input_version !== (record.version || 1)) {
    return '수정 전 기준 대조됨 (재확인 권장)';
  }
  const sufficient = evidence.sufficient === true && evidence.match === true
    && String(evidence.source_id || '').trim() && String(evidence.quote || '').trim();
  if (!sufficient) return '근거 부족';
  const comparison = state.standardsLoaded && state.standards.length
    ? compareEvidenceQuote(evidence.quote, state.standards, evidence.standard_id) : null;
  return comparison?.title ? '인용 기준 확인 필요' : '출처 대조 완료';
}

function homeCardActionLabel(summary = {}) {
  if (summary.queue === 'confirmed_risk') return '조치 기록';
  if (summary.review && summary.queue !== 'additional_check') return '기록 보기';
  // 사진 설명만 있어도 "이어서 확인"입니다.
  if (summary.review || summary.evidence || summary.ai) return '이어서 확인';
  return '확인 시작';
}

function renderReviewCards() {
  const section = app.querySelector('.review-cards-content');
  if (!section) return;
  section.replaceChildren();

  const priority = { additional_check: 0, awaiting_review: 1, confirmed_risk: 2 };
  const records = state.records
    .filter((record) => Object.hasOwn(priority, record.review_summary?.queue) && (!state.reviewFilterActive || record.review_summary.queue === 'awaiting_review'))
    .sort((left, right) => {
      const queueDifference = priority[left.review_summary.queue] - priority[right.review_summary.queue];
      if (queueDifference) return queueDifference;
      const dateDifference = (Date.parse(left.created_at) || 0) - (Date.parse(right.created_at) || 0);
      return dateDifference || String(left.record_id || '').localeCompare(String(right.record_id || ''), 'en', { numeric: true });
    })
    .slice(0, 6);

  if (records.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-message';
    empty.textContent = state.reviewFilterActive ? '해당하는 사건이 없습니다.' : '현재 확인이 필요한 사건이 없습니다.';
    section.append(empty);
    if (state.reviewFilterActive) {
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.className = 'review-reset-button';
      reset.textContent = '전체 보기';
      reset.addEventListener('click', () => {
        state.reviewFilterActive = false;
        renderReviewFilter();
        renderReviewCards();
        app.querySelector('.review-filter-button')?.focus();
      });
      section.append(reset);
    }
    return;
  }

  const grid = document.createElement('div');
  grid.className = 'review-card-grid';
  for (const record of records) {
    const card = document.createElement('article');
    card.className = 'review-card';
    const imageArea = document.createElement('div');
    imageArea.className = 'review-card-image';
    const image = document.createElement('img');
    image.alt = '현장 사진';
    image.addEventListener('error', () => {
      const fallback = document.createElement('p');
      fallback.className = 'review-card-image-error';
      fallback.textContent = '사진을 불러오지 못했습니다';
      image.replaceWith(fallback);
    });
    image.src = `/api/records/${encodeURIComponent(record.record_id)}/images/0`;
    imageArea.append(image);

    const details = document.createElement('div');
    details.className = 'review-card-details';
    const status = createStatusBadge(record);
    const location = document.createElement('p');
    location.className = 'review-card-location';
    const category = record.category === 'safety' ? '산업안전' : '택배 발송 확인';
    location.textContent = `${record.location || ''} · ${category}`;
    // 관찰 칸: 사진 설명이 있으면 AI 관찰, 없으면 지금처럼 현장 메모를 보여 줍니다.
    const memo = document.createElement('p');
    const memoText = visibleMemo(record.memo);
    const ai = record.review_summary?.ai;
    if (ai?.facts) {
      const changed = record.review_summary.context_changed || {};
      const label = !Date.parse(ai.created_at || '') ? 'AI 관찰(시점 불명)' : changed.after_ai ? 'AI 관찰(수정 전 자료)' : 'AI 관찰';
      memo.textContent = `${label}: ${ai.facts}`;
    } else {
      memo.textContent = memoText ? `현장 메모: ${memoText}` : '현장 메모 없음';
    }
    const reason = document.createElement('p');
    reason.className = 'review-card-reason';
    reason.textContent = `확인 이유: ${recordCheckReason(record.review_summary)}`;
    const evidence = document.createElement('p');
    evidence.className = 'review-card-evidence';
    evidence.textContent = `출처 대조: ${homeEvidenceLabel(record)}`;
    details.append(status, location, memo, reason, evidence);
    if (Number(record.image_count) >= 2) {
      const count = document.createElement('p');
      count.className = 'review-card-count';
      count.textContent = `사진 ${Number(record.image_count)}장`;
      details.append(count);
    }
    const link = document.createElement('a');
    link.className = 'primary-button button-link review-card-action';
    link.href = `#records/${encodeURIComponent(record.record_id)}`;
    link.textContent = homeCardActionLabel(record.review_summary);
    details.append(link);
    card.append(imageArea, details);
    grid.append(card);
  }
  section.append(grid);
}

function renderReviewFilter() {
  const button = app.querySelector('.review-filter-button');
  const count = app.querySelector('.review-filter-count');
  if (!button || !count) return;
  button.setAttribute('aria-pressed', String(state.reviewFilterActive));
  count.textContent = state.reviewCount === null ? '—' : String(state.reviewCount);
  for (const queue of ['additional_check', 'confirmed_risk']) {
    const element = app.querySelector(`[data-queue-count="${queue}"]`);
    if (element) element.textContent = state.queueCounts ? String(state.queueCounts[queue] ?? 0) : '—';
  }
}

function renderRecentRecords() {
  const section = app.querySelector('.recent-records-section');
  if (!section) return;
  section.replaceChildren();
  if (state.records.length === 0) return;

  const title = document.createElement('h2');
  title.id = 'recent-records-title';
  title.textContent = '최근 등록한 사건';
  const table = document.createElement('table');
  table.className = 'recent-records-table';
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const label of ['사건 번호', '장소', '분류', '상태', '등록일']) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.textContent = label;
    headRow.append(cell);
  }
  head.append(headRow);
  table.append(head);
  const body = document.createElement('tbody');
  const recent = [...state.records]
    .sort((left, right) => (Date.parse(right.created_at) || 0) - (Date.parse(left.created_at) || 0))
    .slice(0, 3);
  for (const record of recent) {
    const row = document.createElement('tr');
    const values = [
      record.record_id || '',
      record.location || '',
      record.category === 'safety' ? '산업안전' : '택배 발송 확인',
      recordStatus(record),
      formatRecordDate(record.created_at)
    ];
    for (const value of values) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    body.append(row);
  }
  table.append(body);
  section.append(title, table);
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
  const headers = ['상태', '사건 번호', '장소', '분류', '버전', '사진 수', '등록일', '이동'];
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
      recordStatus(record),
      record.record_id || '',
      record.location || '',
      record.category === 'safety' ? '산업안전' : '택배 발송 확인',
      `v${Number.isInteger(record.version) ? record.version : 1}`,
      `${Number(record.image_count) || 0}장`,
      formatRecordDate(record.created_at)
    ];
    for (const [index, value] of values.entries()) {
      const cell = document.createElement('td');
      if (index === 0) {
        cell.append(createStatusBadge(record));
      } else if (index === 1) {
        const link = document.createElement('a');
        link.href = `#records/${encodeURIComponent(record.record_id)}`;
        link.textContent = value;
        cell.append(link);
      } else {
        cell.textContent = value;
      }
      row.append(cell);
    }
    const actionCell = document.createElement('td');
    const detailLink = document.createElement('a');
    detailLink.className = 'home-button button-link';
    detailLink.href = `#records/${encodeURIComponent(record.record_id)}`;
    detailLink.textContent = '상세 보기';
    actionCell.append(detailLink);
    row.append(actionCell);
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

async function loadRecordDetail(recordId) {
  state.recordDetail = null;
  state.recordDetailError = null;
  const requestedScreen = currentScreen();
  try {
    const detail = await api(`/api/records/${encodeURIComponent(recordId)}`);
    await notificationStartup;
    if (currentScreen() !== requestedScreen) return;
    state.recordDetail = detail;
    const waiting = evidenceJobs.get(recordId);
    if (waiting?.standardId || waiting?.standard_id) selectedStandardId = waiting.standardId || waiting.standard_id;
    if (app.querySelector('.record-detail-section')) {
      loadEvidenceJob(recordId);
      loadAiJob(recordId);
    }
  } catch (error) {
    if (currentScreen() !== requestedScreen) return;
    state.recordDetailError = error.message;
  }
  render();
}

function renderRecordDetail() {
  const detail = state.recordDetail;
  const section = app.querySelector('.record-detail-section');
  if (!section) return;
  if (!detail?.record) {
    section.textContent = state.recordDetailError || '사건을 불러오는 중입니다.';
    return;
  }
  const record = detail.record;
  const heading = document.createElement('h1');
  heading.id = 'page-title';
  heading.textContent = record.location;
  const metadata = document.createElement('p');
  metadata.className = 'page-description';
  metadata.textContent = `${record.category === 'quality' ? '택배 발송 확인' : '산업안전'} · 등록: ${formatRecordDate(record.created_at)}`;
  const editLink = document.createElement('a');
  editLink.className = 'detail-edit-link';
  editLink.href = `#records/${encodeURIComponent(record.record_id)}/edit`;
  editLink.textContent = '정보 수정';
  metadata.append(' · ', editLink);
  const statusLine = document.createElement('p');
  statusLine.className = 'detail-status';
  statusLine.append('상태: ', createStatusBadge({ review_summary: detail.review_summary }));
  const reason = recordCheckReason(detail.review_summary);
  if (reason) {
    const reasonText = document.createElement('span');
    reasonText.className = 'detail-status-reason';
    reasonText.textContent = `(${reason})`;
    statusLine.append(' ', reasonText);
  }
  const contextChanged = detail.review_summary?.context_changed || {};
  // 사진 설명을 받은 뒤 사건 정보를 고친 경우(after_ai)도 상세 위쪽 경고에 넣습니다.
  const changedSinceReview = Boolean(contextChanged.after_review || contextChanged.after_action || contextChanged.after_evidence || contextChanged.after_ai);
  const warning = document.createElement('p');
  warning.className = 'detail-context-warning';
  warning.textContent = '정보가 수정됐습니다. 현재 사진과 내용을 다시 확인해 주세요.';
  warning.hidden = !changedSinceReview;
  const guide = document.createElement('section');
  guide.className = 'detail-guide';
  const guideLead = document.createElement('p');
  guideLead.textContent = '이 사진에서 확인할 점을 살펴보고, 처리할 내용을 남겨주세요.';
  const guideSteps = document.createElement('div');
  guideSteps.className = 'detail-guide-steps';
  const photoStep = document.createElement('span');
  photoStep.textContent = '1. 사진';
  const aiStep = document.createElement('span');
  aiStep.textContent = '2. AI 사진 설명 (Gemini)';
  const modelStep = document.createElement('span');
  modelStep.textContent = '3. 모델 예측 (Teachable Machine)';
  const criteriaStep = document.createElement('span');
  criteriaStep.textContent = '4. 관련 기준 확인 (NotebookLM)';
  const reviewStep = document.createElement('span');
  reviewStep.textContent = '5. 내 판단 남기기';
  const isRisk = detail.review_summary?.queue === 'confirmed_risk';
  const isCompleted = Boolean(detail.final_review) && detail.review_summary?.queue !== 'additional_check';
  const imageCount = Number.isSafeInteger(record.image_count) && record.image_count > 0 ? record.image_count : 0;
  const matchingCriteria = state.standards.filter((standard) => standard.category === record.category);
  if (state.standardsLoaded && !matchingCriteria.some((standard) => standard.id === selectedStandardId)) {
    selectedStandardId = matchingCriteria[0]?.id || '';
  }
  const selectedEvidence = detail.evidence_by_standard?.[selectedStandardId];
  const staleEvidence = selectedEvidence && (selectedEvidence.input_version !== (record.version || 1) || contextChanged.after_evidence);
  // "지금 버전"의 사진 설명: 판독한 사건 정보 버전이 지금 사건 버전과 같은 설명입니다.
  const freshDraft = Boolean(detail.ai_draft) && (Number(detail.ai_draft.input_version) || 1) === (record.version || 1);
  // 처음 열 때 단계: 사진이 없으면 1, 지금 버전의 사진 설명이 없으면 2, 현재 정보 버전의 모델 예측이 없으면 3,
  // 지금 버전의 기준 확인 결과가 없으면 4, 아니면 5. 꺼진 연동의 단계는 건너뜁니다.
  // 연동 상태를 받기 전에 정한 단계는 "다음" 단추를 누르기 전이면 다시 그릴 때 새로 정합니다.
  // 모델 예측은 다음 번호에서 만들므로 지금은 현재 정보 버전의 예측이 아직 없는 것으로 보고 3단계를 고릅니다.
  const hasModelPrediction = false;
  function initialStep(evidence, stale) {
    if (imageCount === 0) return 1;
    if (state.integrationModes?.gemini !== 'off' && !freshDraft) return 2;
    if (!hasModelPrediction) return 3;
    if (state.integrationModes?.notebooklm !== 'off' && (!evidence || stale)) return 4;
    return 5;
  }
  let currentStep = null;
  if (!isRisk && !isCompleted) {
    currentStep = workflowStep?.recordId === record.record_id ? workflowStep.step : initialStep(selectedEvidence, staleEvidence);
  }
  const steps = [photoStep, aiStep, modelStep, criteriaStep, reviewStep];
  guideSteps.append(...steps);
  const guideMessage = document.createElement('p');
  const STEP_MESSAGES = {
    1: '먼저 확인할 사진을 등록해 주세요.',
    2: 'Gemini 사진 설명을 확인해 주세요.',
    3: 'Teachable Machine 모델 예측을 확인해 주세요.',
    4: 'AI 결과를 확인했다면, NotebookLM으로 관련 기준을 찾아 사진과 비교해 주세요.',
    5: '사진과 기준을 비교하고, 직접 확인한 판단을 남겨주세요.'
  };
  function showStep(step) {
    steps.forEach((item, index) => { item.className = index === step - 1 ? 'current-step' : ''; });
    guideMessage.textContent = STEP_MESSAGES[step];
  }
  if (isRisk) {
    guideMessage.textContent = '어떤 조치를 했는지 기록해 주세요.';
  } else if (isCompleted) {
    guideMessage.textContent = '판단이 저장됐습니다. 기록을 다시 확인할 수 있습니다.';
  } else {
    showStep(currentStep);
  }
  // "다음" 단추로 옮긴 단계는 기억해 두고, 다시 그려도 그 단계를 유지합니다.
  function goToStep(step) {
    if (isRisk || isCompleted) return;
    workflowStep = { recordId: record.record_id, step };
    showStep(step);
  }
  guide.append(guideLead, guideSteps, guideMessage);

  const workArea = document.createElement('div');
  workArea.className = 'detail-work-area';
  const photos = document.createElement('section');
  photos.className = 'detail-photos';
  photos.setAttribute('aria-labelledby', 'detail-photos-title');

  const photoHeading = document.createElement('div');
  photoHeading.className = 'detail-photos-heading';
  const photoTitle = document.createElement('h2');
  photoTitle.id = 'detail-photos-title';
  photoTitle.textContent = '확인할 사진';
  const photoMetadata = document.createElement('p');
  photoMetadata.textContent = `${record.location} · 사진 총 ${imageCount}장`;
  photoHeading.append(photoTitle, photoMetadata);

  const viewer = document.createElement('div');
  viewer.className = 'detail-photo-viewer';
  const image = document.createElement('img');
  image.className = 'detail-photo-main';
  const errorMessage = document.createElement('p');
  errorMessage.className = 'detail-photo-error';
  errorMessage.textContent = '사진을 불러오지 못했습니다.';
  errorMessage.hidden = true;
  image.addEventListener('error', () => {
    image.hidden = true;
    errorMessage.hidden = false;
  });
  image.addEventListener('load', () => {
    // 사진 파일은 열렸지만 가로나 세로가 1픽셀 이하이면 사진 내용을 확인할 수 없는 사건입니다.
    if (image.naturalWidth <= 1 || image.naturalHeight <= 1) {
      unreadablePhotoRecords.add(record.record_id);
      image.hidden = true;
      errorMessage.textContent = UNREADABLE_PHOTO;
      errorMessage.hidden = false;
      return;
    }
    image.hidden = false;
    errorMessage.hidden = true;
  });
  viewer.append(image, errorMessage);

  const counter = document.createElement('p');
  counter.className = 'detail-photo-counter';
  counter.setAttribute('aria-live', 'polite');
  const thumbnails = document.createElement('div');
  thumbnails.className = 'detail-photo-thumbnails';
  thumbnails.setAttribute('aria-label', '사진 선택');
  const buttons = [];
  const photoUrl = (index) => `/api/records/${encodeURIComponent(record.record_id)}/images/${index}`;
  function selectPhoto(index) {
    image.hidden = false;
    errorMessage.hidden = true;
    errorMessage.textContent = '사진을 불러오지 못했습니다.';
    image.alt = `${record.location} 현장 사진 ${index + 1}`;
    image.src = photoUrl(index);
    counter.textContent = `사진 ${index + 1} / ${imageCount}`;
    buttons.forEach((button, buttonIndex) => button.setAttribute('aria-pressed', String(buttonIndex === index)));
  }
  if (imageCount > 1) {
    for (let index = 0; index < imageCount; index += 1) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'detail-photo-thumbnail';
      button.setAttribute('aria-label', `사진 ${index + 1}`);
      const thumbnail = document.createElement('img');
      thumbnail.src = photoUrl(index);
      thumbnail.alt = '';
      button.append(thumbnail);
      button.addEventListener('click', () => selectPhoto(index));
      buttons.push(button);
      thumbnails.append(button);
    }
  }
  if (imageCount > 0) {
    selectPhoto(0);
  } else {
    image.hidden = true;
    errorMessage.hidden = false;
  }
  photos.append(photoHeading, viewer, counter);
  if (imageCount > 1) photos.append(thumbnails);
  const memo = visibleMemo(record.memo);
  if (memo) {
    const memoLine = document.createElement('p');
    memoLine.className = 'detail-photo-memo';
    memoLine.textContent = `현장 메모: ${memo}`;
    photos.append(memoLine);
  }
  const rawMemo = String(record.memo || '');
  const sourceIndex = rawMemo.indexOf(PROVENANCE_MARK);
  if (sourceIndex !== -1) {
    const source = document.createElement('details');
    source.className = 'detail-photo-source';
    const summary = document.createElement('summary');
    summary.textContent = '사진 출처';
    const content = document.createElement('p');
    content.textContent = rawMemo.slice(sourceIndex);
    source.append(summary, content);
    photos.append(source);
  }
  const reviewColumn = document.createElement('div');
  reviewColumn.className = 'detail-review-column';
  const criteria = document.createElement('section');
  criteria.className = 'detail-criteria';
  criteria.setAttribute('aria-labelledby', 'detail-criteria-title');
  const criteriaTitle = document.createElement('h2');
  criteriaTitle.id = 'detail-criteria-title';
  criteriaTitle.textContent = '4. 관련 기준 확인 (NotebookLM)';
  const jobStatus = document.createElement('div');
  jobStatus.className = 'evidence-job-status';
  jobStatus.setAttribute('role', 'status');
  const evidenceResult = document.createElement('div');
  evidenceResult.className = 'evidence-result-container';
  const matchingStandards = matchingCriteria;
  if (state.standardsLoaded && !matchingStandards.some((standard) => standard.id === selectedStandardId)) {
    selectedStandardId = matchingStandards[0]?.id || '';
  }
  const criteriaLabel = document.createElement('label');
  criteriaLabel.className = 'detail-criteria-label';
  criteriaLabel.textContent = '무엇을 확인할까요?';
  const criteriaSelect = document.createElement('select');
  criteriaSelect.setAttribute('aria-label', '무엇을 확인할까요?');
  for (const standard of matchingStandards) {
    const option = document.createElement('option');
    option.value = standard.id;
    option.textContent = standard.name;
    criteriaSelect.append(option);
  }
  criteriaSelect.value = selectedStandardId;
  criteriaSelect.disabled = !matchingStandards.length;
  criteriaLabel.append(criteriaSelect);
  const criteriaPreview = document.createElement('div');
  const findButton = document.createElement('button');
  findButton.type = 'button';
  findButton.className = 'primary-button';
  findButton.textContent = '관련 기준 찾기';
  const notebookOff = state.integrationModes?.notebooklm === 'off';
  // 지금 버전의 사진 설명이 있을 때만 켭니다.
  findButton.disabled = notebookOff || !freshDraft || !state.standardsLoaded || !matchingStandards.length;
  const activeJob = evidenceJobs.get(record.record_id);
  if (activeJob) {
    findButton.disabled = true;
    findButton.textContent = '기준 근거 대조 중...';
  }
  function updateCriteriaPreview() {
    criteriaPreview.replaceChildren();
    const standard = matchingStandards.find((item) => item.id === selectedStandardId);
    if (!standard) {
      const message = document.createElement('p');
      message.textContent = state.standardsLoaded ? '이 사건의 분류에 맞는 확인 기준이 없습니다.' : '확인 기준을 불러오고 있어요.';
      criteriaPreview.append(message);
      return;
    }
    const hazard = document.createElement('p');
    const hazardLabel = document.createElement('strong');
    hazardLabel.textContent = '확인할 점:';
    hazard.append(hazardLabel, ` ${standard.hazard_condition || ''}`);
    const preview = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = '미리 읽어볼 기준';
    const quote = document.createElement('blockquote');
    quote.textContent = standard.canonical_quote || '';
    const hold = document.createElement('p');
    hold.textContent = standard.hold_condition || '';
    preview.append(summary, quote, hold);
    criteriaPreview.append(hazard, preview);
  }
  criteriaSelect.addEventListener('change', () => {
    selectedStandardId = criteriaSelect.value;
    updateCriteriaPreview();
    renderEvidenceStatus(record.record_id);
    renderEvidenceResult(record.record_id);
    const result = detail.evidence_by_standard?.[selectedStandardId];
    const needsCheck = !result || result.input_version !== (record.version || 1) || contextChanged.after_evidence;
    // 다른 기준을 골랐을 때 그 기준의 확인이 필요하면 4단계로 옮깁니다(사진 설명이나 모델 예측 단계가 먼저면 그대로 둡니다).
    if (initialStep(result, needsCheck) === 4) goToStep(4);
  });
  updateCriteriaPreview();
  const findHint = document.createElement('p');
  findHint.className = 'detail-criteria-hint';
  findHint.textContent = '먼저 2단계 Gemini 설명을 준비해 주세요.';
  // (모델 예측으로 기준을 찾는 조건은 다음 번호에서 모델 예측과 함께 바꿉니다.)
  findHint.hidden = freshDraft;
  const nextButton = document.createElement('button');
  nextButton.type = 'button';
  nextButton.className = 'home-button';
  nextButton.textContent = '다음: 내 판단 남기기';
  nextButton.addEventListener('click', () => {
    goToStep(5);
    review.scrollIntoView({ block: 'start', behavior: 'smooth' });
    reviewLink.focus({ preventScroll: true });
  });
  criteria.append(criteriaTitle, jobStatus, evidenceResult, criteriaLabel, criteriaPreview, findButton);
  findButton.addEventListener('click', async () => {
    if (evidenceJobs.has(record.record_id)) return;
    const standardId = criteriaSelect.value;
    const requestId = `req_evid_${record.record_id}_${crypto.randomUUID()}`;
    const requestedAt = new Date().toISOString();
    evidenceJobGenerations.set(record.record_id, (evidenceJobGenerations.get(record.record_id) || 0) + 1);
    evidenceJobs.set(record.record_id, { jobId: null, standardId, status: 'sending', request_id: requestId, requestedAt });
    saveActiveJobs();
    renderNotificationControls();
    syncEvidenceButton(record.record_id);
    renderEvidenceStatus(record.record_id);
    try {
      const response = await fetch(`/api/records/${encodeURIComponent(record.record_id)}/evidence-check`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ standard_id: standardId, request_id: requestId })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '기준 확인 요청을 보내지 못했습니다.');
      const pending = { jobId: data.job_id, standardId, status: data.status, standard_id: standardId, input_version: record.version || 1, acknowledged: false, request_id: data.request_id || requestId, requestedAt };
      evidenceJobs.set(record.record_id, pending);
      saveActiveJobs();
      latestEvidenceJobs.set(record.record_id, pending);
      const notification = { job_id: data.job_id, job_type: 'evidence_check', record_id: record.record_id, status: data.status, acknowledged: false };
      if (!notificationJobs.some((job) => job.job_id === notification.job_id)) notificationJobs.push(notification);
      notificationRevision += 1;
      renderNotificationControls();
      renderEvidenceStatus(record.record_id);
      startEvidencePolling(record.record_id);
    } catch (error) {
      evidenceJobs.delete(record.record_id);
      saveActiveJobs();
      syncEvidenceButton(record.record_id);
      renderNotificationControls();
      latestEvidenceJobs.set(record.record_id, { status: 'failed', standard_id: standardId, input_version: record.version || 1, error: { message: error.message } });
      renderEvidenceStatus(record.record_id);
    }
  });
  if (notebookOff) {
    const offMessage = document.createElement('p');
    offMessage.className = 'detail-criteria-hint';
    offMessage.textContent = 'NotebookLM 연동이 꺼져 있습니다(NOTEBOOKLM_MODE=off).';
    criteria.append(offMessage);
  }
  criteria.append(findHint, nextButton);

  const review = document.createElement('section');
  review.className = 'detail-review';
  review.setAttribute('aria-labelledby', 'detail-review-title');
  const reviewTitle = document.createElement('h2');
  reviewTitle.id = 'detail-review-title';
  reviewTitle.textContent = '5. 내 판단 남기기';
  const reviewHint = document.createElement('p');
  reviewHint.className = 'detail-criteria-hint';
  reviewHint.textContent = 'AI 결과와 기준을 참고해, 직접 확인한 판단을 기록하세요.';
  const reviewDescription = document.createElement('p');
  const finalReview = detail.final_review;
  if (finalReview) {
    if (contextChanged.after_review) {
      const reviewWarning = document.createElement('p');
      reviewWarning.className = 'detail-review-warning';
      reviewWarning.textContent = '수정 전 결과입니다. 현재 사진과 내용을 다시 확인해 주세요.';
      review.append(reviewWarning);
    }
    const decision = document.createElement('strong');
    decision.textContent = finalReview.decision || '';
    const basis = document.createElement('p');
    basis.textContent = finalReview.basis || '';
    review.append(decision, basis);
    if (finalReview.decision === '판단 보류') {
      const followup = document.createElement('p');
      followup.textContent = `추가 확인: ${finalReview.followup_note || finalReview.basis || ''}`;
      review.append(followup);
    }
  } else {
    reviewDescription.textContent = '문제가 있는지, 기준에 맞는지, 더 확인해야 하는지 선택합니다.';
  }
  const reviewLink = document.createElement('a');
  reviewLink.className = 'primary-button button-link';
  reviewLink.href = `#records/${encodeURIComponent(record.record_id)}/review`;
  reviewLink.textContent = finalReview ? '판단 다시 기록하기' : '판단 기록하기';
  review.prepend(reviewTitle, reviewHint);
  if (!finalReview) review.append(reviewDescription);
  review.append(reviewLink);
  const actionHistory = Array.isArray(detail.actions) ? detail.actions : [];
  const needsAction = detail.review_summary?.queue === 'confirmed_risk';
  if (needsAction || actionHistory.length > 0) {
    const actionLink = document.createElement('a');
    actionLink.className = 'home-button detail-action-link';
    actionLink.href = `#records/${encodeURIComponent(record.record_id)}/action`;
    actionLink.textContent = needsAction ? '조치 기록하기' : '조치 추가 기록';
    review.append(actionLink);
  }
  if (actionHistory.length > 0) {
    const latest = actionHistory[actionHistory.length - 1];
    const actionTitle = document.createElement('h3');
    actionTitle.textContent = '최근 조치';
    const actionDescription = document.createElement('p');
    actionDescription.textContent = latest.description || '';
    review.append(actionTitle, actionDescription);
  }
  // 2번 구역: 접었다 펴는 사진 설명 칸과 판독 요청 단추, 끝에는 3단계(모델 예측)로 가는 단추를 둡니다.
  const aiSection = document.createElement('section');
  aiSection.className = 'detail-ai';
  aiSection.setAttribute('aria-labelledby', 'detail-ai-title');
  const aiTitle = document.createElement('h2');
  aiTitle.id = 'detail-ai-title';
  aiTitle.textContent = '2. AI 사진 설명 (Gemini)';
  const aiDraft = detail.ai_draft;
  const geminiOff = state.integrationModes?.gemini === 'off';
  const aiDetails = document.createElement('details');
  aiDetails.className = 'ai-details';
  // 사진 설명이 없거나 확인하지 않은 판독 상태(진행 중, 중단, 실패)가 있으면 펼쳐 둡니다.
  const unseenAiJob = visibleAiJob(record.record_id);
  aiDetails.open = !aiDraft || Boolean(unseenAiJob && unseenAiJob.status !== 'succeeded');
  const aiSummary = document.createElement('summary');
  aiSummary.textContent = '사진 설명 더 보기 · Gemini';
  const aiBody = document.createElement('div');
  aiBody.className = 'ai-details-body';
  const aiJobStatus = document.createElement('div');
  aiJobStatus.className = 'ai-job-status';
  aiJobStatus.setAttribute('role', 'status');
  aiBody.append(aiJobStatus);
  if (aiDraft) {
    // 수정 전 사진 설명이면 "Gemini 관찰 초안" 바로 위에 경고를 둡니다.
    if (!freshDraft || contextChanged.after_ai) {
      const staleWarning = document.createElement('p');
      staleWarning.className = 'detail-review-warning';
      staleWarning.textContent = '수정 전 결과입니다. 현재 사진과 내용을 다시 확인해 주세요.';
      aiBody.append(staleWarning);
    }
    const draftCard = document.createElement('div');
    draftCard.className = 'ai-draft';
    const draftTitle = document.createElement('strong');
    draftTitle.textContent = 'Gemini 관찰 초안';
    const modelLine = document.createElement('p');
    modelLine.className = 'ai-draft-model';
    modelLine.textContent = `판독 모델: ${aiDraft.model || ''}`;
    const facts = document.createElement('p');
    facts.textContent = aiDraft.facts || '';
    const labelled = (label, value) => {
      const line = document.createElement('p');
      const strong = document.createElement('strong');
      strong.textContent = `${label}:`;
      line.append(strong, ` ${value || ''}`);
      return line;
    };
    const limits = document.createElement('details');
    limits.className = 'ai-draft-limits';
    const limitsSummary = document.createElement('summary');
    limitsSummary.textContent = '관찰 위치와 한계';
    limits.append(limitsSummary, labelled('위치', aiDraft.locations), labelled('불확실성', aiDraft.uncertainty));
    draftCard.append(draftTitle, modelLine, facts, labelled('확인할 점', aiDraft.suspected_risk), labelled('추가 확인', aiDraft.additional_checks), limits);
    aiBody.append(draftCard);
  }
  const unreadableNotice = document.createElement('p');
  unreadableNotice.className = 'ai-unreadable-notice';
  unreadableNotice.hidden = true;
  if (geminiOff) {
    const offMessage = document.createElement('p');
    offMessage.className = 'detail-criteria-hint';
    offMessage.textContent = 'Gemini 연동이 꺼져 있습니다(GEMINI_MODE=off).';
    aiBody.append(offMessage);
  }
  const aiButton = document.createElement('button');
  aiButton.type = 'button';
  aiButton.className = 'primary-button ai-request-button';
  aiButton.textContent = aiJobs.has(record.record_id) ? 'AI 초안 분석 중...' : (aiDraft ? '사진 설명 다시 보기' : '사진 설명 더 보기');
  aiButton.disabled = geminiOff || aiJobs.has(record.record_id);
  aiButton.addEventListener('click', () => requestAiAnalysis(record));
  aiBody.append(unreadableNotice, aiButton);
  aiDetails.append(aiSummary, aiBody);
  const aiNextButton = document.createElement('button');
  aiNextButton.type = 'button';
  aiNextButton.className = 'home-button';
  aiNextButton.textContent = '다음: 모델 예측 확인';
  aiNextButton.addEventListener('click', () => {
    goToStep(3);
    modelSection.scrollIntoView({ block: 'start', behavior: 'smooth' });
    modelTitle.focus({ preventScroll: true });
  });
  aiSection.append(aiTitle, aiDetails, aiNextButton);

  // 3번 구역: 모델 예측(Teachable Machine). 안내와 처음 내용만 두고, 예측 자체는 다음 번호에서 만듭니다.
  // 끝에는 4단계(관련 기준 확인)로 가는 단추를 둡니다.
  const modelSection = document.createElement('section');
  modelSection.className = 'detail-model';
  modelSection.setAttribute('aria-labelledby', 'detail-model-title');
  const modelTitle = document.createElement('h2');
  modelTitle.id = 'detail-model-title';
  modelTitle.tabIndex = -1;
  modelTitle.textContent = '3. 모델 예측 (Teachable Machine)';
  const modelHint = document.createElement('p');
  modelHint.className = 'detail-criteria-hint';
  modelHint.textContent = '사진별 분류 결과를 보고 확인할 점을 살펴보세요. 적용된 모델이 없으면 모델 학습 화면에서 학습하고 적용합니다.';
  const modelContent = document.createElement('div');
  modelContent.className = 'detail-model-content';
  modelContent.setAttribute('role', 'status');
  modelContent.textContent = '적용 모델과 사진을 확인하고 있어요.';
  const modelNextButton = document.createElement('button');
  modelNextButton.type = 'button';
  modelNextButton.className = 'home-button';
  modelNextButton.textContent = '다음: 관련 기준 확인';
  modelNextButton.addEventListener('click', () => {
    goToStep(4);
    criteria.scrollIntoView({ block: 'start', behavior: 'smooth' });
    criteriaSelect.focus({ preventScroll: true });
  });
  modelSection.append(modelTitle, modelHint, modelContent, modelNextButton);
  reviewColumn.append(aiSection, modelSection, criteria, review);
  workArea.append(photos, reviewColumn);

  const historyDetails = document.createElement('details');
  historyDetails.className = 'detail-history';
  const historySummary = document.createElement('summary');
  historySummary.textContent = '이전 기록과 사건 정보';
  const historyContent = document.createElement('div');
  historyContent.className = 'detail-history-content';
  const info = document.createElement('dl');
  info.className = 'detail-record-info';
  const infoItems = [
    ['사건 ID', record.record_id || ''],
    ['버전', `v${Number.isInteger(record.version) ? record.version : 1}`],
    ['최종 수정 시각', formatRecordDate(record.updated_at || record.created_at)]
  ];
  for (const [label, value] of infoItems) {
    const item = document.createElement('div');
    const term = document.createElement('dt');
    term.textContent = label;
    const description = document.createElement('dd');
    description.textContent = value;
    item.append(term, description);
    info.append(item);
  }
  historyContent.append(info);
  if (actionHistory.length >= 2) {
    const actionTitle = document.createElement('h2');
    actionTitle.textContent = `전체 대응 조치 이력 (${actionHistory.length}건)`;
    const actionTable = document.createElement('table');
    actionTable.className = 'records-table detail-action-table';
    const actionHead = document.createElement('thead');
    const actionHeadRow = document.createElement('tr');
    for (const label of ['유형', '내용', '완료 증빙', '담당자', '일시']) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = label;
      actionHeadRow.append(cell);
    }
    actionHead.append(actionHeadRow);
    const actionBody = document.createElement('tbody');
    for (const action of actionHistory) {
      const row = document.createElement('tr');
      const values = [
        action.action_type === 'REQUEST' ? '조치 요청' : action.action_type === 'COMPLETE' ? '조치 완료' : (action.action_type || ''),
        action.description || '',
        typeof action.evidence_note === 'string' && action.evidence_note.trim() ? action.evidence_note : '미등록',
        action.actor || '',
        formatRecordDate(action.created_at)
      ];
      for (const value of values) {
        const cell = document.createElement('td');
        cell.textContent = value;
        row.append(cell);
      }
      actionBody.append(row);
    }
    actionTable.append(actionHead, actionBody);
    const actionWrapper = document.createElement('div');
    actionWrapper.className = 'records-table-wrap detail-action-table-wrap';
    actionWrapper.setAttribute('role', 'region');
    actionWrapper.setAttribute('aria-label', '전체 대응 조치 이력 표');
    actionWrapper.setAttribute('tabindex', '0');
    actionWrapper.append(actionTable);
    historyContent.append(actionTitle, actionWrapper);
  }
  const historyTitle = document.createElement('h2');
  historyTitle.textContent = '감사 이력';
  historyContent.append(historyTitle);
  const entries = Array.isArray(detail.history) ? detail.history : [];
  if (entries.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-message';
    empty.textContent = '감사 이력이 없습니다.';
    historyContent.append(empty);
  } else {
    const historyTable = document.createElement('table');
    historyTable.className = 'records-table detail-history-table';
    const tableHead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    for (const label of ['일시', '단계', '작업', '내용', '작업자']) {
      const cell = document.createElement('th');
      cell.scope = 'col';
      cell.textContent = label;
      headerRow.append(cell);
    }
    tableHead.append(headerRow);
    const tableBody = document.createElement('tbody');
    const phaseNames = { REGISTER: '사진 등록', RECORD_UPDATE: '정보 수정', AI_ANALYSIS: 'Gemini 판독', EVIDENCE_CHECK: 'NotebookLM 대조', HUMAN_REVIEW: '내 판단', ACTION_TAKEN: '조치 기록' };
    for (const entry of entries) {
      const row = document.createElement('tr');
      const values = [formatRecordDate(entry.timestamp), Object.hasOwn(phaseNames, entry.phase) ? phaseNames[entry.phase] : (entry.phase || ''), entry.action_name || '', entry.summary || '', (entry.operator || '').replace(/\(Synthetic\)$/, '(mock)')];
      for (const value of values) {
        const cell = document.createElement('td');
        cell.textContent = value;
        row.append(cell);
      }
      tableBody.append(row);
    }
    historyTable.append(tableHead, tableBody);
    const tableWrapper = document.createElement('div');
    tableWrapper.className = 'records-table-wrap';
    tableWrapper.setAttribute('role', 'region');
    tableWrapper.setAttribute('aria-label', '감사 이력 표');
    tableWrapper.setAttribute('tabindex', '0');
    tableWrapper.append(historyTable);
    historyContent.append(tableWrapper);
  }
  historyDetails.append(historySummary, historyContent);
  section.replaceChildren(heading, metadata, statusLine, warning, guide, workArea, historyDetails);
  renderEvidenceStatus(record.record_id);
  renderEvidenceResult(record.record_id);
  renderAiStatus(record.record_id);
}

function renderEvidenceStatus(recordId) {
  if (currentRecordId() !== recordId || !app.querySelector('.record-detail-section')) return;
  const container = app.querySelector('.evidence-job-status');
  if (!container || state.recordDetail?.record?.record_id !== recordId) return;
  container.replaceChildren();
  const job = evidenceJobs.get(recordId) || latestEvidenceJobs.get(recordId);
  if (!job || job.acknowledged) return;
  const pending = ['sending', 'queued', 'running'].includes(job.status);
  if (!pending && (job.standard_id !== selectedStandardId || job.input_version !== (state.recordDetail.record.version || 1))) return;
  const messages = {
    sending: '요청을 보내고 있어요.',
    queued: '서버 대기열에 등록되었습니다. 순서대로 처리됩니다.',
    running: '분석이 진행 중입니다. 잠시만 기다려 주세요...',
    succeeded: '완료되었습니다.',
    failed: job.error?.message || '기준 확인에 실패했습니다.',
    interrupted: '처리가 중단됐습니다. 저장된 결과를 확인해 주세요.'
  };
  container.textContent = messages[job.status] || '';
  if (['queued', 'running'].includes(job.status)) appendElapsed(container, job.requestedAt || job.created_at);
}

function compareEvidenceQuote(quote, standards, standardId) {
  const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  const text = normalize(quote);
  const whole = text ? standards.filter((standard) => {
    const canonical = normalize(standard.canonical_quote);
    return canonical && text.includes(canonical);
  }) : [];
  const matches = whole.length ? whole : text ? standards.filter((standard) =>
    normalize(`${standard.id || ''} ${standard.name || ''} ${standard.canonical_quote || ''} ${standard.notes || ''}`).includes(text)) : [];
  const label = (standard) => `${standard.id} ${standard.name}`;
  const cited = !text ? '인용문 없음' : matches.length ? matches.map(label).join(', ') : '등록된 기준 문장에서 찾지 못했습니다';
  const target = standards.find((standard) => standard.id === standardId);
  if (!target) return { cited, title: '', reason: '' };
  const selected = label(target);
  const hasTarget = matches.some((standard) => standard.id === target.id);
  if (hasTarget && (whole.length || matches.length === 1)) return { cited, title: '', reason: '' };
  if (hasTarget) return {
    cited, title: '어느 기준의 문장인지 정할 수 없습니다',
    reason: `인용한 문장이 여러 기준(${cited})에 함께 있어 ${selected} 기준의 근거로 확정하지 않습니다.`
  };
  if (matches.length) return {
    cited, title: '선택한 기준과 다른 기준의 문장입니다',
    reason: `인용한 문장은 ${cited} 기준의 문장입니다. ${selected} 기준의 근거로 보지 않습니다.`
  };
  return {
    cited, title: '등록된 기준 문장과 일치하지 않습니다',
    reason: `인용한 문장을 확인 기준 목록에서 찾지 못해 ${selected} 기준의 근거로 보지 않습니다. 노트북 소스와 기준 버전이 같은지 확인해 주세요.`
  };
}

function renderEvidenceResult(recordId) {
  if (currentRecordId() !== recordId || !app.querySelector('.record-detail-section')) return;
  const container = app.querySelector('.evidence-result-container');
  const detail = state.recordDetail;
  if (!container || detail?.record?.record_id !== recordId) return;
  container.replaceChildren();
  const result = detail.evidence_by_standard?.[selectedStandardId];
  if (!result) {
    if (!state.standardsLoaded || !selectedStandardId) return;
    const empty = document.createElement('p');
    empty.textContent = '이 기준으로는 아직 확인하지 않았습니다.';
    const latest = detail.evidence_check;
    const standard = state.standards.find((item) => item.id === latest?.standard_id);
    if (standard && latest.standard_id !== selectedStandardId) {
      empty.textContent += ` 가장 최근 확인은 ${standard.id} ${standard.name} 기준입니다.`;
    }
    container.append(empty);
    return;
  }
  const card = document.createElement('div');
  card.className = 'evidence-result';
  if (result.input_version !== (detail.record.version || 1) || detail.review_summary?.context_changed?.after_evidence) {
    const warning = document.createElement('p');
    warning.className = 'detail-review-warning';
    warning.textContent = '수정 전 결과입니다. 현재 사진과 내용을 다시 확인해 주세요.';
    card.append(warning);
  }
  const title = document.createElement('strong');
  const sufficient = result.sufficient === true && result.match === true && String(result.source_id || '').trim() && String(result.quote || '').trim();
  const comparison = state.standardsLoaded && state.standards.length ? compareEvidenceQuote(result.quote, state.standards, selectedStandardId) : null;
  title.textContent = sufficient ? (comparison?.title || '문서에서 관련 근거를 찾았습니다') : '근거를 충분히 찾지 못했습니다';
  card.append(title);
  if (sufficient && comparison?.reason) {
    const reason = document.createElement('p');
    const label = document.createElement('strong');
    label.textContent = '확인 필요:';
    reason.append(label, ` ${comparison.reason}`);
    card.append(reason);
  }
  const answer = document.createElement('p');
  answer.textContent = (result.answer || result.notes || '').slice(0, 240);
  const source = document.createElement('p');
  source.textContent = `${comparison ? `인용한 기준: ${comparison.cited} · ` : ''}소스 ID: ${String(result.source_id || '').trim() || '없음'}`;
  const quote = document.createElement('blockquote');
  quote.textContent = String(result.quote || '').trim() ? result.quote : '인용 없음';
  const full = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = '전체 답변';
  const fullAnswer = document.createElement('p');
  fullAnswer.textContent = result.answer || '';
  full.append(summary, fullAnswer);
  card.append(answer, source, quote, full);
  container.append(card);
}

async function loadEvidenceJob(recordId) {
  const generation = evidenceJobGenerations.get(recordId) || 0;
  try {
    const response = await fetch(`/api/jobs?record_id=${encodeURIComponent(recordId)}`);
    if (!response.ok) return;
    const data = await response.json();
    if (evidenceJobs.has(recordId) || generation !== (evidenceJobGenerations.get(recordId) || 0)) return;
    const job = Array.isArray(data.jobs) ? data.jobs.find((item) => item.job_type === 'evidence_check') : null;
    if (job) {
      latestEvidenceJobs.set(recordId, job);
      if (['queued', 'running'].includes(job.status)) {
        const saved = storedActiveJobs.find((item) => item.job_id === job.job_id || item.request_id === job.request_id);
        evidenceJobs.set(recordId, { ...job, jobId: job.job_id, standardId: job.standard_id, requestedAt: earlierRequestTime(saved?.requested_at, job.created_at) });
        saveActiveJobs();
        startEvidencePolling(recordId, 2000);
      }
    } else latestEvidenceJobs.delete(recordId);
    syncEvidenceButton(recordId);
    renderEvidenceStatus(recordId);
  } catch {
    // 작업 목록 조회가 실패해도 사건 상세는 그대로 둡니다.
  }
}

async function refreshEvidenceResult(recordId) {
  if (currentRecordId() !== recordId || !app.querySelector('.record-detail-section')) return;
  try {
    const response = await fetch(`/api/records/${encodeURIComponent(recordId)}`);
    if (!response.ok) return;
    const detail = await response.json();
    if (currentRecordId() !== recordId || !app.querySelector('.record-detail-section') || state.recordDetail?.record?.record_id !== recordId) return;
    state.recordDetail.evidence_check = detail.evidence_check;
    state.recordDetail.evidence_by_standard = detail.evidence_by_standard;
    renderEvidenceResult(recordId);
  } catch {
    // 결과를 다시 읽지 못하면 이전 결과를 유지합니다.
  }
}

function syncEvidenceButton(recordId) {
  if (!app.querySelector('.record-detail-section') || currentRecordId() !== recordId) return;
  const button = app.querySelector('.detail-criteria .primary-button');
  if (!button || state.recordDetail?.record?.record_id !== recordId) return;
  const pending = evidenceJobs.has(recordId);
  const category = state.recordDetail.record.category;
  const record = state.recordDetail.record;
  const draft = state.recordDetail.ai_draft;
  const freshDraft = Boolean(draft) && (Number(draft.input_version) || 1) === (record.version || 1);
  button.disabled = pending || !freshDraft || state.integrationModes?.notebooklm === 'off' || !state.standardsLoaded
    || !state.standards.some((standard) => standard.category === category);
  button.textContent = pending ? '기준 근거 대조 중...' : '관련 기준 찾기';
}

function startEvidencePolling(recordId, initialDelay = 1200) {
  if (evidencePollers.has(recordId)) return;
  const poll = async () => {
    const pending = evidenceJobs.get(recordId);
    if (!pending) return;
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(pending.jobId)}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '작업 상태를 확인하지 못했습니다.');
      const status = data.job?.status;
      if (data.job) {
        latestEvidenceJobs.set(recordId, data.job);
        Object.assign(pending, data.job);
        const index = notificationJobs.findIndex((job) => job.job_id === data.job.job_id);
        if (index !== -1) notificationJobs[index] = data.job;
        else notificationJobs.push(data.job);
        notificationRevision += 1;
        renderNotificationControls();
        renderEvidenceStatus(recordId);
      }
      if (['succeeded', 'failed', 'interrupted'].includes(status)) {
        evidenceJobs.delete(recordId);
        evidencePollers.delete(recordId);
        saveActiveJobs();
        syncEvidenceButton(recordId);
        renderEvidenceStatus(recordId);
        if (status === 'succeeded') refreshEvidenceResult(recordId);
        return;
      }
    } catch {
      // 다음 확인 때 다시 시도합니다.
    }
    evidencePollers.set(recordId, setTimeout(poll, 2000));
  };
  evidencePollers.set(recordId, setTimeout(poll, initialDelay));
}

// ===== 사진 판독(Gemini) 요청 =====
// 페이지를 열 때 받은 작업 목록으로 기다리는 판독 요청을 맞춥니다(새로고침 뒤 이어 받기).
function reconcileAiJob(job, savedJobs) {
  const saved = savedJobs.find((item) => (item.job_id && item.job_id === job.job_id)
    || (item.request_id && item.request_id === job.request_id));
  const current = aiJobs.get(job.record_id);
  if (!['queued', 'running'].includes(job.status)) {
    if (current && (current.jobId === job.job_id || current.request_id === job.request_id)) {
      aiJobs.delete(job.record_id);
      clearTimeout(aiPollers.get(job.record_id));
      aiPollers.delete(job.record_id);
      latestAiJobs.set(job.record_id, job);
      if (job.status === 'succeeded') refreshAiResult(job.record_id);
      else renderAiPane(job.record_id);
    }
    return;
  }
  if (current && current.jobId !== job.job_id && current.request_id !== job.request_id) return;
  const requestedAt = earlierRequestTime(current?.requestedAt || saved?.requested_at, job.created_at);
  aiJobs.set(job.record_id, { ...job, jobId: job.job_id, requestedAt });
  latestAiJobs.set(job.record_id, job);
  startAiPolling(job.record_id, 2000);
  renderAiPane(job.record_id);
}

// 요청 상태 줄에 보여 줄 판독 작업: 기다리는 요청, 없으면 알림을 닫지 않은 가장 최근 작업입니다.
function visibleAiJob(recordId) {
  const job = aiJobs.get(recordId) || latestAiJobs.get(recordId);
  if (!job || job.acknowledged) return null;
  return job;
}

function aiJobMessage(job) {
  if (job.status === 'interrupted' && job.error?.code === 'NETWORK_TIMEOUT') return AI_TIMEOUT_RETRY;
  return {
    sending: '요청을 보내고 있어요.',
    queued: '서버 대기열에 등록되었습니다. 순서대로 처리됩니다.',
    running: '분석이 진행 중입니다. 잠시만 기다려 주세요...',
    succeeded: '완료되었습니다.',
    failed: job.error?.message || 'Gemini 사진 설명을 받지 못했습니다. 잠시 뒤 다시 요청하세요.',
    interrupted: '처리가 중단됐습니다. 저장된 결과를 확인해 주세요.'
  }[job.status] || '';
}

function renderAiStatus(recordId) {
  if (currentRecordId() !== recordId || state.recordDetail?.record?.record_id !== recordId) return;
  const container = app.querySelector('.ai-job-status');
  if (!container) return;
  container.replaceChildren();
  const job = visibleAiJob(recordId);
  if (!job) return;
  container.textContent = aiJobMessage(job);
  if (['queued', 'running'].includes(job.status)) appendElapsed(container, job.requestedAt || job.created_at);
}

// 판독 단추는 바꿀 때마다 화면에서 다시 찾습니다(검토 영역을 다시 그리면 전에 잡아 둔 단추는 없습니다).
function syncAiButton(recordId) {
  if (currentRecordId() !== recordId || state.recordDetail?.record?.record_id !== recordId) return;
  const button = app.querySelector('.ai-request-button');
  if (!button) return;
  const pending = aiJobs.has(recordId);
  button.disabled = pending || state.integrationModes?.gemini === 'off';
  button.textContent = pending ? 'AI 초안 분석 중...' : (state.recordDetail.ai_draft ? '사진 설명 다시 보기' : '사진 설명 더 보기');
}

function renderAiPane(recordId) {
  renderAiStatus(recordId);
  syncAiButton(recordId);
}

function openAiDetails(recordId) {
  if (currentRecordId() !== recordId) return;
  const details = app.querySelector('.ai-details');
  if (details) details.open = true;
}

async function loadAiJob(recordId) {
  const generation = aiJobGenerations.get(recordId) || 0;
  try {
    const response = await fetch(`/api/jobs?record_id=${encodeURIComponent(recordId)}&job_type=analyze`);
    if (!response.ok) return;
    const data = await response.json();
    if (aiJobs.has(recordId) || generation !== (aiJobGenerations.get(recordId) || 0)) return;
    const job = Array.isArray(data.jobs) ? data.jobs.find((item) => item.job_type === 'analyze') : null;
    if (job) {
      latestAiJobs.set(recordId, job);
      if (['queued', 'running'].includes(job.status)) {
        const saved = storedActiveJobs.find((item) => item.job_id === job.job_id || item.request_id === job.request_id);
        aiJobs.set(recordId, { ...job, jobId: job.job_id, requestedAt: earlierRequestTime(saved?.requested_at, job.created_at) });
        saveActiveJobs();
        startAiPolling(recordId, 2000);
      }
    } else latestAiJobs.delete(recordId);
    renderAiPane(recordId);
    // 확인하지 않은 판독 상태(진행 중, 중단, 실패)가 있으면 사진 설명 칸을 펼쳐 둡니다.
    const visible = visibleAiJob(recordId);
    if (visible && visible.status !== 'succeeded') openAiDetails(recordId);
  } catch {
    // 작업 목록 조회가 실패해도 사건 상세는 그대로 둡니다.
  }
}

// 판독이 끝나면 사건을 다시 받아 상세 오른쪽 검토 영역(확인 순서 줄과 2·3·4번 구역)만 다시 그립니다.
async function refreshAiResult(recordId) {
  if (currentRecordId() !== recordId || !app.querySelector('.record-detail-section')) return;
  try {
    const response = await fetch(`/api/records/${encodeURIComponent(recordId)}`);
    if (!response.ok) throw new Error('reload');
    const detail = await response.json();
    if (currentRecordId() !== recordId || state.recordDetail?.record?.record_id !== recordId) return;
    state.recordDetail = { ...state.recordDetail, ...detail };
    refreshDetailReviewPane(recordId);
    openAiDetails(recordId);
  } catch {
    // 다시 받지 못하면 결과 칸은 그대로 두고 상태 줄과 단추만 맞춥니다.
    renderAiPane(recordId);
  }
}

// 확인 순서 줄과 2·3·4·5번 구역만 새로 그립니다. 그때 보이던 단계는 그대로 둡니다.
function refreshDetailReviewPane(recordId) {
  const section = app.querySelector('.record-detail-section');
  if (!section || state.recordDetail?.record?.record_id !== recordId) return;
  const oldGuide = section.querySelector('.detail-guide');
  const oldColumn = section.querySelector('.detail-review-column');
  const stepItems = [...section.querySelectorAll('.detail-guide-steps span')];
  const visibleIndex = stepItems.findIndex((item) => item.className === 'current-step');
  if (visibleIndex >= 0) workflowStep = { recordId, step: visibleIndex + 1 };
  // 새 상세를 임시 자리에 그린 뒤 두 부분만 옮깁니다. 사진과 이력은 그대로 둡니다.
  const scratch = document.createElement('div');
  section.classList.remove('record-detail-section');
  scratch.className = 'record-detail-section';
  section.after(scratch);
  try {
    renderRecordDetail();
  } finally {
    section.classList.add('record-detail-section');
  }
  const newGuide = scratch.querySelector('.detail-guide');
  const newColumn = scratch.querySelector('.detail-review-column');
  scratch.remove();
  if (oldGuide && newGuide) oldGuide.replaceWith(newGuide);
  if (oldColumn && newColumn) oldColumn.replaceWith(newColumn);
  renderEvidenceStatus(recordId);
  renderEvidenceResult(recordId);
  syncEvidenceButton(recordId);
  renderAiPane(recordId);
}

function startAiPolling(recordId, initialDelay = 1200) {
  if (aiPollers.has(recordId)) return;
  const poll = async () => {
    const pending = aiJobs.get(recordId);
    if (!pending) {
      aiPollers.delete(recordId);
      return;
    }
    try {
      const response = await fetch(`/api/jobs/${encodeURIComponent(pending.jobId)}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '작업 상태를 확인하지 못했습니다.');
      const status = data.job?.status;
      if (data.job) {
        latestAiJobs.set(recordId, data.job);
        Object.assign(pending, data.job);
        const index = notificationJobs.findIndex((job) => job.job_id === data.job.job_id);
        if (index !== -1) notificationJobs[index] = data.job;
        else notificationJobs.push(data.job);
        notificationRevision += 1;
        renderNotificationControls();
        renderAiStatus(recordId);
      }
      if (['succeeded', 'failed', 'interrupted'].includes(status)) {
        aiJobs.delete(recordId);
        aiPollers.delete(recordId);
        saveActiveJobs();
        if (status === 'succeeded') {
          await refreshAiResult(recordId);
        } else {
          renderAiPane(recordId);
          openAiDetails(recordId);
        }
        return;
      }
    } catch {
      // 다음 확인 때 다시 시도합니다.
    }
    aiPollers.set(recordId, setTimeout(poll, 2000));
  };
  aiPollers.set(recordId, setTimeout(poll, initialDelay));
}

async function requestAiAnalysis(record) {
  const recordId = record.record_id;
  if (aiJobs.has(recordId)) return;
  // 사진을 읽을 수 없는 사건은 요청하지 않고 화면 안 문구로 알립니다.
  if (unreadablePhotoRecords.has(recordId)) {
    const notice = app.querySelector('.ai-unreadable-notice');
    if (notice) {
      notice.textContent = '사진 내용을 확인할 수 없어 AI 분석을 요청할 수 없습니다. 다른 사진으로 새 사건을 등록해 주세요.';
      notice.hidden = false;
    }
    return;
  }
  // 요청 번호는 보내기 전에 브라우저 탭 저장 공간에 남깁니다.
  const requestId = `req_ai_${recordId}_${crypto.randomUUID()}`;
  const requestedAt = new Date().toISOString();
  aiJobGenerations.set(recordId, (aiJobGenerations.get(recordId) || 0) + 1);
  aiJobs.set(recordId, { jobId: null, status: 'sending', request_id: requestId, requestedAt });
  saveActiveJobs();
  renderNotificationControls();
  renderAiPane(recordId);
  try {
    const response = await fetch(`/api/records/${encodeURIComponent(recordId)}/analyze`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: requestId })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Gemini 사진 설명 요청을 보내지 못했습니다.');
    const pending = { jobId: data.job_id, job_id: data.job_id, status: data.status, input_version: record.version || 1, acknowledged: false, request_id: data.request_id || requestId, requestedAt };
    aiJobs.set(recordId, pending);
    latestAiJobs.set(recordId, pending);
    saveActiveJobs();
    // 알림 패널에 바로 보이도록 받은 작업을 알림 목록에 넣습니다.
    const notification = { job_id: data.job_id, job_type: 'analyze', record_id: recordId, request_id: pending.request_id, status: data.status, acknowledged: false, created_at: requestedAt };
    if (!notificationJobs.some((job) => job.job_id === notification.job_id)) notificationJobs.push(notification);
    notificationRevision += 1;
    renderNotificationControls();
    renderAiPane(recordId);
    startAiPolling(recordId);
  } catch (error) {
    aiJobs.delete(recordId);
    saveActiveJobs();
    renderNotificationControls();
    latestAiJobs.set(recordId, { status: 'failed', input_version: record.version || 1, error: { message: error.message } });
    renderAiPane(recordId);
  }
}

function renderRecordEdit() {
  const section = app.querySelector('.record-edit-section');
  if (!section) return;
  if (!state.recordDetail?.record) {
    section.textContent = state.recordDetailError || '사건을 불러오는 중입니다.';
    return;
  }
  const record = state.recordDetail.record;
  const version = Number.isInteger(record.version) ? record.version : 1;
  const heading = document.createElement('h1');
  heading.id = 'page-title';
  heading.textContent = `사건 정보 수정 · ${record.record_id}`;
  const description = document.createElement('p');
  description.className = 'page-description';
  description.textContent = `현재 버전: v${version}. 저장 시 v${version + 1}로 갱신됩니다.`;

  const form = document.createElement('form');
  form.className = 'record-form';
  const locationField = document.createElement('div');
  locationField.className = 'form-field';
  const locationLabel = document.createElement('label');
  locationLabel.htmlFor = 'edit-location';
  locationLabel.textContent = '장소';
  const locationInput = document.createElement('input');
  locationInput.id = 'edit-location';
  locationInput.name = 'location';
  locationInput.type = 'text';
  locationInput.value = record.location || '';
  locationField.append(locationLabel, locationInput);

  const categoryField = document.createElement('div');
  categoryField.className = 'form-field';
  const categoryLabel = document.createElement('label');
  categoryLabel.htmlFor = 'edit-category';
  categoryLabel.textContent = '분류';
  const categoryInput = document.createElement('select');
  categoryInput.id = 'edit-category';
  categoryInput.name = 'category';
  for (const [value, text] of [['safety', '산업안전'], ['quality', '택배 발송 확인']]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = text;
    categoryInput.append(option);
  }
  categoryInput.value = record.category;
  categoryField.append(categoryLabel, categoryInput);

  const memoField = document.createElement('div');
  memoField.className = 'form-field';
  const memoLabel = document.createElement('label');
  memoLabel.htmlFor = 'edit-memo';
  memoLabel.textContent = '현장 메모';
  const memoInput = document.createElement('textarea');
  memoInput.id = 'edit-memo';
  memoInput.name = 'memo';
  memoInput.rows = 5;
  const rawMemo = String(record.memo || '');
  const sourceIndex = rawMemo.indexOf(PROVENANCE_MARK);
  memoInput.value = sourceIndex === -1 ? rawMemo : rawMemo.slice(0, sourceIndex).trimEnd();
  memoField.append(memoLabel, memoInput);
  if (sourceIndex !== -1) {
    const source = document.createElement('div');
    source.className = 'edit-photo-source';
    const sourceTitle = document.createElement('strong');
    sourceTitle.textContent = '사진 출처';
    const sourceText = document.createElement('p');
    sourceText.textContent = rawMemo.slice(sourceIndex);
    source.append(sourceTitle, sourceText);
    memoField.append(source);
  }

  const actions = document.createElement('div');
  actions.className = 'form-actions';
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'primary-button';
  save.textContent = '수정 내용 저장';
  const cancel = document.createElement('a');
  cancel.className = 'home-button';
  cancel.href = `#records/${encodeURIComponent(record.record_id)}`;
  cancel.textContent = '취소하고 상세로 복귀';
  actions.append(save, cancel);
  form.append(locationField, categoryField, memoField, actions);
  let submitting = false;
  let changeCount = 0;
  form.addEventListener('input', () => { changeCount += 1; });
  form.addEventListener('change', () => { changeCount += 1; });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) return;
    submitting = true;
    save.disabled = true;
    editError = null;
    clearTimeout(editErrorTimer);
    const editScreen = currentScreen();
    const submittedChangeCount = changeCount;
    const payload = { location: locationInput.value, category: categoryInput.value, memo: memoInput.value, operator: '현장 작업자' };
    const fingerprint = JSON.stringify({ recordId: record.record_id, ...payload });
    if (!editRequest || editRequest.fingerprint !== fingerprint) {
      editRequest = { fingerprint, id: `req_edit_${crypto.randomUUID()}` };
    }
    try {
      const result = await api(`/api/records/${encodeURIComponent(record.record_id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, request_id: editRequest.id })
      });
      editRequest = null;
      const [detailResult, listResult] = await Promise.allSettled([
        api(`/api/records/${encodeURIComponent(record.record_id)}`),
        api('/api/records')
      ]);
      if (listResult.status === 'fulfilled') {
        state.records = Array.isArray(listResult.value.records) ? listResult.value.records : [];
        state.reviewCount = listResult.value.queue_counts?.awaiting_review ?? null;
        state.queueCounts = listResult.value.queue_counts || null;
        recordsLoaded = true;
      } else {
        recordsLoaded = false;
      }
      if (currentScreen() === editScreen && form.isConnected && changeCount === submittedChangeCount) {
        if (detailResult.status === 'fulfilled') {
          pendingDetail = { screen: `records/${encodeURIComponent(record.record_id)}`, detail: detailResult.value };
        }
        successNotice = `사건 정보가 수정되었습니다 (v${result.version})`;
        clearTimeout(successTimer);
        successTimer = setTimeout(() => { successNotice = null; renderConnection(); }, 4000);
        window.location.hash = `#records/${encodeURIComponent(record.record_id)}`;
      }
    } catch (error) {
      if (currentScreen() === editScreen && form.isConnected) {
        editError = { screen: editScreen, message: error.message };
        renderConnection();
        app.querySelector('.notice-line')?.scrollIntoView({ block: 'nearest' });
        editErrorTimer = setTimeout(() => { editError = null; renderConnection(); }, 4000);
      }
    } finally {
      submitting = false;
      save.disabled = false;
    }
  });
  section.replaceChildren(heading, description, form);
}

function renderReviewEvidence() {
  const container = app.querySelector('.review-evidence');
  const detail = state.recordDetail;
  if (!container || !detail?.record) return;
  container.replaceChildren();
  const heading = document.createElement('h2');
  heading.textContent = 'NotebookLM 기준 확인:';
  // 칸 맨 위에 Gemini 관찰 사실을 둡니다. 설명이 없으면 "AI 초안 미등록"입니다.
  const draft = detail.ai_draft;
  const draftStale = Boolean(draft) && ((Number(draft.input_version) || 1) !== (detail.record.version || 1) || detail.review_summary?.context_changed?.after_ai);
  const facts = document.createElement('p');
  facts.className = 'review-ai-facts';
  const factsLabel = document.createElement('strong');
  factsLabel.textContent = 'Gemini 관찰 사실:';
  facts.append(factsLabel, ` ${draft?.facts || 'AI 초안 미등록'}${draftStale ? ' (수정 전 결과)' : ''}`);
  container.append(facts, heading);
  if (!state.standardsLoaded) {
    const loading = document.createElement('p');
    loading.textContent = '확인 기준을 불러오고 있어요.';
    container.append(loading);
    return;
  }
  const selected = state.standards.find((standard) => standard.id === selectedStandardId && standard.category === detail.record.category);
  const result = selected ? detail.evidence_by_standard?.[selected.id] : detail.evidence_check;
  if (!result) {
    const empty = document.createElement('p');
    empty.textContent = selected ? `${selected.id} ${selected.name} 기준으로는 아직 확인하지 않았습니다.` : '아직 관련 기준을 확인하지 않았습니다.';
    container.append(empty);
    return;
  }
  const sufficient = result.sufficient === true && result.match === true && String(result.source_id || '').trim() && String(result.quote || '').trim();
  const comparison = state.standardsLoaded && state.standards.length
    ? compareEvidenceQuote(result.quote, state.standards, selected?.id || result.standard_id) : null;
  const title = document.createElement('strong');
  const stale = result.input_version !== (detail.record.version || 1) || detail.review_summary?.context_changed?.after_evidence;
  title.textContent = `${sufficient ? (comparison?.title || '문서에서 관련 근거를 찾았습니다') : '근거를 충분히 찾지 못했습니다'}${stale ? ' (수정 전 결과)' : ''}`;
  container.append(title);
  if (sufficient && comparison?.reason) {
    const reason = document.createElement('p');
    const label = document.createElement('strong');
    label.textContent = '확인 필요:';
    reason.append(label, ` ${comparison.reason}`);
    container.append(reason);
  }
  const answer = document.createElement('p');
  answer.textContent = (result.answer || result.notes || '').slice(0, 240);
  const quote = document.createElement('blockquote');
  quote.textContent = String(result.quote || '').trim() ? result.quote : '인용 없음';
  const source = document.createElement('p');
  source.textContent = `${comparison ? `인용한 기준: ${comparison.cited} · ` : ''}소스 ID: ${String(result.source_id || '').trim() || '없음'}`;
  container.append(answer, quote, source);
}

function renderRecordReview() {
  const section = app.querySelector('.record-review-section');
  if (!section) return;
  if (!state.recordDetail?.record) {
    section.textContent = state.recordDetailError || '사건을 불러오는 중입니다.';
    return;
  }
  const record = state.recordDetail.record;
  const previous = state.recordDetail.final_review;
  const heading = document.createElement('h1');
  heading.id = 'page-title';
  heading.textContent = '내 판단 남기기';
  const context = document.createElement('div');
  context.className = 'review-record-context';
  const photo = document.createElement('img');
  photo.src = `/api/records/${encodeURIComponent(record.record_id)}/images/0`;
  photo.alt = `${record.location} 현장 사진`;
  const information = document.createElement('div');
  const location = document.createElement('strong');
  location.textContent = record.location;
  const decision = document.createElement('p');
  decision.textContent = previous?.decision || '아직 판단을 남기지 않았습니다.';
  information.append(location, decision);
  // 작은 사진 옆: 판단 근거가 없을 때 사진 설명의 관찰 사실을 보여 줍니다.
  const contextNote = previous?.basis || state.recordDetail.ai_draft?.facts || '';
  if (contextNote) {
    const note = document.createElement('p');
    note.className = 'review-context-note';
    note.textContent = contextNote;
    information.append(note);
  }
  context.append(photo, information);

  const form = document.createElement('form');
  form.className = 'record-form';
  const evidence = document.createElement('section');
  evidence.className = 'review-evidence';
  const decisionField = document.createElement('div');
  decisionField.className = 'form-field';
  const decisionLabel = document.createElement('label');
  decisionLabel.htmlFor = 'review-decision';
  decisionLabel.textContent = '판정 결과';
  const decisionInput = document.createElement('select');
  decisionInput.id = 'review-decision';
  decisionInput.name = 'decision';
  for (const value of ['', '위험 확인', '기준 충족', '판단 보류', '해당 없음']) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value || '직접 확인한 판단을 선택해 주세요';
    decisionInput.append(option);
  }
  decisionInput.value = previous?.decision || '';
  decisionField.append(decisionLabel, decisionInput);

  const makeTextField = (id, name, label, value, multiline) => {
    const field = document.createElement('div');
    field.className = 'form-field';
    const fieldLabel = document.createElement('label');
    fieldLabel.htmlFor = id;
    fieldLabel.textContent = label;
    const input = document.createElement(multiline ? 'textarea' : 'input');
    input.id = id;
    input.name = name;
    if (multiline) input.rows = 4;
    else input.type = 'text';
    input.value = value;
    field.append(fieldLabel, input);
    return field;
  };
  const basisField = makeTextField('review-basis', 'basis', '판단 근거', previous?.basis || '', true);
  const followupField = makeTextField('review-followup', 'followup_note', '후속 확인 메모', previous?.followup_note || '', true);
  const reviewerField = makeTextField('review-reviewer', 'reviewer', '검토자', previous ? (previous.reviewer || '') : '물류창고 담당자', false);
  const actions = document.createElement('div');
  actions.className = 'form-actions';
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'primary-button';
  save.textContent = '판단 기록 저장';
  const cancel = document.createElement('a');
  cancel.className = 'home-button';
  cancel.href = `#records/${encodeURIComponent(record.record_id)}`;
  cancel.textContent = '취소하고 상세로 복귀';
  actions.append(save, cancel);
  form.append(evidence, decisionField, basisField, followupField, reviewerField, actions);
  let submitting = false;
  let changeCount = 0;
  form.addEventListener('input', () => { changeCount += 1; });
  form.addEventListener('change', () => { changeCount += 1; });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) return;
    const reviewScreen = currentScreen();
    reviewError = null;
    clearTimeout(reviewErrorTimer);
    const showError = (message) => {
      reviewError = { screen: reviewScreen, message };
      renderConnection();
      app.querySelector('.notice-line')?.scrollIntoView({ block: 'nearest' });
      reviewErrorTimer = setTimeout(() => { reviewError = null; renderConnection(); }, 4000);
    };
    const basis = form.elements.basis.value;
    if (!basis.trim()) {
      showError('판단 근거를 입력해 주세요.');
      return;
    }
    const payload = {
      decision: decisionInput.value,
      basis,
      followup_note: form.elements.followup_note.value,
      reviewer: form.elements.reviewer.value
    };
    const fingerprint = JSON.stringify({ recordId: record.record_id, ...payload });
    if (!reviewRequest || reviewRequest.fingerprint !== fingerprint) {
      reviewRequest = { fingerprint, id: `req_review_${crypto.randomUUID()}` };
    }
    submitting = true;
    save.disabled = true;
    const submittedChangeCount = changeCount;
    try {
      await api(`/api/records/${encodeURIComponent(record.record_id)}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, request_id: reviewRequest.id })
      });
      reviewRequest = null;
      const [detailResult, listResult] = await Promise.allSettled([
        api(`/api/records/${encodeURIComponent(record.record_id)}`),
        api('/api/records')
      ]);
      if (listResult.status === 'fulfilled') {
        state.records = Array.isArray(listResult.value.records) ? listResult.value.records : [];
        state.reviewCount = listResult.value.queue_counts?.awaiting_review ?? null;
        state.queueCounts = listResult.value.queue_counts || null;
        recordsLoaded = true;
      } else {
        recordsLoaded = false;
      }
      if (currentScreen() === reviewScreen && form.isConnected && changeCount === submittedChangeCount) {
        if (detailResult.status === 'fulfilled') pendingDetail = { screen: `records/${encodeURIComponent(record.record_id)}`, detail: detailResult.value };
        successNotice = '판단 기록이 저장되었습니다.';
        clearTimeout(successTimer);
        successTimer = setTimeout(() => { successNotice = null; renderConnection(); }, 4000);
        window.location.hash = `#records/${encodeURIComponent(record.record_id)}`;
      }
    } catch (error) {
      if (currentScreen() === reviewScreen && form.isConnected) showError(error.message);
    } finally {
      submitting = false;
      save.disabled = false;
    }
  });
  section.replaceChildren(heading, context, form);
  renderReviewEvidence();
}

function renderRecordAction() {
  const section = app.querySelector('.record-action-section');
  if (!section) return;
  if (!state.recordDetail?.record) {
    section.textContent = state.recordDetailError || '사건을 불러오는 중입니다.';
    return;
  }
  const { record, final_review: previous } = state.recordDetail;
  const heading = document.createElement('h1');
  heading.id = 'page-title';
  heading.textContent = '조치 기록';
  const context = document.createElement('div');
  context.className = 'review-record-context';
  const photo = document.createElement('img');
  photo.src = `/api/records/${encodeURIComponent(record.record_id)}/images/0`;
  photo.alt = `${record.location} 현장 사진`;
  const information = document.createElement('div');
  const location = document.createElement('strong');
  location.textContent = record.location;
  const decision = document.createElement('p');
  decision.textContent = previous?.decision || '아직 판단을 남기지 않았습니다.';
  information.append(location, decision);
  context.append(photo, information);

  const form = document.createElement('form');
  form.className = 'record-form';
  const typeField = document.createElement('div');
  typeField.className = 'form-field';
  const typeLabel = document.createElement('label');
  typeLabel.htmlFor = 'action-type';
  typeLabel.textContent = '조치 유형';
  const type = document.createElement('select');
  type.id = 'action-type';
  type.name = 'action_type';
  for (const [value, label] of [['REQUEST', '조치 요청'], ['COMPLETE', '조치 완료']]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    type.append(option);
  }
  typeField.append(typeLabel, type);
  const makeField = (id, name, label, value, multiline) => {
    const field = document.createElement('div');
    field.className = 'form-field';
    const fieldLabel = document.createElement('label');
    fieldLabel.htmlFor = id;
    fieldLabel.textContent = label;
    const input = document.createElement(multiline ? 'textarea' : 'input');
    input.id = id;
    input.name = name;
    if (multiline) input.rows = 4;
    else input.type = 'text';
    input.value = value;
    field.append(fieldLabel, input);
    return field;
  };
  const description = makeField('action-description', 'description', '조치 내용', '', true);
  const evidence = makeField('action-evidence', 'evidence_note', '완료 증빙 메모', '', true);
  const actor = makeField('action-actor', 'actor', '담당자', '현장 담당자', false);
  const notice = document.createElement('p');
  notice.className = 'action-evidence-guide';
  notice.textContent = '요청을 전달한 것만으로 조치를 완료 처리하지 마세요. 후속 확인 사진이나 담당자 서명 같은 증빙을 메모에 남겨야 합니다.';
  const actions = document.createElement('div');
  actions.className = 'form-actions';
  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'primary-button';
  save.textContent = '조치 기록 저장';
  const cancel = document.createElement('a');
  cancel.className = 'home-button';
  cancel.href = `#records/${encodeURIComponent(record.record_id)}`;
  cancel.textContent = '취소하고 상세로 복귀';
  actions.append(save, cancel);
  form.append(typeField, description, evidence, actor, notice, actions);
  let submitting = false;
  let changeCount = 0;
  form.addEventListener('input', () => { changeCount += 1; });
  form.addEventListener('change', () => { changeCount += 1; });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) return;
    const actionScreen = currentScreen();
    actionError = null;
    clearTimeout(actionErrorTimer);
    const showError = (message, direct = false) => {
      actionError = { screen: actionScreen, message, direct };
      renderConnection();
      app.querySelector('.notice-line')?.scrollIntoView({ block: 'nearest' });
      actionErrorTimer = setTimeout(() => { actionError = null; renderConnection(); }, 4000);
    };
    const payload = {
      action_type: type.value,
      description: form.elements.description.value,
      evidence_note: form.elements.evidence_note.value,
      actor: form.elements.actor.value
    };
    if (payload.action_type === 'COMPLETE' && !payload.evidence_note.trim()) {
      showError('조치 완료를 기록하려면 완료 증빙 메모를 입력해 주세요.', true);
      return;
    }
    const fingerprint = JSON.stringify({ recordId: record.record_id, ...payload });
    if (!actionRequest || actionRequest.fingerprint !== fingerprint) {
      actionRequest = { fingerprint, id: `req_action_${crypto.randomUUID()}` };
    }
    submitting = true;
    save.disabled = true;
    const submittedChangeCount = changeCount;
    try {
      await api(`/api/records/${encodeURIComponent(record.record_id)}/actions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, request_id: actionRequest.id })
      });
      actionRequest = null;
      const [detailResult, listResult] = await Promise.allSettled([
        api(`/api/records/${encodeURIComponent(record.record_id)}`),
        api('/api/records')
      ]);
      if (listResult.status === 'fulfilled') {
        state.records = Array.isArray(listResult.value.records) ? listResult.value.records : [];
        state.reviewCount = listResult.value.queue_counts?.awaiting_review ?? null;
        state.queueCounts = listResult.value.queue_counts || null;
        recordsLoaded = true;
      } else {
        recordsLoaded = false;
      }
      if (currentScreen() === actionScreen && form.isConnected && changeCount === submittedChangeCount) {
        if (detailResult.status === 'fulfilled') pendingDetail = { screen: `records/${encodeURIComponent(record.record_id)}`, detail: detailResult.value };
        successNotice = '조치 기록이 저장되었습니다.';
        clearTimeout(successTimer);
        successTimer = setTimeout(() => { successNotice = null; renderConnection(); }, 4000);
        window.location.hash = `#records/${encodeURIComponent(record.record_id)}`;
      }
    } catch (error) {
      if (currentScreen() === actionScreen && form.isConnected) showError(error.message);
    } finally {
      submitting = false;
      save.disabled = false;
    }
  });
  section.replaceChildren(heading, context, form);
}

function readImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({
      filename: file.name,
      mimeType: file.type,
      base64: String(reader.result).split(',')[1]
    });
    reader.onerror = () => reject(new Error('사진 파일을 읽지 못했습니다.'));
    reader.readAsDataURL(file);
  });
}

function loadRepositoryImages() {
  if (repositoryImagesPromise) return repositoryImagesPromise;
  repositoryImagesPromise = fetch('/api/repository-images')
    .then(async (response) => {
      let data;
      try {
        data = await response.json();
      } catch {
        throw new Error('서버 응답을 읽을 수 없습니다.');
      }
      if (!response.ok || data.available !== true || !Array.isArray(data.images)) {
        throw new Error(data.error || '사진 목록을 불러오지 못했습니다.');
      }
      repositoryImages = [...data.images].sort((left, right) => left.id.localeCompare(right.id));
      return data.available === true && Array.isArray(data.images) && data.images.length > 0;
    })
    .catch((error) => {
      repositoryImagesError = error instanceof TypeError ? SERVER_UNREACHABLE : error.message;
      return false;
    })
    .then((available) => {
      repositoryImagesAvailable = available;
      repositoryImagesLoaded = true;
      renderHomeRepositoryImages();
      return available;
    });
  return repositoryImagesPromise;
}

function renderHomeRepositoryImages() {
  const content = app.querySelector('.home-photo-picker-content');
  if (!content) return;
  content.replaceChildren();

  if (!repositoryImagesLoaded || !repositoryImagesAvailable) {
    const message = document.createElement('p');
    message.className = 'repository-message';
    message.setAttribute('role', 'status');
    message.textContent = repositoryImagesLoaded
      ? '저장소 사진을 불러오지 못했습니다.'
      : '저장소 사진을 불러오는 중입니다...';
    content.append(message);
    return;
  }

  const samples = [
    ...repositoryImages.filter((image) => image.track === 'quality').slice(0, 3),
    ...repositoryImages.filter((image) => image.track === 'safety').slice(0, 3)
  ];
  const grid = document.createElement('div');
  grid.className = 'home-photo-grid';
  for (const image of samples) {
    const card = document.createElement('div');
    card.className = 'home-photo-card';
    const photo = document.createElement('img');
    photo.src = image.url;
    photo.alt = `${image.id} 사진`;
    photo.loading = 'lazy';
    const caption = document.createElement('p');
    caption.textContent = `${image.id} · ${image.track === 'safety' ? '산업안전' : '택배 발송 확인'}`;
    const choose = document.createElement('button');
    choose.type = 'button';
    choose.className = 'home-photo-select';
    choose.textContent = '사진 선택';
    choose.addEventListener('click', () => {
      window.location.hash = `#records/new?selected=${encodeURIComponent(image.id)}&category=${encodeURIComponent(image.track)}`;
    });
    card.append(photo, caption, choose);
    grid.append(card);
  }
  content.append(grid);
}

function renderRecordForm() {
  const form = app.querySelector('#record-form');
  if (!form) return;

  let submitting = false;
  let changeCount = 0;
  let selectedTab = repositoryImagesLoaded && repositoryImagesAvailable ? 'repository' : 'upload';
  let tabChosen = false;
  let visibleImages = 12;
  let selectedTrack = 'all';
  const selectedImages = new Set();
  const params = new URLSearchParams(window.location.hash.split('?')[1] || '');
  const selectedParam = params.get('selected');
  const categoryParam = params.get('category');
  if (selectedParam && ['safety', 'quality'].includes(categoryParam)) {
    selectedTab = 'repository';
    selectedTrack = categoryParam;
    selectedImages.add(selectedParam);
    form.elements.category.value = categoryParam;
  }
  const repositoryTab = form.querySelector('#repository-tab');
  const uploadTab = form.querySelector('#upload-tab');
  const repositoryPanel = form.querySelector('#repository-panel');
  const uploadPanel = form.querySelector('#upload-panel');

  function renderRepositoryPicker() {
    repositoryPanel.replaceChildren();
    if (!repositoryImagesLoaded || repositoryImagesError) {
      const message = document.createElement('p');
      message.className = 'repository-message';
      message.setAttribute('role', 'status');
      message.textContent = repositoryImagesLoaded
        ? `사진 조회 실패: ${repositoryImagesError}`
        : '저장소 사진을 불러오고 있어요.';
      repositoryPanel.append(message);
      return;
    }

    const count = document.createElement('p');
    count.className = 'repository-count';
    count.setAttribute('aria-live', 'polite');
    count.textContent = `선택된 사진: ${selectedImages.size} / 5장`;
    repositoryPanel.append(count);
    const filters = document.createElement('div');
    filters.className = 'repository-filters';
    for (const filter of [
      ['all', '전체'],
      ['safety', '산업안전'],
      ['quality', '택배 발송 확인']
    ]) {
      const filterButton = document.createElement('button');
      filterButton.type = 'button';
      filterButton.className = 'repository-filter';
      filterButton.textContent = filter[1];
      filterButton.setAttribute('aria-pressed', String(selectedTrack === filter[0]));
      filterButton.addEventListener('click', () => {
        selectedTrack = filter[0];
        visibleImages = 12;
        renderRepositoryPicker();
        const updatedFilters = repositoryPanel.querySelectorAll('.repository-filter');
        updatedFilters[['all', 'safety', 'quality'].indexOf(selectedTrack)]?.focus();
      });
      filters.append(filterButton);
    }
    repositoryPanel.append(filters);
    const grid = document.createElement('div');
    grid.className = 'repository-grid';
    const filteredImages = selectedTrack === 'all'
      ? repositoryImages
      : repositoryImages.filter((image) => image.track === selectedTrack);
    const images = filteredImages.slice(0, visibleImages);
    for (const image of images) {
      const label = document.createElement('label');
      label.className = 'repository-card';
      const photo = document.createElement('img');
      photo.src = image.url;
      photo.alt = `${image.id} 사진`;
      photo.loading = 'lazy';
      const details = document.createElement('span');
      details.className = 'repository-card-details';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = selectedImages.has(image.id);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) {
          if (selectedImages.size >= 5) {
            checkbox.checked = false;
            showSelectionNotice('최대 5장까지만 선택할 수 있습니다');
          } else if (selectedImages.size > 0 && [...selectedImages].some((id) => repositoryImages.find((item) => item.id === id)?.track !== image.track)) {
            checkbox.checked = false;
            showSelectionNotice('한 사건에는 같은 분류의 사진만 고를 수 있습니다');
          } else {
            selectedImages.add(image.id);
          }
        } else selectedImages.delete(image.id);
        count.textContent = `선택된 사진: ${selectedImages.size} / 5장`;
        const category = form.elements.category;
        if (selectedImages.size > 0 && checkbox.checked) category.value = image.track;
        renderConnection();
      });
      const text = document.createElement('span');
      text.textContent = `${image.id} · ${image.track === 'safety' ? '산업안전' : '택배 발송 확인'}`;
      details.append(checkbox, text);
      label.append(photo, details);
      grid.append(label);
    }
    repositoryPanel.append(grid);
    if (images.length < filteredImages.length) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'repository-more';
      more.textContent = `사진 더보기 (${images.length} / ${filteredImages.length})`;
      more.addEventListener('click', () => {
        visibleImages += 12;
        renderRepositoryPicker();
      });
      repositoryPanel.append(more);
    }
  }

  function showTab(tab) {
    selectedTab = tab;
    const isRepository = tab === 'repository';
    repositoryTab.setAttribute('aria-pressed', String(isRepository));
    uploadTab.setAttribute('aria-pressed', String(!isRepository));
    repositoryPanel.hidden = !isRepository;
    uploadPanel.hidden = isRepository;
  }

  repositoryTab.addEventListener('click', () => {
    tabChosen = true;
    changeCount += 1;
    showTab('repository');
  });
  uploadTab.addEventListener('click', () => {
    tabChosen = true;
    changeCount += 1;
    showTab('upload');
  });
  showTab(selectedTab);
  renderRepositoryPicker();
  if (!repositoryImagesLoaded) {
    loadRepositoryImages().then((available) => {
      if (!form.isConnected) return;
      if (available && !tabChosen) showTab('repository');
      renderRepositoryPicker();
    });
  }
  form.addEventListener('input', () => { changeCount += 1; });
  form.addEventListener('change', () => { changeCount += 1; });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) return;
    const location = form.elements.location.value.trim();
    const locationError = form.querySelector('.field-error');
    if (!location) {
      locationError.textContent = '장소를 입력해 주세요.';
      form.elements.location.focus();
      return;
    }
    locationError.textContent = '';
    formError = null;
    formErrorScreen = null;
    if (selectedTab === 'repository') {
      if (selectedImages.size < 1) {
        formError = '저장소 사진은 1장 이상 5장 이하로 골라 주세요.';
        formErrorScreen = 'records/new';
        renderConnection();
        app.querySelector('.notice-line')?.scrollIntoView({ block: 'nearest' });
        return;
      }
      const category = form.elements.category.value;
      const selected = [...selectedImages];
      const mismatch = selected.map((id) => repositoryImages.find((image) => image.id === id))
        .find((image) => image && image.track !== category);
      if (!['safety', 'quality'].includes(category) || mismatch) {
        const labels = { safety: '산업안전', quality: '택배 발송 확인' };
        formError = mismatch && labels[category]
          ? `저장소 사진(${mismatch.id})의 분류(${labels[mismatch.track]})가 사건 분류(${labels[category]})와 다릅니다. 분류를 맞춰 주세요.`
          : '저장소 사진을 쓸 때는 분류(산업안전 또는 택배 발송 확인)를 골라 주세요.';
        formErrorScreen = 'records/new';
        renderConnection();
        app.querySelector('.notice-line')?.scrollIntoView({ block: 'nearest' });
        return;
      }
    }
    const button = form.querySelector('button[type="submit"]');
    const submittedChangeCount = changeCount;
    const category = form.elements.category.value;
    const memo = form.elements.memo.value.trim();
    const files = Array.from(form.elements.images.files);
    if (selectedTab === 'upload' && (files.length < 1 || files.length > 5)) {
      formError = '사진은 1장 이상 5장 이하로 올려 주세요.';
      formErrorScreen = 'records/new';
      renderConnection();
      app.querySelector('.notice-line')?.scrollIntoView({ block: 'nearest' });
      return;
    }
    const oversizedIndex = selectedTab === 'upload' ? files.findIndex((file) => file.size > 2 * 1024 * 1024) : -1;
    if (oversizedIndex !== -1) {
      formError = `${oversizedIndex + 1}번째 사진이 2MB보다 큽니다. 2MB 이하 사진을 올려 주세요.`;
      formErrorScreen = 'records/new';
      renderConnection();
      app.querySelector('.notice-line')?.scrollIntoView({ block: 'nearest' });
      return;
    }
    submitting = true;
    button.disabled = true;
    renderConnection();
    try {
      const images = selectedTab === 'upload' ? await Promise.all(files.map(readImage)) : [];
      const body = selectedTab === 'repository'
        ? { location, category, memo, repository_image_ids: [...selectedImages] }
        : { location, category, memo, images };
      const fingerprint = JSON.stringify(body);
      if (!formRequest || formRequest.fingerprint !== fingerprint) {
        formRequest = { fingerprint, id: `req_${crypto.randomUUID()}` };
      }
      const result = await api('/api/records', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, request_id: formRequest.id })
      });
      formRequest = null;
      recordsLoaded = false;
      successNotice = `사건이 등록되었습니다: ${result.record_id}`;
      clearTimeout(successTimer);
      successTimer = setTimeout(() => {
        successNotice = null;
        renderConnection();
      }, 4000);
      if (currentScreen() === 'records/new' && form.isConnected && changeCount === submittedChangeCount) {
        form.reset();
        window.location.hash = `#records/${encodeURIComponent(result.record_id)}`;
      } else {
        renderConnection();
      }
    } catch (error) {
      formError = error.message;
      formErrorScreen = 'records/new';
      renderConnection();
      const notice = app.querySelector('.notice-line');
      if (notice && currentScreen() === 'records/new') {
        notice.scrollIntoView({ block: 'nearest' });
      }
    } finally {
      submitting = false;
      button.disabled = false;
    }
  });
}

function render() {
  const screen = currentScreen();
  const isModels = screen === 'models';
  const isTraining = screen === 'training';
  const isRecords = screen === 'records';
  const isRecordNew = screen === 'records/new';
  const isRecordEdit = currentRecordId() !== null && screen.endsWith('/edit');
  const isRecordReview = currentRecordId() !== null && screen.endsWith('/review');
  const isRecordAction = currentRecordId() !== null && screen.endsWith('/action');
  const isRecordDetail = currentRecordId() !== null && !isRecordEdit && !isRecordReview && !isRecordAction;

  app.innerHTML = `
    <header class="site-header">
      <a class="brand" href="#dashboard" aria-label="현장 리스크 대시보드 홈">
        <img src="/assets/factory-logo.png" alt="" width="44" height="44">
        <span>현장 리스크 대시보드</span>
      </a>
      <div class="header-actions">
        <div class="request-notifications">
          <button id="request-notifications-toggle" class="notification-toggle" type="button" aria-label="요청 알림" aria-expanded="false" aria-controls="request-notifications-panel"><span aria-hidden="true">🔔</span><span class="notification-count" hidden></span></button>
          <section id="request-notifications-panel" class="notification-panel" aria-labelledby="request-notifications-title" hidden>
            <div class="notification-panel-heading"><h2 id="request-notifications-title">요청 알림</h2><button class="notification-close" type="button">닫기</button></div>
            <div class="notification-list"></div>
          </section>
        </div>
        <div class="connection-status waiting" role="status" aria-live="polite">연결 대기</div>
      </div>
    </header>
    <main class="page">
      ${isModels ? '<nav class="breadcrumb"><a href="#dashboard">← 홈으로</a><span aria-current="page">확인 기준</span></nav>' : ''}
      ${isTraining ? '<nav class="breadcrumb"><a href="#dashboard">← 홈으로</a><span aria-current="page">모델 학습</span></nav>' : ''}
      ${isRecords ? '<nav class="breadcrumb"><a href="#dashboard">← 홈으로</a><span aria-current="page">사건 목록</span></nav>' : ''}
      ${isRecordNew ? '<nav class="breadcrumb"><a href="#records">← 사건 목록</a><span aria-current="page">현장 사건 등록</span></nav>' : ''}
      ${isRecordDetail ? '<nav class="breadcrumb"><a href="#records">← 사건 목록</a><span aria-current="page">사건 상세</span></nav>' : ''}
      ${isRecordEdit ? `<nav class="breadcrumb"><a href="#records/${encodeURIComponent(currentRecordId())}">← 사건 상세</a><span aria-current="page">정보 수정</span></nav>` : ''}
      ${isRecordReview ? `<nav class="breadcrumb"><a href="#records/${encodeURIComponent(currentRecordId())}">← 사건 상세</a><span aria-current="page">내 판단 남기기</span></nav>` : ''}
      ${isRecordAction ? `<nav class="breadcrumb"><a href="#records/${encodeURIComponent(currentRecordId())}">← 사건 상세</a><span aria-current="page">조치 기록</span></nav>` : ''}
      <div class="notice-line" role="status" aria-live="polite"></div>
      <section class="page-content" aria-labelledby="page-title">
        ${isRecords ? `
          <div class="page-heading">
            <h1 id="page-title">사건 목록</h1>
            <div class="heading-actions">
              <a class="home-button" href="#dashboard">← 홈으로</a>
              <a class="primary-button button-link" href="#records/new">+ 새 사건 등록</a>
            </div>
          </div>
          <section class="records-section" aria-label="전체 사건"></section>
        ` : isRecordNew ? `
          <div class="page-heading">
            <h1 id="page-title">현장 사건 등록</h1>
          </div>
          <form id="record-form" class="record-form">
            <div class="form-field">
              <label for="record-location">장소</label>
              <input id="record-location" name="location" type="text" value="물류창고 A">
              <p class="field-error" aria-live="polite"></p>
            </div>
            <div class="form-field">
              <label for="record-category">분류</label>
              <select id="record-category" name="category">
                <option value="safety">산업안전</option>
                <option value="quality">택배 발송 확인</option>
              </select>
            </div>
            <div class="form-field">
              <label for="record-memo">현장 메모</label>
              <textarea id="record-memo" name="memo" rows="5"></textarea>
            </div>
            <div class="photo-tabs" aria-label="사진 등록 방법">
              <button id="repository-tab" class="photo-tab" type="button" aria-pressed="false" aria-controls="repository-panel">저장소 사진 선택 (1~5장)</button>
              <button id="upload-tab" class="photo-tab" type="button" aria-pressed="true" aria-controls="upload-panel">직접 파일 업로드 (1~5장)</button>
            </div>
            <div id="repository-panel" hidden></div>
            <div id="upload-panel" class="form-field">
              <label for="record-images">현장 사진 첨부 (1~5장, JPG/PNG 장당 2MB 이하, 합계 3MB 이하) *</label>
              <input id="record-images" name="images" type="file" accept="image/jpeg,image/png" multiple>
            </div>
            <div class="form-actions">
              <button class="primary-button" type="submit">사건 등록</button>
              <a class="home-button" href="#records">목록가기</a>
            </div>
          </form>
        ` : isRecordAction ? `
          <div class="record-action-section"></div>
        ` : isRecordReview ? `
          <div class="record-review-section"></div>
        ` : isRecordEdit ? `
          <div class="record-edit-section"></div>
        ` : isRecordDetail ? `
          <div class="record-detail-section"></div>
        ` : isTraining ? `
          <div class="training-section"></div>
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
            <div class="heading-actions">
              <a class="home-button" href="#records/new">사진 등록</a>
              <a class="home-button" href="#records">전체 사건</a>
              <a class="home-button" href="#training">모델 학습</a>
              <span class="home-model-status" role="status" aria-live="polite"></span>
            </div>
          </div>
          <div class="review-filter">
            <span class="review-count-summary">추가 확인 <span data-queue-count="additional_check">—</span></span>
            <button class="review-filter-button" type="button" aria-pressed="false">검토 대기 <span class="review-filter-count">—</span></button>
            <span class="review-count-summary">대응 필요 <span data-queue-count="confirmed_risk">—</span></span>
          </div>
          <section class="review-section" aria-labelledby="review-section-title">
            <h2 id="review-section-title">확인이 필요한 현장</h2>
            <div class="review-cards-content"></div>
          </section>
          <section class="recent-records-section" aria-label="최근 등록한 사건"></section>
          <details class="home-photo-picker">
            <summary>등록할 사진 찾기</summary>
            <div class="home-photo-picker-content"></div>
          </details>
          <a class="criteria-link" href="#models">확인 기준 보기</a>
        `}
      </section>
    </main>
  `;
  renderConnection();
  renderNotificationControls();
  app.querySelector('#request-notifications-toggle').addEventListener('click', () => setNotificationsOpen(!notificationsOpen));
  app.querySelector('.notification-close').addEventListener('click', () => setNotificationsOpen(false, true));
  if (isModels) renderStandardsTable();
  if (isTraining) renderTrainingScreen(app.querySelector('.training-section'));
  if (isRecords) renderRecordsTable();
  if (isRecordNew) renderRecordForm();
  if (isRecordDetail) renderRecordDetail();
  if (isRecordEdit) renderRecordEdit();
  if (isRecordReview) renderRecordReview();
  if (isRecordAction) renderRecordAction();
  if (!isModels && !isTraining && !isRecords && !isRecordNew && !isRecordDetail && !isRecordEdit && !isRecordReview && !isRecordAction) {
    renderReviewFilter();
    renderReviewCards();
    renderRecentRecords();
    renderHomeRepositoryImages();
    renderHomeModelStatus(app.querySelector('.home-model-status'));
    app.querySelector('.review-filter-button').addEventListener('click', () => {
      state.reviewFilterActive = !state.reviewFilterActive;
      renderReviewFilter();
      renderReviewCards();
    });
  }
}

let recordsLoaded = false;

async function loadRecords() {
  try {
    const data = await api('/api/records');
    state.records = Array.isArray(data.records) ? data.records : [];
    state.reviewCount = data.queue_counts?.awaiting_review ?? null;
    state.queueCounts = data.queue_counts || null;
    recordsLoaded = true;
    if (currentScreen() === 'records') render();
    if (currentScreen() === 'dashboard') {
      renderReviewFilter();
      renderReviewCards();
      renderRecentRecords();
    }
  } catch {
    state.records = [];
    recordsLoaded = false;
  }
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && notificationsOpen) setNotificationsOpen(false, true);
});

document.addEventListener('click', (event) => {
  if (notificationsOpen && !event.target.closest('.request-notifications')) setNotificationsOpen(false);
});

window.addEventListener('hashchange', () => {
  const previousScreen = document.body.dataset.screen;
  const nextScreen = currentScreen();
  if (nextScreen !== 'records/new') {
    formError = null;
    formErrorScreen = null;
  }
  if (previousScreen !== nextScreen) {
    state.recordDetail = null;
    state.recordDetailError = null;
    workflowStep = null;
    editError = null;
    reviewError = null;
    actionError = null;
  }
  const useResultDetail = resultNavigation && resultNavigation.screen === nextScreen;
  if (resultNavigation && !useResultDetail) resultNavigation = null;
  const usePendingDetail = pendingDetail && pendingDetail.screen === nextScreen;
  if (useResultDetail) state.recordDetail = resultNavigation.detail;
  else if (usePendingDetail) state.recordDetail = pendingDetail.detail;
  pendingDetail = null;
  render();
  if (useResultDetail) finishResultNavigation();
  if ((nextScreen === 'records' || nextScreen === 'dashboard') && !recordsLoaded) loadRecords();
  if (currentRecordId() && !usePendingDetail && !useResultDetail) loadRecordDetail(currentRecordId());
  document.body.dataset.screen = nextScreen;
  if (previousScreen !== nextScreen) {
    window.scrollTo(0, 0);
  }
});

const initialScreen = currentScreen();
if (!['dashboard', 'models', 'training', 'records', 'records/new'].includes(initialScreen) && !currentRecordId()) {
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#dashboard`);
}
document.body.dataset.screen = currentScreen();
render();
notificationStartup = loadNotificationJobs();
setInterval(loadNotificationJobs, 2000);
setInterval(tickElapsed, 1000);
loadRepositoryImages();
if (['records', 'dashboard'].includes(currentScreen())) loadRecords();
if (currentRecordId()) loadRecordDetail(currentRecordId());

api('/api/standards')
  .then((data) => {
    state.standards = Array.isArray(data.standards) ? data.standards : [];
    state.standardsLoaded = true;
    if (currentScreen() === 'models' || (app.querySelector('.record-detail-section') && state.recordDetail)) {
      render();
    } else if (app.querySelector('.record-review-section') && state.recordDetail) {
      renderReviewEvidence();
    } else if (currentScreen() === 'dashboard' || currentScreen() === '') {
      renderReviewCards();
    }
  })
  .catch(() => {
    // 기준 목록은 이후 화면에서 사용합니다. 요청 오류는 연결 상태에 표시합니다.
  });

fetch('/api/health')
  .then((response) => response.ok ? response.json() : null)
  .then((data) => {
    if (data?.modes && ['live', 'mock'].includes(data.modes.storage) && ['off', 'mock', 'live'].includes(data.modes.gemini)
      && ['off', 'mock', 'live'].includes(data.modes.notebooklm) && typeof data.integration_status === 'string') {
      state.integrationStatus = data.integration_status;
      state.integrationModes = data.modes;
      renderConnection();
      if (app.querySelector('.record-detail-section') && state.recordDetail) {
        render();
      }
    }
  })
  .catch(() => {
    // 연동 상태를 받지 못해도 머리말 연결 오류로 따로 표시하지 않습니다.
  });