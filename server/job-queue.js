'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { buildQuestion, createMockResult } = require('./notebooklm-mock');

function createJobQueue({ getStandard, mode, settings = {}, recordStore, storage, notebooklmConnection, jobsDir = path.resolve(__dirname, '../runtime/jobs') }) {
  const jobs = [];
  const pending = [];
  let processing = false;

  // 저장소 스위치가 live이면 같은 request_id의 저장 결과를 Apps Script 코드에 물어야 해서(reconcile_job) 시작 때는 먼저 중단으로 두고,
  // reconcileInterrupted()가 저장된 것이 있는 작업만 완료로 바꿉니다.
  const live = storage.mode === 'live';
  const toReconcile = [];

  fs.mkdirSync(jobsDir, { recursive: true });
  function saveJob(job) {
    const target = path.join(jobsDir, `${job.job_id}.json`);
    const temporary = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(job, null, 2), 'utf8');
      fs.renameSync(temporary, target);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
  for (const filename of fs.readdirSync(jobsDir)) {
    if (!/^job_\d+_[a-f0-9]{8}\.json$/.test(filename)) continue;
    const job = JSON.parse(fs.readFileSync(path.join(jobsDir, filename), 'utf8'));
    if (!job || `${job.job_id}.json` !== filename) throw new Error('작업 파일의 작업 번호가 올바르지 않습니다.');
    if (!job.job_type) job.job_type = 'evidence_check';
    if (job.status === 'queued' || job.status === 'running') {
      // 판독 작업은 같은 request_id의 사진 설명, 기준 확인 작업은 같은 request_id의 기준 확인 결과가 저장돼 있으면 완료입니다.
      const wasRunning = job.status === 'running';
      const saved = live ? null : job.job_type === 'analyze'
        ? recordStore.findDraft(job.record_id, job.request_id)
        : wasRunning && recordStore.findEvidence(job.record_id, job.request_id);
      if (saved) {
        job.status = 'succeeded';
        job.result = job.result || saved;
        job.error = null;
      } else {
        job.error = { code: 'SERVER_RESTARTED', message: job.status === 'queued'
          ? '서버 재시작으로 대기열이 중단되었습니다. 자동 재실행하지 않습니다.'
          : '서버 재시작으로 작업이 중단되었습니다. 외부 호출 결과를 확인할 수 없어 자동 재실행하지 않습니다.' };
        job.status = 'interrupted';
        if (live) toReconcile.push({ job, wasRunning });
      }
      job.completed_at = new Date().toISOString();
      saveJob(job);
    }
    jobs.push(job);
  }
  jobs.sort((a, b) => a.created_at.localeCompare(b.created_at));

  async function processQueue() {
    if (processing) return;
    processing = true;
    while (pending.length) {
      const { job, record, draft } = pending.shift();
      job.status = 'running';
      job.started_at = new Date().toISOString();
      if (job.job_type === 'analyze') {
        await runAnalyzeJob(job);
        continue;
      }
      try {
        saveJob(job);
        const standard = await getStandard(job.standard_id);
        if (!standard) throw new Error(`Unknown standard_id: ${job.standard_id}`);
        if (mode === 'mock') job.result = createMockResult(record, standard, settings, draft);
        else if (mode === 'live' && notebooklmConnection) job.result = await notebooklmConnection.query({ standard, query: job.query });
        else throw new Error('NotebookLM 연동이 꺼져 있습니다.');
        saveJob(job);
        let saved;
        try {
          saved = await storage.call('save_evidence_check', {
            record_id: job.record_id,
            request_id: job.request_id,
            input_version: job.input_version,
            standard_id: job.standard_id,
            notebook_id: job.result.notebook_id,
            source_id: job.result.source_id,
            source_name: job.result.source_name || '',
            answer: job.result.answer,
            references: job.result.references || null,
            quote: job.result.quote,
            match: job.result.match,
            sufficient: job.result.sufficient,
            notes: job.result.notes
          });
        } catch (error) {
          throw new Error(`기준 확인 결과를 저장소에 저장하지 못했습니다: ${error.message}`);
        }
        if (!saved.success) throw new Error(`기준 확인 결과를 저장소에 저장하지 못했습니다: ${saved.error}`);
        job.status = 'succeeded';
      } catch (error) {
        job.status = 'failed';
        job.error = { code: 'PROVIDER_ERROR', message: error.message };
      }
      job.completed_at = new Date().toISOString();
      try {
        saveJob(job);
      } catch (error) {
        console.error(`작업 파일을 저장하지 못했습니다: ${error.message}`);
      }
    }
    processing = false;
  }

  // 판독 작업: 요청한 때 고정한 사건 정보로 저장소 동작 analyze_gemini를 부르고, 답의 draft를 작업 결과로 둡니다.
  async function runAnalyzeJob(job) {
    try {
      saveJob(job);
      const answer = await storage.call('analyze_gemini', {
        record_id: job.record_id,
        request_id: job.request_id,
        input_version: job.input_version,
        image_ids: job.input_snapshot.image_ids,
        input_snapshot: job.input_snapshot
      });
      if (answer.success) {
        job.status = 'succeeded';
        job.result = answer.draft;
        job.error = null;
      } else {
        const interrupted = answer.interrupted === true || answer.error_code === 'NETWORK_TIMEOUT';
        job.status = interrupted ? 'interrupted' : 'failed';
        job.error = {
          code: answer.error_code || 'PROVIDER_ERROR',
          message: answer.error || 'Gemini 사진 설명을 받지 못했습니다. 잠시 뒤 다시 요청하세요.'
        };
      }
    } catch (error) {
      job.status = 'failed';
      job.error = { code: 'PROVIDER_ERROR', message: error.message || 'Gemini 사진 설명을 받지 못했습니다. 잠시 뒤 다시 요청하세요.' };
    }
    job.completed_at = new Date().toISOString();
    try {
      saveJob(job);
    } catch (error) {
      console.error(`작업 파일을 저장하지 못했습니다: ${error.message}`);
    }
  }

  function enqueueAnalyze(record, requestId) {
    const existing = jobs.find((job) => job.job_type === 'analyze' && job.request_id === requestId)
      || jobs.find((job) => job.job_type === 'analyze' && job.record_id === record.record_id && ['queued', 'running'].includes(job.status));
    if (existing) return existing;
    const version = Number.isInteger(record.version) ? record.version : 1;
    const imageIds = Array.isArray(record.drive_file_ids) && record.drive_file_ids.length
      ? record.drive_file_ids.map(String)
      : Array.from({ length: record.image_count || 0 }, (_, index) => `${record.record_id}_${index}`);
    const job = {
      job_id: `job_${Date.now()}_${randomBytes(4).toString('hex')}`,
      job_type: 'analyze',
      record_id: record.record_id,
      request_id: requestId,
      status: 'queued',
      input_version: version,
      input_snapshot: {
        version,
        updated_at: record.updated_at || record.created_at,
        location: record.location,
        category: record.category,
        memo: record.memo,
        image_ids: imageIds
      },
      created_at: new Date().toISOString(),
      started_at: null,
      completed_at: null,
      acknowledged: false,
      result: null,
      error: null
    };
    saveJob(job);
    jobs.push(job);
    pending.push({ job, record: { ...record } });
    setImmediate(processQueue);
    return job;
  }

  // draft: 요청한 때의 지금 버전 사진 설명입니다. 질문 글에 함께 넣습니다.
  function enqueue(record, standardId, requestId, draft = null) {
    const existing = jobs.find((job) => job.job_type === 'evidence_check' && job.request_id === requestId)
      || jobs.find((job) => job.job_type === 'evidence_check' && job.record_id === record.record_id && ['queued', 'running'].includes(job.status));
    if (existing) return existing;
    const snapshot = { ...record };
    const draftSnapshot = draft ? { ...draft } : null;
    const job = {
      job_id: `job_${Date.now()}_${randomBytes(4).toString('hex')}`,
      job_type: 'evidence_check',
      record_id: record.record_id,
      request_id: requestId,
      status: 'queued',
      standard_id: standardId,
      query: buildQuestion(snapshot, draftSnapshot),
      input_version: Number.isInteger(record.version) ? record.version : 1,
      created_at: new Date().toISOString(),
      started_at: null,
      completed_at: null,
      acknowledged: false,
      result: null,
      error: null
    };
    saveJob(job);
    jobs.push(job);
    pending.push({ job, record: snapshot, draft: draftSnapshot });
    setImmediate(processQueue);
    return job;
  }

  // live: 서버를 다시 켜기 전에 끝나지 않았던 작업 중 같은 request_id의 결과가 시트에 저장돼 있는 것을 완료로 바꿉니다.
  // 판독 작업은 저장된 사진 설명이 있으면, 기준 확인 작업은 실행 중이었고 저장된 결과가 있으면 완료입니다.
  // Apps Script 코드를 부르지 못하면 중단으로 남깁니다.
  async function reconcileInterrupted() {
    for (const { job, wasRunning } of toReconcile.splice(0)) {
      if (job.job_type !== 'analyze' && !wasRunning) continue;
      try {
        const answer = await storage.call('reconcile_job', { request_id: job.request_id, record_id: job.record_id, job_type: job.job_type });
        const saved = answer && answer.success && answer.reconciled ? (answer.draft || answer.check) : null;
        if (!saved) continue;
        job.status = 'succeeded';
        job.result = job.result || saved;
        job.error = null;
        job.completed_at = new Date().toISOString();
        saveJob(job);
      } catch (error) {
        console.error(`작업 맞춰 보기를 마치지 못했습니다(${job.job_id}): ${error.message}`);
      }
    }
  }

  return {
    enqueue,
    enqueueAnalyze,
    reconcileInterrupted,
    list: ({ recordId, status, jobType } = {}) => jobs.filter((job) =>
      (!recordId || job.record_id === recordId) && (!status || job.status === status)
      && (!jobType || job.job_type === jobType)).reverse(),
    get: (jobId) => jobs.find((job) => job.job_id === jobId) || null,
    acknowledge(jobId) {
      const job = jobs.find((item) => item.job_id === jobId);
      if (job) {
        const previous = job.acknowledged;
        job.acknowledged = true;
        try { saveJob(job); } catch (error) { job.acknowledged = previous; throw error; }
      }
      return job || null;
    }
  };
}

module.exports = { createJobQueue };