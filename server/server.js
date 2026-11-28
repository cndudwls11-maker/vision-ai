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
const { createLocalStorage, httpStatusFor } = require('./storage');
const { createNotebookLMConnection } = require('./notebooklm-connection');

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
const integrationStatus = describeModes(integrationModes);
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
const storage = createLocalStorage({ recordStore, notebooklmMode });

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
        sendJson({ error: result.error, ...(result.error_code === 'SETUP_REQUIRED' ? { error_code: result.error_code, status: result.status } : {}) }, httpStatusFor(result));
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
        sendJson({ ...result, evidence_by_standard: evidenceByStandard(recordMatch[1], result.evidence_check) });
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
});

async function closeNotebookLM() {
  await notebooklmConnection.close();
}
process.once('SIGINT', () => { closeNotebookLM().finally(() => process.exit(0)); });
process.once('SIGTERM', () => { closeNotebookLM().finally(() => process.exit(0)); });