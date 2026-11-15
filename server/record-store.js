'use strict';

const fs = require('node:fs');
const path = require('node:path');

const RUNTIME_ROOT = path.resolve(__dirname, '../runtime');
const RECORDS_PATH = path.join(RUNTIME_ROOT, 'records.json');
const IMAGES_ROOT = path.join(RUNTIME_ROOT, 'record-images');

function createRecordStore(options = {}) {
  const recordsPath = options.recordsPath || RECORDS_PATH;
  const imagesRoot = options.imagesRoot || IMAGES_ROOT;
  fs.mkdirSync(imagesRoot, { recursive: true });

  let records = [];
  try {
    const saved = JSON.parse(fs.readFileSync(recordsPath, 'utf8'));
    if (saved && Array.isArray(saved.records)) records = saved.records;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      // 손상되거나 읽을 수 없는 기록 파일은 비어 있는 목록으로 두고 서버는 계속 켭니다.
    }
  }

  if (!fs.existsSync(recordsPath)) {
    fs.writeFileSync(recordsPath, JSON.stringify({ records }, null, 2), 'utf8');
  }

  const queueCounts = { awaiting_review: 0 };
  const listedRecords = [...records].reverse().map((record) => {
    const queue = record.status === 'REGISTERED' ? 'awaiting_review' : null;
    if (queue === 'awaiting_review') queueCounts.awaiting_review += 1;
    return { ...record, queue };
  });

  return {
    list: () => ({ success: true, queue_counts: queueCounts, records: listedRecords }),
    records,
    recordsPath,
    imagesRoot
  };
}

module.exports = { createRecordStore, RUNTIME_ROOT, RECORDS_PATH, IMAGES_ROOT };