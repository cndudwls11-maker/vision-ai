/**
 * 비전 리스크 대시보드 - Google Apps Script 웹앱 (5회차 기본 틀)
 *
 * 저장 위치: 내 Google Drive의 비공개 폴더(사진)와 Google 시트(기록 6개 탭)
 * 이 파일은 Google에서 돌아가는 코드라 require, module.exports, import, process.env를 쓰지 않는다.
 *
 * 지금 들어 있는 동작: setup, set_oneport_key, create_record, update_record, get_records, get_record, get_image,
 *   save_evidence_check, save_review, save_action, reconcile_job, analyze_gemini, gemini_settings
 */

const SHEET_TABS = {
  RECORDS: 'records',
  AI_DRAFTS: 'ai_drafts',
  EVIDENCE_CHECKS: 'evidence_checks',
  FINAL_REVIEWS: 'final_reviews',
  ACTIONS: 'actions',
  HISTORY: 'history'
};

// 첫 줄 열 제목. 내 컴퓨터 저장소(server/record-store.js)의 항목 이름과 같다.
const TAB_HEADERS = {
  records: ['record_id', 'request_id', 'created_at', 'location', 'category', 'memo', 'image_count', 'status', 'drive_folder_id', 'drive_file_ids', 'version', 'updated_at'],
  ai_drafts: ['draft_id', 'record_id', 'request_id', 'created_at', 'model', 'facts', 'suspected_risk', 'locations', 'uncertainty', 'additional_checks', 'raw_response', 'input_version'],
  evidence_checks: ['check_id', 'record_id', 'request_id', 'created_at', 'standard_id', 'notebook_id', 'source_id', 'quote', 'match', 'sufficient', 'notes', 'answer', 'source_name', 'references', 'input_version'],
  final_reviews: ['review_id', 'record_id', 'request_id', 'created_at', 'decision', 'basis', 'followup_note', 'reviewer'],
  actions: ['action_id', 'record_id', 'request_id', 'created_at', 'action_type', 'description', 'evidence_note', 'actor', 'status'],
  history: ['history_id', 'record_id', 'timestamp', 'phase', 'action_name', 'summary', 'operator']
};

// OnePort API 키 형식. sk-로 시작하고 그 뒤는 영문·숫자·'-'·'_' 20~200자.
const ONEPORT_API_KEY_PATTERN = /^sk-[A-Za-z0-9_-]{20,200}$/;

// ======================== 진입점과 답 모양 ======================== //

/**
 * 서버가 보낸 JSON의 action 이름으로 일을 나눈다. 늘 JSON으로 답한다.
 * 성공: {success: true, ...결과}
 * 실패: {success: false, status: 'setup_required' | 'error' | 'interrupted', error_code, error}
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse(failure('BAD_REQUEST', 'Empty post body'));
    }

    let payload;
    try {
      payload = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return jsonResponse(failure('BAD_REQUEST', 'Invalid JSON payload'));
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse(failure('BAD_REQUEST', 'Invalid JSON payload'));
    }

    switch (payload.action) {
      case 'setup':
        // 동시에 두 번 불려도 시트와 폴더가 하나만 생기게 잠금 안에서 만든다.
        return jsonResponse(withShortLock(() => initialSetup()));
      case 'set_oneport_key':
        return jsonResponse(withShortLock(() => handleSetOnePortKey(payload)));
      case 'create_record':
        return jsonResponse(withShortLock(() => handleCreateRecord(payload)));
      case 'update_record':
        return jsonResponse(withShortLock(() => handleUpdateRecord(payload)));
      case 'get_records':
        return jsonResponse(handleGetRecords());
      case 'get_record':
        return jsonResponse(handleGetRecord(payload));
      case 'get_image':
        return jsonResponse(handleGetImage(payload));
      case 'save_evidence_check':
        return jsonResponse(withShortLock(() => handleSaveEvidenceCheck(payload)));
      case 'save_review':
        return jsonResponse(withShortLock(() => handleSaveReview(payload)));
      case 'save_action':
        return jsonResponse(withShortLock(() => handleSaveAction(payload)));
      case 'reconcile_job':
        return jsonResponse(handleReconcileJob(payload));
      case 'analyze_gemini':
        // 오래 걸리는 호출이라 잠금 없이 부르고, 시트에 쓸 때만 안에서 잠금을 잡는다.
        return jsonResponse(handleAnalyzeGemini(payload));
      case 'gemini_settings':
        return jsonResponse(handleGeminiSettings());
      default:
        return jsonResponse(failure('BAD_REQUEST', 'Unknown action: ' + payload.action));
    }
  } catch (err) {
    const message = String((err && err.message) || err);
    if (message.indexOf('LOCK_TIMEOUT') !== -1) {
      return jsonResponse(failure('LOCK_TIMEOUT', message));
    }
    if (message.indexOf('SETUP_REQUIRED') !== -1) {
      return jsonResponse(failure('SETUP_REQUIRED', message, 'setup_required'));
    }
    return jsonResponse(failure('INTERNAL_ERROR', message));
  }
}

// 기록은 읽지 않는다. 첫 권한 승인 뒤 웹앱 주소를 브라우저로 열면 이 글이 보인다.
function doGet(e) {
  return jsonResponse({
    status: 'ok',
    message: '권한 승인이 끝났습니다. 이 창을 닫고 터미널로 돌아가세요.'
  });
}

function failure(errorCode, message, status) {
  return { success: false, status: status || 'error', error_code: errorCode, error: message };
}

function jsonResponse(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

// ======================== 시트 도우미 ======================== //

// 글자 그대로 저장할 값. =+-@는 수식이 되고, 숫자로 시작하면 시트가 날짜·숫자로 바꾼다.
const QUOTED_TEXT = /^[=+\-@\t\r0-9]/;

// 시트에 쓸 값. QUOTED_TEXT로 시작하는 글은 앞에 '를 붙인다.
function sanitizeSheetValue(val) {
  if (typeof val === 'string' && QUOTED_TEXT.test(val)) {
    return "'" + val;
  }
  return val;
}

// 시트에서 읽은 값. 앞에 붙였던 '를 뗀다.
function readCell(val) {
  return typeof val === 'string' && val.charAt(0) === "'" && QUOTED_TEXT.test(val.slice(1)) ? val.slice(1) : val;
}

// 쓰는 일을 하나씩 처리한다. 10초 기다려도 잠금을 못 잡으면 LOCK_TIMEOUT.
function withShortLock(fn, timeoutMs) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(timeoutMs || 10000);
  } catch (lockErr) {
    throw new Error('LOCK_TIMEOUT: concurrent transaction in progress');
  }
  try {
    return fn();
  } finally {
    try {
      lock.releaseLock();
    } catch (_) {}
  }
}

// 한 번의 실행 안에서는 같은 스프레드시트를 다시 열지 않는다.
let openedSpreadsheet = null;

function getSpreadsheet() {
  const spreadsheetId = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (!spreadsheetId) {
    throw new Error('SETUP_REQUIRED: SPREADSHEET_ID is not configured in Script Properties');
  }
  if (!openedSpreadsheet || openedSpreadsheet.getId() !== spreadsheetId) {
    openedSpreadsheet = SpreadsheetApp.openById(spreadsheetId);
  }
  return openedSpreadsheet;
}

// 탭 가져오기. 탭이 없으면 setup으로 빠진 탭을 만든 뒤 다시 찾는다.
function getSheet(tabName) {
  const ss = getSpreadsheet();
  let sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    initialSetup();
    sheet = ss.getSheetByName(tabName);
  }
  return sheet;
}

// 시트에서 읽은 시각(날짜 값 또는 글자)을 ISO 시각 글자로 맞춘다. 읽을 수 없으면 null.
function normalizeSheetDate(val) {
  if (val === undefined || val === null || val === '') return null;
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? null : val.toISOString();
  }
  const text = String(val).trim();
  return validReviewTime(text) ? text : null;
}

// 서버(record-store.js)의 validReviewTime과 같은 규칙. ISO(Z·오프셋 필수) 또는 "yyyy-MM-dd HH:mm:ss"(한국 시각)만 인정.
function validReviewTime(value) {
  if (typeof value !== 'string') return false;
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})| (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?)$/);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4] !== undefined ? m[4] : m[9]);
  const minute = Number(m[5] !== undefined ? m[5] : m[10]);
  const second = Number(m[6] !== undefined ? m[6] : m[11]);
  const days = [31, (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1] || hour > 23 || minute > 59 || second > 59) return false;
  if (m[8] && m[8] !== 'Z') {
    const off = m[8].slice(1).split(':').map(Number);
    if (off[0] > 23 || off[1] > 59) return false;
  }
  return true;
}

// 시각 글자를 밀리초로. 읽을 수 없으면 null.
function reviewTimeValue(value) {
  if (!validReviewTime(value)) return null;
  const normalized = value.indexOf('T') !== -1 ? value : value.replace(' ', 'T') + '+09:00';
  const ms = Date.parse(normalized);
  return isNaN(ms) ? null : ms;
}

// 참거짓 칸은 TRUE, true, "TRUE", "true"를 참으로, FALSE 쪽을 거짓으로 읽는다. 그 밖은 null.
function normalizeBool(val) {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === 'true') return true;
    if (s === 'false') return false;
  }
  return null;
}

// 시트 한 줄을 항목 이름 객체로. raw_response는 내려보내지 않고 시각 칸은 같은 글자로 맞춘다.
function sheetRowToObject(tabName, row) {
  const headers = TAB_HEADERS[tabName];
  const obj = {};
  for (let c = 0; c < headers.length; c++) {
    if (headers[c] === 'raw_response') continue;
    let val = readCell(row[c]);
    if (headers[c] === 'created_at' || headers[c] === 'updated_at' || headers[c] === 'timestamp') {
      val = normalizeSheetDate(val);
    }
    obj[headers[c]] = val;
  }
  return obj;
}

// 탭을 한 번만 읽어 사건 번호별 줄 목록으로 묶는다.
function readRowsByRecord(tabName) {
  const idCol = TAB_HEADERS[tabName].indexOf('record_id');
  const data = getSheet(tabName).getDataRange().getValues();
  const map = {};
  for (let i = 1; i < data.length; i++) {
    const recordId = readCell(data[i][idCol]);
    if (!recordId) continue;
    if (!map[recordId]) map[recordId] = [];
    map[recordId].push(sheetRowToObject(tabName, data[i]));
  }
  return map;
}

// 사건 번호로 탭의 줄을 항목 이름 객체 목록으로 읽는다. 사건 번호 칸은 열 제목 record_id 위치를 쓴다.
function getRowsByRecordId(tabName, recordId) {
  const idCol = TAB_HEADERS[tabName].indexOf('record_id');
  const data = getSheet(tabName).getDataRange().getValues();
  const list = [];
  for (let i = 1; i < data.length; i++) {
    if (readCell(data[i][idCol]) === recordId) list.push(sheetRowToObject(tabName, data[i]));
  }
  return list;
}

// 이력 한 줄 더하기. 이력 번호는 HIST- 뒤에 UUID 앞 8글자.
function appendHistory(recordId, timestamp, phase, actionName, summary, operator) {
  getSheet(SHEET_TABS.HISTORY).appendRow([
    'HIST-' + Utilities.getUuid().slice(0, 8),
    sanitizeSheetValue(recordId),
    sanitizeSheetValue(timestamp),
    sanitizeSheetValue(phase),
    sanitizeSheetValue(actionName),
    sanitizeSheetValue(summary),
    sanitizeSheetValue(operator)
  ]);
}

// 사건 처리 상태 바꾸기(records 탭의 status 열).
function updateRecordStatus(recordId, status) {
  const sheet = getSheet(SHEET_TABS.RECORDS);
  const statusCol = TAB_HEADERS.records.indexOf('status') + 1;
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (readCell(data[i][0]) === recordId) {
      sheet.getRange(i + 1, statusCol).setValue(sanitizeSheetValue(status));
      return true;
    }
  }
  return false;
}

// ======================== 시트와 비공개 폴더 준비 ======================== //

/**
 * 내 Drive에 스프레드시트와 비공개 폴더를 준비하고 두 ID를 스크립트 속성
 * SPREADSHEET_ID, DRIVE_FOLDER_ID에 저장한다. 이미 있으면 그대로 쓰고 빠진 탭과 열만 더한다.
 * 공유 설정은 바꾸지 않아 만든 사람만 볼 수 있다. npm run gas:init이 setup 동작으로 부르고,
 * Apps Script 편집기에서 직접 실행해도 된다.
 */
function initialSetup() {
  const props = PropertiesService.getScriptProperties();
  let spreadsheetId = props.getProperty('SPREADSHEET_ID');
  let ss = null;

  if (spreadsheetId) {
    try {
      ss = SpreadsheetApp.openById(spreadsheetId);
    } catch (e) {
      ss = null;
    }
  }
  if (!ss) {
    ss = SpreadsheetApp.create('Vision_Risk_Records_Master_' + Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd'));
    spreadsheetId = ss.getId();
    props.setProperty('SPREADSHEET_ID', spreadsheetId);
  }

  const tabs = Object.keys(SHEET_TABS).map(function (key) { return SHEET_TABS[key]; });
  tabs.forEach(function (tabName) {
    const headers = TAB_HEADERS[tabName];
    let sheet = ss.getSheetByName(tabName);
    if (!sheet) sheet = ss.insertSheet(tabName);
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
      return;
    }
    // 빠진 열은 끝에만 더해 기존 열 위치를 지킨다.
    const existing = sheet.getRange(1, 1, 1, Math.max(1, sheet.getLastColumn())).getValues()[0];
    for (let c = existing.length; c < headers.length; c++) {
      sheet.getRange(1, c + 1).setValue(headers[c]).setFontWeight('bold');
    }
  });

  let folderId = props.getProperty('DRIVE_FOLDER_ID');
  let folderOk = false;
  if (folderId) {
    try {
      DriveApp.getFolderById(folderId);
      folderOk = true;
    } catch (e) {
      folderOk = false;
    }
  }
  if (!folderOk) {
    const folder = DriveApp.createFolder('Vision_Risk_Records_Private_' + spreadsheetId.slice(0, 8));
    folderId = folder.getId();
    props.setProperty('DRIVE_FOLDER_ID', folderId);
  }

  return {
    success: true,
    spreadsheet_id: spreadsheetId,
    drive_folder_id: folderId,
    tabs: tabs
  };
}

// ======================== OnePort 키 저장 ======================== //

/**
 * 설정 파일의 OnePort 키를 스크립트 속성 ONEPORT_API_KEY에 저장한다(npm run gas:init).
 * 키 값은 답과 오류 문장에 넣지 않고, 저장된 키를 돌려주는 동작도 없다.
 */
function handleSetOnePortKey(p) {
  const key = typeof p.api_key === 'string' ? p.api_key.trim() : '';
  if (!ONEPORT_API_KEY_PATTERN.test(key)) {
    return failure('BAD_REQUEST', 'api_key is not a OnePort API key ("sk-" followed by 20-200 letters, digits, "-" or "_")');
  }
  PropertiesService.getScriptProperties().setProperty('ONEPORT_API_KEY', key);
  return { success: true, oneport_key_saved: true };
}

// ======================== 사건 상태 계산 ======================== //

const DECISIONS = ['위험 확인', '기준 충족', '판단 보류', '해당 없음'];

// 서버(record-store.js)의 buildReviewSummary와 summaryFor를 옮긴 것. 규칙을 바꾸면 서버와 함께 바꾼다.
// record는 rowToRecord의 결과, 나머지는 그 사건의 가장 최근 줄(없으면 null)이다.
function buildReviewSummary(record, review, action, evidence, draft) {
  const summaryReview = review ? {
    decision: review.decision, basis: review.basis, followup_note: review.followup_note,
    reviewer: review.reviewer, created_at: review.created_at
  } : null;
  const latestAction = action ? {
    action_type: action.action_type, description: action.description,
    evidence_note: action.evidence_note, created_at: action.created_at
  } : null;
  let queue = 'awaiting_review';
  let completion = null;
  const updatedTime = record.version >= 2 ? reviewTimeValue(record.updated_at) : null;
  const reviewTime = review ? reviewTimeValue(review.created_at) : null;
  const actionTime = action ? reviewTimeValue(action.created_at) : null;
  const afterReview = updatedTime !== null && reviewTime !== null && updatedTime > reviewTime;
  const afterAction = updatedTime !== null && actionTime !== null && updatedTime > actionTime;
  if (review) {
    if (!validReviewTime(review.created_at) || DECISIONS.indexOf(review.decision) === -1) queue = 'additional_check';
    else if (review.decision === '판단 보류') queue = 'additional_check';
    else if (review.decision === '위험 확인') queue = 'confirmed_risk';
    else queue = null;
    if (review.decision === '위험 확인') {
      completion = false;
      if (action && action.action_type === 'COMPLETE' && typeof action.evidence_note === 'string' && action.evidence_note.trim()) {
        if (reviewTime === null || actionTime === null || reviewTime === actionTime) {
          queue = 'additional_check';
          completion = null;
        } else if (actionTime > reviewTime) {
          queue = null;
          completion = true;
        }
      }
    }
  }
  if (afterAction) {
    if (review && review.decision === '위험 확인') completion = false;
    queue = 'additional_check';
  }
  if (afterReview) queue = 'additional_check';

  const summary = {
    review: summaryReview,
    latest_action: latestAction,
    context_changed: { after_review: afterReview, after_action: afterAction },
    queue: queue,
    completion_recorded_after_review: completion
  };

  summary.evidence = evidence ? {
    standard_id: evidence.standard_id, source_id: evidence.source_id, quote: evidence.quote,
    match: normalizeBool(evidence.match), sufficient: normalizeBool(evidence.sufficient),
    notes: evidence.notes, input_version: toNumberOrNull(evidence.input_version), created_at: evidence.created_at
  } : null;
  const updatedAny = reviewTimeValue(record.updated_at || record.created_at);
  const evidenceAt = evidence ? reviewTimeValue(evidence.created_at) : null;
  summary.context_changed.after_evidence = Boolean(evidence && record.version >= 2 && updatedAny !== null && evidenceAt !== null && updatedAny > evidenceAt);

  summary.ai = draft ? {
    facts: draft.facts || '',
    suspected_risk: draft.suspected_risk || '',
    locations: draft.locations || '',
    uncertainty: draft.uncertainty || '',
    additional_checks: draft.additional_checks || '',
    input_version: Number(draft.input_version) || 1,
    created_at: draft.created_at
  } : null;
  summary.context_changed.after_ai = Boolean(summary.ai && record.version > summary.ai.input_version);
  return summary;
}

function toNumberOrNull(val) {
  if (val === '' || val === null || val === undefined) return null;
  const n = Number(val);
  return isNaN(n) ? null : n;
}

function lastOf(list) {
  return list && list.length ? list[list.length - 1] : null;
}

// 전체 사건의 queue_counts. 서버 list()와 같다.
function computeQueueCounts(records) {
  const counts = { additional_check: 0, awaiting_review: 0, confirmed_risk: 0 };
  records.forEach(function (record) {
    const q = record.review_summary && record.review_summary.queue;
    if (q) counts[q] += 1;
  });
  return counts;
}

// ======================== 사건 등록과 정보 수정 ======================== //

// 사진 한도. 판독 때 사진을 한 요청에 실어 OnePort로 보내는데 4.5MB를 넘는 요청은 받지 않는다.
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 3 * 1024 * 1024;
const REPOSITORY_MARKER = '[Repository Images:';

const NOT_FOUND_MESSAGE = '기록을 찾지 못했습니다. 목록에서 다시 골라 주세요.';

// base64 글자가 담은 원래 바이트 수.
function base64ByteLength(b64) {
  const text = String(b64 || '');
  const padding = text.slice(-2) === '==' ? 2 : (text.slice(-1) === '=' ? 1 : 0);
  return Math.floor(text.length * 3 / 4) - padding;
}

// 시트의 records 한 줄을 사건 객체로. 버전이 없으면 1, 수정 시각이 없으면 등록 시각이다.
function rowToRecord(row) {
  const cells = row.map(readCell);
  let fileIds = [];
  try {
    fileIds = JSON.parse(cells[9] || '[]');
  } catch (e) {
    fileIds = [];
  }
  const parsedVersion = parseInt(cells[10], 10);
  const version = parsedVersion >= 1 ? parsedVersion : 1;
  const rawCreated = row[2] instanceof Date ? null : cells[2];
  const createdAt = normalizeSheetDate(row[2]) || (rawCreated ? String(rawCreated).trim() : '');
  const updatedNormalized = normalizeSheetDate(row[11]);
  return {
    record_id: cells[0],
    request_id: cells[1],
    created_at: createdAt,
    location: cells[3],
    category: cells[4],
    memo: cells[5],
    image_count: Number(cells[6]) || 0,
    status: cells[7],
    drive_folder_id: cells[8],
    drive_file_ids: Array.isArray(fileIds) ? fileIds : [],
    version: version,
    updated_at: updatedNormalized || (version > 1 ? null : createdAt)
  };
}

// 사건 하나를 records 탭에서 찾는다. 시트 줄 번호(1부터)도 함께 돌려준다. 없으면 null.
function findRecordRow(recordId) {
  const data = getSheet(SHEET_TABS.RECORDS).getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (readCell(data[i][0]) === recordId) return { rowNumber: i + 1, record: rowToRecord(data[i]) };
  }
  return null;
}

function recordResult(record) {
  return {
    record_id: record.record_id,
    request_id: record.request_id,
    status: record.status,
    created_at: record.created_at,
    image_count: record.image_count,
    drive_file_ids: record.drive_file_ids,
    version: record.version,
    updated_at: record.updated_at || record.created_at,
    record: record
  };
}

// 사진 파일 앞 바이트로 PNG, JPEG인지 본다(서버 검사와 같다). bytes는 부호 있는 바이트 배열.
function imageSignatureMatches(bytes, mimeType) {
  if (mimeType === 'image/png') {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    return bytes.length >= 8 && png.every(function (b, i) { return (bytes[i] & 0xff) === b; });
  }
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 3 && (bytes[0] & 0xff) === 0xff && (bytes[1] & 0xff) === 0xd8 && (bytes[2] & 0xff) === 0xff;
  }
  return false;
}

// 사진 1~5장, JPG·PNG, 장당 2MB, 합계 3MB. 문제가 있으면 문장을, 없으면 null.
function validateImages(images) {
  if (!Array.isArray(images) || images.length < 1 || images.length > 5) {
    return '사진은 1장 이상 5장 이하로 올려 주세요.';
  }
  let total = 0;
  for (let i = 0; i < images.length; i++) {
    const image = images[i];
    if (!image || typeof image.base64 !== 'string' || !image.base64) {
      return (i + 1) + '번째 사진 파일이 비어 있습니다. 사진을 다시 골라 주세요.';
    }
    const size = base64ByteLength(image.base64);
    if (size > MAX_IMAGE_BYTES) {
      return (i + 1) + '번째 사진이 2MB보다 큽니다. 2MB 이하 사진을 올려 주세요.';
    }
    const mimeType = image.mimeType === 'image/jpg' ? 'image/jpeg' : image.mimeType;
    let bytes = [];
    try {
      // 앞 16글자(12바이트)만 풀어 파일 종류를 본다.
      bytes = Utilities.base64Decode(image.base64.slice(0, 16));
    } catch (e) {
      bytes = [];
    }
    if (!imageSignatureMatches(bytes, mimeType)) {
      return (i + 1) + '번째 파일은 사진 파일이 아닙니다. JPG나 PNG 사진을 올려 주세요.';
    }
    total += size;
  }
  if (total > MAX_TOTAL_IMAGE_BYTES) {
    return '사진 합계가 3MB보다 큽니다. 사진 수를 줄이거나 작은 사진으로 바꿔 합계 3MB 이하로 올려 주세요.';
  }
  return null;
}

// 사건 등록. 사진은 비공개 폴더에 올리고, 같은 request_id로 다시 오면 저장된 사건을 돌려준다.
function handleCreateRecord(p) {
  const requestId = typeof p.request_id === 'string' && p.request_id ? p.request_id : Utilities.getUuid();
  const recordsSheet = getSheet(SHEET_TABS.RECORDS);

  const data = recordsSheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (readCell(data[i][1]) === requestId) {
      return Object.assign({ success: true, idempotent: true }, recordResult(rowToRecord(data[i])));
    }
  }

  if (typeof p.location !== 'string' || !p.location.trim()) return failure('BAD_REQUEST', '장소를 입력해 주세요.');
  if (p.category !== undefined && p.category !== 'safety' && p.category !== 'quality') {
    return failure('BAD_REQUEST', '분류는 산업안전 또는 택배 발송 확인 중에서 골라 주세요.');
  }
  const imageError = validateImages(p.images);
  if (imageError) return failure('BAD_REQUEST', imageError);

  const folderId = PropertiesService.getScriptProperties().getProperty('DRIVE_FOLDER_ID');
  if (!folderId) throw new Error('SETUP_REQUIRED: DRIVE_FOLDER_ID is not configured in Script Properties');
  const folder = DriveApp.getFolderById(folderId);

  // 사건 번호: "R-" 뒤에 요청 번호의 SHA-256 16진수 앞 10글자.
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, requestId, Utilities.Charset.UTF_8);
  const hex = digest.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
  const recordId = 'R-' + hex.slice(0, 10);

  // 사진 올리기. 사진만 올라가고 멈춘 요청이 다시 오면 같은 이름의 파일을 찾아 다시 쓴다.
  const fileIds = [];
  for (let i = 0; i < p.images.length; i++) {
    const image = p.images[i];
    const mimeType = image.mimeType === 'image/jpg' ? 'image/jpeg' : image.mimeType;
    const fileName = recordId + '_' + (i + 1) + '_' + (image.filename || 'photo');
    const existing = folder.getFilesByName(fileName);
    if (existing.hasNext()) {
      fileIds.push(existing.next().getId());
    } else {
      const blob = Utilities.newBlob(Utilities.base64Decode(image.base64), mimeType, fileName);
      const file = folder.createFile(blob);
      file.setSharing(DriveApp.Access.PRIVATE, DriveApp.Permission.NONE);
      fileIds.push(file.getId());
    }
  }

  const now = new Date().toISOString();
  const record = {
    record_id: recordId,
    request_id: requestId,
    created_at: now,
    location: p.location,
    category: p.category || 'safety',
    memo: typeof p.memo === 'string' ? p.memo : '',
    image_count: p.images.length,
    status: 'REGISTERED',
    drive_folder_id: folderId,
    drive_file_ids: fileIds,
    version: 1,
    updated_at: now
  };
  recordsSheet.appendRow([
    sanitizeSheetValue(record.record_id),
    sanitizeSheetValue(record.request_id),
    sanitizeSheetValue(record.created_at),
    sanitizeSheetValue(record.location),
    sanitizeSheetValue(record.category),
    sanitizeSheetValue(record.memo),
    record.image_count,
    sanitizeSheetValue(record.status),
    sanitizeSheetValue(record.drive_folder_id),
    JSON.stringify(fileIds),
    record.version,
    sanitizeSheetValue(record.updated_at)
  ]);
  appendHistory(recordId, now, 'REGISTER', '사건 등록', '사진 ' + record.image_count + '장 보존 완료 (' + record.location + ')', '시스템');

  return Object.assign({ success: true, idempotent: false }, recordResult(record));
}

// 사건 정보 수정(장소, 분류, 메모만). 같은 request_id로 다시 오면 고치지 않고 저장된 사건을 돌려준다.
function handleUpdateRecord(p) {
  if (!p || typeof p.record_id !== 'string' || !p.record_id) {
    return failure('BAD_REQUEST', '사건 번호가 없습니다. 목록에서 사건을 다시 골라 주세요.');
  }
  const found = findRecordRow(p.record_id);
  if (!found) return failure('NOT_FOUND', NOT_FOUND_MESSAGE);
  const current = found.record;
  const has = function (key) { return Object.prototype.hasOwnProperty.call(p, key); };

  if (has('location') && (typeof p.location !== 'string' || !p.location.trim())) {
    return failure('BAD_REQUEST', '장소를 입력해 주세요.');
  }
  if (has('category') && p.category !== 'safety' && p.category !== 'quality') {
    return failure('BAD_REQUEST', '분류는 산업안전 또는 택배 발송 확인 중에서 골라 주세요.');
  }

  const requestId = typeof p.request_id === 'string' ? p.request_id : '';
  if (requestId) {
    const suffix = ' (req=' + requestId + ')';
    const done = getRowsByRecordId(SHEET_TABS.HISTORY, current.record_id).some(function (h) {
      return h.phase === 'RECORD_UPDATE' && typeof h.summary === 'string' && h.summary.slice(-suffix.length) === suffix;
    });
    if (done) {
      return {
        success: true, idempotent: true, status: 'updated', record_id: current.record_id,
        version: current.version, updated_at: current.updated_at || current.created_at, record: current
      };
    }
  }

  // 저장소 사진을 쓴 사건의 메모 끝 출처 줄은 고치지 못하게 지킨다(서버와 같다).
  const oldMemo = typeof current.memo === 'string' ? current.memo : '';
  const sourceIndex = oldMemo.indexOf(REPOSITORY_MARKER);
  const source = sourceIndex === -1 ? '' : oldMemo.slice(sourceIndex);
  const oldVisibleMemo = source ? oldMemo.slice(0, sourceIndex).trim() : oldMemo;
  let memo = oldMemo;
  if (has('memo')) {
    const incoming = typeof p.memo === 'string' ? p.memo : String(p.memo === null || p.memo === undefined ? '' : p.memo);
    if (source) {
      const text = incoming.split(REPOSITORY_MARKER)[0].trim();
      memo = text ? text + '\n\n' + source : source;
    } else {
      memo = incoming;
    }
  }
  const newVisibleMemo = source ? memo.slice(0, memo.indexOf(REPOSITORY_MARKER)).trim() : memo;

  const now = new Date().toISOString();
  const updated = Object.assign({}, current, {
    location: has('location') ? p.location : current.location,
    category: has('category') ? p.category : current.category,
    memo: memo,
    version: current.version + 1,
    updated_at: now
  });

  const changes = [];
  if (current.location !== updated.location) changes.push('장소: ' + current.location + '->' + updated.location);
  if (current.category !== updated.category) changes.push('분류: ' + current.category + '->' + updated.category);
  if (oldVisibleMemo !== newVisibleMemo) changes.push('메모: ' + oldVisibleMemo + '->' + newVisibleMemo);
  const summary = '수정(v' + current.version + '->v' + updated.version + ') [' + (changes.join(', ') || '정보 갱신') + ']' + (requestId ? ' (req=' + requestId + ')' : '');

  const sheet = getSheet(SHEET_TABS.RECORDS);
  const col = function (name) { return TAB_HEADERS.records.indexOf(name) + 1; };
  sheet.getRange(found.rowNumber, col('location')).setValue(sanitizeSheetValue(updated.location));
  sheet.getRange(found.rowNumber, col('category')).setValue(sanitizeSheetValue(updated.category));
  sheet.getRange(found.rowNumber, col('memo')).setValue(sanitizeSheetValue(updated.memo));
  sheet.getRange(found.rowNumber, col('version')).setValue(updated.version);
  sheet.getRange(found.rowNumber, col('updated_at')).setValue(sanitizeSheetValue(updated.updated_at));
  const operator = typeof p.operator === 'string' && p.operator.trim() ? p.operator : '현장 작업자';
  appendHistory(current.record_id, now, 'RECORD_UPDATE', '사건 정보 수정', summary, operator);

  return {
    success: true, idempotent: false, status: 'updated', record_id: updated.record_id,
    version: updated.version, updated_at: updated.updated_at, record: updated
  };
}

// ======================== 목록·상세·사진 꺼내기 ======================== //

// 사건 목록. 탭마다 한 번씩만 읽고 최근 사건이 위에 온다.
function handleGetRecords() {
  const data = getSheet(SHEET_TABS.RECORDS).getDataRange().getValues();
  const drafts = readRowsByRecord(SHEET_TABS.AI_DRAFTS);
  const evidences = readRowsByRecord(SHEET_TABS.EVIDENCE_CHECKS);
  const reviews = readRowsByRecord(SHEET_TABS.FINAL_REVIEWS);
  const actions = readRowsByRecord(SHEET_TABS.ACTIONS);

  const records = [];
  for (let i = 1; i < data.length; i++) {
    if (!readCell(data[i][0])) continue;
    const record = rowToRecord(data[i]);
    const id = record.record_id;
    record.review_summary = buildReviewSummary(record, lastOf(reviews[id]), lastOf(actions[id]), lastOf(evidences[id]), lastOf(drafts[id]));
    records.push(record);
  }
  return { success: true, queue_counts: computeQueueCounts(records), records: records.reverse() };
}

// 사건 상세. evidence_by_standard는 서버가 채우므로 넣지 않는다.
function handleGetRecord(p) {
  if (!p || typeof p.record_id !== 'string' || !p.record_id) {
    return failure('BAD_REQUEST', '사건 번호가 없습니다. 목록에서 사건을 다시 골라 주세요.');
  }
  const found = findRecordRow(p.record_id);
  if (!found) return failure('NOT_FOUND', NOT_FOUND_MESSAGE);
  const record = found.record;
  const id = record.record_id;

  const drafts = getRowsByRecordId(SHEET_TABS.AI_DRAFTS, id);
  const evidences = getRowsByRecordId(SHEET_TABS.EVIDENCE_CHECKS, id);
  const reviews = getRowsByRecordId(SHEET_TABS.FINAL_REVIEWS, id);
  const actions = getRowsByRecordId(SHEET_TABS.ACTIONS, id);
  const history = getRowsByRecordId(SHEET_TABS.HISTORY, id);

  const evidence = lastOf(evidences);
  const evidenceCheck = evidence ? evidenceForOutput(evidence) : null;

  return {
    success: true,
    record: Object.assign({}, record, { updated_at: record.updated_at || record.created_at }),
    ai_draft: lastOf(drafts),
    evidence_check: evidenceCheck,
    final_review: lastOf(reviews),
    actions: actions,
    history: history,
    review_summary: buildReviewSummary(record, lastOf(reviews), lastOf(actions), evidence, lastOf(drafts))
  };
}

// 사건의 index번째(0부터) 사진을 Drive에서 읽어 돌려준다.
function handleGetImage(p) {
  if (!p || typeof p.record_id !== 'string' || !p.record_id) {
    return failure('BAD_REQUEST', '사건 번호가 없습니다. 목록에서 사건을 다시 골라 주세요.');
  }
  const found = findRecordRow(p.record_id);
  if (!found) return failure('NOT_FOUND', NOT_FOUND_MESSAGE);
  const index = p.index === undefined || p.index === null ? 0 : Number(p.index);
  const fileIds = found.record.drive_file_ids;
  if (!Number.isInteger(index) || index < 0 || index >= fileIds.length) {
    return failure('NOT_FOUND', 'Image index out of range');
  }
  try {
    const blob = DriveApp.getFileById(fileIds[index]).getBlob();
    return {
      success: true,
      record_id: found.record.record_id,
      index: index,
      mime_type: blob.getContentType(),
      base64: Utilities.base64Encode(blob.getBytes())
    };
  } catch (err) {
    return failure('NOT_FOUND', 'Drive image not found: ' + String((err && err.message) || err));
  }
}

// ======================== 기준 확인·판단·조치 저장과 작업 맞춰 보기 ======================== //

// 저장하는 세 동작은 같은 request_id로 다시 오면 새 줄을 더하지 않고 저장된 번호를 idempotent: true로 돌려준다.
// 시트에 쓰다 실패하면 동작마다 정해진 오류 코드와 문장으로 답한다. 사건을 찾는 일은 쓰기 전에 끝낸다.

function newId(prefix) {
  return prefix + Utilities.getUuid().slice(0, 8);
}

// 같은 사건·같은 request_id의 줄을 찾는다. request_id가 비어 있으면 찾지 않는다.
function findRowByRequest(tabName, recordId, requestId) {
  if (!requestId) return null;
  const rows = getRowsByRecordId(tabName, recordId);
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].request_id === requestId) return rows[i];
  }
  return null;
}

// 저장 동작 공통 앞부분: record_id 확인과 사건 찾기. 문제가 있으면 {error}, 없으면 {found}.
function lookupForSave(p) {
  if (!p || typeof p.record_id !== 'string' || !p.record_id) {
    return { error: failure('BAD_REQUEST', '사건 번호가 없습니다. 목록에서 사건을 다시 골라 주세요.') };
  }
  const found = findRecordRow(p.record_id);
  if (!found) return { error: failure('NOT_FOUND', NOT_FOUND_MESSAGE) };
  return { found: found };
}

function errorText(err) {
  return String((err && err.message) || err);
}

// 시트에 저장할 글. 글이 아닌 값(참거짓, 숫자)은 그대로 둔다. 목록·객체는 JSON 글자로 바꾼다.
function sheetValue(val) {
  if (val === undefined || val === null) return '';
  if (typeof val === 'object') return sanitizeSheetValue(JSON.stringify(val));
  return sanitizeSheetValue(val);
}

// 저장해 둔 references(JSON 글자)를 다시 목록·객체로 읽는다. JSON이 아니면 그대로 둔다.
function readReferences(val) {
  if (typeof val !== 'string' || !val) return val === '' ? null : val;
  const first = val.charAt(0);
  if (first !== '[' && first !== '{') return val;
  try {
    return JSON.parse(val);
  } catch (e) {
    return val;
  }
}

// 시트에서 읽은 기준 확인 줄을 답에 쓰는 모양으로 맞춘다(참거짓, 숫자, references).
function evidenceForOutput(row) {
  return Object.assign({}, row, {
    match: normalizeBool(row.match),
    sufficient: normalizeBool(row.sufficient),
    input_version: toNumberOrNull(row.input_version),
    references: readReferences(row.references)
  });
}

// 기준 확인 결과 저장. 사건 처리 상태는 바꾸지 않는다.
function handleSaveEvidenceCheck(p) {
  const looked = lookupForSave(p);
  if (looked.error) return looked.error;
  const recordId = looked.found.record.record_id;
  const requestId = typeof p.request_id === 'string' ? p.request_id : '';
  const inputVersion = toNumberOrNull(p.input_version);

  const existing = findRowByRequest(SHEET_TABS.EVIDENCE_CHECKS, recordId, requestId);
  if (existing) {
    return { success: true, idempotent: true, check_id: existing.check_id, record_id: recordId, input_version: toNumberOrNull(existing.input_version) };
  }

  const checkId = newId('EVID-');
  const now = new Date().toISOString();
  try {
    getSheet(SHEET_TABS.EVIDENCE_CHECKS).appendRow([
      sanitizeSheetValue(checkId),
      sanitizeSheetValue(recordId),
      sanitizeSheetValue(requestId),
      sanitizeSheetValue(now),
      sheetValue(p.standard_id),
      sheetValue(p.notebook_id),
      sheetValue(p.source_id),
      sheetValue(p.quote),
      sheetValue(p.match),
      sheetValue(p.sufficient),
      sheetValue(p.notes),
      sheetValue(p.answer),
      sheetValue(p.source_name),
      sheetValue(p.references),
      inputVersion === null ? '' : inputVersion
    ]);
    appendHistory(recordId, now, 'EVIDENCE_CHECK', '기준 근거 대조', '기준 ' + p.standard_id + ' 대조 (충족여부: ' + p.sufficient + ')', 'NotebookLM MCP');
  } catch (err) {
    return failure('INTERNAL_ERROR', '근거 확인 저장 실패: ' + errorText(err));
  }
  return { success: true, idempotent: false, check_id: checkId, record_id: recordId, input_version: inputVersion };
}

// 사람의 판단 저장. 판단 보류면 HOLD, 그 밖은 REVIEWED.
function handleSaveReview(p) {
  const looked = lookupForSave(p);
  if (looked.error) return looked.error;
  const record = looked.found.record;
  if (DECISIONS.indexOf(p.decision) === -1) {
    return failure('BAD_REQUEST', '판정 결과를 골라 주세요(위험 확인, 기준 충족, 판단 보류, 해당 없음).');
  }
  if (typeof p.basis !== 'string' || !p.basis.trim()) {
    return failure('BAD_REQUEST', '판단 근거를 입력해 주세요.');
  }
  const requestId = typeof p.request_id === 'string' ? p.request_id : '';
  const existing = findRowByRequest(SHEET_TABS.FINAL_REVIEWS, record.record_id, requestId);
  if (existing) {
    return { success: true, idempotent: true, review_id: existing.review_id, record_id: record.record_id, status: record.status };
  }

  const reviewId = newId('REV-');
  const now = new Date().toISOString();
  const reviewer = typeof p.reviewer === 'string' && p.reviewer.trim() ? p.reviewer : '현장 검토자';
  const followup = typeof p.followup_note === 'string' ? p.followup_note : '';
  const status = p.decision === '판단 보류' ? 'HOLD' : 'REVIEWED';
  try {
    getSheet(SHEET_TABS.FINAL_REVIEWS).appendRow([
      sanitizeSheetValue(reviewId),
      sanitizeSheetValue(record.record_id),
      sanitizeSheetValue(requestId),
      sanitizeSheetValue(now),
      sanitizeSheetValue(p.decision),
      sanitizeSheetValue(p.basis),
      sanitizeSheetValue(followup),
      sanitizeSheetValue(reviewer)
    ]);
    appendHistory(record.record_id, now, 'HUMAN_REVIEW', '사람 최종 판정', p.decision + ' (' + p.basis + ')', reviewer);
    updateRecordStatus(record.record_id, status);
  } catch (err) {
    return failure('STORAGE_FAILED', '판단 기록을 시트에 저장하지 못했습니다: ' + errorText(err));
  }
  return { success: true, idempotent: false, review_id: reviewId, record_id: record.record_id, status: status };
}

// 조치 저장. 조치 요청(REQUEST)은 ACTION_REQUESTED, 조치 완료(COMPLETE)는 ACTION_COMPLETED.
function handleSaveAction(p) {
  const looked = lookupForSave(p);
  if (looked.error) return looked.error;
  const record = looked.found.record;
  if (p.action_type !== 'REQUEST' && p.action_type !== 'COMPLETE') {
    return failure('BAD_REQUEST', '조치 유형을 골라 주세요(조치 요청 또는 조치 완료).');
  }
  if (typeof p.description !== 'string' || !p.description.trim()) {
    return failure('BAD_REQUEST', '조치 내용을 입력해 주세요.');
  }
  if (p.action_type === 'COMPLETE' && (typeof p.evidence_note !== 'string' || !p.evidence_note.trim())) {
    return failure('BAD_REQUEST', '조치 완료를 기록하려면 완료 증빙 메모를 입력해 주세요.');
  }
  const requestId = typeof p.request_id === 'string' ? p.request_id : '';
  const existing = findRowByRequest(SHEET_TABS.ACTIONS, record.record_id, requestId);
  if (existing) {
    return { success: true, idempotent: true, action_id: existing.action_id, record_id: record.record_id, status: record.status };
  }

  const actionId = newId('ACT-');
  const now = new Date().toISOString();
  const actor = typeof p.actor === 'string' && p.actor.trim() ? p.actor : '현장 담당자';
  const evidenceNote = typeof p.evidence_note === 'string' ? p.evidence_note : '';
  const complete = p.action_type === 'COMPLETE';
  const status = complete ? 'ACTION_COMPLETED' : 'ACTION_REQUESTED';
  try {
    getSheet(SHEET_TABS.ACTIONS).appendRow([
      sanitizeSheetValue(actionId),
      sanitizeSheetValue(record.record_id),
      sanitizeSheetValue(requestId),
      sanitizeSheetValue(now),
      sanitizeSheetValue(p.action_type),
      sanitizeSheetValue(p.description),
      sanitizeSheetValue(evidenceNote),
      sanitizeSheetValue(actor),
      complete ? 'COMPLETED' : 'PENDING'
    ]);
    appendHistory(record.record_id, now, 'ACTION_TAKEN', complete ? '조치 완료' : '조치 요청',
      p.description + ' (완료근거: ' + (evidenceNote.trim() ? evidenceNote : '미등록') + ')', actor);
    updateRecordStatus(record.record_id, status);
  } catch (err) {
    return failure('STORAGE_FAILED', '조치 기록을 시트에 저장하지 못했습니다: ' + errorText(err));
  }
  return { success: true, idempotent: false, action_id: actionId, record_id: record.record_id, status: status };
}

// 끝나지 않은 작업 맞춰 보기. 판독(analyze)과 기준 확인(evidence_check)의 저장 결과를 request_id로 찾는다.
// job_type이 없으면 analyze로 본다. 저장된 것이 없으면 reconciled: false.
function handleReconcileJob(p) {
  const requestId = p && typeof p.request_id === 'string' ? p.request_id : '';
  if (!requestId) {
    return failure('BAD_REQUEST', '요청 번호가 없습니다. 페이지를 새로 고친 뒤 다시 시도해 주세요.');
  }
  const recordId = typeof p.record_id === 'string' ? p.record_id : '';
  const jobType = p.job_type || 'analyze';

  if (jobType === 'analyze') {
    const draft = findRowByRequest(SHEET_TABS.AI_DRAFTS, recordId, requestId);
    if (!draft) return { success: true, reconciled: false };
    return {
      success: true, reconciled: true, job_type: 'analyze',
      draft_id: draft.draft_id, record_id: draft.record_id, model: draft.model,
      draft: {
        facts: draft.facts, suspected_risk: draft.suspected_risk, locations: draft.locations,
        uncertainty: draft.uncertainty, additional_checks: draft.additional_checks, model: draft.model
      }
    };
  }
  if (jobType === 'evidence_check') {
    const check = findRowByRequest(SHEET_TABS.EVIDENCE_CHECKS, recordId, requestId);
    if (!check) return { success: true, reconciled: false };
    return {
      success: true, reconciled: true, job_type: 'evidence_check',
      check_id: check.check_id, record_id: check.record_id, check: evidenceForOutput(check)
    };
  }
  return failure('BAD_REQUEST', '알 수 없는 작업 종류입니다: ' + jobType);
}

// ======================== Gemini 판독(analyze_gemini) ======================== //

// 판독에 쓸 수 있는 모델은 이것 하나다. 스크립트 속성 GEMINI_MODEL이 비어 있으면 기본 모델을 쓴다.
// 예전 설정의 GEMINI_FALLBACK_MODEL은 읽지 않는다. 다른 모델로 다시 보내지 않는다.
const GEMINI_MODELS = ['gemini-3.8-flash'];
const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';
// 사진 판독 요청은 OnePort 주소로만 보낸다.
const ONEPORT_CHAT_URL = 'https://oneport.kr/v1/chat/completions';
// Gemini는 생각에 쓰는 토큰도 max_tokens에 넣어 센다. 줄이면 답이 비거나 잘린다.
const ONEPORT_MAX_TOKENS = 4000;
const ONEPORT_KEY_MISSING_ERROR = 'GAS 스크립트 속성에 ONEPORT_API_KEY가 없습니다. npm.cmd run gas:init(macOS: npm run gas:init)으로 OnePort API 키를 넣어 주세요.';
const GEMINI_MODEL_SETTING_ERROR = 'GAS 스크립트 속성의 GEMINI_MODEL은 ' + GEMINI_MODELS.join(', ') + '만 쓸 수 있습니다. 값을 지우면 기본 모델을 씁니다.';

// materials/gemini-prompt.txt의 글(강사가 준 지시문). Apps Script 코드는 이 PC의 파일을 읽지 못해 옮겨 두었다.
const GEMINI_PROMPT = "당신은 물류창고의 택배 발송 확인과 산업안전 관찰을 보조하는 AI입니다. 상자 눌림·찢어짐, 포장·상품 오염, 상품 라벨, 병 상품 마개와 보호구·제한구역·통로·바닥 상태를 관찰합니다. 상품 라벨과 배송 라벨을 구분합니다. 실제 주문 자료 없이 구매자 주소·상품·수량 일치를 추정하지 않습니다.\n원문 기준 원칙:\n- 초안을 제시할 뿐 최종 판정이나 조치 완료를 확정하지 마십시오.\n- 사진만으로 발송 승인·택배 인계·배송 완료를 확정하지 마십시오.\n- 보이는 사실(facts)을 객관적으로 작성하십시오.\n- 머리가 가려졌거나 조명 반사, 또는 허용 기준 미확인 시 불확실성을 명시하십시오.\n반드시 아래 JSON 형식으로만 응답하십시오:\n{\n  \"facts\": \"화면에서 관찰되는 객관적 사실 설명\",\n  \"suspected_risk\": \"의심되는 리스크 항목명\",\n  \"locations\": \"이미지 내 위치\",\n  \"uncertainty\": \"불확실성 및 식별 한계\",\n  \"additional_checks\": \"현장에서 추가 확인해야 할 사항\"\n}\n";

// 판독 초안 스키마. ai_drafts 탭에 저장하는 다섯 필드와 같다.
const DRAFT_FIELDS = ['facts', 'suspected_risk', 'locations', 'uncertainty', 'additional_checks'];
const DRAFT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    facts: { type: 'string' },
    suspected_risk: { type: 'string' },
    locations: { type: 'string' },
    uncertainty: { type: 'string' },
    additional_checks: { type: 'string' }
  },
  required: DRAFT_FIELDS,
  additionalProperties: false
};

// 429, 503 밖의 OnePort 오류 안내. {info}에는 HTTP 번호, OnePort 오류 코드, 부른 모델이 들어간다.
const ONEPORT_HTTP_MESSAGES = {
  401: 'OnePort API 키가 없거나 올바르지 않습니다({info}). config/local-connection.json의 ONEPORT_API_KEY를 확인하고 npm.cmd run gas:init(macOS: npm run gas:init)을 다시 실행하세요.',
  402: 'OnePort 크레딧이 부족해 판독하지 못했습니다({info}). OnePort 대시보드에서 남은 크레딧을 확인하세요.',
  403: 'OnePort 키로 이 모델을 쓸 수 없습니다({info}). OnePort 대시보드에서 이 키의 요금제와 스페이스에 모델이 켜져 있는지 확인하세요.',
  404: 'OnePort에서 판독 모델을 찾지 못했습니다({info}). 스크립트 속성 GEMINI_MODEL을 지우거나 ' + GEMINI_MODELS.join(', ') + '로 두세요.',
  413: '사진 합계가 OnePort 요청 크기 한도를 넘어 판독하지 못했습니다({info}). 한 사건의 사진은 합계 3MB 이하여야 합니다. 사진을 줄여 새 사건으로 등록한 뒤 판독을 요청하세요.',
  422: 'OnePort가 Gemini에서 판독이 실행됐는지 확인하지 못했습니다({info}). 같은 판독이 두 번 실행되지 않도록 자동으로 다시 보내지 않았습니다. OnePort 대시보드의 사용 기록을 확인한 뒤 필요하면 판독을 다시 요청하세요.'
};

// 스크립트 속성 GEMINI_MODEL을 읽는다. 허용 목록 밖의 값이면 null.
function getGeminiModel(props) {
  const model = String(props.getProperty('GEMINI_MODEL') || '').trim() || DEFAULT_GEMINI_MODEL;
  return GEMINI_MODELS.indexOf(model) !== -1 ? model : null;
}

// 지금 쓰는 판독 모델을 알려 준다. 서버가 켜질 때 한 줄로 보여 주려고 묻는다.
function handleGeminiSettings() {
  const model = getGeminiModel(PropertiesService.getScriptProperties());
  if (!model) return failure('SETUP_REQUIRED', GEMINI_MODEL_SETTING_ERROR, 'setup_required');
  return { success: true, model: model };
}

// OnePort 오류 답에서 오류 코드, 종류, 문장, 재시도 초를 꺼낸다. 413은 JSON이 아닌 글자로 온다.
function parseOnePortError(text, headers) {
  const info = { type: '', code: '', message: '', retry_after_seconds: null };
  try {
    const body = JSON.parse(text);
    const err = body && body.error && typeof body.error === 'object' ? body.error : {};
    info.type = String(err.type || '');
    info.code = String(err.code || err.reason || '');
    info.message = String(err.message || '').slice(0, 300);
  } catch (e) {
    info.message = String(text || '').slice(0, 300);
  }
  if (headers) {
    const seconds = parseFloat(String(headers['Retry-After'] || headers['retry-after'] || ''));
    if (isFinite(seconds)) info.retry_after_seconds = Math.ceil(seconds);
  }
  return info;
}

// message.content를 글자로 읽는다. 보통은 글자이고, 조각 목록이면 조각마다 text를 이어 붙인다.
function readMessageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(function (part) { return part && typeof part.text === 'string' ? part.text : ''; }).join('');
  }
  return '';
}

// 사진 설명 다섯 글과 model을 답의 draft 모양으로 만든다. 글이 아닌 값은 빈 글로 둔다.
function draftBody(source, model) {
  const body = {};
  DRAFT_FIELDS.forEach(function (key) { body[key] = typeof source[key] === 'string' ? source[key] : ''; });
  body.model = model;
  return body;
}

function existingDraftResult(row) {
  return {
    success: true,
    idempotent: true,
    draft_id: row.draft_id,
    record_id: row.record_id,
    model: row.model,
    input_version: Number(row.input_version) || 1,
    draft: draftBody(row, row.model)
  };
}

// OnePort를 거쳐 Gemini로 사진을 판독하고 설명을 ai_drafts 탭에 저장한다.
// 시간이 오래 걸리는 호출이라 doPost에서 잠금 없이 부르고, 시트에 쓸 때만 잠금을 잡는다.
// 한 번만 보내고 실패해도 다른 모델로 다시 보내지 않으며 설명을 남기지 않는다.
function handleAnalyzeGemini(p) {
  const looked = lookupForSave(p);
  if (looked.error) return looked.error;
  const record = looked.found.record;
  const recordId = record.record_id;
  const requestId = typeof p.request_id === 'string' ? p.request_id : '';

  const existing = findRowByRequest(SHEET_TABS.AI_DRAFTS, recordId, requestId);
  if (existing) return existingDraftResult(existing);

  const props = PropertiesService.getScriptProperties();
  const apiKey = props.getProperty('ONEPORT_API_KEY');
  if (!apiKey) return failure('SETUP_REQUIRED', ONEPORT_KEY_MISSING_ERROR, 'setup_required');
  const model = getGeminiModel(props);
  if (!model) return failure('SETUP_REQUIRED', GEMINI_MODEL_SETTING_ERROR, 'setup_required');

  const inputVersion = Number(p.input_version) || record.version || 1;
  const snapshot = p.input_snapshot && typeof p.input_snapshot === 'object' ? p.input_snapshot : {};
  const fileIds = [p.image_ids, snapshot.image_ids, record.drive_file_ids].filter(function (list) {
    return Array.isArray(list) && list.length > 0;
  })[0] || [];
  if (fileIds.length === 0) return failure('NO_IMAGES', '분석할 원본 사진이 없습니다: ' + recordId);

  // 사진을 순서대로 읽고 사진마다 앞에 번호 글을 붙인다.
  const content = [];
  for (let i = 0; i < fileIds.length; i++) {
    try {
      const blob = DriveApp.getFileById(fileIds[i]).getBlob();
      content.push({ type: 'text', text: '[사진 프레임 ' + (i + 1) + '/' + fileIds.length + ']' });
      content.push({ type: 'image_url', image_url: { url: 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes()) } });
    } catch (readErr) {
      return failure('IMAGE_READ_FAILED', 'Drive 원본 사진(프레임 ' + (i + 1) + ', fileId: ' + fileIds[i] + ') 읽기 실패: ' + errorText(readErr));
    }
  }
  content.push({ type: 'text', text: GEMINI_PROMPT });

  const requestBody = {
    model: model,
    messages: [{ role: 'user', content: content }],
    temperature: 0.1,
    max_tokens: ONEPORT_MAX_TOKENS,
    response_format: { type: 'json_schema', json_schema: { name: 'risk_draft', strict: true, schema: DRAFT_JSON_SCHEMA } }
  };

  // 키는 주소가 아니라 Authorization 헤더로만 보낸다.
  let response;
  let code;
  let text;
  try {
    response = UrlFetchApp.fetch(ONEPORT_CHAT_URL, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + apiKey },
      payload: JSON.stringify(requestBody),
      muteHttpExceptions: true
    });
    code = response.getResponseCode();
    text = response.getContentText();
  } catch (netErr) {
    const result = failure('NETWORK_TIMEOUT', 'OnePort(Gemini) 호출 중 네트워크 오류가 발생했습니다.', 'interrupted');
    result.interrupted = true;
    return result;
  }

  if (code === 429) {
    const headers = typeof response.getHeaders === 'function' ? response.getHeaders() : null;
    const limit = parseOnePortError(text, headers);
    const kind = limit.code || limit.type;
    const wait = limit.retry_after_seconds !== null ? limit.retry_after_seconds + '초 뒤' : '잠시 후';
    const hint = kind === 'key_limit_exceeded' ? ' 계속 같으면 OnePort 대시보드에서 이 키의 사용 한도를 확인하세요.' : '';
    const result = failure('RATE_LIMIT_EXCEEDED', 'OnePort 호출 한도를 초과했습니다 (HTTP 429' + (kind ? ', ' + kind : '') + '). ' + wait + ' 다시 시도해주세요.' + hint);
    result.retryable = true;
    result.retry_after_seconds = limit.retry_after_seconds;
    result.details = limit.message;
    return result;
  }

  if (code !== 200) {
    let oneportCode = '';
    if (code !== 413) {
      const parsedError = parseOnePortError(text, null);
      oneportCode = parsedError.code || parsedError.type;
    }
    const info = ['HTTP ' + code, oneportCode, model].filter(Boolean).join(', ');
    // 422는 upstream_execution_unconfirmed일 때만 전용 안내를 쓴다. 다른 422는 일반 오류 안내다.
    const template = (code === 422 && oneportCode !== 'upstream_execution_unconfirmed') ? null : ONEPORT_HTTP_MESSAGES[code];
    const message = code === 503
      ? 'OnePort(Gemini) 서버가 붐벼 판독하지 못했습니다({info}). 잠시 뒤 다시 판독을 요청하세요.'
      : (template || 'OnePort(Gemini) 판독 요청 중 오류가 발생했습니다({info}). 잠시 뒤 다시 판독을 요청하세요.');
    const result = failure('GEMINI_API_ERROR', message.replace('{info}', info));
    result.details = String(text || '').slice(0, 300);
    return result;
  }

  // 답 글에서 맨 앞 { 부터 맨 뒤 } 까지를 JSON으로 읽는다.
  let parsed;
  try {
    const choice = (JSON.parse(text).choices || [])[0];
    const finishReason = choice && choice.finish_reason;
    if (finishReason === 'content_filter') return failure('CONTENT_BLOCKED', 'Gemini 콘텐츠 차단됨: content_filter');
    const out = readMessageText(choice && choice.message);
    if (!out.trim()) return failure('EMPTY_RESPONSE', 'Gemini 응답에 내용이 없습니다 (finish_reason: ' + (finishReason || 'unknown') + ')');
    const match = out.match(/\{[\s\S]*\}/);
    if (!match) return failure('INVALID_JSON', 'Gemini 응답에서 JSON 형식을 추출할 수 없습니다: ' + out.slice(0, 100));
    parsed = JSON.parse(match[0]);
  } catch (err) {
    return failure('PARSE_FAILED', 'Gemini 응답 JSON 파싱 실패: ' + errorText(err));
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.facts !== 'string' || !parsed.facts.trim()) {
    return failure('INVALID_DRAFT_SCHEMA', 'Gemini 초안에 필수 문자열 필드(facts)가 없거나 유효하지 않습니다.');
  }
  const draft = draftBody(parsed, model);

  // 저장. 잠금을 기다리는 사이 같은 request_id의 설명이 먼저 저장됐으면 그것을 돌려준다.
  return withShortLock(function () {
    const saved = findRowByRequest(SHEET_TABS.AI_DRAFTS, recordId, requestId);
    if (saved) return existingDraftResult(saved);
    const draftId = newId('DRAFT-');
    const now = new Date().toISOString();
    try {
      getSheet(SHEET_TABS.AI_DRAFTS).appendRow([
        sanitizeSheetValue(draftId),
        sanitizeSheetValue(recordId),
        sanitizeSheetValue(requestId),
        sanitizeSheetValue(now),
        sanitizeSheetValue(model),
        sanitizeSheetValue(draft.facts),
        sanitizeSheetValue(draft.suspected_risk),
        sanitizeSheetValue(draft.locations),
        sanitizeSheetValue(draft.uncertainty),
        sanitizeSheetValue(draft.additional_checks),
        '', // raw_response: Gemini 답 전체는 저장하지 않는다.
        inputVersion
      ]);
      updateRecordStatus(recordId, 'AI_DRAFTED');
      appendHistory(recordId, now, 'AI_ANALYSIS', 'AI 초안 생성', 'Gemini 판독(' + model + '): ' + draft.suspected_risk, 'Gemini AI');
    } catch (err) {
      return failure('STORAGE_FAILED', '사진 설명을 시트에 저장하지 못했습니다: ' + errorText(err));
    }
    return { success: true, draft_id: draftId, record_id: recordId, model: model, input_version: inputVersion, draft: draft };
  });
}
