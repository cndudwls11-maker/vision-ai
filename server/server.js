'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const { randomBytes } = require('node:crypto');
const { loadLocalConfig, LocalConfigError, describeModes } = require('./local-config');
const { readRepositoryImages, readRepositoryImage } = require('./repository-images');
const { createRecordStore, RecordValidationError } = require('./record-store');
const { createJobQueue } = require('./job-queue');
const { createLocalStorage, createGasStorage, httpStatusFor } = require('./storage');
const { createNotebookLMConnection } = require('./notebooklm-connection');
const { createImageCache, checkImage } = require('./image-cache');
const { createTeachableStore, createTeachableRoutes, resolveTmRoot } = require('./teachable');
const { createTeachableCatalog } = require('./teachable-catalog');

// ---------------------------------------------------------------------------
// Apps Script(GAS) 웹앱 호출: requestGas
// 서버가 켜지지 않아도 다른 파일(npm run gas:init 같은 명령)이 require로 불러 쓸 수 있게 이 파일 맨 위에 두고 내보낸다.
// 아래 module.exports 뒤의 return은 이 파일을 다른 파일이 require했을 때 서버 시작 코드를 건너뛰게 한다.
// ---------------------------------------------------------------------------
const GAS_REQUEST_TIMEOUT_MS = 120 * 1000;
const GAS_LONG_REQUEST_TIMEOUT_MS = 300 * 1000;
// 동작별 제한 시간. 표에 없는 동작은 GAS_REQUEST_TIMEOUT_MS를 씁니다.
const GAS_ACTION_TIMEOUT_MS = Object.freeze({
  create_record: GAS_LONG_REQUEST_TIMEOUT_MS,
  analyze_gemini: GAS_LONG_REQUEST_TIMEOUT_MS
});

function gasTimeoutFor(action) {
  return GAS_ACTION_TIMEOUT_MS[action] || GAS_REQUEST_TIMEOUT_MS;
}

const GAS_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
// 요청을 보내기 전(접속 단계)에 실패한 경우의 원인 코드. Apps Script 코드가 실행되지 않았습니다.
const GAS_CONNECT_FAILURE_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'CERT_SIGNATURE_FAILURE',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID'
]);
const GAS_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const GAS_URL_INVALID_MESSAGE = '설정 파일의 GAS_WEBAPP_URL이 GAS 웹 앱 주소 형식이 아닙니다. GAS 배포에서 받은 https://…/exec 주소를 넣고 로컬 서버를 다시 시작하세요.';
const GAS_LOGIN_REQUIRED_MESSAGE = "GAS 웹 앱이 Google 로그인을 요구합니다. Apps Script에서 웹 앱 배포 액세스를 '모든 사용자'로 바꾸고 /exec 주소를 쓰세요.";
const GAS_LOCK_TIMEOUT_MESSAGE = '다른 저장이 끝나기를 기다리다 시간이 지났습니다. 잠시 뒤 다시 요청하세요(LOCK_TIMEOUT).';

// 실패 답. status가 "interrupted"이면 interrupted: true를 함께 둡니다(Apps Script 코드가 이미 실행했을 수 있음).
function gasFailure(status, errorCode, message) {
  return { success: false, status, error_code: errorCode, error: message, ...(status === 'interrupted' ? { interrupted: true } : {}) };
}

// 주소는 https만 받습니다. 127.0.0.1·localhost 시험 서버만 http를 허용합니다.
function isAllowedGasUrl(gasUrl) {
  let url;
  try { url = new URL(gasUrl); } catch { return false; }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && GAS_LOOPBACK_HOSTS.has(url.hostname);
}

function isGoogleLoginUrl(href) {
  try { return new URL(href).hostname === 'accounts.google.com'; } catch { return false; }
}

function looksLikeGoogleLoginPage(text) {
  return /accounts\.google\.com\/(?:v3\/)?(?:ServiceLogin|signin)/i.test(text);
}

// fetch 오류의 원인 코드. localhost처럼 주소가 여러 개면 첫 코드를 씁니다.
function gasCauseCode(error) {
  const cause = error && error.cause;
  if (!cause) return undefined;
  if (cause.code) return cause.code;
  if (Array.isArray(cause.errors)) {
    const found = cause.errors.find((item) => item && item.code);
    return found ? found.code : undefined;
  }
  return undefined;
}

function isGasTimeoutError(error) {
  return Boolean(error) && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

function gasTimeoutFailure(timeoutMs) {
  return gasFailure('interrupted', 'NETWORK_TIMEOUT', `GAS 응답이 ${Math.round(timeoutMs / 1000)}초 안에 오지 않았습니다. 요청이 이미 처리됐을 수 있으니 기록을 확인한 뒤 다시 시도해 주세요.`);
}

// Apps Script 웹앱에 POST하고 답을 {success, status, error_code, error} 모양으로 돌려줍니다. 던지지 않습니다.
// 웹앱은 POST를 처리한 뒤 이동(301·302·303·307·308)으로 결과 주소를 알려 주므로, 이동은 직접 따라가 결과 주소를 GET으로 받습니다.
// 이동을 받은 뒤의 실패와 시간 초과는 Apps Script 코드가 이미 실행했을 수 있어 status "interrupted"로 둡니다.
// 오류 문장에는 웹앱 주소를 넣지 않습니다.
async function requestGas(gasUrl, body, timeoutMs = gasTimeoutFor(body && body.action)) {
  if (!isAllowedGasUrl(gasUrl)) return gasFailure('setup_required', 'GAS_URL_INVALID', GAS_URL_INVALID_MESSAGE);
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal
    });
  } catch (error) {
    if (isGasTimeoutError(error)) return gasTimeoutFailure(timeoutMs);
    const causeCode = gasCauseCode(error);
    if (causeCode === 'ERR_INVALID_URL' || (error instanceof TypeError && /Invalid URL|Failed to parse URL/i.test(String(error.message)))) {
      return gasFailure('setup_required', 'GAS_URL_INVALID', GAS_URL_INVALID_MESSAGE);
    }
    if (GAS_CONNECT_FAILURE_CODES.has(causeCode)) {
      return gasFailure('error', 'GAS_UNREACHABLE', `GAS 웹 앱에 연결하지 못했습니다(${causeCode}). 네트워크와 설정 파일의 GAS_WEBAPP_URL을 확인해 주세요.`);
    }
    return gasFailure('interrupted', 'NETWORK_TIMEOUT', `GAS 요청 중 연결이 끊겼습니다(${String(error.message || error)}${causeCode ? `, ${causeCode}` : ''}). 요청이 처리됐는지 알 수 없으니 기록을 확인한 뒤 다시 시도해 주세요.`);
  }

  if (GAS_REDIRECT_STATUSES.has(response.status)) {
    const location = response.headers.get('location');
    try { await response.arrayBuffer(); } catch { /* 이동 응답의 본문은 쓰지 않습니다. */ }
    if (!location) {
      return gasFailure('interrupted', 'GAS_HTTP_ERROR', `GAS 웹 앱이 결과 주소 없이 HTTP ${response.status}를 돌려주었습니다. 요청이 이미 처리됐을 수 있으니 기록을 확인한 뒤 다시 시도해 주세요.`);
    }
    let resultUrl;
    try { resultUrl = new URL(location, gasUrl).href; } catch { resultUrl = ''; }
    if (!resultUrl || isGoogleLoginUrl(resultUrl)) return gasFailure('setup_required', 'GAS_AUTH_REQUIRED', GAS_LOGIN_REQUIRED_MESSAGE);
    let result;
    try {
      result = await fetch(resultUrl, { method: 'GET', redirect: 'follow', signal });
    } catch (error) {
      if (isGasTimeoutError(error)) return gasTimeoutFailure(timeoutMs);
      const causeCode = gasCauseCode(error);
      return gasFailure('interrupted', 'NETWORK_TIMEOUT', `GAS가 요청을 처리했지만 결과를 받아 오지 못했습니다${causeCode ? `(${causeCode})` : ''}. 기록을 확인한 뒤 다시 시도해 주세요.`);
    }
    return readGasResult(result, true);
  }
  return readGasResult(response, false);
}

// 웹앱의 답을 읽습니다. afterRedirect이면 HTTP 오류·JSON이 아닌 답을 모두 "interrupted"로 둡니다.
async function readGasResult(response, afterRedirect) {
  let text;
  try {
    text = await response.text();
  } catch (error) {
    return gasFailure('interrupted', 'NETWORK_TIMEOUT', `GAS 응답을 읽지 못했습니다(${String(error.message || error)}). 요청이 처리됐는지 알 수 없으니 기록을 확인한 뒤 다시 시도해 주세요.`);
  }
  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  const kind = contentType.split(';')[0].trim();

  if (isGoogleLoginUrl(response.url) || (contentType.includes('html') && looksLikeGoogleLoginPage(text))) {
    return gasFailure('setup_required', 'GAS_AUTH_REQUIRED', GAS_LOGIN_REQUIRED_MESSAGE);
  }
  if (response.status === 401 || response.status === 403) {
    return gasFailure('setup_required', 'GAS_AUTH_REQUIRED', `GAS 웹 앱이 요청을 거부했습니다(HTTP ${response.status}). 첫 권한 승인 전이면 npm.cmd run gas:open으로 웹앱 주소를 열어 허용하세요. 승인했는데도 같으면 Apps Script 배포 관리에서 액세스가 '모든 사용자'인지 보고 /exec 주소를 쓰세요.`);
  }
  if (response.status === 404) {
    return gasFailure('setup_required', 'GAS_URL_INVALID', 'GAS 웹 앱을 찾지 못했습니다(HTTP 404). 설정 파일의 GAS_WEBAPP_URL과 배포가 활성 상태인지 확인해 주세요.');
  }
  if (response.status === 429) {
    return gasFailure('error', 'RATE_LIMIT_EXCEEDED', 'GAS 웹 앱이 요청이 너무 많다며 거부했습니다(HTTP 429). 잠시 후 다시 시도해 주세요.');
  }
  if (!response.ok) {
    // 5xx와 이동 뒤의 오류는 Apps Script 코드가 실행됐을 수 있습니다.
    return gasFailure(afterRedirect || response.status >= 500 ? 'interrupted' : 'error', 'GAS_HTTP_ERROR', `GAS 웹 앱이 HTTP ${response.status} 오류를 돌려주었습니다. 기록을 확인한 뒤 다시 시도해 주세요.`);
  }
  if (contentType.includes('html')) {
    return gasFailure('interrupted', 'GAS_NON_JSON_RESPONSE', `GAS 웹 앱이 JSON이 아닌 응답(${kind})을 돌려주었습니다. 배포 상태와 Apps Script 실행 기록을 확인해 주세요.`);
  }
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    return gasFailure('interrupted', 'GAS_NON_JSON_RESPONSE', `GAS 웹 앱의 응답이 올바른 JSON이 아닙니다(${kind || 'content-type 없음'}). 기록을 확인한 뒤 다시 시도해 주세요.`);
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return gasFailure('interrupted', 'GAS_NON_JSON_RESPONSE', `GAS 웹 앱의 응답이 올바른 JSON이 아닙니다(${kind || 'content-type 없음'}). 기록을 확인한 뒤 다시 시도해 주세요.`);
  }
  // 영어 원문으로 오는 잠금 시간 초과는 한국어 안내로 바꿉니다. error_code는 그대로 둡니다.
  if (result.success === false && result.error_code === 'LOCK_TIMEOUT') return { ...result, error: GAS_LOCK_TIMEOUT_MESSAGE };
  return result;
}

module.exports = { requestGas, gasTimeoutFor, GAS_REQUEST_TIMEOUT_MS, GAS_ACTION_TIMEOUT_MS };
// 다른 파일이 require로 불러 쓸 때는 서버를 켜지 않습니다. 이 아래는 서버 시작 코드입니다.
if (require.main !== module) return;

let localConfig;
try {
  localConfig = loadLocalConfig();
} catch (error) {
  if (!(error instanceof LocalConfigError)) {
    throw error;
  }
  console.error(error.message);
  process.exit(1);
}
for (const warning of localConfig.warnings) {
  console.warn(`설정 경고: ${warning}`);
}

const storageMode = localConfig.settings.STORAGE_MODE;
const geminiMode = localConfig.settings.GEMINI_MODE;
const notebooklmMode = localConfig.settings.NOTEBOOKLM_MODE;
const gasConfigured = Boolean(localConfig.settings.GAS_WEBAPP_URL.trim());
const integrationModes = { storage: storageMode, gemini: geminiMode, notebooklm: notebooklmMode };
// 서버를 켠 뒤 Gemini가 live이면 GAS에서 판독 모델을 물어 모델을 붙인 줄로 바꿉니다.
let integrationStatus = describeModes(integrationModes);
const SETUP_REQUIRED_RESPONSE = {
  error: 'Google 시트에 연결할 GAS 웹 앱 주소가 설정되지 않았습니다. 설정 파일(config/local-connection.json)의 GAS_WEBAPP_URL에 GAS 웹 앱의 /exec 주소를 넣고 로컬 서버를 다시 시작하세요. GAS 없이 시험하려면 STORAGE_MODE를 mock으로 둡니다.',
  error_code: 'SETUP_REQUIRED',
  status: 'setup_required'
};
const notebooklmConnection = createNotebookLMConnection({ mode: notebooklmMode, settings: localConfig.settings });
let mcpStatusPromise;

function getMcpStatus() {
  if (notebooklmMode === 'off') return Promise.resolve({ connected: false, authStatus: 'off' });
  if (!mcpStatusPromise) mcpStatusPromise = notebooklmConnection.status().finally(() => { mcpStatusPromise = null; });
  return mcpStatusPromise;
}

const repositoryImages = readRepositoryImages();
if (repositoryImages.available) {
  console.log(`사진 저장소: 사진 ${repositoryImages.count}장을 읽었습니다.`);
} else {
  console.warn(`[RepositoryImages] 사진 저장소를 읽지 못했습니다: ${repositoryImages.reason}`);
}

const recordStore = createRecordStore();
// 모델 학습 자료는 설정 키 VISION_TM_ROOT 폴더(비어 있으면 runtime/teachable)에 저장하고 /api/tm/ 주소로 돌려줍니다.
const teachableCatalog = createTeachableCatalog();
const teachableStore = createTeachableStore({ root: resolveTmRoot(localConfig.settings.VISION_TM_ROOT), catalog: teachableCatalog });
// 사건별 모델 예측을 저장할 때 사건이 있는지는 지금 저장 방식의 get_record로 확인합니다(없으면 null).
const handleTeachable = createTeachableRoutes({
  store: teachableStore,
  catalog: teachableCatalog,
  readJsonBody,
  findRecord: async (recordId) => {
    const detail = await storage.call('get_record', { record_id: recordId });
    if (!detail || !detail.success || !detail.record) return null;
    return {
      record_id: detail.record.record_id,
      category: detail.record.category,
      version: detail.record.version,
      image_count: detail.record.image_count
    };
  }
});
// 저장소 스위치 하나로 고릅니다. live는 같은 동작 이름 그대로 Apps Script 코드에 보내고, mock은 이 PC 파일을 씁니다.
// mock이면 GAS_WEBAPP_URL에 값이 있어도 Apps Script 코드를 부르지 않습니다.
const storage = storageMode === 'live'
  ? createGasStorage({ requestGas, gasUrl: localConfig.settings.GAS_WEBAPP_URL.trim() })
  : createLocalStorage({ recordStore, notebooklmMode });

// 상세 답의 evidence_by_standard는 저장소 답에 넣지 않고, 끝난 기준 확인 작업 결과와 저장소의 최신 결과로 채웁니다.
function evidenceByStandard(recordId, latest) {
  const byStandard = {};
  // 이 PC 저장소를 쓸 때는 예전 작업 기록이 없는 저장 결과도 그대로 보이도록 저장된 기준별 결과를 함께 씁니다.
  const savedChecks = storage.mode === 'mock' ? (recordStore.detail(recordId)?.evidence_by_standard || {}) : {};
  const jobs = jobQueue.list({ recordId, status: 'succeeded', jobType: 'evidence_check' }).reverse();
  for (const job of jobs) {
    const result = job.result;
    if (!result || !job.standard_id) continue;
    byStandard[job.standard_id] = savedChecks[job.standard_id] && savedChecks[job.standard_id].request_id === job.request_id
      ? savedChecks[job.standard_id]
      : {
        request_id: job.request_id,
        standard_id: job.standard_id,
        notebook_id: result.notebook_id,
        source_id: result.source_id || '',
        quote: result.quote || '',
        answer: result.answer || '',
        match: result.match,
        sufficient: result.sufficient,
        notes: result.notes || '',
        input_version: job.input_version || 1,
        created_at: job.completed_at || job.created_at
      };
  }
  for (const [standardId, check] of Object.entries(savedChecks)) {
    if (!byStandard[standardId] || (check.created_at || '') >= (byStandard[standardId].created_at || '')) byStandard[standardId] = check;
  }
  if (latest && latest.standard_id) byStandard[latest.standard_id] = latest;
  return byStandard;
}

// 저장소 스위치가 live일 때 사건 사진을 Google Drive에서 받아 보여 줍니다.
// 사건의 Drive 파일 ID로 저장해 둔 사진(runtime/image-cache)을 먼저 찾고, 없으면 저장소 동작 get_image로 받아 JPG·PNG, 2MB 이하일 때만
// 보여 주며 저장해 둡니다. 저장이 실패해도 사진은 보여 줍니다.
const imageCache = createImageCache();
const driveFileIdsByRecord = new Map();

async function serveDriveImage(recordId, indexText, response, sendJson) {
  const photoNotFound = () => sendJson({ error: '사진을 찾지 못했습니다.' }, 404);
  const index = /^(0|[1-9]\d*)$/.test(indexText) ? Number(indexText) : NaN;
  let fileIds = driveFileIdsByRecord.get(recordId);
  if (!fileIds) {
    const detail = await storage.call('get_record', { record_id: recordId });
    if (!detail.success) {
      sendJson({ error: detail.error }, httpStatusFor(detail));
      return;
    }
    fileIds = Array.isArray(detail.record.drive_file_ids) ? detail.record.drive_file_ids.map(String) : [];
    driveFileIdsByRecord.set(recordId, fileIds);
  }
  if (!Number.isSafeInteger(index) || index >= fileIds.length) {
    photoNotFound();
    return;
  }
  const fileId = fileIds[index];
  let image = imageCache.read(recordId, index, fileId);
  if (!image) {
    const answer = await storage.call('get_image', { record_id: recordId, index });
    if (!answer.success) {
      if (answer.error_code === 'NOT_FOUND') photoNotFound();
      else sendJson({ error: answer.error }, httpStatusFor(answer));
      return;
    }
    image = checkImage(Buffer.from(String(answer.base64 || ''), 'base64'));
    if (!image) {
      sendJson({ error: '받은 사진이 JPG나 PNG가 아니거나 2MB보다 커서 보여 줄 수 없습니다.' }, 502);
      return;
    }
    imageCache.write(recordId, index, fileId, image.data);
  }
  response.writeHead(200, {
    'Content-Type': image.mimeType,
    'Content-Length': image.data.length,
    'Cache-Control': 'no-store'
  });
  response.end(image.data);
}

// 요청 본문(JSON 객체)을 읽어 callback(오류, 데이터)로 넘깁니다. 오류에는 statusCode가 붙어 있습니다.
function readJsonBody(request, callback) {
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  const fail = (message, statusCode) => callback(Object.assign(new Error(message), { statusCode }));
  request.on('data', (chunk) => {
    size += chunk.length;
    if (size > 20 * 1024 * 1024) {
      tooLarge = true;
      chunks.length = 0;
    } else if (!tooLarge) {
      chunks.push(chunk);
    }
  });
  request.on('end', () => {
    if (tooLarge) {
      fail('요청 크기가 너무 큽니다.', 413);
      return;
    }
    let data;
    try {
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      fail('요청 내용을 읽을 수 없습니다.', 400);
      return;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      fail('요청 내용을 읽을 수 없습니다.', 400);
      return;
    }
    callback(null, data);
  });
}

// 저장소 답을 받아 데이터 주소의 답으로 보냅니다. 저장소를 부르다 난 오류(파일 저장 실패 등)는 500입니다.
function callStorage(sendJson, action, payload, onSuccess) {
  storage.call(action, payload)
    .then((result) => {
      if (!result.success) {
        // 설정이 필요한 오류(SETUP_REQUIRED, GAS_AUTH_REQUIRED, GAS_URL_INVALID)는 화면이 알아보도록 코드와 status를 함께 보냅니다.
        sendJson({ error: result.error, ...(result.status === 'setup_required' || result.error_code === 'SETUP_REQUIRED' ? { error_code: result.error_code, status: result.status } : {}) }, httpStatusFor(result));
        return;
      }
      onSuccess(result);
    })
    .catch((error) => sendJson({ error: error.message }, 500));
}

const PUBLIC_ROOT = path.resolve(__dirname, '../public');
const STANDARDS_PATH = path.resolve(__dirname, '../materials/standards.json');
const jobQueue = createJobQueue({
  mode: notebooklmMode,
  settings: localConfig.settings,
  recordStore,
  storage,
  notebooklmConnection,
  getStandard: (standardId) => {
    const data = JSON.parse(fs.readFileSync(STANDARDS_PATH, 'utf8'));
    return Array.isArray(data.standards) ? data.standards.find((standard) => standard.id === standardId) : null;
  }
});
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8'
};

const server = http.createServer((request, response) => {
  let requestUrl;
  let pathname;
  try {
    requestUrl = new URL(request.url, 'http://127.0.0.1:8765');
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch {
    response.writeHead(400, { 'Cache-Control': 'no-store' });
    response.end('Bad Request');
    return;
  }

  if (pathname.startsWith('/api/')) {
    const sendJson = (data, statusCode = 200) => {
      response.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      response.end(JSON.stringify(data));
    };

    if (pathname === '/api/health' && request.method === 'GET') {
      getMcpStatus().then((mcpStatus) => sendJson({ status: 'ok', modes: integrationModes, gas_configured: gasConfigured, integration_status: integrationStatus, mcp_status: mcpStatus }));
      return;
    }

    // 저장소 스위치가 live인데 Apps Script 웹앱 주소가 없으면 사건 저장·조회 요청에 "설정 필요"로 답합니다.
    if (storageMode === 'live' && !gasConfigured && (pathname === '/api/records' || pathname.startsWith('/api/records/'))) {
      sendJson(SETUP_REQUIRED_RESPONSE, 503);
      return;
    }

    if (pathname === '/api/jobs' && request.method === 'GET') {
      sendJson({ success: true, jobs: jobQueue.list({
        recordId: requestUrl.searchParams.get('record_id'),
        status: requestUrl.searchParams.get('status'),
        jobType: requestUrl.searchParams.get('job_type')
      }) });
      return;
    }

    // 사진 판독 요청: 작업 대기열에 판독 작업(job_type analyze)을 넣고 바로 202로 답합니다.
    const analyzeMatch = pathname.match(/^\/api\/records\/([^/]+)\/analyze$/);
    if (analyzeMatch && request.method === 'POST') {
      if (geminiMode === 'off') {
        sendJson({ error: 'Gemini 연동이 꺼져 있습니다(GEMINI_MODE=off). 사진 설명을 받으려면 GEMINI_MODE를 바꾸고 로컬 서버를 다시 시작하세요.', error_code: 'INTEGRATION_OFF' }, 409);
        return;
      }
      const detailPromise = storage.call('get_record', { record_id: analyzeMatch[1] });
      readJsonBody(request, async (bodyError, data) => {
        let detail;
        try {
          detail = await detailPromise;
        } catch (error) {
          sendJson({ error: error.message }, 500);
          return;
        }
        if (!detail.success) {
          sendJson({ error: detail.error }, httpStatusFor(detail));
          return;
        }
        if (bodyError) {
          sendJson({ error: bodyError.message }, bodyError.statusCode);
          return;
        }
        const requestId = typeof data.request_id === 'string' && data.request_id.trim()
          ? data.request_id.trim()
          : `req_${Date.now()}_${randomBytes(3).toString('hex')}`;
        try {
          const job = jobQueue.enqueueAnalyze(detail.record, requestId);
          sendJson({ success: true, status: job.status, job_id: job.job_id, request_id: job.request_id }, 202);
        } catch (error) {
          sendJson({ error: `작업 파일을 저장하지 못했습니다: ${error.message}` }, 500);
        }
      });
      return;
    }

    const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)(\/ack)?$/);
    if (jobMatch && ((request.method === 'GET' && !jobMatch[2]) || (request.method === 'POST' && jobMatch[2]))) {
      let job;
      try { job = jobMatch[2] ? jobQueue.acknowledge(jobMatch[1]) : jobQueue.get(jobMatch[1]); }
      catch (error) { sendJson({ error: `작업 파일을 저장하지 못했습니다: ${error.message}` }, 500); return; }
      if (!job) sendJson({ error: '없는 작업입니다.' }, 404);
      else sendJson({ success: true, job });
      return;
    }

    const evidenceMatch = pathname.match(/^\/api\/records\/([^/]+)\/evidence-check$/);
    if (evidenceMatch && request.method === 'POST') {
      if (notebooklmMode === 'off') {
        sendJson({ success: false, status: 'disabled', error: 'NotebookLM 연동이 꺼져 있습니다(NOTEBOOKLM_MODE=off). 관련 기준을 확인하려면 NOTEBOOKLM_MODE를 바꾸고 로컬 서버를 다시 시작하세요.', error_code: 'INTEGRATION_OFF' }, 409);
        return;
      }
      const detailPromise = storage.call('get_record', { record_id: evidenceMatch[1] });
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      request.on('data', (chunk) => {
        size += chunk.length;
        if (size > 20 * 1024 * 1024) {
          tooLarge = true;
          chunks.length = 0;
        } else if (!tooLarge) chunks.push(chunk);
      });
      request.on('end', async () => {
        let detail;
        try {
          detail = await detailPromise;
        } catch (error) {
          sendJson({ error: error.message }, 500);
          return;
        }
        if (!detail.success) {
          sendJson({ error: detail.error }, httpStatusFor(detail));
          return;
        }
        // 관련 기준 확인은 지금 버전의 사진 설명이 먼저입니다(GEMINI_MODE=off여도 같습니다).
        const currentVersion = Number(detail.record.version) || 1;
        const aiDraft = detail.ai_draft;
        if (!aiDraft) {
          sendJson({ error: '현재 사건의 Gemini 설명을 먼저 준비해 주세요.', error_code: 'AI_DRAFT_REQUIRED' }, 400);
          return;
        }
        const draftVersion = Number(aiDraft.input_version) || 1;
        if (draftVersion !== currentVersion) {
          sendJson({ error: `사건 정보가 수정되었습니다(v${draftVersion}에서 v${currentVersion}로). 최신 사건 정보로 AI 분석을 다시 실행한 후 근거 확인을 요청해주세요.`, error_code: 'AI_DRAFT_STALE' }, 400);
          return;
        }
        if (tooLarge) {
          sendJson({ error: '요청 크기가 너무 큽니다.' }, 413);
          return;
        }
        let data;
        try {
          data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          sendJson({ error: 'Invalid JSON' }, 500);
          return;
        }
        const standardId = data?.standard_id || 'C-01';
        const requestId = data?.request_id || `req_${Date.now()}_${randomBytes(3).toString('hex')}`;
        try {
          const job = jobQueue.enqueue(detail.record, standardId, requestId, aiDraft);
          sendJson({ success: true, status: job.status, job_id: job.job_id, request_id: job.request_id }, 202);
        } catch (error) {
          sendJson({ error: `작업 파일을 저장하지 못했습니다: ${error.message}` }, 500);
        }
      });
      return;
    }

    if (pathname === '/api/records' && request.method === 'GET') {
      callStorage(sendJson, 'get_records', {}, (result) => sendJson(result));
      return;
    }

    const recordMatch = pathname.match(/^\/api\/records\/([^/]+)$/);
    if (recordMatch && request.method === 'GET') {
      callStorage(sendJson, 'get_record', { record_id: recordMatch[1] }, (result) => {
        // 사건 상세 답에는 이 사건의 모델 예측 목록(tm_predictions)도 담습니다. 읽지 못하면 빈 목록으로 둡니다.
        let tmPredictions = [];
        try {
          tmPredictions = teachableStore.listPredictions(recordMatch[1]);
        } catch {
          tmPredictions = [];
        }
        sendJson({ ...result, evidence_by_standard: evidenceByStandard(recordMatch[1], result.evidence_check), tm_predictions: tmPredictions });
      });
      return;
    }

    // 사건이 있는지 먼저 저장소(get_record)로 보고, 본문을 읽어 검사한 뒤 저장 동작을 부릅니다.
    const handleRecordWrite = (recordId, action, toResponse) => {
      const existsPromise = storage.call('get_record', { record_id: recordId });
      readJsonBody(request, async (bodyError, data) => {
        let exists;
        try {
          exists = await existsPromise;
        } catch (error) {
          sendJson({ error: error.message }, 500);
          return;
        }
        if (!exists.success) {
          sendJson({ error: exists.error }, httpStatusFor(exists));
          return;
        }
        if (bodyError) {
          sendJson({ error: bodyError.message }, bodyError.statusCode);
          return;
        }
        callStorage(sendJson, action, { ...data, record_id: recordId }, (result) => sendJson(toResponse(result)));
      });
    };

    if (recordMatch && request.method === 'PATCH') {
      handleRecordWrite(recordMatch[1], 'update_record', (result) => ({
        success: true, record_id: result.record_id, version: result.version, updated_at: result.updated_at, record: result.record
      }));
      return;
    }

    const reviewMatch = pathname.match(/^\/api\/records\/([^/]+)\/review$/);
    if (reviewMatch && request.method === 'POST') {
      handleRecordWrite(reviewMatch[1], 'save_review', (result) => ({
        success: true, review_id: result.review_id, record_id: result.record_id, status: result.status
      }));
      return;
    }

    const actionMatch = pathname.match(/^\/api\/records\/([^/]+)\/actions$/);
    if (actionMatch && request.method === 'POST') {
      handleRecordWrite(actionMatch[1], 'save_action', (result) => ({
        success: true, action_id: result.action_id, record_id: result.record_id, status: result.status
      }));
      return;
    }

    const recordImageMatch = pathname.match(/^\/api\/records\/([^/]+)\/images\/([^/]+)$/);
    if (recordImageMatch && request.method === 'GET') {
      if (storageMode === 'live') {
        serveDriveImage(recordImageMatch[1], recordImageMatch[2], response, sendJson)
          .catch((error) => sendJson({ error: error.message }, 500));
        return;
      }
      try {
        const index = /^(0|[1-9]\d*)$/.test(recordImageMatch[2]) ? Number(recordImageMatch[2]) : NaN;
        const image = recordStore.findImage(recordImageMatch[1], index);
        if (image.error === 'record') {
          sendJson({ error: '기록을 찾지 못했습니다. 목록에서 다시 골라 주세요.' }, 404);
          return;
        }
        if (image.error) {
          sendJson({ error: '사진을 찾지 못했습니다.' }, 404);
          return;
        }
        response.writeHead(200, {
          'Content-Type': image.mimeType,
          'Content-Length': image.data.length,
          'Cache-Control': 'no-store'
        });
        response.end(image.data);
      } catch (error) {
        sendJson({ error: error.message }, 500);
      }
      return;
    }

    if (pathname === '/api/records' && request.method === 'POST') {
      readJsonBody(request, (bodyError, data) => {
        if (bodyError) {
          sendJson({ error: bodyError.message }, bodyError.statusCode);
          return;
        }
        try {
          // 같은 request_id로 다시 온 등록은 저장소 동작 create_record가 이미 만든 사건을 돌려줍니다(idempotent).
          const hasImages = Array.isArray(data.images) && data.images.length > 0;
          const hasRepository = Array.isArray(data.repository_image_ids) && data.repository_image_ids.length > 0;
          if (hasImages && hasRepository) throw new RecordValidationError('사진 파일과 저장소 사진을 함께 보낼 수 없습니다. 한 가지만 골라 주세요.');
          if (typeof data.location !== 'string' || !data.location.trim()) throw new RecordValidationError('장소를 입력해 주세요.');
          if (Array.isArray(data.repository_image_ids) && !hasImages) {
            const ids = data.repository_image_ids;
            if (!['safety', 'quality'].includes(data.category)) throw new RecordValidationError('저장소 사진을 쓸 때는 분류(산업안전 또는 택배 발송 확인)를 골라 주세요.');
            if (ids.length < 1 || ids.length > 5) throw new RecordValidationError('저장소 사진은 1장 이상 5장 이하로 골라 주세요.');
            if (new Set(ids).size !== ids.length) throw new RecordValidationError('같은 저장소 사진을 두 번 골랐습니다. 한 번씩만 골라 주세요.');
            if (!repositoryImages.available) {
              sendJson({ error: '저장소 사진을 지금 쓸 수 없습니다. 사진 파일을 직접 올려 주세요.' }, 503);
              return;
            }
            const labels = { safety: '산업안전', quality: '택배 발송 확인' };
            let totalSize = 0;
            const items = ids.map((id) => {
              const image = repositoryImages.images.find((item) => item.id === id);
              const contents = image && readRepositoryImage(id);
              if (!image || !contents) throw new RecordValidationError(`저장소 사진(${String(id)})을 찾지 못했거나 쓸 수 없는 사진입니다. 사진을 다시 골라 주세요.`);
              if (image.track !== data.category) throw new RecordValidationError(`저장소 사진(${id})의 분류(${labels[image.track]})가 사건 분류(${labels[data.category]})와 다릅니다. 분류를 맞춰 주세요.`);
              totalSize += contents.length;
              return { ...image, base64: contents.toString('base64') };
            });
            if (totalSize > 3 * 1024 * 1024) throw new RecordValidationError('고른 저장소 사진의 합계가 3MB보다 큽니다. 사진 수를 줄여 합계 3MB 이하로 골라 주세요.');
            data.repositoryImages = {
              commit: repositoryImages.commit,
              items
            };
          }
          callStorage(sendJson, 'create_record', data, (result) => {
            sendJson({ success: true, record_id: result.record_id, record: result.record }, result.idempotent ? 200 : 201);
          });
        } catch (error) {
          sendJson({ error: error.message }, error instanceof RecordValidationError ? 400 : 500);
        }
      });
      return;
    }

    if (pathname === '/api/standards' && request.method === 'GET') {
      try {
        const standards = fs.existsSync(STANDARDS_PATH)
          ? JSON.parse(fs.readFileSync(STANDARDS_PATH, 'utf8'))
          : { standards: [] };
        sendJson(standards);
      } catch (error) {
        sendJson({ error: error.message }, 500);
      }
      return;
    }


    if (pathname === '/api/repository-images' && request.method === 'GET') {
      if (!repositoryImages.available) {
        sendJson({
          success: false,
          available: false,
          error: '사진 저장소를 연결하지 못했습니다. 저장소 경로와 사진 파일을 확인해 주세요.',
          total: 0,
          images: []
        }, 503);
        return;
      }

      const track = requestUrl.searchParams.get('track');
      const filteredImages = repositoryImages.images
        .filter((image) => !['quality', 'safety'].includes(track) || image.track === track)
        .sort((left, right) => left.id.localeCompare(right.id))
        .map((image) => ({
          id: image.id,
          track: image.track,
          url: `/api/repository-images/${encodeURIComponent(image.id)}/file`
        }));
      sendJson({ success: true, available: true, total: filteredImages.length, images: filteredImages });
      return;
    }

    const repositoryImageMatch = pathname.match(/^\/api\/repository-images\/([^/]+)\/file$/);
    if (repositoryImageMatch && request.method === 'GET') {
      const imageId = repositoryImageMatch[1];
      const image = readRepositoryImage(imageId);
      if (!image) {
        sendJson({ error: '사진을 찾지 못했습니다.' }, 404);
        return;
      }

      response.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': image.length,
        'Cache-Control': 'private, max-age=3600'
      });
      response.end(image);
      return;
    }

    if (handleTeachable(pathname, request, sendJson, response)) return;

    sendJson({ error: '없는 데이터 주소입니다.' }, 404);
    return;
  }

  const relativePath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.resolve(PUBLIC_ROOT, `.${relativePath}`);
  if (filePath !== PUBLIC_ROOT && !filePath.startsWith(`${PUBLIC_ROOT}${path.sep}`)) {
    response.writeHead(404, { 'Cache-Control': 'no-store' });
    response.end('Not found');
    return;
  }

  fs.stat(filePath, (error, stats) => {
    if (error || !stats.isFile()) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end('Not found');
      return;
    }

    response.writeHead(200, {
      'Content-Type': CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    fs.createReadStream(filePath).pipe(response);
  });
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error('8765번 포트를 이미 쓰고 있습니다. 먼저 켠 서버 창에서 Ctrl+C로 끈 뒤 다시 켜세요.');
    process.exitCode = 1;
    return;
  }
  console.error(error.message);
  process.exitCode = 1;
});

server.listen(8765, '127.0.0.1', () => {
  console.log('현장 리스크 대시보드: http://127.0.0.1:8765');
  console.log(notebooklmMode === 'live' && !notebooklmConnection.executableFound
    ? `${integrationStatus}(실행 파일을 찾지 못함: notebooklm-mcp를 설치하거나 NOTEBOOKLM_MCP_COMMAND를 지정)`
    : integrationStatus);
  if (storageMode === 'live' && gasConfigured) {
    // 끝나지 않았던 작업을 저장된 결과와 맞춰 봅니다.
    jobQueue.reconcileInterrupted().catch((error) => console.error(`작업 맞춰 보기를 마치지 못했습니다: ${error.message}`));
  }
  if (geminiMode === 'live') {
    // 판독 모델은 GAS 스크립트 속성이 정하므로 gemini_settings로 물어 연동 상태 줄에 붙입니다. 묻지 못해도 서버는 켜 둡니다.
    requestGas(localConfig.settings.GAS_WEBAPP_URL.trim(), { action: 'gemini_settings' }).then((answer) => {
      if (answer.success && answer.model) {
        integrationStatus = describeModes(integrationModes, answer.model);
        console.log(integrationStatus);
      } else {
        console.warn(`Gemini 판독 모델을 GAS에서 확인하지 못했습니다: ${answer.error || '알 수 없는 오류'}`);
      }
    }).catch((error) => console.warn(`Gemini 판독 모델을 GAS에서 확인하지 못했습니다: ${error.message}`));
  }
});

async function closeNotebookLM() {
  await notebooklmConnection.close();
}
process.once('SIGINT', () => { closeNotebookLM().finally(() => process.exit(0)); });
process.once('SIGTERM', () => { closeNotebookLM().finally(() => process.exit(0)); });