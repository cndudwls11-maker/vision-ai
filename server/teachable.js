'use strict';

// 모델 학습 자료(프로젝트, 사진, 모델 버전, 적용 모델, 사건별 예측)를 이 PC에 저장하고 /api/tm/ 데이터 주소로 돌려주는 서버 코드입니다.
// server.js와 섞지 않고 이 파일에 둡니다. 지금은 학습 프로젝트(만들기, 목록, 하나 읽기)와 제공 사진(목록, 파일 보내기)이 있고,
// 프로젝트에 사진 넣기·빼기, 학습한 모델과 가져온 모델의 버전 저장과 모델 파일 보내기, 분류마다 적용 모델 저장(active.json),
// 사건별 모델 예측 저장(predictions/사건 번호.json)과 돌려주기가 있습니다. 화면에서 예측하는 일은 뒤 번호에서 더합니다.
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
// 사건 번호는 예측 파일 이름(predictions/사건 번호.json)이 되므로 폴더를 벗어나는 글자가 없는 모양만 씁니다.
const RECORD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// 모델 버전 저장 규칙. letterbox224는 전체 사진 여백 맞춤, tm-center-crop은 공식 TM 중앙 자르기입니다.
const PREPROCESSING = ['letterbox224', 'tm-center-crop'];
const BASE_MODEL = 'mobilenet_v2_0.35';
const MAX_WEIGHTS_SIZE = 12 * 1024 * 1024;
const BYTES_PER_DTYPE = { float32: 4, int32: 4, bool: 1 };
const VERSION_FILES = {
  'model.json': 'application/json; charset=utf-8',
  'metadata.json': 'application/json; charset=utf-8',
  'weights.bin': 'application/octet-stream'
};

// 모델 구조의 출력 수: modelTopology.config.layers의 마지막 층을 보고, 그 층 안에 다시 config.layers가 있으면
// 그 안의 마지막 층의 config.units를 씁니다. 층 목록이 없거나 units가 숫자가 아니면 null입니다.
function outputUnits(topology) {
  const layers = topology && topology.config && topology.config.layers;
  if (!Array.isArray(layers) || layers.length === 0) return null;
  let last = layers[layers.length - 1];
  const inner = last && last.config && last.config.layers;
  if (Array.isArray(inner)) {
    if (inner.length === 0) return null;
    last = inner[inner.length - 1];
  }
  const units = last && last.config && last.config.units;
  return Number.isInteger(units) ? units : null;
}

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
  const versionsDir = path.join(root, 'versions');
  const activeFile = path.join(root, 'active.json');
  const predictionsDir = path.join(root, 'predictions');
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

    // 모델을 새 버전으로 저장하고 버전 항목을 돌려줍니다. 이전 버전은 덮어쓰지 않습니다.
    // 받는 것: modelTopology, weightSpecs, weights(base64), metadata, preprocessing, base_model, parameters, validation, sample_hashes, source.
    // source가 "import"이면 공식 Teachable Machine에서 가져온 모델입니다. 가져온 모델은 sample_hashes 검사와 base_model 검사를 하지 않고,
    // 지금 프로젝트 사진 목록을 버전의 samples로 남깁니다(가져왔을 때의 기록일 뿐 그 모델이 학습한 사진이 아닙니다).
    // 화면은 base_model, parameters, validation을 보내지 않으므로 parameters와 validation은 null로 저장하고 base_model은 넣지 않습니다.
    addVersion(projectId, data) {
      const project = this.getProject(projectId);
      if (!project) throw new TeachableError('프로젝트를 찾을 수 없습니다.', 404);
      const body = data && typeof data === 'object' ? data : {};
      if (body.source !== undefined && body.source !== 'trained' && body.source !== 'import') {
        throw new TeachableError('모델 저장 방식을 확인해 주세요.');
      }
      const imported = body.source === 'import';

      const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
      if (!isObject(body.modelTopology) || !Array.isArray(body.weightSpecs) || typeof body.weights !== 'string' || body.weights === '' || !isObject(body.metadata)) {
        throw new TeachableError('모델 파일이 올바르지 않습니다.');
      }
      if (!PREPROCESSING.includes(body.preprocessing)) throw new TeachableError('모델 입력 변환을 확인해 주세요.');
      if (!imported && body.base_model !== BASE_MODEL) throw new TeachableError('학습 기초 모델을 확인해 주세요.');

      const labels = body.metadata.labels;
      if (
        !Array.isArray(labels) ||
        labels.length !== project.classes.length ||
        new Set(labels).size !== labels.length ||
        !labels.every((label) => project.classes.includes(label))
      ) {
        throw new TeachableError('모델의 클래스가 프로젝트와 다릅니다.');
      }

      const units = outputUnits(body.modelTopology);
      if (units === null) throw new TeachableError('지원하지 않는 모델 구조입니다.');
      if (units !== project.classes.length) throw new TeachableError('모델 출력과 클래스가 다릅니다.');

      const weights = Buffer.from(body.weights, 'base64');
      if (weights.length > MAX_WEIGHTS_SIZE) throw new TeachableError('모델 가중치 크기가 올바르지 않습니다.');
      let expected = 0;
      for (const spec of body.weightSpecs) {
        const bytes = spec && BYTES_PER_DTYPE[spec.dtype];
        if (!bytes) throw new TeachableError('지원하지 않는 가중치입니다.');
        if (!Array.isArray(spec.shape) || !spec.shape.every((n) => Number.isInteger(n) && n >= 0)) throw new TeachableError('가중치 파일이 불완전합니다.');
        expected += spec.shape.reduce((product, n) => product * n, 1) * bytes;
      }
      if (weights.length !== expected) throw new TeachableError('가중치 파일이 불완전합니다.');

      if (!imported) {
        const current = project.samples.map((sample) => sample.sha256).sort();
        const sent = Array.isArray(body.sample_hashes) ? [...body.sample_hashes].sort() : null;
        if (!sent || sent.length !== current.length || sent.some((hash, index) => hash !== current[index])) {
          throw new TeachableError('학습 중 사진 구성이 바뀌었습니다. 프로젝트를 다시 확인해 주세요.');
        }
      }

      const parameters = !imported && isObject(body.parameters)
        ? { epochs: body.parameters.epochs, batchSize: body.parameters.batchSize, learningRate: body.parameters.learningRate }
        : null;
      const id = randomUUID();
      const version = {
        id,
        project_id: project.id,
        track: project.track,
        number: project.versions.reduce((max, item) => Math.max(max, Number(item.number) || 0), 0) + 1,
        labels: [...labels],
        preprocessing: body.preprocessing,
        created_at: new Date().toISOString(),
        samples: project.samples.map((sample) => ({ sha256: sample.sha256, label: sample.label, split: sample.split })),
        source: imported ? 'import' : 'trained',
        parameters,
        validation: !imported && isObject(body.validation) ? body.validation : null
      };
      // 기초 모델은 학습한 모델에만 적습니다.
      if (!imported) version.base_model = BASE_MODEL;
      const modelJson = {
        modelTopology: body.modelTopology,
        format: 'layers-model',
        generatedBy: 'vision-risk-local',
        convertedBy: null,
        weightsManifest: [{ paths: ['weights.bin'], weights: body.weightSpecs }]
      };
      const metadataJson = { ...body.metadata, labels: [...labels], imageSize: 224, userMetadata: { preprocessing: body.preprocessing } };

      // 모델 파일 세 개를 버전 폴더에 저장한 뒤 프로젝트에 버전을 더합니다. 중간에 실패하면 만든 폴더를 지웁니다.
      const dir = path.join(versionsDir, id);
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'model.json'), JSON.stringify(modelJson), 'utf8');
        fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify(metadataJson), 'utf8');
        fs.writeFileSync(path.join(dir, 'weights.bin'), weights);
        project.versions.push(version);
        writeProject(project);
      } catch (error) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw error;
      }
      return version;
    },

    // 적용 모델: 분류(track)마다 사건 분류에 쓰는 버전 항목. { quality: 버전, safety: 버전 }이고 적용한 적이 없으면 {}입니다.
    readActive() {
      try {
        const data = JSON.parse(fs.readFileSync(activeFile, 'utf8'));
        const active = {};
        for (const track of Object.keys(TRACKS)) {
          if (data && data[track] && typeof data[track] === 'object') active[track] = data[track];
        }
        return active;
      } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return {};
        throw error;
      }
    },

    // {"id": 버전 ID}로 받은 버전을 그 분류(track)의 적용 모델로 저장하고 그 버전 항목을 돌려줍니다.
    // 다른 분류의 적용 모델은 그대로 둡니다. 없는 버전(모델 파일이 없는 버전 포함)이면 "저장된 모델을 찾을 수 없습니다."입니다.
    setActive(data) {
      const id = data && typeof data === 'object' ? data.id : undefined;
      const version = this.findVersion(id);
      if (!version || !Object.hasOwn(TRACKS, version.track) || !this.readVersionFile(id, 'model.json')) {
        throw new TeachableError('저장된 모델을 찾을 수 없습니다.');
      }
      const active = this.readActive();
      active[version.track] = version;
      fs.mkdirSync(root, { recursive: true });
      const temporary = `${activeFile}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify(active, null, 2), 'utf8');
        fs.renameSync(temporary, activeFile);
      } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
      }
      return version;
    },

    // 저장된 버전 항목 하나를 모든 프로젝트에서 찾습니다. 없으면 null입니다.
    findVersion(id) {
      if (typeof id !== 'string' || !UUID_PATTERN.test(id)) return null;
      for (const project of this.listProjects()) {
        const version = (project.versions || []).find((item) => item && item.id === id);
        if (version) return version;
      }
      return null;
    },

    // 사건 하나의 예측 목록(배열). 없으면 []입니다. 만든 순서(오래된 것부터)입니다. 사건 번호가 안전한 모양이 아니면 []입니다.
    listPredictions(recordId) {
      if (typeof recordId !== 'string' || !RECORD_ID_PATTERN.test(recordId)) return [];
      try {
        const data = JSON.parse(fs.readFileSync(path.join(predictionsDir, `${recordId}.json`), 'utf8'));
        return Array.isArray(data) ? data : [];
      } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return [];
        throw error;
      }
    },

    // 사건 사진 한 장의 모델 예측을 저장하고 저장한 항목을 돌려줍니다.
    // 화면이 보내는 것: record_id, record_version, image_index, image_sha256, model_id, scores.
    // model_number, track, preprocessing은 그 모델 버전에서 채우고 id와 시각은 서버가 정합니다.
    // id는 [사건 번호, 정보 버전, 사진 번호, 사진 해시, 모델 ID] JSON 글자의 SHA-256이라 다섯 값이 같으면 새로 만들지 않고 저장된 것을 돌려줍니다.
    // record는 server.js가 기존 방법(저장소의 get_record)으로 확인한 사건({record_id, category, version, image_count})이고 없으면 null입니다.
    addPrediction(data, record) {
      const body = data && typeof data === 'object' ? data : {};
      const recordId = body.record_id;
      if (typeof recordId !== 'string' || !RECORD_ID_PATTERN.test(recordId) || !record) {
        throw new TeachableError('사건을 확인하지 못했습니다.', 404);
      }
      const version = this.findVersion(body.model_id);
      const index = body.image_index;
      const recordVersion = body.record_version;
      const currentVersion = Number(record.version) || 1;
      const imageCount = Number(record.image_count) || 0;
      if (
        !version ||
        version.track !== record.category ||
        !Number.isSafeInteger(index) || index < 0 || index >= imageCount ||
        !Number.isSafeInteger(recordVersion) || recordVersion < 1 || recordVersion > currentVersion ||
        typeof body.image_sha256 !== 'string' || !SHA256_PATTERN.test(body.image_sha256)
      ) {
        throw new TeachableError('사건과 모델·사진 연결이 올바르지 않습니다.');
      }

      // 점수는 유형마다 하나씩이고 0~1이며 합이 1(±0.01)이어야 합니다.
      const scores = body.scores;
      const labels = Array.isArray(version.labels) ? version.labels : [];
      const scoresShapeOk =
        Array.isArray(scores) &&
        scores.length === labels.length &&
        labels.every((label) => scores.some((item) => item && item.className === label)) &&
        scores.every((item) => item && typeof item === 'object' && Number.isFinite(item.probability) && item.probability >= 0 && item.probability <= 1);
      if (!scoresShapeOk || Math.abs(scores.reduce((sum, item) => sum + item.probability, 0) - 1) > 0.01) {
        throw new TeachableError('클래스별 점수의 합이 올바르지 않습니다.');
      }

      const id = createHash('sha256')
        .update(JSON.stringify([recordId, recordVersion, index, body.image_sha256, version.id]))
        .digest('hex');
      const existing = this.listPredictions(recordId);
      const found = existing.find((item) => item && item.id === id);
      if (found) return found;

      const prediction = {
        id,
        record_id: recordId,
        record_version: recordVersion,
        image_index: index,
        image_sha256: body.image_sha256,
        model_id: version.id,
        model_number: version.number,
        track: version.track,
        preprocessing: version.preprocessing,
        scores: labels.map((label) => {
          const item = scores.find((entry) => entry.className === label);
          return { className: label, probability: item.probability };
        }),
        created_at: new Date().toISOString()
      };
      existing.push(prediction);
      fs.mkdirSync(predictionsDir, { recursive: true });
      const target = path.join(predictionsDir, `${recordId}.json`);
      const temporary = `${target}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify(existing, null, 2), 'utf8');
        fs.renameSync(temporary, target);
      } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
      }
      return prediction;
    },

    // 버전 폴더의 모델 파일(model.json, metadata.json, weights.bin 중 하나). 없으면 null입니다.
    readVersionFile(versionId, name) {
      if (typeof versionId !== 'string' || !UUID_PATTERN.test(versionId) || !Object.hasOwn(VERSION_FILES, name)) return null;
      try {
        return { data: fs.readFileSync(path.join(versionsDir, versionId, name)), contentType: VERSION_FILES[name] };
      } catch {
        return null;
      }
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
// findRecord(사건 번호)는 server.js가 기존 방법(지금 저장 방식의 get_record)으로 사건을 읽어 주는 함수입니다.
// 사건이 있으면 {record_id, category, version, image_count}, 없으면 null로 풀립니다.
function createTeachableRoutes({ store, catalog, readJsonBody, findRecord }) {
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

    // 학습한 모델을 새 버전으로 저장합니다. POST는 201로 답하고 버전 항목을 돌려줍니다.
    const versionsMatch = pathname.match(/^\/api\/tm\/projects\/([^/]+)\/versions$/);
    if (versionsMatch && request.method === 'POST') {
      readJsonBody(request, (bodyError, data) => {
        if (bodyError) {
          sendJson({ error: bodyError.message }, bodyError.statusCode);
          return;
        }
        try {
          sendJson(store.addVersion(versionsMatch[1], data), 201);
        } catch (error) {
          fail(error);
        }
      });
      return true;
    }

    // 적용 모델 읽기와 저장. GET은 {"quality": 버전, "safety": 버전}(적용한 적이 없으면 {}), POST는 200으로 답합니다(201이 아닙니다).
    if (pathname === '/api/tm/active' && request.method === 'GET') {
      try {
        sendJson(store.readActive());
      } catch (error) {
        fail(error);
      }
      return true;
    }
    if (pathname === '/api/tm/active' && request.method === 'POST') {
      readJsonBody(request, (bodyError, data) => {
        if (bodyError) {
          sendJson({ error: bodyError.message }, bodyError.statusCode);
          return;
        }
        try {
          sendJson(store.setActive(data), 200);
        } catch (error) {
          fail(error);
        }
      });
      return true;
    }

    // 사건별 모델 예측. GET은 그 사건의 예측 목록(없으면 [])이고, POST는 한 건을 저장해 201로 답합니다
    // (이미 있는 것을 그대로 돌려줄 때도 201). 사건이 있는지는 저장소의 get_record로 확인합니다.
    if (pathname === '/api/tm/predictions' && request.method === 'POST') {
      readJsonBody(request, (bodyError, data) => {
        if (bodyError) {
          sendJson({ error: bodyError.message }, bodyError.statusCode);
          return;
        }
        const recordId = data && typeof data === 'object' && typeof data.record_id === 'string' ? data.record_id : '';
        Promise.resolve(recordId ? findRecord(recordId) : null)
          .then((record) => sendJson(store.addPrediction(data, record), 201))
          .catch(fail);
      });
      return true;
    }
    const predictionsMatch = pathname.match(/^\/api\/tm\/predictions\/([^/]+)$/);
    if (predictionsMatch && request.method === 'GET') {
      try {
        sendJson(store.listPredictions(predictionsMatch[1]));
      } catch (error) {
        fail(error);
      }
      return true;
    }

    // 저장한 모델 파일 다시 보내기. 브라우저는 이 주소로 모델을 다시 불러옵니다. 없으면 404와 {"error": "Not found"}입니다.
    const filesMatch = pathname.match(/^\/api\/tm\/files\/([^/]+)\/([^/]+)$/);
    if (filesMatch && request.method === 'GET') {
      try {
        const file = store.readVersionFile(filesMatch[1], filesMatch[2]);
        if (!file) {
          sendJson({ error: 'Not found' }, 404);
          return true;
        }
        response.writeHead(200, {
          'Content-Type': file.contentType,
          'Content-Length': file.data.length,
          'Cache-Control': 'no-store'
        });
        response.end(file.data);
      } catch (error) {
        fail(error);
      }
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
