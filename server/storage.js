'use strict';

const { RecordValidationError, appendRepositorySource } = require('./record-store');

const NOT_FOUND = { success: false, status: 'error', error_code: 'NOT_FOUND', error: '기록을 찾지 못했습니다. 목록에서 다시 골라 주세요.' };

// 내 컴퓨터 저장소의 연습용(모의) 사진 설명입니다. Google 계정 없이 판독 흐름을 시험할 때 씁니다.
const SYNTHETIC_GEMINI_MODEL = 'gemini-3.8-flash-synthetic';
const SYNTHETIC_GEMINI_OPERATOR = 'gemini-3.8-flash (Synthetic)';
const SYNTHETIC_DRAFTS = {
  safety: {
    facts: '중앙 작업자의 머리가 충분히 식별되나 안전모가 관찰되지 않습니다.',
    suspected_risk: '머리 보호구 미착용 위험 (C-01)',
    locations: '화면 중앙 작업자의 머리',
    uncertainty: '작업 구역 진입 직후 탈모인지 일시적 미착용인지 원인 불명확',
    additional_checks: '해당 작업 라인의 안전모 착용 의무 및 현장 관리자 확인'
  },
  quality: {
    facts: '출하 대기 완제품 상자의 모서리가 안쪽으로 함몰되어 있습니다.',
    suspected_risk: '포장 손상 결함 (C-05)',
    locations: '화면 우측 하단 적재 상자',
    uncertainty: '내부 완충재 및 제품 본체 손상 여부는 외부 관찰로 확인 불가',
    additional_checks: '품질 관리자 입회 하에 개봉 재검수 필요'
  }
};
const DRAFT_TEXT_KEYS = ['facts', 'suspected_risk', 'locations', 'uncertainty', 'additional_checks'];

function draftBody(draft) {
  return { ...Object.fromEntries(DRAFT_TEXT_KEYS.map((key) => [key, draft[key]])), model: draft.model };
}

// 서버는 데이터 주소로 받은 입력을 검사한 뒤 아래 동작 이름으로 저장소를 부릅니다.
// 지금은 모든 동작이 이 PC의 저장소(record-store)를 읽고 씁니다. 뒤에서 저장소 스위치가 live이면
// 같은 동작 이름과 같은 답 모양으로 Apps Script 코드를 부르게 바꿉니다.
function createLocalStorage({ recordStore, notebooklmMode }) {
  const handlers = {
    create_record(payload) {
      const result = recordStore.create(payload);
      const record = result.record;
      return {
        success: true,
        idempotent: !result.created,
        record_id: record.record_id,
        request_id: record.request_id,
        status: record.status,
        created_at: record.created_at,
        image_count: record.image_count,
        drive_file_ids: Array.isArray(record.drive_file_ids) ? record.drive_file_ids : [],
        version: Number.isInteger(record.version) ? record.version : 1,
        updated_at: record.updated_at || record.created_at,
        record
      };
    },

    update_record(payload) {
      const before = recordStore.detail(payload.record_id);
      if (!before) return NOT_FOUND;
      const { record_id: recordId, ...changes } = payload;
      const record = recordStore.update(recordId, changes);
      if (!record) return NOT_FOUND;
      return {
        success: true,
        idempotent: record.version === before.record.version,
        status: 'updated',
        record_id: record.record_id,
        version: record.version,
        updated_at: record.updated_at,
        record
      };
    },

    get_records() {
      return recordStore.list();
    },

    get_record(payload) {
      const detail = recordStore.detail(payload.record_id);
      if (!detail) return NOT_FOUND;
      return {
        success: true,
        record: detail.record,
        ai_draft: detail.ai_draft,
        evidence_check: detail.evidence_check,
        final_review: detail.final_review,
        actions: detail.actions,
        history: detail.history,
        review_summary: detail.review_summary
      };
    },

    save_evidence_check(payload) {
      const operator = notebooklmMode === 'mock' ? 'NotebookLM MCP (Synthetic)' : 'NotebookLM MCP';
      const result = recordStore.saveEvidence(payload, operator);
      if (!result) return NOT_FOUND;
      return {
        success: true,
        idempotent: !result.created,
        check_id: result.evidence.check_id,
        record_id: result.evidence.record_id,
        input_version: result.evidence.input_version
      };
    },

    analyze_gemini(payload) {
      const detail = recordStore.detail(payload.record_id);
      if (!detail) return NOT_FOUND;
      const content = SYNTHETIC_DRAFTS[detail.record.category === 'quality' ? 'quality' : 'safety'];
      const result = recordStore.saveDraft(payload, content, SYNTHETIC_GEMINI_MODEL, SYNTHETIC_GEMINI_OPERATOR);
      if (!result) return NOT_FOUND;
      const { draft } = result;
      return {
        success: true,
        ...(result.created ? {} : { idempotent: true }),
        draft_id: draft.draft_id,
        record_id: draft.record_id,
        model: draft.model,
        input_version: draft.input_version,
        draft: draftBody(draft)
      };
    },

    reconcile_job(payload) {
      if (payload.job_type === 'analyze') {
        const draft = recordStore.findDraft(payload.record_id, payload.request_id);
        if (!draft) return { success: true, reconciled: false };
        return { success: true, reconciled: true, job_type: 'analyze', draft_id: draft.draft_id, record_id: draft.record_id, model: draft.model, draft: draftBody(draft) };
      }
      if (payload.job_type === 'evidence_check') {
        const check = recordStore.findEvidence(payload.record_id, payload.request_id);
        if (!check) return { success: true, reconciled: false };
        return { success: true, reconciled: true, job_type: 'evidence_check', check_id: check.check_id, record_id: check.record_id, check };
      }
      return { success: false, error_code: 'BAD_REQUEST', error: `알 수 없는 작업 종류입니다: ${payload.job_type}` };
    },

    save_review(payload) {
      const { record_id: recordId, ...data } = payload;
      const result = recordStore.createReview(recordId, data);
      return result ? { success: true, ...result } : NOT_FOUND;
    },

    save_action(payload) {
      const { record_id: recordId, ...data } = payload;
      const result = recordStore.createAction(recordId, data);
      return result ? { success: true, ...result } : NOT_FOUND;
    }
  };

  return {
    mode: 'mock',
    // 입력 오류는 BAD_REQUEST 답으로 돌려주고, 파일 저장 실패 같은 그 밖의 오류는 그대로 던집니다.
    async call(action, payload = {}) {
      const handler = handlers[action];
      if (!handler) return { success: false, error_code: 'BAD_REQUEST', error: `알 수 없는 저장소 동작입니다: ${action}` };
      try {
        return handler(payload);
      } catch (error) {
        if (error instanceof RecordValidationError) return { success: false, error_code: 'BAD_REQUEST', error: error.message };
        throw error;
      }
    }
  };
}

// 저장소 스위치가 live일 때의 저장소입니다. createLocalStorage와 같은 동작 이름으로 call(action, payload)를 받아
// 같은 이름 그대로 Apps Script 코드에 보내고(requestGas), 답(또는 requestGas가 만든 실패 답)을 그대로 돌려줍니다.
// requestGas는 server.js가 내보낸 함수를 받아 씁니다.
const GAS_STORAGE_ACTIONS = new Set([
  'create_record', 'update_record', 'get_records', 'get_record',
  'save_evidence_check', 'save_review', 'save_action', 'analyze_gemini', 'reconcile_job', 'get_image'
]);

// 사건 등록 본문을 Apps Script 코드의 create_record 항목(request_id, location, category, memo, images)으로 바꿉니다.
// 저장소 사진은 서버가 읽어 둔 base64를 같은 모양의 images로 바꾸고, 메모 끝에 내 컴퓨터 저장소와 같은 출처 줄을 붙입니다.
function toGasCreatePayload(payload) {
  const { repositoryImages, repository_image_ids: repositoryImageIds, images, ...rest } = payload;
  if (repositoryImages && Array.isArray(repositoryImages.items)) {
    const items = repositoryImages.items;
    return {
      ...rest,
      memo: appendRepositorySource(typeof rest.memo === 'string' ? rest.memo : '', items, repositoryImages.commit),
      images: items.map((image) => ({ base64: image.base64, mimeType: 'image/png', filename: `${image.id}.png` }))
    };
  }
  return { ...rest, images };
}

function createGasStorage({ requestGas, gasUrl }) {
  return {
    mode: 'live',
    async call(action, payload = {}) {
      if (!GAS_STORAGE_ACTIONS.has(action)) {
        return { success: false, error_code: 'BAD_REQUEST', error: `알 수 없는 저장소 동작입니다: ${action}` };
      }
      const body = action === 'create_record' ? toGasCreatePayload(payload) : payload;
      return requestGas(gasUrl, { ...body, action });
    }
  };
}

// 저장소 답을 데이터 주소의 HTTP 상태 번호로 바꿉니다.
function httpStatusFor(result, successStatus = 200) {
  if (result.success) return successStatus;
  if (result.status === 'setup_required' || ['SETUP_REQUIRED', 'GAS_AUTH_REQUIRED', 'GAS_URL_INVALID'].includes(result.error_code)) return 503;
  if (['RATE_LIMIT_EXCEEDED', 'LOCK_TIMEOUT'].includes(result.error_code)) return 429;
  if (['GAS_UNREACHABLE', 'GAS_NON_JSON_RESPONSE', 'GAS_HTTP_ERROR'].includes(result.error_code)) return 502;
  if (result.error_code === 'NOT_FOUND') return 404;
  if (result.error_code === 'BAD_REQUEST') return 400;
  return 500;
}

module.exports = { createLocalStorage, createGasStorage, toGasCreatePayload, httpStatusFor };
