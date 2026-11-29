'use strict';

// 모델 학습 자료(프로젝트, 사진, 모델 버전, 적용 모델, 사건별 예측)를 이 PC에 저장하고 /api/tm/ 데이터 주소로 돌려주는 서버 코드입니다.
// server.js와 섞지 않고 이 파일에 둡니다. 지금은 학습 프로젝트(만들기, 목록, 하나 읽기)와 제공 사진(목록, 파일 보내기)이 있고,
// 프로젝트에 사진 넣기·빼기가 있고, 모델 버전, 적용 모델, 예측은 뒤 번호에서 더합니다.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');

// 설정 키 VISION_TM_ROOT가 비어 있으면 프로젝트 맨 위 runtime 폴더 안의 teachable 폴더를 씁니다.
// runtime 폴더는 브라우저 주소로 바로 열리지 않고, 안의 학습 사진과 모델 파일은 /api/tm/ 주소로 보냅니다.
const DEFAULT_TM_ROOT = path.resolve(__dirname, '../runtime/teachable');
const PROJECT_ROOT = path.resolve(__dirname, '..');

// 분류(track)마다 프로젝트 이름과 유형 목록이 정해져 있습니다. 유형 목록은 이 순서 그대로입니다.
const TRACKS = {
  quality: {
    name: '택배 발송 모델',
    classes: ['정상', '찌그러짐', '찢어짐', '오염', '라벨 누락', '마개 누락']
  },
  safety: {
    name: '산업안전 모델',
    classes: ['안전', '보호구 미착용', '위험선 침범', '통로 적치', '미끄럼 위험']
  }
};

const MAX_IMAGE_SIZE = 2 * 1024 * 1024;
const MAX_PROJECT_SAMPLES = 1000;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const SPLITS = ['train', 'val'];
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
// 제공 사진의 출처에 남기는 사진 모음 버전
const ASSET_VERSION = 'v0.95';

// 파일 앞부분으로 사진 종류를 봅니다(파일 이름이 아닙니다). PNG·JPG가 아니면 null입니다.
function sniffMime(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  return null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

class TeachableError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

// 학습 자료를 저장할 폴더 경로. 설정 값이 상대 경로이면 프로젝트 폴더를 기준으로 합니다.
function resolveTmRoot(configured) {
  const value = typeof configured === 'string' ? configured.trim() : '';
  return value ? path.resolve(PROJECT_ROOT, value) : DEFAULT_TM_ROOT;
}

// catalog: 제공 사진 목록(server/teachable-catalog.js). 제공 사진을 프로젝트에 넣을 때 씁니다.
function createTeachableStore({ root = DEFAULT_TM_ROOT, catalog = null } = {}) {
  const projectsDir = path.join(root, 'projects');
  const imagesDir = path.join(root, 'images');
  const projectFile = (id) => path.join(projectsDir, `${id}.json`);

  function writeProject(project) {
    fs.mkdirSync(projectsDir, { recursive: true });
    const target = projectFile(project.id);
    const temporary = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(project, null, 2), 'utf8');
      fs.renameSync(temporary, target);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }

  // 사진 파일을 images 폴더에 해시 이름으로 저장합니다. 이미 있으면 그대로 둡니다.
  function writeImage(hash, data) {
    fs.mkdirSync(imagesDir, { recursive: true });
    const target = path.join(imagesDir, hash);
    if (fs.existsSync(target)) return;
    const temporary = `${target}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(temporary, data);
      fs.renameSync(temporary, target);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }

  return {
    root,

    // 프로젝트에 넣은 사진 파일을 해시로 찾습니다. 있으면 { data, mimeType }, 없으면 null입니다.
    readStoredImage(hash) {
      if (typeof hash !== 'string' || !SHA256_PATTERN.test(hash)) return null;
      try {
        const data = fs.readFileSync(path.join(imagesDir, hash));
        const mimeType = sniffMime(data);
        return mimeType ? { data, mimeType } : null;
      } catch {
        return null;
      }
    },

    // 프로젝트 목록(배열). 없으면 []. 만든 순서(오래된 것부터)입니다. 읽지 못하는 파일은 건너뜁니다.
    listProjects() {
      let names;
      try {
        names = fs.readdirSync(projectsDir);
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
      const projects = [];
      for (const name of names) {
        if (!name.endsWith('.json') || !UUID_PATTERN.test(name.slice(0, -5))) continue;
        try {
          const project = JSON.parse(fs.readFileSync(path.join(projectsDir, name), 'utf8'));
          if (project && project.id === name.slice(0, -5)) projects.push(project);
        } catch {
          // 읽지 못하는 프로젝트 파일은 목록에서 뺍니다.
        }
      }
      return projects.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    },

    // 프로젝트 하나. 없으면 null입니다. 프로젝트 ID는 무작위 ID 모양일 때만 파일을 찾습니다.
    getProject(id) {
      if (typeof id !== 'string' || !UUID_PATTERN.test(id)) return null;
      try {
        return JSON.parse(fs.readFileSync(projectFile(id), 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
    },

    // 프로젝트에 사진 한 장을 넣고 넣은 항목({id, sha256, mime, label, split, source})을 돌려줍니다.
    // 제공 사진은 {pack_id, label, split}, 직접 올린 사진은 {label, split, filename, base64}로 받습니다.
    // 같은 사진(같은 해시)을 같은 유형·용도로 다시 넣으면 있는 항목을 그대로 돌려줍니다.
    addSample(projectId, data) {
      const project = this.getProject(projectId);
      if (!project) throw new TeachableError('프로젝트를 찾을 수 없습니다.', 404);
      const body = data && typeof data === 'object' ? data : {};
      if (typeof body.label !== 'string' || !project.classes.includes(body.label)) throw new TeachableError('사진의 유형을 선택해 주세요.');
      if (!SPLITS.includes(body.split)) throw new TeachableError('학습 또는 검증 용도를 선택해 주세요.');

      let buffer;
      let mime;
      let source;
      if (body.pack_id !== undefined) {
        // 제공 사진: 이 프로젝트 분류의 제공 목록에 있고 용도가 제공 목록과 같아야 합니다.
        const item = catalog && typeof body.pack_id === 'string' ? catalog.findById(body.pack_id) : null;
        if (!item || item.track !== project.track || item.split !== body.split) {
          throw new TeachableError('제공 데이터의 분류·분할을 바꿀 수 없습니다.');
        }
        buffer = catalog.readImageByHash(item.sha256)?.data;
        if (!buffer) throw new TeachableError('제공 사진을 읽을 수 없습니다. 사진 저장소를 확인해 주세요.');
        mime = 'image/png';
        source = { id: item.image_id, commit: catalog.commit(), asset_version: ASSET_VERSION };
      } else {
        // 직접 올린 사진: 파일 앞부분이 PNG·JPG이고 2MB 이하여야 합니다.
        buffer = typeof body.base64 === 'string' ? Buffer.from(body.base64, 'base64') : Buffer.alloc(0);
        mime = sniffMime(buffer);
        if (!mime) throw new TeachableError('JPG·PNG 사진만 사용할 수 있습니다.');
        if (buffer.length > MAX_IMAGE_SIZE) throw new TeachableError('사진 크기가 올바르지 않습니다.');
        source = { uploaded: true, filename: String(body.filename ?? '').slice(0, 120) };
      }

      const sha256 = createHash('sha256').update(buffer).digest('hex');
      if (catalog && catalog.isTestHash(sha256)) throw new TeachableError('제공 Test 사진은 학습·Val에 추가할 수 없습니다.');
      const existing = project.samples.find((sample) => sample.sha256 === sha256);
      if (existing) {
        if (existing.label === body.label && existing.split === body.split) return existing;
        throw new TeachableError('같은 사진을 다른 유형이나 학습·검증에 중복 배치할 수 없습니다.');
      }
      if (project.samples.length >= MAX_PROJECT_SAMPLES) throw new TeachableError('프로젝트 사진은 최대 1000장입니다.');

      writeImage(sha256, buffer);
      const sample = { id: randomUUID(), sha256, mime, label: body.label, split: body.split, source };
      project.samples.push(sample);
      writeProject(project);
      return sample;
    },

    // 프로젝트 사진 목록에서만 사진을 빼고 사진 파일은 지우지 않습니다(이전 버전의 사진 기록이 그 파일을 계속 쓰기 때문입니다).
    // 바뀐 프로젝트를 돌려줍니다. 없는 사진 항목이면 프로젝트를 그대로 돌려줍니다.
    removeSample(projectId, sampleId) {
      const project = this.getProject(projectId);
      if (!project) throw new TeachableError('프로젝트를 찾을 수 없습니다.', 404);
      const index = project.samples.findIndex((sample) => sample.id === sampleId);
      if (index === -1) return project;
      project.samples.splice(index, 1);
      writeProject(project);
      return project;
    },

    // 분류(track) 하나의 새 프로젝트를 만들어 돌려줍니다.
    createProject(data) {
      const track = data && data.track;
      if (typeof track !== 'string' || !Object.hasOwn(TRACKS, track)) throw new TeachableError('품질 또는 산업안전을 선택해 주세요.');
      const project = {
        id: randomUUID(),
        track,
        name: TRACKS[track].name,
        classes: [...TRACKS[track].classes],
        samples: [],
        versions: [],
        created_at: new Date().toISOString()
      };
      writeProject(project);
      return project;
    }
  };
}

// /api/tm/ 데이터 주소를 처리합니다. 처리했으면 true, 이 파일의 주소가 아니면 false를 돌려줍니다.
// readJsonBody(request, callback(오류, 데이터))는 server.js의 것을 받아 씁니다(요청 하나 20MB까지).
function createTeachableRoutes({ store, catalog, readJsonBody }) {
  return function handleTeachable(pathname, request, sendJson, response) {
    if (!pathname.startsWith('/api/tm/')) return false;

    // POST는 201로 답합니다(이미 있는 것을 그대로 돌려줄 때도). 막을 때는 400과 {"error": 문구}입니다.
    const fail = (error) => {
      if (error instanceof TeachableError) sendJson({ error: error.message }, error.statusCode);
      else sendJson({ error: error.message }, 500);
    };

    if (pathname === '/api/tm/projects' && request.method === 'GET') {
      try {
        sendJson(store.listProjects());
      } catch (error) {
        fail(error);
      }
      return true;
    }

    if (pathname === '/api/tm/projects' && request.method === 'POST') {
      readJsonBody(request, (bodyError, data) => {
        if (bodyError) {
          sendJson({ error: bodyError.message }, bodyError.statusCode);
          return;
        }
        try {
          sendJson(store.createProject(data), 201);
        } catch (error) {
          fail(error);
        }
      });
      return true;
    }

    const projectMatch = pathname.match(/^\/api\/tm\/projects\/([^/]+)$/);
    if (projectMatch && request.method === 'GET') {
      try {
        const project = store.getProject(projectMatch[1]);
        if (project) sendJson(project);
        else sendJson({ error: '프로젝트를 찾을 수 없습니다.' }, 404);
      } catch (error) {
        fail(error);
      }
      return true;
    }

    // 프로젝트에 사진 넣기. POST는 201로 답합니다(이미 있는 것을 그대로 돌려줄 때도).
    const samplesMatch = pathname.match(/^\/api\/tm\/projects\/([^/]+)\/samples$/);
    if (samplesMatch && request.method === 'POST') {
      readJsonBody(request, (bodyError, data) => {
        if (bodyError) {
          sendJson({ error: bodyError.message }, bodyError.statusCode);
          return;
        }
        try {
          sendJson(store.addSample(samplesMatch[1], data), 201);
        } catch (error) {
          fail(error);
        }
      });
      return true;
    }

    // 프로젝트에서 사진 빼기. 바뀐 프로젝트를 돌려줍니다.
    const sampleMatch = pathname.match(/^\/api\/tm\/projects\/([^/]+)\/samples\/([^/]+)$/);
    if (sampleMatch && request.method === 'DELETE') {
      try {
        sendJson(store.removeSample(sampleMatch[1], sampleMatch[2]));
      } catch (error) {
        fail(error);
      }
      return true;
    }

    // 제공 사진 목록. 사진 저장소를 읽지 못하면 images는 빈 목록이고 error에 이유를 넣습니다(200).
    if (pathname === '/api/tm/catalog' && request.method === 'GET') {
      try {
        sendJson(catalog.catalogResponse());
      } catch (error) {
        fail(error);
      }
      return true;
    }

    // 사진 파일(해시로 찾음). 브라우저가 기억해도 되게 Cache-Control: private, max-age=3600으로 보냅니다.
    const imageMatch = pathname.match(/^\/api\/tm\/images\/([^/]+)$/);
    if (imageMatch && request.method === 'GET') {
      try {
        const image = catalog.readImageByHash(imageMatch[1]) || store.readStoredImage(imageMatch[1]);
        if (!image) {
          sendJson({ error: 'Not found' }, 404);
          return true;
        }
        response.writeHead(200, {
          'Content-Type': image.mimeType,
          'Content-Length': image.data.length,
          'Cache-Control': 'private, max-age=3600'
        });
        response.end(image.data);
      } catch (error) {
        fail(error);
      }
      return true;
    }

    // 이 파일에 아직 없는 /api/tm/ 주소와 정해진 방식이 아닌 요청은 server.js가 "없는 데이터 주소입니다."(404)로 답합니다.
    return false;
  };
}

module.exports = { createTeachableStore, createTeachableRoutes, resolveTmRoot, TeachableError, TRACKS, DEFAULT_TM_ROOT };
