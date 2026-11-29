// 모델 학습 화면(#training)의 화면 코드. app.js와 섞지 않고 이 파일 하나에 둡니다.
// app.js가 #training 화면을 그릴 때 renderTrainingScreen(자리)를 부릅니다. 서버 요청은 app.js의 공통 함수 api()를 거칩니다.
// 지금은 학습 프로젝트 고르기·만들기, 안내 줄, "1. 사진 준비"의 유형 칸과 제공 사진 분류 목록이 있습니다.
// 제공 사진은 유형을 고르면 프로젝트에 넣고, 다른 유형으로 바꾸면 옮기고, "유형 선택"으로 되돌리면 뺍니다.
// 유형 칸에서는 사진 용도를 고르고, 내 PC 사진을 직접 추가하고, 넣은 사진을 보고 뺍니다.
// "2. 학습·검증"에는 "모델 학습" 단추와 "고급 학습 설정"이 있고, 누르면 학습 전 검사(설정 범위, 유형별 사진 장수)를 한 뒤
// 이 브라우저 안에서 Train 사진으로 학습하며 진행 문구를 안내 줄에 보여 줍니다. 끝나면 "학습을 마쳤습니다."만 보여 줍니다.
// 검증·저장과 "3. 모델 비교·적용"의 내용은 뒤 번호에서 더합니다.
const TRAINING_SECTIONS = [
  { id: 'training-photos-title', title: '1. 사진 준비' },
  { id: 'training-train-title', title: '2. 학습·검증' },
  { id: 'training-compare-title', title: '3. 모델 비교·적용' }
];
const TRAINING_CREATE_BUTTONS = [
  { track: 'quality', label: '택배 발송 프로젝트 만들기' },
  { track: 'safety', label: '산업안전 프로젝트 만들기' }
];
const TRAINING_GUIDE_START = '프로젝트를 선택하거나 새로 만들어 주세요.';

// 고른 프로젝트와 안내 줄은 브라우저 메모리에만 둡니다. 새로고침하면 처음으로 돌아갑니다.
const trainingState = {
  projects: [],
  selectedId: '',
  guide: TRAINING_GUIDE_START,
  busy: false,
  // 제공 사진 목록(GET /api/tm/catalog)은 처음 열 때 한 번 받아 둡니다. status: idle, loading, ready, error
  catalog: { status: 'idle', images: [], error: null },
  // 열려 있는 제공 사진 분류 목록: '' 또는 'train' 또는 'val'. 한 번에 한 목록만 엽니다.
  openList: '',
  // 유형을 바꾸는 작업이 진행되는 동안 고른 값을 그대로 보여 주고, 끝난 뒤 고르던 칸으로 포커스를 돌려줍니다.
  pendingPhoto: null,
  focusPhoto: '',
  // 유형 칸의 "사진 용도" 고르기 값(프로젝트·유형마다). 처음은 train입니다.
  splitChoice: {},
  // "고급 학습 설정" 입력 값(글자 그대로). 처음 값은 학습 회차 50, 배치 크기 16, 학습률 0.001입니다.
  settings: { epochs: '50', batchSize: '16', learningRate: '0.001' }
};
const TRAINING_MAX_UPLOAD = 2 * 1024 * 1024;
// 학습 설정 범위: 학습 회차 1~500, 배치 크기 1~128(둘 다 정수), 학습률 0.00001~0.1
const TRAINING_SETTINGS = [
  { key: 'epochs', label: '학습 회차', min: 1, max: 500, integer: true, step: '1' },
  { key: 'batchSize', label: '배치 크기', min: 1, max: 128, integer: true, step: '1' },
  { key: 'learningRate', label: '학습률', min: 0.00001, max: 0.1, integer: false, step: 'any' }
];
const TRAINING_SPLIT_BUTTONS = [
  { split: 'train', label: '제공 Train 사진 분류' },
  { split: 'val', label: '제공 Val 사진 분류' }
];

function trainingProjectLabel(project) {
  return `${project.name} · ${String(project.id).slice(0, 8)}`;
}

function trainingSelectedProject() {
  return trainingState.projects.find((project) => project.id === trainingState.selectedId) || null;
}

// 다시 그려도 보던 자리(스크롤)와 펼쳐 둔 접기 칸(data-keep-open)을 그대로 둡니다.
function trainingCaptureView(container) {
  const open = new Set([...container.querySelectorAll('details[data-keep-open][open]')].map((node) => node.dataset.keepOpen));
  const grid = container.querySelector('.training-catalog-grid');
  return { scrollX: window.scrollX, scrollY: window.scrollY, open, gridTop: grid ? grid.scrollTop : 0 };
}

function trainingRestoreView(container, view) {
  container.querySelectorAll('details[data-keep-open]').forEach((node) => {
    if (view.open.has(node.dataset.keepOpen)) node.open = true;
  });
  window.scrollTo(view.scrollX, view.scrollY);
  const grid = container.querySelector('.training-catalog-grid');
  if (grid) grid.scrollTop = view.gridTop;
  // 고르던 칸을 그대로 둡니다. 작업이 끝나 잠금이 풀린 뒤에 포커스를 돌려줍니다.
  if (trainingState.focusPhoto && !trainingState.busy) {
    const target = [...container.querySelectorAll('select[data-photo]')].find((node) => node.dataset.photo === trainingState.focusPhoto);
    if (target) target.focus({ preventScroll: true });
    trainingState.focusPhoto = '';
  }
}

function trainingEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// 프로젝트에 이미 넣은 사진 중 이 제공 사진(같은 해시, 같은 용도)의 유형 이름. 없으면 ''입니다.
function trainingSampleLabel(project, image) {
  const sample = (project.samples || []).find((item) => item.sha256 === image.sha256 && item.split === image.split);
  return sample ? sample.label : '';
}

// 유형마다 넣은 사진 장수. 프로젝트 사진 목록(samples)에서 셉니다.
function trainingCount(project, label, split) {
  return (project.samples || []).filter((item) => item.label === label && item.split === split).length;
}

// 제공 사진 목록을 처음 열 때 한 번 받아 둡니다. 못 받으면 목록 자리에 이유를 보여 주고 머리말과 안내 줄은 건드리지 않습니다.
async function trainingLoadCatalog() {
  if (trainingState.catalog.status === 'loading' || trainingState.catalog.status === 'ready') return;
  trainingState.catalog = { status: 'loading', images: [], error: null };
  trainingDraw();
  try {
    const data = await api('/api/tm/catalog');
    trainingState.catalog = { status: 'ready', images: Array.isArray(data.images) ? data.images : [], error: data.error || null };
  } catch (error) {
    trainingState.catalog = { status: 'error', images: [], error: error.message };
  }
  trainingDraw();
}

function trainingToggleList(split) {
  trainingState.openList = trainingState.openList === split ? '' : split;
  trainingDraw();
  if (trainingState.openList) trainingLoadCatalog();
}

// 제공 사진의 유형을 정합니다. 유형을 고르면 그 유형·그 용도로 넣고, 다른 유형으로 바꾸면 먼저 빼고 새 유형으로 다시 넣고,
// "유형 선택"으로 되돌리면 뺍니다. 진행되는 동안 화면을 잠그고 끝나면 프로젝트를 다시 받아 그립니다.
async function trainingSetPhotoLabel(projectId, image, number, label) {
  if (trainingState.busy) return;
  const project = trainingState.projects.find((item) => item.id === projectId);
  if (!project) return;
  const current = (project.samples || []).find((sample) => sample.sha256 === image.sha256 && sample.split === image.split);
  if ((current ? current.label : '') === label) return;
  const name = `제공 사진 ${number}`;
  const base = `/api/tm/projects/${encodeURIComponent(projectId)}/samples`;
  trainingState.busy = true;
  trainingState.pendingPhoto = { sha256: image.sha256, label };
  trainingState.focusPhoto = image.sha256;
  trainingDraw();
  let failed = false;
  try {
    if (current) await api(`${base}/${encodeURIComponent(current.id)}`, { method: 'DELETE' });
    if (label) {
      await api(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pack_id: image.image_id, label, split: image.split })
      });
    }
    trainingState.guide = label ? `${name}: ${label} 유형으로 넣었습니다.` : `${name}: 분류에서 뺐습니다.`;
  } catch (error) {
    failed = true;
    trainingFail(error);
  } finally {
    trainingState.pendingPhoto = null;
    try {
      await trainingLoadProjects();
    } catch (error) {
      if (!failed) trainingFail(error);
    }
    trainingState.busy = false;
    trainingDraw();
  }
}

// 제공 사진 분류 목록: 맨 위에 "분류한 사진 x / y장", 그 아래 서버가 보낸 순서대로 사진마다 "제공 사진 N", 사진, 유형 고르기 칸입니다.
function trainingCatalogList(project, split, locked) {
  const box = trainingEl('div', 'training-catalog');
  const catalog = trainingState.catalog;
  if (catalog.status === 'loading' || catalog.status === 'idle') {
    box.append(trainingEl('p', 'training-catalog-note', '제공 사진을 불러오고 있어요.'));
    return box;
  }
  const images = catalog.images.filter((image) => image.track === project.track && image.split === split);
  if (images.length === 0) {
    box.append(trainingEl('p', 'training-catalog-note', catalog.error || '승인된 제공 사진이 없습니다.'));
    return box;
  }
  const classified = images.filter((image) => trainingSampleLabel(project, image)).length;
  box.append(trainingEl('p', 'training-catalog-count', `분류한 사진 ${classified} / ${images.length}장`));
  const grid = trainingEl('div', 'training-catalog-grid');
  images.forEach((image, index) => {
    const item = trainingEl('figure', 'training-catalog-item');
    const name = `제공 사진 ${index + 1}`;
    const picture = document.createElement('img');
    picture.src = `/api/tm/images/${encodeURIComponent(image.sha256)}`;
    picture.alt = name;
    picture.loading = 'lazy';
    const caption = trainingEl('figcaption', '', name);
    const select = document.createElement('select');
    select.setAttribute('aria-label', `${name} 유형 선택`);
    select.disabled = locked;
    select.dataset.photo = image.sha256;
    const first = document.createElement('option');
    first.value = '';
    first.textContent = '유형 선택';
    select.append(first);
    for (const label of project.classes) {
      const option = document.createElement('option');
      option.value = label;
      option.textContent = label;
      select.append(option);
    }
    const pending = trainingState.pendingPhoto;
    select.value = pending && pending.sha256 === image.sha256 ? pending.label : trainingSampleLabel(project, image);
    select.addEventListener('change', () => trainingSetPhotoLabel(project.id, image, index + 1, select.value));
    item.append(picture, caption, select);
    grid.append(item);
  });
  box.append(grid);
  return box;
}

// "1. 사진 준비" 구역의 내용: 안내, 제공 사진 분류 목록 단추와 열린 목록, 유형 칸(유형마다 Train·Val 장수)
function trainingPhotoPrep(project, locked) {
  const wrap = trainingEl('div', 'training-step-body');
  wrap.append(trainingEl('p', 'training-step-note', '제공 사진에는 유형이 없으므로 직접 분류합니다.'));

  const toggles = trainingEl('div', 'training-split-actions');
  for (const { split, label } of TRAINING_SPLIT_BUTTONS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'home-button';
    button.textContent = label;
    button.disabled = locked;
    button.setAttribute('aria-expanded', String(trainingState.openList === split));
    if (trainingState.openList === split) button.classList.add('active');
    button.addEventListener('click', () => trainingToggleList(split));
    toggles.append(button);
  }
  wrap.append(toggles);
  if (trainingState.openList) wrap.append(trainingCatalogList(project, trainingState.openList, locked));

  const classes = trainingEl('div', 'training-classes');
  for (const label of project.classes) classes.append(trainingClassCard(project, label, locked));
  wrap.append(classes);
  return wrap;
}

// 유형 칸: 유형 이름, "Train n장 · Val m장", "사진 용도" 고르기, "직접 사진 추가" 파일 칸, 접히는 "사진 배치·제거"
function trainingClassCard(project, label, locked) {
  const card = trainingEl('div', 'training-class');
  card.append(
    trainingEl('strong', '', label),
    trainingEl('span', '', `Train ${trainingCount(project, label, 'train')}장 · Val ${trainingCount(project, label, 'val')}장`)
  );

  const key = `${project.id}:${label}`;
  const splitId = `training-split-${project.id}-${project.classes.indexOf(label)}`;
  const splitField = trainingEl('div', 'training-class-field');
  const splitLabel = trainingEl('label', '', '사진 용도');
  splitLabel.htmlFor = splitId;
  const splitSelect = document.createElement('select');
  splitSelect.id = splitId;
  splitSelect.disabled = locked;
  for (const [value, text] of [['train', 'Train · 학습'], ['val', 'Val · 검증']]) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = text;
    splitSelect.append(option);
  }
  splitSelect.value = trainingState.splitChoice[key] || 'train';
  splitSelect.addEventListener('change', () => { trainingState.splitChoice[key] = splitSelect.value; });
  splitField.append(splitLabel, splitSelect);

  const fileId = `training-file-${project.id}-${project.classes.indexOf(label)}`;
  const fileField = trainingEl('div', 'training-class-field');
  const fileLabel = trainingEl('label', '', '직접 사진 추가');
  fileLabel.htmlFor = fileId;
  const fileInput = document.createElement('input');
  fileInput.id = fileId;
  fileInput.type = 'file';
  fileInput.accept = 'image/png,image/jpeg';
  fileInput.multiple = true;
  fileInput.disabled = locked;
  fileInput.addEventListener('change', () => {
    const files = [...fileInput.files];
    if (files.length) trainingAddFiles(project.id, label, trainingState.splitChoice[key] || 'train', files);
  });
  fileField.append(fileLabel, fileInput);

  // 접히는 "사진 배치·제거": 이 유형에 넣은 사진과 용도(train/val), "제거" 단추
  const placed = (project.samples || []).filter((sample) => sample.label === label);
  const details = document.createElement('details');
  details.className = 'training-placed';
  details.dataset.keepOpen = `placed:${key}`;
  details.append(trainingEl('summary', '', '사진 배치·제거'));
  if (placed.length === 0) {
    details.append(trainingEl('p', 'training-catalog-note', '넣은 사진이 없습니다.'));
  } else {
    const list = trainingEl('ul', 'training-placed-list');
    for (const sample of placed) {
      const row = trainingEl('li', 'training-placed-item');
      const picture = document.createElement('img');
      picture.src = `/api/tm/images/${encodeURIComponent(sample.sha256)}`;
      picture.alt = '';
      picture.loading = 'lazy';
      const source = sample.source && sample.source.id ? `제공 ${sample.source.id}` : (sample.source && sample.source.filename) || '직접 추가';
      const info = trainingEl('span', 'training-placed-info', `${source} · ${sample.split}`);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'home-button';
      remove.textContent = '제거';
      remove.disabled = locked;
      remove.addEventListener('click', () => trainingRemoveSample(project.id, sample.id));
      row.append(picture, info, remove);
      list.append(row);
    }
    details.append(list);
  }
  card.append(splitField, fileField, details);
  return card;
}

// 학습 설정 값이 범위 안인지 봅니다. 범위를 벗어나거나 숫자가 아니면 false입니다.
function trainingSettingsValid() {
  return TRAINING_SETTINGS.every(({ key, min, max, integer }) => {
    const text = String(trainingState.settings[key]).trim();
    if (text === '') return false;
    const value = Number(text);
    return Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value));
  });
}

// "모델 학습" 단추를 눌렀을 때의 검사. 통과하면 null, 아니면 보여 줄 문구를 돌려줍니다.
// 설정 범위를 먼저 보고(작업을 시작하기 전이라 앞말을 붙이지 않음), 통과하면 사진 장수를 봅니다(작업 안의 오류라 "완료하지 못했습니다. "를 붙임).
function trainingPreflight(project) {
  if (!trainingSettingsValid()) return '학습 설정 범위를 확인해 주세요.';
  const samples = project.samples || [];
  if (project.classes.some((label) => samples.filter((s) => s.label === label && s.split === 'train').length < 2)) {
    return '완료하지 못했습니다. 모든 유형에 Train 사진을 최소 2장씩 준비해 주세요.';
  }
  if (!samples.some((sample) => sample.split === 'val')) {
    return '완료하지 못했습니다. 학습에 쓰지 않은 Val 사진도 준비해 주세요.';
  }
  return null;
}

// 진행 문구는 화면을 다시 그리지 않고 안내 줄의 글자만 바꿉니다(회차마다 그리면 무겁고 보던 자리가 흔들립니다).
function trainingSetGuide(text) {
  trainingState.guide = text;
  const node = app.querySelector('.training-guide');
  if (node) node.textContent = text;
}

const TRAINING_RUNTIME_MISSING = '학습 파일이 없습니다. 터미널에서 npm.cmd run setup:tm(macOS: npm run setup:tm)을 실행한 뒤 페이지를 새로 고쳐 주세요.';
const TRAINING_BASE_MODEL_MISSING = '학습 기초 모델 파일이 없습니다. 터미널에서 npm.cmd run setup:tm(macOS: npm run setup:tm)을 다시 실행한 뒤 페이지를 새로 고쳐 주세요.';
const TRAINING_IMAGE_SIZE = 224;

// /vendor/tm/runtime.js를 불러옵니다(window.tf, window.tmImage). 이미 불러왔으면 다시 받지 않습니다.
function trainingLoadRuntime() {
  if (window.tf && window.tmImage) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/vendor/tm/runtime.js';
    script.onload = () => (window.tf && window.tmImage ? resolve() : reject(new Error(TRAINING_RUNTIME_MISSING)));
    script.onerror = () => {
      script.remove();
      reject(new Error(TRAINING_RUNTIME_MISSING));
    };
    document.head.append(script);
  });
}

// 학습 사진을 입력 그림으로 만듭니다("전체 사진 여백 맞춤"): 224×224 흰 바탕에 비율을 지키며 잘라 내지 않고 통째로 넣습니다.
async function trainingLoadInput(sha256) {
  const picture = new Image();
  await new Promise((resolve, reject) => {
    picture.onload = resolve;
    picture.onerror = () => reject(new Error('학습 사진을 불러오지 못했습니다.'));
    picture.src = `/api/tm/images/${encodeURIComponent(sha256)}`;
  });
  const width = picture.naturalWidth;
  const height = picture.naturalHeight;
  if (!width || !height) throw new Error('학습 사진을 불러오지 못했습니다.');
  const canvas = document.createElement('canvas');
  canvas.width = TRAINING_IMAGE_SIZE;
  canvas.height = TRAINING_IMAGE_SIZE;
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, TRAINING_IMAGE_SIZE, TRAINING_IMAGE_SIZE);
  const scale = Math.min(TRAINING_IMAGE_SIZE / width, TRAINING_IMAGE_SIZE / height);
  const drawWidth = Math.max(1, Math.round(width * scale));
  const drawHeight = Math.max(1, Math.round(height * scale));
  context.drawImage(picture, Math.round((TRAINING_IMAGE_SIZE - drawWidth) / 2), Math.round((TRAINING_IMAGE_SIZE - drawHeight) / 2), drawWidth, drawHeight);
  return canvas;
}

// 유형의 Train 사진이 n장이고 가장 많은 유형이 max장이면 k번째 사진(0부터)은 floor(max / n)번 넣고, k가 max % n보다 작으면 한 번 더 넣습니다.
function trainingRepeatCount(n, max, k) {
  return Math.floor(max / n) + (k < max % n ? 1 : 0);
}

// 브라우저 안에서 Train 사진으로 학습합니다. 검증과 저장은 다음 번호에서 더하므로 지금은 학습이 끝나면 모델을 정리합니다.
async function trainingRun(project, settings) {
  const labels = project.classes.slice();
  const trainSamples = (project.samples || []).filter((sample) => sample.split === 'train');
  const counts = labels.map((label) => trainSamples.filter((sample) => sample.label === label).length);
  const max = Math.max(...counts);

  trainingSetGuide('학습 파일을 준비하고 있어요.');
  await trainingLoadRuntime();
  let trainer;
  try {
    trainer = await window.tmImage.createTeachable(
      { labels },
      { version: 2, checkpointUrl: '/vendor/tm-v2/model.json', trainingLayer: 'out_relu' }
    );
  } catch (error) {
    if (String(error && error.message ? error.message : error).includes('status code 404')) throw new Error(TRAINING_BASE_MODEL_MISSING);
    throw error;
  }
  try {
    trainer.setLabels(labels);

    // 사진 넣기: 진행 수는 반복해 넣기 전의 Train 사진 수로 셉니다.
    let done = 0;
    trainingSetGuide(`학습 사진 준비 0/${trainSamples.length}장`);
    for (let labelIndex = 0; labelIndex < labels.length; labelIndex += 1) {
      const photos = trainSamples.filter((sample) => sample.label === labels[labelIndex]);
      for (let k = 0; k < photos.length; k += 1) {
        const input = await trainingLoadInput(photos[k].sha256);
        const times = trainingRepeatCount(photos.length, max, k);
        for (let t = 0; t < times; t += 1) await trainer.addExample(labelIndex, input);
        done += 1;
        trainingSetGuide(`학습 사진 준비 ${done}/${trainSamples.length}장`);
      }
    }

    trainingSetGuide(`학습 중 0/${settings.epochs}회`);
    await trainer.train(
      { epochs: settings.epochs, batchSize: settings.batchSize, learningRate: settings.learningRate, denseUnits: 100 },
      { onEpochEnd: (epoch) => trainingSetGuide(`학습 중 ${epoch + 1}/${settings.epochs}회`) }
    );
  } finally {
    // 다 쓴 모델을 메모리에서 정리합니다. 정리하다 난 예외는 무시합니다.
    try {
      trainer.dispose();
    } catch {
      // 무시
    }
  }
}

// "모델 학습" 단추를 누르면 학습 전 검사를 하고, 통과하면 이 브라우저 안에서 Train 사진으로 학습합니다.
// 학습하는 동안 화면을 잠그고, 끝나면 "학습을 마쳤습니다."를 보여 줍니다(검증과 저장은 다음 번호).
async function trainingStart() {
  if (trainingState.busy) return;
  const project = trainingSelectedProject();
  if (!project) return;
  const problem = trainingPreflight(project);
  if (problem) {
    trainingState.guide = problem;
    trainingDraw();
    return;
  }
  const settings = {
    epochs: Number(trainingState.settings.epochs),
    batchSize: Number(trainingState.settings.batchSize),
    learningRate: Number(trainingState.settings.learningRate)
  };
  trainingState.busy = true;
  trainingState.guide = '학습 파일을 준비하고 있어요.';
  trainingDraw();
  let failed = false;
  try {
    await trainingRun(project, settings);
    trainingState.guide = '학습을 마쳤습니다.';
  } catch (error) {
    failed = true;
    trainingFail(error);
  } finally {
    try {
      await trainingLoadProjects();
    } catch (error) {
      if (!failed) trainingFail(error);
    }
    trainingState.busy = false;
    trainingDraw();
  }
}

// "2. 학습·검증" 구역의 내용: "모델 학습" 단추와 접히는 "고급 학습 설정"
function trainingTrainBody(locked) {
  const wrap = trainingEl('div', 'training-step-body');
  const start = document.createElement('button');
  start.type = 'button';
  start.className = 'primary-button training-start';
  start.textContent = '모델 학습';
  start.disabled = locked;
  start.addEventListener('click', trainingStart);
  wrap.append(start);
  wrap.append(
    trainingEl('p', 'training-catalog-note', '다른 페이지로 이동해도 진행됩니다. 새로고침하거나 브라우저를 닫으면 중단됩니다.'),
    trainingEl('p', 'training-catalog-note', '학습하는 동안 이 탭을 화면 앞에 두세요. 다른 탭이나 창으로 옮기면 학습이 멈추거나 아주 느려집니다.')
  );

  const details = document.createElement('details');
  details.className = 'training-settings';
  details.dataset.keepOpen = 'train-settings';
  details.append(trainingEl('summary', '', '고급 학습 설정'));
  const fields = trainingEl('div', 'training-settings-fields');
  for (const { key, label, min, max, step } of TRAINING_SETTINGS) {
    const field = trainingEl('div', 'training-class-field');
    const id = `training-setting-${key}`;
    const text = trainingEl('label', '', label);
    text.htmlFor = id;
    const input = document.createElement('input');
    input.id = id;
    input.type = 'number';
    input.min = String(min);
    input.max = String(max);
    input.step = step;
    input.value = trainingState.settings[key];
    input.disabled = locked;
    input.addEventListener('input', () => { trainingState.settings[key] = input.value; });
    field.append(text, input);
    fields.append(field);
  }
  details.append(fields);
  wrap.append(details);
  return wrap;
}

// 넣은 사진을 프로젝트에서 뺍니다. 사진 파일은 이전 모델의 학습 사진 기록 때문에 지우지 않습니다.
async function trainingRemoveSample(projectId, sampleId) {
  if (trainingState.busy) return;
  trainingState.busy = true;
  trainingDraw();
  let failed = false;
  try {
    await api(`/api/tm/projects/${encodeURIComponent(projectId)}/samples/${encodeURIComponent(sampleId)}`, { method: 'DELETE' });
    trainingState.guide = '현재 학습 목록에서 제거했습니다. 이전 모델의 학습 사진 기록은 보존합니다.';
  } catch (error) {
    failed = true;
    trainingFail(error);
  } finally {
    try {
      await trainingLoadProjects();
    } catch (error) {
      if (!failed) trainingFail(error);
    }
    trainingState.busy = false;
    trainingDraw();
  }
}

function trainingReadAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error || new Error('read failed'));
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.readAsDataURL(file);
  });
}

// 사진 파일을 열어 볼 수 있는지 봅니다(JPG·PNG로 열리지 않으면 false).
async function trainingCanOpen(file) {
  if (typeof createImageBitmap !== 'function') return true;
  try {
    const bitmap = await createImageBitmap(file);
    if (bitmap.close) bitmap.close();
    return true;
  } catch {
    return false;
  }
}

// 내 PC에서 고른 사진을 이 유형·사진 용도로 넣습니다. 2MB가 넘거나 열 수 없는 사진이 하나라도 있으면 아무것도 넣지 않습니다.
async function trainingAddFiles(projectId, label, split, files) {
  if (trainingState.busy) return;
  trainingState.busy = true;
  trainingDraw();
  let failed = false;
  try {
    const photos = [];
    for (const file of files) {
      if (file.size > TRAINING_MAX_UPLOAD) throw new Error('직접 추가하는 사진은 장당 2MB 이하로 준비해 주세요.');
      let base64;
      try {
        base64 = await trainingReadAsBase64(file);
      } catch {
        throw new Error('사진을 읽지 못했습니다. 다른 JPG·PNG로 다시 선택해 주세요.');
      }
      if (!base64 || !(await trainingCanOpen(file))) throw new Error('사진을 읽지 못했습니다. 다른 JPG·PNG로 다시 선택해 주세요.');
      photos.push({ filename: file.name, base64 });
    }
    for (const photo of photos) {
      await api(`/api/tm/projects/${encodeURIComponent(projectId)}/samples`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label, split, filename: photo.filename, base64: photo.base64 })
      });
    }
    trainingState.guide = '사진을 추가했습니다.';
  } catch (error) {
    failed = true;
    trainingFail(error);
  } finally {
    try {
      await trainingLoadProjects();
    } catch (error) {
      if (!failed) trainingFail(error);
    }
    trainingState.busy = false;
    trainingDraw();
  }
}

// 작업이 진행되는 동안 학습 화면의 단추와 입력 칸, 고르기 칸을 모두 잠급니다.
function trainingDraw() {
  const container = app.querySelector('.training-section');
  if (!container) return;
  const view = trainingCaptureView(container);
  const locked = trainingState.busy;

  const heading = document.createElement('div');
  heading.className = 'page-heading';
  const title = document.createElement('h1');
  title.id = 'page-title';
  title.textContent = '모델 학습';
  heading.append(title);

  // 학습 프로젝트 고르기 칸과 만들기 단추
  const controls = document.createElement('div');
  controls.className = 'training-controls';
  const field = document.createElement('div');
  field.className = 'training-project-field';
  const label = document.createElement('label');
  label.htmlFor = 'training-project-select';
  label.textContent = '학습 프로젝트';
  const select = document.createElement('select');
  select.id = 'training-project-select';
  select.disabled = locked;
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = '프로젝트 선택';
  select.append(placeholder);
  for (const project of trainingState.projects) {
    const option = document.createElement('option');
    option.value = project.id;
    option.textContent = trainingProjectLabel(project);
    select.append(option);
  }
  select.value = trainingSelectedProject() ? trainingState.selectedId : '';
  select.addEventListener('change', () => {
    trainingState.selectedId = select.value;
    trainingState.openList = '';
    trainingDraw();
  });
  field.append(label, select);

  const actions = document.createElement('div');
  actions.className = 'training-create-actions';
  for (const { track, label: text } of TRAINING_CREATE_BUTTONS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'home-button';
    button.textContent = text;
    button.disabled = locked;
    button.addEventListener('click', () => trainingCreateProject(track));
    actions.append(button);
  }
  controls.append(field, actions);

  // 진행과 결과, 오류는 팝업 창 대신 이 줄에 보여 줍니다.
  const guide = document.createElement('p');
  guide.className = 'training-guide';
  guide.setAttribute('role', 'status');
  guide.setAttribute('aria-live', 'polite');
  guide.textContent = trainingState.guide;

  const nodes = [heading, controls, guide];
  // 구역은 프로젝트를 골랐을 때만 보입니다.
  if (trainingSelectedProject()) {
    for (const { id, title: text } of TRAINING_SECTIONS) {
      const section = document.createElement('section');
      section.className = 'training-step';
      section.setAttribute('aria-labelledby', id);
      const sectionTitle = document.createElement('h2');
      sectionTitle.id = id;
      sectionTitle.textContent = text;
      section.append(sectionTitle);
      if (id === 'training-photos-title') section.append(trainingPhotoPrep(trainingSelectedProject(), locked));
      if (id === 'training-train-title') section.append(trainingTrainBody(locked));
      nodes.push(section);
    }
  }
  container.replaceChildren(...nodes);
  trainingRestoreView(container, view);
}

// 작업 안에서 난 오류는 문구 앞에 "완료하지 못했습니다. "를 붙여 안내 줄에 보여 줍니다.
function trainingFail(error) {
  trainingState.guide = `완료하지 못했습니다. ${error && error.message ? error.message : error}`;
}

async function trainingLoadProjects() {
  const projects = await api('/api/tm/projects');
  trainingState.projects = Array.isArray(projects) ? projects : [];
  if (trainingState.selectedId && !trainingSelectedProject()) trainingState.selectedId = '';
}

// 새 프로젝트를 만들어 바로 고르고 안내 줄에 "사진을 준비해 주세요."를 보여 줍니다. 진행되는 동안 화면을 잠급니다.
async function trainingCreateProject(track) {
  if (trainingState.busy) return;
  trainingState.busy = true;
  trainingState.guide = '프로젝트를 만들고 있어요.';
  trainingDraw();
  try {
    const project = await api('/api/tm/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track })
    });
    await trainingLoadProjects();
    trainingState.selectedId = project.id;
    trainingState.openList = '';
    trainingState.guide = '사진을 준비해 주세요.';
  } catch (error) {
    trainingFail(error);
  } finally {
    trainingState.busy = false;
    trainingDraw();
  }
}

// app.js가 #training 화면을 그릴 때 부릅니다. 지금 상태로 먼저 그리고, 프로젝트 목록을 받아 와 다시 그립니다.
function renderTrainingScreen(container) {
  if (!container) return;
  trainingDraw();
  if (trainingState.busy) return;
  trainingLoadProjects()
    .catch(trainingFail)
    .finally(() => {
      if (!trainingState.busy) trainingDraw();
    });
}
