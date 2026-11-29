'use strict';

// 모델 학습에 쓰는 제공 사진 목록. 옆 폴더 사진 저장소(vision-risk-student-images)에서 2회차에 저장소 사진을 읽은 방식 그대로
// (origin/main 커밋의 metadata/generation_manifest.csv, 파일이 PNG·2MB 이하이고 sha256이 목록과 같은 것만) 읽되,
// 학습 용도인 train·val 사진을 씁니다. 용도가 test인 사진은 파일 없이 해시만 있어서 해시를 기억해 두고 학습에 넣지 못하게 막습니다.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseCsv, getFailureReason, FAILURE_REASONS, MANIFEST, PNG_SIGNATURE, DEFAULT_ROOT } = require('./repository-images');

const MAX_IMAGE_SIZE = 2 * 1024 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function git(root, args, options = {}) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000, ...options }).trim();
}

// 사진 파일을 읽어 PNG·2MB 이하·해시 일치를 확인합니다. 맞으면 Buffer, 아니면 null입니다. 심볼릭 링크는 받지 않습니다.
function readVerifiedPng(root, filename, sha256) {
  try {
    let currentPath = root;
    for (const part of filename.split('/')) {
      currentPath = path.join(currentPath, part);
      if (fs.lstatSync(currentPath).isSymbolicLink()) return null;
    }
    const filePath = path.join(root, ...filename.split('/'));
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size > MAX_IMAGE_SIZE) return null;
    const contents = fs.readFileSync(filePath);
    if (!contents.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    if (crypto.createHash('sha256').update(contents).digest('hex') !== sha256) return null;
    return contents;
  } catch {
    return null;
  }
}

// 제공 사진 목록을 읽습니다. 읽지 못하면 { available: false, reason }입니다(reason에는 내 PC 경로를 넣지 않습니다).
function readTrainingCatalog({ root = DEFAULT_ROOT } = {}) {
  const failure = getFailureReason(root);
  if (failure) return { available: false, reason: FAILURE_REASONS[failure] };

  let commit;
  let rows;
  try {
    commit = git(root, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}']);
    rows = parseCsv(git(root, ['show', `${commit}:${MANIFEST}`], { maxBuffer: 8 * 1024 * 1024 }));
  } catch {
    return { available: false, reason: FAILURE_REASONS.manifest_unreadable };
  }

  const testHashes = new Set();
  const images = [];
  const usedIds = new Set();
  for (const row of rows) {
    if (row.split === 'test' && SHA256_PATTERN.test(row.sha256 || '')) testHashes.add(row.sha256);
    if (row.status !== 'accepted' || row.sequence_id || !['train', 'val'].includes(row.split)) continue;
    const id = row.image_id;
    if (!/^[QS]-IND-\d{3}$/.test(id || '') || !['quality', 'safety'].includes(row.track)) continue;
    if (usedIds.has(id) || row.filename !== `assets/dataset/images/${id}.png` || !SHA256_PATTERN.test(row.sha256 || '')) continue;
    usedIds.add(id);
    if (!readVerifiedPng(root, row.filename, row.sha256)) continue;
    images.push({ image_id: id, track: row.track, split: row.split, sha256: row.sha256, filename: row.filename });
  }
  if (images.length === 0) return { available: false, reason: FAILURE_REASONS.no_readable_images };

  // 사진은 해시 순서로 정렬합니다.
  images.sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0));
  return { available: true, images, testHashes, commit };
}

// 제공 사진 목록을 한 번 읽어 두고 씁니다(읽기에 성공했을 때만. 못 읽었으면 다음 요청 때 다시 읽습니다).
function createTeachableCatalog({ root = DEFAULT_ROOT } = {}) {
  let loaded = null;
  const load = () => {
    if (!loaded || !loaded.available) loaded = readTrainingCatalog({ root });
    return loaded;
  };

  return {
    load,

    // GET /api/tm/catalog의 답. 사진 저장소를 읽지 못하면 images는 빈 목록이고 error에 이유를 넣습니다.
    catalogResponse() {
      const catalog = load();
      if (!catalog.available) return { images: [], error: `사진 저장소를 읽지 못했습니다: ${catalog.reason}` };
      return {
        images: catalog.images.map(({ image_id: imageId, track, split, sha256 }) => ({ image_id: imageId, track, split, sha256 })),
        error: null
      };
    },

    // 사진 번호(예: Q-IND-042)로 제공 사진 한 장의 항목({image_id, track, split, sha256, filename})을 찾습니다. 없으면 null입니다.
    findById(imageId) {
      const catalog = load();
      if (!catalog.available) return null;
      return catalog.images.find((image) => image.image_id === imageId) || null;
    },

    // 해시가 용도 test인 제공 사진의 해시인지 봅니다. 사진 저장소를 읽지 못했으면 알 수 없어 false입니다.
    isTestHash(hash) {
      const catalog = load();
      return Boolean(catalog.available && catalog.testHashes.has(hash));
    },

    // 사진 저장소 커밋(제공 사진의 출처에 남깁니다). 읽지 못했으면 null입니다.
    commit() {
      const catalog = load();
      return catalog.available ? catalog.commit : null;
    },

    // 사진 저장소를 읽지 못했을 때의 이유. 읽었으면 null입니다.
    failureReason() {
      const catalog = load();
      return catalog.available ? null : catalog.reason;
    },

    // 해시로 제공 사진 파일을 찾습니다. 있으면 { data, mimeType }, 없으면 null입니다.
    readImageByHash(hash) {
      if (typeof hash !== 'string' || !SHA256_PATTERN.test(hash)) return null;
      const catalog = load();
      if (!catalog.available) return null;
      const item = catalog.images.find((image) => image.sha256 === hash);
      if (!item) return null;
      const data = readVerifiedPng(root, item.filename, item.sha256);
      return data ? { data, mimeType: 'image/png' } : null;
    }
  };
}

module.exports = { createTeachableCatalog, readTrainingCatalog, readVerifiedPng };
