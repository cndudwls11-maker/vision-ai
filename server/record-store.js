'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const RUNTIME_ROOT = path.resolve(__dirname, '../runtime');
const RECORDS_PATH = path.join(RUNTIME_ROOT, 'records.json');
const IMAGES_ROOT = path.join(RUNTIME_ROOT, 'record-images');
const MAX_IMAGE_SIZE = 2 * 1024 * 1024;
const MAX_TOTAL_IMAGE_SIZE = 3 * 1024 * 1024;

class RecordValidationError extends Error {}

function validateDirectImages(images) {
  if (!Array.isArray(images) || images.length < 1 || images.length > 5) {
    throw new RecordValidationError('사진은 1장 이상 5장 이하로 올려 주세요.');
  }
  let totalSize = 0;
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index];
    if (!image || typeof image.base64 !== 'string' || !image.base64) {
      throw new RecordValidationError(`${index + 1}번째 사진 파일이 비어 있습니다. 사진을 다시 골라 주세요.`);
    }
    const buffer = Buffer.from(image.base64, 'base64');
    if (buffer.length > MAX_IMAGE_SIZE) {
      throw new RecordValidationError(`${index + 1}번째 사진이 2MB보다 큽니다. 2MB 이하 사진을 올려 주세요.`);
    }
    const isPng = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const mimeType = image.mimeType === 'image/jpg' ? 'image/jpeg' : image.mimeType;
    if ((mimeType !== 'image/png' || !isPng) && (mimeType !== 'image/jpeg' || !isJpeg)) {
      throw new RecordValidationError(`${index + 1}번째 파일은 사진 파일이 아닙니다. JPG나 PNG 사진을 올려 주세요.`);
    }
    totalSize += buffer.length;
  }
  if (totalSize > MAX_TOTAL_IMAGE_SIZE) {
    throw new RecordValidationError('사진 합계가 3MB보다 큽니다. 사진 수를 줄이거나 작은 사진으로 바꿔 합계 3MB 이하로 올려 주세요.');
  }
}

function appendRepositorySource(memo, images, commit) {
  const lines = images.map((image) => `- ${image.id}: sha256=${image.sha256} (${image.id}.png)`);
  const source = `[Repository Images: startup-life/vision-risk-student-images @ ${commit}]\n${lines.join('\n')}`;
  return memo ? `${memo}\n\n${source}` : source;
}

function validReviewTime(value) {
  if (typeof value !== 'string') return false;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})| (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?)$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4] ?? match[9]);
  const minute = Number(match[5] ?? match[10]);
  const second = Number(match[6] ?? match[11]);
  const days = [31, (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1] || hour > 23 || minute > 59 || second > 59) return false;
  if (match[8] && match[8] !== 'Z') {
    const [offsetHour, offsetMinute] = match[8].slice(1).split(':').map(Number);
    if (offsetHour > 23 || offsetMinute > 59) return false;
  }
  return true;
}

function reviewTimeValue(value) {
  if (!validReviewTime(value)) return null;
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}+09:00`;
  const timestamp = Date.parse(normalized);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function buildReviewSummary(record, review, action) {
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
    if (!validReviewTime(review.created_at) || !['위험 확인', '기준 충족', '판단 보류', '해당 없음'].includes(review.decision)) queue = 'additional_check';
    else if (review.decision === '판단 보류') queue = 'additional_check';
    else if (review.decision === '위험 확인') queue = 'confirmed_risk';
    else queue = null;
    if (review.decision === '위험 확인') {
      completion = false;
      if (action?.action_type === 'COMPLETE' && typeof action.evidence_note === 'string' && action.evidence_note.trim()) {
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
    if (review?.decision === '위험 확인') completion = false;
    queue = 'additional_check';
  }
  if (afterReview) queue = 'additional_check';
  return {
    review: summaryReview,
    latest_action: latestAction,
    context_changed: { after_review: afterReview, after_action: afterAction },
    queue,
    completion_recorded_after_review: completion
  };
}

function createRecordStore(options = {}) {
  const recordsPath = options.recordsPath || RECORDS_PATH;
  const imagesRoot = options.imagesRoot || IMAGES_ROOT;
  fs.mkdirSync(imagesRoot, { recursive: true });

  let records = [];
  let finalReviews = [];
  let actions = [];
  let history = [];
  let evidenceChecks = [];
  let aiDrafts = [];
  try {
    const saved = JSON.parse(fs.readFileSync(recordsPath, 'utf8'));
    if (saved && Array.isArray(saved.records)) records = saved.records;
    if (saved && Array.isArray(saved.final_reviews)) finalReviews = saved.final_reviews;
    if (saved && Array.isArray(saved.actions)) actions = saved.actions;
    if (saved && Array.isArray(saved.history)) history = saved.history;
    if (saved && Array.isArray(saved.evidence_checks)) evidenceChecks = saved.evidence_checks;
    // 예전 기록 파일에 사진 설명 목록이 없으면 빈 목록으로 읽습니다.
    if (saved && Array.isArray(saved.ai_drafts)) aiDrafts = saved.ai_drafts;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      // 손상되거나 읽을 수 없는 기록 파일은 비어 있는 목록으로 두고 서버는 계속 켭니다.
    }
  }

  if (!fs.existsSync(recordsPath)) {
    fs.writeFileSync(recordsPath, JSON.stringify({ records, final_reviews: finalReviews, actions, history, evidence_checks: evidenceChecks, ai_drafts: aiDrafts }, null, 2), 'utf8');
  }

  const summaryFor = (recordId) => {
    const reviews = finalReviews.filter((item) => item.record_id === recordId);
    const recordActions = actions.filter((item) => item.record_id === recordId);
    const record = records.find((item) => item.record_id === recordId);
    const summary = buildReviewSummary(record, reviews[reviews.length - 1], recordActions[recordActions.length - 1]);
    const evidence = evidenceChecks.filter((item) => item.record_id === recordId).at(-1) || null;
    summary.evidence = evidence ? Object.fromEntries(['standard_id', 'source_id', 'quote', 'match', 'sufficient', 'notes', 'input_version', 'created_at'].map((key) => [key, evidence[key]])) : null;
    const updatedAt = reviewTimeValue(record?.updated_at || record?.created_at);
    const evidenceAt = reviewTimeValue(evidence?.created_at);
    summary.context_changed.after_evidence = Boolean(evidence && (record.version || 1) >= 2 && updatedAt !== null && evidenceAt !== null && updatedAt > evidenceAt);
    // 가장 최근 사진 설명과, 설명을 받은 뒤 사건 정보를 고쳤는지(설명의 input_version보다 사건 버전이 크면 참)를 더합니다.
    const draft = aiDrafts.filter((item) => item.record_id === recordId).at(-1) || null;
    summary.ai = draft ? {
      facts: draft.facts || '',
      suspected_risk: draft.suspected_risk || '',
      locations: draft.locations || '',
      uncertainty: draft.uncertainty || '',
      additional_checks: draft.additional_checks || '',
      input_version: Number(draft.input_version) || 1,
      created_at: draft.created_at
    } : null;
    summary.context_changed.after_ai = Boolean(summary.ai && (Number(record?.version) || 1) > summary.ai.input_version);
    return summary;
  };

  return {
    list: () => {
      const queueCounts = { additional_check: 0, awaiting_review: 0, confirmed_risk: 0 };
      const listedRecords = [...records].reverse().map((record) => {
        const reviewSummary = summaryFor(record.record_id);
        if (reviewSummary.queue) queueCounts[reviewSummary.queue] += 1;
        return { ...record, review_summary: reviewSummary };
      });
      return { success: true, queue_counts: queueCounts, records: listedRecords };
    },
    findImage: (recordId, imageIndex) => {
      const record = records.find((item) => item.record_id === recordId);
      if (!record) return { error: 'record' };
      if (!/^R-\d+$/.test(recordId) || !Number.isSafeInteger(imageIndex) || imageIndex < 0 || imageIndex >= record.image_count) return { error: 'image' };
      const candidates = [
        path.join(imagesRoot, `${recordId}_${imageIndex}.png`),
        path.join(imagesRoot, `${recordId}_${imageIndex}.jpg`)
      ];
      for (const imagePath of candidates) {
        try {
          return {
            data: fs.readFileSync(imagePath),
            mimeType: path.extname(imagePath) === '.png' ? 'image/png' : 'image/jpeg'
          };
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      return { error: 'image' };
    },
    detail: (recordId) => {
      const record = records.find((item) => item.record_id === recordId);
      if (!record) return null;
      const normalizedRecord = {
        ...record,
        version: Number.isInteger(record.version) ? record.version : 1,
        updated_at: record.updated_at || record.created_at
      };
      const recordReviews = finalReviews.filter((item) => item.record_id === recordId);
      return {
        success: true,
        record: normalizedRecord,
        final_review: recordReviews[recordReviews.length - 1] || null,
        actions: actions.filter((item) => item.record_id === recordId),
        history: history.filter((item) => item.record_id === recordId),
        ai_draft: aiDrafts.filter((item) => item.record_id === recordId).at(-1) || null,
        evidence_check: evidenceChecks.filter((item) => item.record_id === recordId).at(-1) || null,
        evidence_by_standard: Object.fromEntries(evidenceChecks.filter((item) => item.record_id === recordId).map((item) => [item.standard_id, item])),
        review_summary: summaryFor(recordId)
      };
    },
    findEvidence: (recordId, requestId) => evidenceChecks.find((item) => item.record_id === recordId && item.request_id === requestId) || null,
    findDraft: (recordId, requestId) => aiDrafts.find((item) => item.record_id === recordId && item.request_id === requestId) || null,
    // data: 저장소 동작 analyze_gemini가 받는 항목과 사진 설명 글(content)입니다.
    // 사건이 없으면 null, 같은 request_id의 설명이 있으면 저장된 설명을 created: false로 돌려줍니다.
    saveDraft: (data, content, model, operator) => {
      const existing = aiDrafts.find((item) => item.record_id === data.record_id && item.request_id === data.request_id);
      if (existing) return { draft: existing, created: false };
      const index = records.findIndex((record) => record.record_id === data.record_id);
      if (index === -1) return null;
      const stamp = Date.now();
      const createdAt = new Date(stamp).toISOString();
      const inputVersion = Number(data.input_version) || records[index].version || 1;
      const draft = {
        draft_id: `DRAFT-${stamp}`,
        record_id: data.record_id,
        request_id: data.request_id || '',
        model,
        facts: content.facts,
        suspected_risk: content.suspected_risk,
        locations: content.locations,
        uncertainty: content.uncertainty,
        additional_checks: content.additional_checks,
        input_version: inputVersion,
        created_at: createdAt
      };
      // 판단이나 조치를 저장한 사건을 다시 판독해도 처리 상태는 AI_DRAFTED가 됩니다.
      const updated = { ...records[index], status: 'AI_DRAFTED' };
      const entry = {
        history_id: `HIST-${stamp}-2`, record_id: data.record_id, timestamp: createdAt,
        phase: 'AI_ANALYSIS', action_name: 'AI 초안 생성',
        summary: `Gemini 판독: ${content.suspected_risk}`,
        operator
      };
      const nextRecords = records.map((record, recordIndex) => (recordIndex === index ? updated : record));
      fs.writeFileSync(recordsPath, JSON.stringify({ records: nextRecords, final_reviews: finalReviews, actions, history: [...history, entry], evidence_checks: evidenceChecks, ai_drafts: [...aiDrafts, draft] }, null, 2), 'utf8');
      records[index] = updated;
      history.push(entry);
      aiDrafts.push(draft);
      return { draft, created: true };
    },
    // data: 저장소 동작 save_evidence_check가 받는 항목(record_id, request_id, input_version, standard_id, ...)입니다.
    // 사건이 없으면 null, 같은 request_id가 이미 저장돼 있으면 저장된 결과를 created: false로 돌려줍니다.
    saveEvidence: (data, operator) => {
      const existing = evidenceChecks.find((item) => item.record_id === data.record_id && item.request_id === data.request_id);
      if (existing) return { evidence: existing, created: false };
      if (!records.some((record) => record.record_id === data.record_id)) return null;
      const stamp = Date.now();
      const createdAt = new Date(stamp).toISOString();
      const evidence = {
        check_id: `EVID-${stamp}`, record_id: data.record_id, request_id: data.request_id,
        standard_id: data.standard_id, notebook_id: data.notebook_id, source_id: data.source_id,
        answer: data.answer, quote: data.quote, match: data.match, sufficient: data.sufficient,
        notes: data.notes, input_version: data.input_version, created_at: createdAt
      };
      const entry = {
        history_id: `HIST-${stamp}-3`, record_id: data.record_id, timestamp: createdAt,
        phase: 'EVIDENCE_CHECK', action_name: '기준 근거 대조',
        summary: `기준 ${data.standard_id} 대조 (충족여부: ${data.sufficient})`,
        operator
      };
      fs.writeFileSync(recordsPath, JSON.stringify({ records, final_reviews: finalReviews, actions, history: [...history, entry], evidence_checks: [...evidenceChecks, evidence], ai_drafts: aiDrafts }, null, 2), 'utf8');
      evidenceChecks.push(evidence);
      history.push(entry);
      return { evidence, created: true };
    },
    update: (recordId, data) => {
      const index = records.findIndex((item) => item.record_id === recordId);
      if (index === -1) return null;
      const current = records[index];
      const has = (key) => Object.hasOwn(data, key);
      if (has('location') && (typeof data.location !== 'string' || !data.location.trim())) {
        throw new RecordValidationError('장소를 입력해 주세요.');
      }
      if (has('category') && !['safety', 'quality'].includes(data.category)) {
        throw new RecordValidationError('분류는 산업안전 또는 택배 발송 확인 중에서 골라 주세요.');
      }
      const requestId = typeof data.request_id === 'string' ? data.request_id : '';
      const version = Number.isInteger(current.version) ? current.version : 1;
      const normalized = { ...current, version, updated_at: current.updated_at || current.created_at };
      if (requestId && history.some((item) => item.record_id === recordId && item.phase === 'RECORD_UPDATE' && typeof item.summary === 'string' && item.summary.endsWith(` (req=${requestId})`))) {
        return normalized;
      }

      const oldMemo = typeof current.memo === 'string' ? current.memo : '';
      const marker = '[Repository Images:';
      const sourceIndex = oldMemo.indexOf(marker);
      const source = sourceIndex === -1 ? '' : oldMemo.slice(sourceIndex);
      const oldVisibleMemo = source ? oldMemo.slice(0, sourceIndex).trim() : oldMemo;
      let memo = oldMemo;
      if (has('memo')) {
        const incoming = typeof data.memo === 'string' ? data.memo : String(data.memo ?? '');
        if (source) {
          const text = incoming.split(marker)[0].trim();
          memo = text ? `${text}\n\n${source}` : source;
        } else {
          memo = incoming;
        }
      }
      const newVisibleMemo = source ? memo.slice(0, memo.indexOf(marker)).trim() : memo;
      const updated = {
        ...current,
        location: has('location') ? data.location : current.location,
        category: has('category') ? data.category : current.category,
        memo,
        version: version + 1,
        updated_at: new Date().toISOString()
      };
      const changes = [];
      if (current.location !== updated.location) changes.push(`장소: ${current.location}->${updated.location}`);
      if (current.category !== updated.category) changes.push(`분류: ${current.category}->${updated.category}`);
      if (oldVisibleMemo !== newVisibleMemo) changes.push(`메모: ${oldVisibleMemo}->${newVisibleMemo}`);
      const historyEntry = {
        history_id: `HIST-${Date.now()}-${randomBytes(2).toString('hex')}`,
        record_id: recordId,
        timestamp: updated.updated_at,
        phase: 'RECORD_UPDATE',
        action_name: '사건 정보 수정',
        summary: `수정(v${version}->v${updated.version}) [${changes.join(', ') || '정보 갱신'}]${requestId ? ` (req=${requestId})` : ''}`,
        operator: typeof data.operator === 'string' && data.operator.trim() ? data.operator : '현장 작업자'
      };
      const nextRecords = [...records];
      nextRecords[index] = updated;
      const nextHistory = [...history, historyEntry];
      fs.writeFileSync(recordsPath, JSON.stringify({ records: nextRecords, final_reviews: finalReviews, actions, history: nextHistory, evidence_checks: evidenceChecks, ai_drafts: aiDrafts }, null, 2), 'utf8');
      records[index] = updated;
      history.push(historyEntry);
      return updated;
    },
    createReview: (recordId, data) => {
      const index = records.findIndex((item) => item.record_id === recordId);
      if (index === -1) return null;
      if (!['위험 확인', '기준 충족', '판단 보류', '해당 없음'].includes(data.decision)) {
        throw new RecordValidationError('판정 결과를 골라 주세요(위험 확인, 기준 충족, 판단 보류, 해당 없음).');
      }
      if (typeof data.basis !== 'string' || !data.basis.trim()) {
        throw new RecordValidationError('판단 근거를 입력해 주세요.');
      }
      const requestId = typeof data.request_id === 'string' ? data.request_id : '';
      const existing = requestId && finalReviews.find((item) => item.record_id === recordId && item.request_id === requestId);
      if (existing) return { idempotent: true, review_id: existing.review_id, record_id: recordId, status: records[index].status };
      const now = new Date().toISOString();
      let stamp = Date.now();
      while (finalReviews.some((item) => item.review_id === `REV-${stamp}`)) stamp += 1;
      const reviewer = typeof data.reviewer === 'string' && data.reviewer.trim() ? data.reviewer : '현장 검토자';
      const review = {
        review_id: `REV-${stamp}`,
        record_id: recordId,
        request_id: requestId,
        created_at: now,
        decision: data.decision,
        basis: data.basis,
        followup_note: typeof data.followup_note === 'string' ? data.followup_note : '',
        reviewer
      };
      const entry = {
        history_id: `HIST-${stamp}-4`,
        record_id: recordId,
        timestamp: now,
        phase: 'HUMAN_REVIEW',
        action_name: '사람 최종 판정',
        summary: `${review.decision} (${review.basis})`,
        operator: reviewer
      };
      const updated = { ...records[index], status: data.decision === '판단 보류' ? 'HOLD' : 'REVIEWED' };
      const nextRecords = [...records];
      nextRecords[index] = updated;
      fs.writeFileSync(recordsPath, JSON.stringify({ records: nextRecords, final_reviews: [...finalReviews, review], actions, history: [...history, entry], evidence_checks: evidenceChecks, ai_drafts: aiDrafts }, null, 2), 'utf8');
      records[index] = updated;
      finalReviews.push(review);
      history.push(entry);
      return { idempotent: false, review_id: review.review_id, record_id: recordId, status: updated.status };
    },
    createAction: (recordId, data) => {
      const index = records.findIndex((item) => item.record_id === recordId);
      if (index === -1) return null;
      if (!['REQUEST', 'COMPLETE'].includes(data.action_type)) {
        throw new RecordValidationError('조치 유형을 골라 주세요(조치 요청 또는 조치 완료).');
      }
      if (typeof data.description !== 'string' || !data.description.trim()) {
        throw new RecordValidationError('조치 내용을 입력해 주세요.');
      }
      if (data.action_type === 'COMPLETE' && (typeof data.evidence_note !== 'string' || !data.evidence_note.trim())) {
        throw new RecordValidationError('조치 완료를 기록하려면 완료 증빙 메모를 입력해 주세요.');
      }
      const requestId = typeof data.request_id === 'string' ? data.request_id : '';
      const existing = requestId && actions.find((item) => item.record_id === recordId && item.request_id === requestId);
      if (existing) return { idempotent: true, action_id: existing.action_id, record_id: recordId, status: records[index].status };
      const now = new Date().toISOString();
      let stamp = Date.now();
      while (actions.some((item) => item.action_id === `ACT-${stamp}`)) stamp += 1;
      const actor = typeof data.actor === 'string' && data.actor.trim() ? data.actor : '현장 담당자';
      const evidence = typeof data.evidence_note === 'string' ? data.evidence_note : '';
      const action = {
        action_id: `ACT-${stamp}`,
        record_id: recordId,
        request_id: requestId,
        created_at: now,
        action_type: data.action_type,
        description: data.description,
        evidence_note: evidence,
        actor,
        status: data.action_type === 'COMPLETE' ? 'COMPLETED' : 'PENDING'
      };
      const entry = {
        history_id: `HIST-${stamp}-5`,
        record_id: recordId,
        timestamp: now,
        phase: 'ACTION_TAKEN',
        action_name: data.action_type === 'COMPLETE' ? '조치 완료' : '조치 요청',
        summary: `${action.description} (완료근거: ${evidence.trim() ? evidence : '미등록'})`,
        operator: actor
      };
      const updated = { ...records[index], status: data.action_type === 'COMPLETE' ? 'ACTION_COMPLETED' : 'ACTION_REQUESTED' };
      const nextRecords = [...records];
      nextRecords[index] = updated;
      fs.writeFileSync(recordsPath, JSON.stringify({ records: nextRecords, final_reviews: finalReviews, actions: [...actions, action], history: [...history, entry], evidence_checks: evidenceChecks, ai_drafts: aiDrafts }, null, 2), 'utf8');
      records[index] = updated;
      actions.push(action);
      history.push(entry);
      return { idempotent: false, action_id: action.action_id, record_id: recordId, status: updated.status };
    },
    create: (data) => {
      const existing = data.request_id && records.find((record) => record.request_id === data.request_id);
      if (existing) return { record: existing, created: false };

      if (typeof data.location !== 'string' || !data.location.trim()) throw new RecordValidationError('장소를 입력해 주세요.');
      const hasImages = Array.isArray(data.images) && data.images.length > 0;
      const hasRepositoryImages = Array.isArray(data.repository_image_ids) && data.repository_image_ids.length > 0;
      if (!hasImages && !hasRepositoryImages) throw new RecordValidationError('사진을 1장 이상 올리거나 저장소 사진을 골라 주세요.');
      if (hasImages && hasRepositoryImages) throw new RecordValidationError('사진 파일과 저장소 사진을 함께 보낼 수 없습니다. 한 가지만 골라 주세요.');
      let images;
      let memo = typeof data.memo === 'string' ? data.memo : '';
      if (hasRepositoryImages) {
        if (!data.repositoryImages || typeof data.repositoryImages.commit !== 'string' || !Array.isArray(data.repositoryImages.items)) {
          throw new RecordValidationError('저장소 사진을 읽지 못했습니다. 사진을 다시 골라 주세요.');
        }
        images = data.repositoryImages.items.map((image) => ({
          filename: `${image.id}.png`, mimeType: 'image/png', base64: image.base64, id: image.id, sha256: image.sha256
        }));
        if (images.some((image) => typeof image.base64 !== 'string' || !image.base64)) {
          throw new RecordValidationError('저장소 사진을 읽지 못했습니다. 사진을 다시 골라 주세요.');
        }
        memo = appendRepositorySource(memo, images, data.repositoryImages.commit);
      } else {
        images = data.images;
        validateDirectImages(images);
      }
      const createdAt = new Date().toISOString();
      const record = {
        record_id: `R-${records.length + 101}`,
        request_id: data.request_id,
        created_at: createdAt,
        location: data.location,
        category: data.category,
        memo,
        image_count: images.length,
        status: 'REGISTERED',
        version: 1,
        updated_at: createdAt
      };
      const registrationHistory = {
        history_id: `HIST-${Date.now()}-1`,
        record_id: record.record_id,
        timestamp: record.created_at,
        phase: 'REGISTER',
        action_name: '사건 등록',
        summary: `사진 ${images.length}장 보존 완료 (${record.location})`,
        operator: '시스템'
      };
      const written = [];
      try {
        images.forEach((image, index) => {
          const extension = image.mimeType === 'image/png' ? 'png' : 'jpg';
          const imagePath = path.join(imagesRoot, `${record.record_id}_${index}.${extension}`);
          fs.writeFileSync(imagePath, Buffer.from(image.base64, 'base64'));
          written.push(imagePath);
        });
        const nextRecords = [...records, record];
        const nextHistory = [...history, registrationHistory];
        fs.writeFileSync(recordsPath, JSON.stringify({ records: nextRecords, final_reviews: finalReviews, actions, history: nextHistory, evidence_checks: evidenceChecks, ai_drafts: aiDrafts }, null, 2), 'utf8');
        records.push(record);
        history.push(registrationHistory);
      } catch (error) {
        for (const imagePath of written) {
          try { fs.unlinkSync(imagePath); } catch { /* 원래 저장 오류를 유지합니다. */ }
        }
        throw error;
      }
      return { record, created: true };
    },
    records,
    recordsPath,
    imagesRoot
  };
}

module.exports = { createRecordStore, RecordValidationError, appendRepositorySource, RUNTIME_ROOT, RECORDS_PATH, IMAGES_ROOT };