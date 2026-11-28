'use strict';

const PROVENANCE_MARK = '[Repository Images:';

function visibleMemo(memo) {
  const text = typeof memo === 'string' ? memo : '';
  const sourceIndex = text.indexOf(PROVENANCE_MARK);
  return (sourceIndex === -1 ? text : text.slice(0, sourceIndex)).trim();
}

function categoryLabel(category) {
  return category === 'quality' ? '택배 발송 확인' : '산업안전';
}

// 기준 확인 질문의 사건 정보 부분: 장소·메모와 지금 버전의 사진 설명(의심 위험, 관찰 사실, 위치, 불확실성)입니다. 빈칸은 뺍니다.
function buildQuestion(record, draft = null) {
  if (!record || typeof record !== 'object') throw new TypeError('사건 정보가 필요합니다.');
  const memo = visibleMemo(record.memo);
  return [
    record.location ? `장소: ${record.location}` : '',
    memo ? `사용자 메모: ${memo}` : '',
    draft?.suspected_risk ? `Gemini 의심 위험: ${draft.suspected_risk}` : '',
    draft?.facts ? `Gemini 관찰 초안: ${draft.facts}` : '',
    draft?.locations ? `위치: ${draft.locations}` : '',
    draft?.uncertainty ? `불확실성: ${draft.uncertainty}` : ''
  ].filter(Boolean).join(' | ');
}

function firstSourceId(sourceIds) {
  return String(sourceIds || '').split(',').map((value) => value.trim()).find(Boolean) || 'src-standards-v1';
}

function createMockResult(record, standard, settings = {}, draft = null) {
  if (!standard || typeof standard !== 'object') throw new TypeError('확인 기준이 필요합니다.');
  const query = buildQuestion(record, draft);
  const insufficient = ['가림', '불명확', '반사'].some((word) => query.includes(word));
  return {
    query,
    quote: standard.canonical_quote || '',
    answer: `[1] 기준 원문 대조 결과: ${standard.canonical_quote || ''}`,
    source_id: firstSourceId(settings.NOTEBOOKLM_SOURCE_IDS),
    notebook_id: settings.NOTEBOOKLM_NOTEBOOK_ID || 'mock-notebook',
    match: true,
    sufficient: !insufficient,
    notes: insufficient
      ? `판단 보류 조건 충족: ${standard.hold_condition || ''}`
      : `기준 일치 확인: ${standard.hazard_condition || ''}`
  };
}

module.exports = { buildQuestion, createMockResult, visibleMemo };