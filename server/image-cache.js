'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { RUNTIME_ROOT } = require('./record-store');

const IMAGE_CACHE_ROOT = path.join(RUNTIME_ROOT, 'image-cache');
const MAX_IMAGE_SIZE = 2 * 1024 * 1024;

// 파일 앞 바이트로 사진 종류를 봅니다. JPG·PNG가 아니면 null입니다.
function sniffImageType(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  return null;
}

// 보여 줄 수 있는 사진이면 { data, mimeType }, 2MB를 넘거나 JPG·PNG가 아니면 null입니다.
function checkImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_IMAGE_SIZE) return null;
  const mimeType = sniffImageType(buffer);
  return mimeType ? { data: buffer, mimeType } : null;
}

// Drive에서 받은 사진을 runtime/image-cache 폴더에 저장해 두고 다음부터 씁니다.
// 파일 이름은 사건 번호, 사진 순서, Drive 파일 ID를 합친 글자의 SHA-256 값입니다.
function createImageCache({ root = IMAGE_CACHE_ROOT } = {}) {
  const fileFor = (recordId, index, fileId) => path.join(root, createHash('sha256').update(`${recordId}_${index}_${fileId}`).digest('hex'));
  return {
    root,
    fileFor,
    // 저장해 둔 사진을 읽을 때도 JPG·PNG인지, 2MB 이하인지 다시 확인합니다. 읽지 못하거나 맞지 않으면 null입니다.
    read(recordId, index, fileId) {
      try {
        return checkImage(fs.readFileSync(fileFor(recordId, index, fileId)));
      } catch {
        return null;
      }
    },
    // 저장이 실패해도 사진은 보여 주므로 오류를 던지지 않고 성공 여부만 돌려줍니다.
    write(recordId, index, fileId, buffer) {
      const target = fileFor(recordId, index, fileId);
      const temporary = `${target}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(temporary, buffer);
        fs.renameSync(temporary, target);
        return true;
      } catch {
        try { fs.rmSync(temporary, { force: true }); } catch { /* 저장 실패는 넘깁니다. */ }
        return false;
      }
    }
  };
}

module.exports = { createImageCache, checkImage, sniffImageType, IMAGE_CACHE_ROOT, MAX_IMAGE_SIZE };
