'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const REPOSITORY = 'startup-life/vision-risk-student-images';
const MANIFEST = 'metadata/generation_manifest.csv';
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const DEFAULT_ROOT = path.resolve(__dirname, '../../vision-risk-student-images');

const FAILURE_REASONS = {
  path_missing: '경로 없음',
  git_missing: 'git 미설치',
  not_git_repo: 'git 저장소가 아님',
  no_origin: 'origin 원격 없음',
  wrong_origin: 'origin이 다른 저장소',
  no_origin_main: 'origin/main 없음',
  manifest_unreadable: '쓸 수 있는 사진 0장',
  no_readable_images: '쓸 수 있는 사진 0장'
};

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  text = text.replace(/^\uFEFF/, '');

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      if (quoted && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
    } else if (!quoted && character === ',') {
      row.push(cell);
      cell = '';
    } else if (!quoted && (character === '\n' || character === '\r')) {
      if (character === '\r' && text[index + 1] === '\n') index += 1;
      row.push(cell);
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += character;
    }
  }

  if (quoted) throw new Error('Malformed CSV');
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }

  const headers = rows.shift() || [];
  if (new Set(headers).size !== headers.length) throw new Error('Duplicate CSV column');
  return rows.map((values) => {
    if (values.length !== headers.length) throw new Error('Malformed CSV row');
    return Object.fromEntries(headers.map((header, index) => [header, values[index]]));
  });
}

function getFailureReason(root) {
  try {
    fs.realpathSync(root);
  } catch {
    return 'path_missing';
  }

  try {
    execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd: root,
      stdio: 'ignore',
      timeout: 10000
    });
  } catch (error) {
    return error.code === 'ENOENT' ? 'git_missing' : 'not_git_repo';
  }

  let origin;
  try {
    origin = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000
    }).trim();
  } catch {
    return 'no_origin';
  }

  const allowedOrigins = [
    `https://github.com/${REPOSITORY}.git`,
    `https://github.com/${REPOSITORY}`,
    `git@github.com:${REPOSITORY}.git`
  ];
  if (!allowedOrigins.includes(origin)) return 'wrong_origin';

  let commit;
  try {
    commit = execFileSync('git', ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000
    }).trim();
  } catch {
    return 'no_origin_main';
  }
  if (!/^[a-f0-9]{40}$/.test(commit)) return 'no_origin_main';
  return null;
}

function readRepositoryImages(options = {}) {
  const root = options.root || DEFAULT_ROOT;
  const failure = getFailureReason(root);
  if (failure) return { available: false, count: 0, reason: FAILURE_REASONS[failure] };

  let commit;
  let manifestText;
  try {
    commit = execFileSync('git', ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000
    }).trim();
    manifestText = execFileSync('git', ['show', `${commit}:${MANIFEST}`], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000,
      maxBuffer: 8 * 1024 * 1024
    });
  } catch {
    return { available: false, count: 0, reason: FAILURE_REASONS.manifest_unreadable };
  }

  let rows;
  try {
    rows = parseCsv(manifestText);
  } catch {
    return { available: false, count: 0, reason: FAILURE_REASONS.manifest_unreadable };
  }

  const images = [];
  const usedIds = new Set();
  for (const row of rows) {
    if (row.status !== 'accepted' || row.split !== 'train' || row.sequence_id) continue;
    const id = row.image_id;
    if (!/^[QS]-IND-\d{3}$/.test(id || '') || !['quality', 'safety'].includes(row.track)) continue;
    if (usedIds.has(id) || row.filename !== `assets/dataset/images/${id}.png` || !/^[a-f0-9]{64}$/.test(row.sha256 || '')) continue;
    usedIds.add(id);

    const filePath = path.join(root, ...row.filename.split('/'));
    try {
      let currentPath = root;
      for (const part of row.filename.split('/')) {
        currentPath = path.join(currentPath, part);
        if (fs.lstatSync(currentPath).isSymbolicLink()) throw new Error('Symlink rejected');
      }

      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
      const contents = fs.readFileSync(filePath);
      if (!contents.subarray(0, 8).equals(PNG_SIGNATURE)) continue;
      const digest = crypto.createHash('sha256').update(contents).digest('hex');
      if (digest !== row.sha256) continue;
      images.push({ id, track: row.track, filename: row.filename, sha256: row.sha256 });
    } catch {
      // 목록의 읽을 수 없는 항목은 건너뛰고 나머지 사진을 계속 확인합니다.
    }
  }

  if (images.length === 0) {
    return { available: false, count: 0, reason: FAILURE_REASONS.no_readable_images };
  }
  return { available: true, count: images.length, images, commit };
}

function readRepositoryImage(id, options = {}) {
  if (!/^[QS]-IND-\d{3}$/.test(id || '')) return null;
  const root = options.root || DEFAULT_ROOT;
  const loaded = readRepositoryImages({ root });
  if (!loaded.available) return null;
  const item = loaded.images.find((image) => image.id === id);
  if (!item) return null;

  try {
    const filePath = path.join(root, ...item.filename.split('/'));
    const contents = fs.readFileSync(filePath);
    if (!contents.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
    if (contents.length > 2 * 1024 * 1024) return null;
    if (crypto.createHash('sha256').update(contents).digest('hex') !== item.sha256) return null;
    return contents;
  } catch {
    return null;
  }
}

module.exports = { readRepositoryImages, readRepositoryImage, parseCsv, getFailureReason, FAILURE_REASONS, MANIFEST, PNG_SIGNATURE, DEFAULT_ROOT };