// 모델 학습 화면(#training)의 화면 코드. app.js와 섞지 않고 이 파일 하나에 둡니다.
// app.js가 #training 화면을 그릴 때 renderTrainingScreen(자리)를 부릅니다. 서버 요청은 app.js의 공통 함수 api()를 거칩니다.
// 지금은 학습 프로젝트 고르기·만들기, 안내 줄, "1. 사진 준비"의 유형 칸과 제공 사진 분류 목록이 있습니다.
// 제공 사진은 유형을 고르면 프로젝트에 넣고, 다른 유형으로 바꾸면 옮기고, "유형 선택"으로 되돌리면 뺍니다.
// 유형 칸에서는 사진 용도를 고르고, 내 PC 사진을 직접 추가하고, 넣은 사진을 보고 뺍니다.
// "2. 학습·검증"에는 "모델 학습" 단추와 "고급 학습 설정"이 있고, 누르면 학습 전 검사(설정 범위, 유형별 사진 장수)를 한 뒤
// 이 브라우저 안에서 Train 사진으로 학습하며 진행 문구를 안내 줄에 보여 줍니다.
// 학습이 끝나면 Val 사진으로 검증하고, 결과와 함께 새 모델 버전으로 서버에 저장한 뒤 다시 불러와 확인합니다.
// "3. 모델 비교·적용"에는 저장한 버전마다 카드(버전 정보, 검증 정확도, 혼동표, 유형별 결과)가 있습니다.
// 학습하는 동안만 "학습 중단" 단추가 보이고, 학습 상태는 이 파일의 trainingState에 있어 다른 화면에 갔다 와도 이어집니다.
// 카드에는 "이 모델을 사건 분류에 적용"과 "현재 Val로 다시 검증" 단추가 있고, 버전이 둘 이상이면 "같은 Val로 최근 두 모델 비교" 단추가 있습니다.
// 홈의 "모델 학습" 단추 옆에는 분류마다 적용 모델이 연결됐는지 보여 주는 문구가 있습니다(renderHomeModelStatus).
// 화면 끝 "모델 가져오기" 구역에서는 공식 Teachable Machine에서 내보낸 모델 파일 세 개를 "가져온 모델" 버전으로 저장합니다.
const TRAINING_SECTIONS = [
  { id: 'training-photos-title', title: '1. 사진 준비' },
  { id: 'training-train-title', title: '2. 학습·검증' },
  { id: 'training-compare-title', title: '3. 모델 비교·적용' },
  { id: 'training-import-title', title: '모델 가져오기' }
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
  settings: { epochs: '50', batchSize: '16', learningRate: '0.001' },
  // 학습 진행 상태. 다른 화면에 갔다 와도 이어지도록 화면이 아니라 여기에 둡니다.
  // running: 학습·검증·저장이 진행 중인지, phase: prepare(사진 준비) / train(학습) / validate(Val 확인) / save(저장),
  // stopRequested: "학습 중단"을 눌렀는지, trainer: 학습 중인 모델
  running: false,
  phase: '',
  stopRequested: false,
  trainer: null,
  // "현재 Val로 다시 검증"으로 이번에 확인한 결과(버전 ID마다). 저장된 검증 결과는 바꾸지 않고 카드에만 보여 줍니다.
  rechecks: {}
};
// "학습 중단"으로 멈췄을 때 안내 줄에 보여 줄 이유(앞에 "완료하지 못했습니다. "가 붙습니다). 단계마다 다릅니다.
const TRAINING_STOP_MESSAGES = {
  prepare: '학습을 중단했습니다.',
  train: '학습을 중단했습니다. 이전 모델은 유지됩니다.',
  validate: '학습·검증을 중단했습니다. 이전 모델은 유지됩니다.'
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
// "학습 중단"을 누른 뒤에는 진행 문구가 "현재 회차가 끝나면 중단합니다…" 안내를 덮어쓰지 않게 바꾸지 않습니다.
function trainingSetGuide(text) {
  if (trainingState.running && trainingState.stopRequested) return;
  trainingShowGuide(text);
}

function trainingShowGuide(text) {
  trainingState.guide = text;
  const node = app.querySelector('.training-guide');
  if (node) node.textContent = text;
  // 학습 중에 홈에 가 있으면 홈의 모델 상태 자리에도 같은 진행 문구를 보여 줍니다.
  const home = app.querySelector('.home-model-status');
  if (home && trainingState.running) home.textContent = text;
}

// 학습 단계를 바꿉니다. 저장 단계에 들어가면 더는 멈출 수 없으므로 "학습 중단" 단추를 감춥니다.
function trainingSetPhase(phase) {
  trainingState.phase = phase;
  if (phase === 'save') {
    const button = app.querySelector('.training-stop');
    if (button) button.remove();
  }
}

// 중단을 눌렀으면 그 단계에 맞는 문구로 멈춥니다(문구 앞에 "완료하지 못했습니다. "가 붙어 안내 줄에 보입니다).
function trainingCheckStop(phase) {
  if (trainingState.stopRequested) throw new Error(TRAINING_STOP_MESSAGES[phase]);
}

// "학습 중단" 단추: 지금 회차가 끝난 뒤 멈추고 모델은 저장하지 않습니다.
// 학습 모델의 stopTraining을 true로 바꿀 뿐 회차 끝 처리 안에서 그 결과를 기다리지(await) 않습니다.
function trainingStop() {
  if (!trainingState.running || trainingState.stopRequested || trainingState.phase === 'save') return;
  trainingState.stopRequested = true;
  const model = trainingState.trainer && trainingState.trainer.trainingModel;
  if (trainingState.phase === 'train' && model) model.stopTraining = true;
  trainingShowGuide('현재 회차가 끝나면 중단합니다. 모델은 적용하지 않습니다.');
  const button = app.querySelector('.training-stop');
  if (button) button.disabled = true;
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
// 공식 TM 중앙 자르기 모델(preprocessing "tm-center-crop")은 검증·예측할 때 사진을 줄이지 않고 그대로 넣어
// 공식 Teachable Machine처럼 가운데를 정사각형으로 잘라 쓰게 합니다.
async function trainingLoadInput(sha256, preprocessing = 'letterbox224') {
  const picture = new Image();
  await new Promise((resolve, reject) => {
    picture.onload = resolve;
    picture.onerror = () => reject(new Error('학습 사진을 불러오지 못했습니다.'));
    picture.src = `/api/tm/images/${encodeURIComponent(sha256)}`;
  });
  const width = picture.naturalWidth;
  const height = picture.naturalHeight;
  if (!width || !height) throw new Error('학습 사진을 불러오지 못했습니다.');
  if (preprocessing === 'tm-center-crop') return picture;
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

// 다 쓴 모델을 메모리에서 정리합니다. 정리하다 난 예외는 무시합니다.
function trainingDispose(model) {
  try {
    if (model) model.dispose();
  } catch {
    // 무시
  }
}

// Val 사진마다 모델이 고른 유형(가장 높은 점수)과 사용자가 고른 유형을 비교합니다.
// 결과: { total, accuracy, matrix(행: 실제 유형, 열: 모델 예측, 프로젝트 유형 순서), errors: [{sha256, actual, predicted, scores}],
//        val_hashes(정렬), missing_labels(Val 사진이 없는 유형) }. scores는 프로젝트 유형 순서의 점수입니다.
// options.preprocessing: 모델의 입력 방식, options.stoppable: 학습 중 검증이면 "학습 중단"을 눌렀는지 사진마다 봅니다.
async function trainingValidate(model, project, options = {}) {
  const { preprocessing = 'letterbox224', stoppable = false } = options;
  const labels = project.classes.slice();
  const valSamples = (project.samples || []).filter((sample) => sample.split === 'val');
  const matrix = labels.map(() => labels.map(() => 0));
  const errors = [];
  let correct = 0;
  trainingSetGuide(`Val 확인 중 0/${valSamples.length}장`);
  for (let index = 0; index < valSamples.length; index += 1) {
    if (stoppable) trainingCheckStop('validate');
    const sample = valSamples[index];
    const input = await trainingLoadInput(sample.sha256, preprocessing);
    const result = await model.predict(input);
    const scores = labels.map((label) => {
      const found = result.find((item) => item.className === label);
      return found ? found.probability : 0;
    });
    const predictedIndex = scores.indexOf(Math.max(...scores));
    const actualIndex = labels.indexOf(sample.label);
    matrix[actualIndex][predictedIndex] += 1;
    if (predictedIndex === actualIndex) {
      correct += 1;
    } else {
      errors.push({ sha256: sample.sha256, actual: labels[actualIndex], predicted: labels[predictedIndex], scores });
    }
    trainingSetGuide(`Val 확인 중 ${index + 1}/${valSamples.length}장`);
  }
  return {
    total: valSamples.length,
    accuracy: valSamples.length ? correct / valSamples.length : 0,
    matrix,
    errors,
    val_hashes: valSamples.map((sample) => sample.sha256).sort(),
    missing_labels: labels.filter((label) => !valSamples.some((sample) => sample.label === label))
  };
}

// 학습한 모델에서 modelTopology, weightSpecs, weightData를 꺼냅니다.
function trainingExtract(trainer) {
  let artifacts = null;
  return trainer
    .save(
      window.tf.io.withSaveHandler(async (received) => {
        artifacts = received;
        return { modelArtifactsInfo: { dateSaved: new Date(), modelTopologyType: 'JSON' } };
      })
    )
    .then(() => {
      if (!artifacts || !artifacts.modelTopology || !artifacts.weightSpecs || !artifacts.weightData) {
        throw new Error('학습한 모델을 꺼내지 못했습니다.');
      }
      return artifacts;
    });
}

// 모델 가중치(ArrayBuffer)를 base64 글자로 바꿉니다.
function trainingToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let text = '';
  for (let start = 0; start < bytes.length; start += 0x8000) {
    text += String.fromCharCode.apply(null, bytes.subarray(start, start + 0x8000));
  }
  return btoa(text);
}

// 저장한 모델을 서버에서 다시 불러와 Train 사진 한 장으로 예측해 봅니다. 점수가 유형마다 하나씩 있고 합이 1(±0.01)이어야 합니다.
async function trainingVerifySaved(version, sample, labels) {
  const base = `/api/tm/files/${encodeURIComponent(version.id)}`;
  let loaded;
  try {
    loaded = await window.tmImage.load(`${base}/model.json`, `${base}/metadata.json`);
    const result = await loaded.predict(await trainingLoadInput(sample.sha256));
    const total = result.reduce((sum, item) => sum + item.probability, 0);
    const valid =
      result.length === labels.length &&
      labels.every((label) => result.some((item) => item.className === label)) &&
      result.every((item) => item.probability >= 0 && item.probability <= 1) &&
      Math.abs(total - 1) <= 0.01;
    if (!valid) throw new Error('저장한 모델의 출력이 올바르지 않습니다.');
  } finally {
    trainingDispose(loaded);
  }
}

// 점수가 바르다는 것은 유형마다 0~1 점수가 하나씩 있고 합이 1(±0.01)이라는 뜻입니다.
function trainingScoresValid(result, labels) {
  if (!Array.isArray(result) || result.length !== labels.length) return false;
  if (!labels.every((label) => result.some((item) => item.className === label))) return false;
  if (!result.every((item) => Number.isFinite(item.probability) && item.probability >= 0 && item.probability <= 1)) return false;
  return Math.abs(result.reduce((sum, item) => sum + item.probability, 0) - 1) <= 0.01;
}

// 저장한 버전의 모델을 서버에서 불러옵니다. runtime.js를 아직 불러오지 않았으면 먼저 불러옵니다.
async function trainingLoadVersionModel(version) {
  await trainingLoadRuntime();
  const base = `/api/tm/files/${encodeURIComponent(version.id)}`;
  return window.tmImage.load(`${base}/model.json`, `${base}/metadata.json`);
}

// 지금 프로젝트의 Val 사진으로 그 버전을 검증합니다. 저장된 검증 결과는 바꾸지 않고 결과만 돌려줍니다.
async function trainingRevalidate(project, version) {
  let model;
  try {
    model = await trainingLoadVersionModel(version);
    return await trainingValidate(model, project, { preprocessing: version.preprocessing });
  } finally {
    trainingDispose(model);
  }
}

// "이 모델을 사건 분류에 적용": 그 모델을 불러와 빈 224×224 그림 한 장으로 예측해 점수가 바르면 적용하고,
// 바르지 않으면 이전 적용 모델을 그대로 둡니다.
async function trainingApplyVersion(project, version) {
  let model;
  try {
    model = await trainingLoadVersionModel(version);
    const blank = document.createElement('canvas');
    blank.width = TRAINING_IMAGE_SIZE;
    blank.height = TRAINING_IMAGE_SIZE;
    const result = await model.predict(blank);
    if (!trainingScoresValid(result, version.labels || project.classes)) {
      throw new Error('모델의 출력이 올바르지 않습니다. 이전 적용 모델을 유지합니다.');
    }
  } finally {
    trainingDispose(model);
  }
  await api('/api/tm/active', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: version.id })
  });
  return `사건 분류 모델로 연결했습니다: v${version.number}`;
}

// 브라우저 안에서 Train 사진으로 학습하고, Val 사진으로 검증한 뒤, 결과와 함께 새 버전으로 저장하고 다시 불러와 확인합니다.
// 끝나면 안내 줄에 보여 줄 문구를 돌려줍니다.
async function trainingRun(project, settings) {
  const labels = project.classes.slice();
  // 학습을 시작할 때의 프로젝트 사진 해시(정렬). 저장할 때 서버가 지금 프로젝트와 같은지 봅니다.
  const sampleHashes = (project.samples || []).map((sample) => sample.sha256).sort();
  const trainSamples = (project.samples || []).filter((sample) => sample.split === 'train');
  const counts = labels.map((label) => trainSamples.filter((sample) => sample.label === label).length);
  const max = Math.max(...counts);

  trainingSetPhase('prepare');
  trainingSetGuide('학습 파일을 준비하고 있어요.');
  await trainingLoadRuntime();
  trainingCheckStop('prepare');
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
  trainingState.trainer = trainer;
  try {
    trainingCheckStop('prepare');
    trainer.setLabels(labels);

    // 사진 넣기: 진행 수는 반복해 넣기 전의 Train 사진 수로 셉니다.
    let done = 0;
    trainingSetGuide(`학습 사진 준비 0/${trainSamples.length}장`);
    for (let labelIndex = 0; labelIndex < labels.length; labelIndex += 1) {
      const photos = trainSamples.filter((sample) => sample.label === labels[labelIndex]);
      for (let k = 0; k < photos.length; k += 1) {
        trainingCheckStop('prepare');
        const input = await trainingLoadInput(photos[k].sha256);
        const times = trainingRepeatCount(photos.length, max, k);
        for (let t = 0; t < times; t += 1) await trainer.addExample(labelIndex, input);
        done += 1;
        trainingSetGuide(`학습 사진 준비 ${done}/${trainSamples.length}장`);
      }
    }
    trainingCheckStop('prepare');

    trainingSetPhase('train');
    trainingSetGuide(`학습 중 0/${settings.epochs}회`);
    await trainer.train(
      { epochs: settings.epochs, batchSize: settings.batchSize, learningRate: settings.learningRate, denseUnits: 100 },
      { onEpochEnd: (epoch) => trainingSetGuide(`학습 중 ${epoch + 1}/${settings.epochs}회`) }
    );
    // 중단을 눌렀으면 지금 회차가 끝난 뒤 여기서 멈추고 모델은 저장하지 않습니다.
    trainingCheckStop('train');

    trainingSetPhase('validate');
    const validation = await trainingValidate(trainer, project, { stoppable: true });
    trainingCheckStop('validate');

    trainingSetPhase('save');
    trainingSetGuide('모델을 저장하고 있어요.');
    const artifacts = await trainingExtract(trainer);
    const version = await api(`/api/tm/projects/${encodeURIComponent(project.id)}/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelTopology: artifacts.modelTopology,
        weightSpecs: artifacts.weightSpecs,
        weights: trainingToBase64(artifacts.weightData),
        metadata: trainer.getMetadata(),
        preprocessing: 'letterbox224',
        base_model: 'mobilenet_v2_0.35',
        parameters: { epochs: settings.epochs, batchSize: settings.batchSize, learningRate: settings.learningRate },
        validation,
        sample_hashes: sampleHashes
      })
    });
    await trainingVerifySaved(version, trainSamples[0], labels);
    return `v${version.number} 저장 뒤 다시 불러와 확인했습니다. 사용하려면 모델을 적용해 주세요.`;
  } finally {
    // 다 쓴 모델을 메모리에서 정리합니다. 정리하다 난 예외는 무시합니다.
    trainingState.trainer = null;
    try {
      trainer.dispose();
    } catch {
      // 무시
    }
  }
}

// "모델 학습" 단추를 누르면 학습 전 검사를 하고, 통과하면 학습·검증·저장을 합니다.
// 진행되는 동안 화면을 잠그고, 끝나면 프로젝트를 다시 받아 그립니다.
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
  trainingState.running = true;
  trainingState.stopRequested = false;
  trainingState.phase = 'prepare';
  trainingState.guide = '학습 파일을 준비하고 있어요.';
  trainingDraw();
  let failed = false;
  try {
    const message = await trainingRun(project, settings);
    trainingState.running = false;
    trainingState.guide = message;
  } catch (error) {
    failed = true;
    trainingState.running = false;
    trainingFail(error);
  } finally {
    // 끝나거나 실패하거나 중단되면 학습 구역을 다시 그려 "학습 중단" 단추를 감춥니다. 다른 화면에 가 있으면 그 화면은 건드리지 않습니다.
    trainingState.running = false;
    trainingState.phase = '';
    trainingState.stopRequested = false;
    try {
      await trainingLoadProjects();
    } catch (error) {
      if (!failed) trainingFail(error);
    }
    trainingState.busy = false;
    trainingDraw();
    // 학습이 끝났을 때 홈에 가 있으면 진행 문구 대신 적용 모델 상태를 다시 보여 줍니다.
    renderHomeModelStatus(app.querySelector('.home-model-status'));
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
  // "학습 중단" 단추는 학습하는 동안(저장 단계 전까지)만 보입니다.
  if (trainingState.running && trainingState.phase !== 'save') {
    const stop = document.createElement('button');
    stop.type = 'button';
    stop.className = 'home-button training-stop';
    stop.textContent = '학습 중단';
    stop.disabled = trainingState.stopRequested;
    stop.addEventListener('click', trainingStop);
    start.after(stop);
  }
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

const TRAINING_PREPROCESSING_NAMES = { letterbox224: '전체 사진 여백 맞춤', 'tm-center-crop': '공식 TM 중앙 자르기' };

function trainingPad(number) {
  return String(number).padStart(2, '0');
}

// 시각을 YYYY-MM-DD HH:mm(이 PC의 시간)으로 보여 줍니다.
function trainingFormatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${trainingPad(date.getMonth() + 1)}-${trainingPad(date.getDate())} ${trainingPad(date.getHours())}:${trainingPad(date.getMinutes())}`;
}

function trainingPercent(value) {
  return `${(Number(value) * 100).toFixed(1)}%`;
}

// 혼동표(표 제목 "행: 실제 유형 · 열: 모델 예측"). 행과 열은 프로젝트 유형 순서이고 맞힌 칸(대각선)은 강조합니다.
function trainingMatrixTable(labels, matrix) {
  const wrap = trainingEl('div', 'training-matrix-wrap');
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', '혼동표');
  wrap.tabIndex = 0;
  const table = trainingEl('table', 'training-matrix');
  table.append(trainingEl('caption', '', '행: 실제 유형 · 열: 모델 예측'));
  const head = document.createElement('tr');
  head.append(trainingEl('td', ''));
  for (const label of labels) {
    const cell = trainingEl('th', '', label);
    cell.scope = 'col';
    head.append(cell);
  }
  const thead = document.createElement('thead');
  thead.append(head);
  const body = document.createElement('tbody');
  labels.forEach((actual, row) => {
    const tr = document.createElement('tr');
    const rowHead = trainingEl('th', '', actual);
    rowHead.scope = 'row';
    tr.append(rowHead);
    labels.forEach((_, column) => {
      const count = Number(matrix[row] && matrix[row][column]) || 0;
      const cell = trainingEl('td', row === column ? 'training-matrix-hit' : '', String(count));
      tr.append(cell);
    });
    body.append(tr);
  });
  table.append(thead, body);
  wrap.append(table);
  return wrap;
}

// 접히는 "유형별 결과와 오분류 n건": 유형마다 "찌그러짐: 2 / 3장", 오분류마다 "사진 보기" 링크와 "실제 찌그러짐, 예측 정상".
function trainingResultDetails(version, labels, validation) {
  const errors = Array.isArray(validation.errors) ? validation.errors : [];
  const details = document.createElement('details');
  details.className = 'training-placed';
  details.dataset.keepOpen = `version:${version.id}`;
  details.append(trainingEl('summary', '', `유형별 결과와 오분류 ${errors.length}건`));
  const perClass = trainingEl('ul', 'training-version-list');
  labels.forEach((label, row) => {
    const counts = (validation.matrix && validation.matrix[row]) || [];
    const total = counts.reduce((sum, value) => sum + (Number(value) || 0), 0);
    perClass.append(trainingEl('li', '', `${label}: ${Number(counts[row]) || 0} / ${total}장`));
  });
  details.append(perClass);
  if (errors.length > 0) {
    const list = trainingEl('ul', 'training-version-list');
    for (const error of errors) {
      const item = trainingEl('li', 'training-version-error');
      const link = trainingEl('a', '', '사진 보기');
      link.href = `/api/tm/images/${encodeURIComponent(error.sha256)}`;
      link.target = '_blank';
      link.rel = 'noopener';
      item.append(link, trainingEl('span', '', ` 실제 ${error.actual}, 예측 ${error.predicted}`));
      list.append(item);
    }
    details.append(list);
  }
  return details;
}

// 버전 카드 아래 단추 줄: "이 모델을 사건 분류에 적용", "현재 Val로 다시 검증". 진행되는 동안(locked) 잠급니다.
function trainingVersionActions(project, version, locked) {
  const actions = trainingEl('div', 'training-split-actions');
  const buttons = [
    { label: '이 모델을 사건 분류에 적용', run: () => trainingApply(project.id, version.id) },
    { label: '현재 Val로 다시 검증', run: () => trainingRecheck(project.id, version.id) }
  ];
  for (const { label, run } of buttons) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'home-button';
    button.textContent = label;
    button.disabled = locked;
    button.addEventListener('click', run);
    actions.append(button);
  }
  return actions;
}

// 버전 카드 하나: 제목, 버전 정보, 검증 결과, 혼동표, 유형별 결과, 단추.
function trainingVersionCard(project, version, locked) {
  const card = trainingEl('article', 'training-version');
  const imported = version.source === 'import';
  card.append(trainingEl('h3', '', `v${version.number} · ${imported ? '가져온 모델' : '학습 모델'}`));

  // 가져온 모델은 어떤 사진으로 학습했는지 알 수 없으므로 "Train …장"과 기초 모델을 쓰지 않습니다.
  const trainCount = (version.samples || []).filter((sample) => sample.split === 'train').length;
  const info = [
    trainingFormatTime(version.created_at),
    imported ? '' : `Train ${trainCount}장`,
    `입력 ${TRAINING_PREPROCESSING_NAMES[version.preprocessing] || version.preprocessing}`,
    imported ? '' : '기초 모델 MobileNet v2'
  ].filter(Boolean);
  card.append(trainingEl('p', 'training-version-info', info.join(' · ')));

  // 다시 검증했으면 "이번에 확인한" 결과를, 아니면 모델 저장 당시 결과를 보여 줍니다.
  const recheck = trainingState.rechecks[version.id];
  const validation = recheck || version.validation;
  if (!validation || typeof validation !== 'object') {
    card.append(trainingEl('p', 'training-catalog-note', '검증 기록이 없습니다.'));
    card.append(trainingVersionActions(project, version, locked));
    return card;
  }
  card.append(trainingEl('p', 'training-version-result', `${recheck ? '이번에 확인한' : '모델 저장 당시'} 별도 Val ${validation.total}장 · 정확도 ${trainingPercent(validation.accuracy)}`));
  const missing = Array.isArray(validation.missing_labels) ? validation.missing_labels : [];
  if (missing.length > 0) {
    card.append(trainingEl('p', 'training-catalog-note', `검증 사진 없음: ${missing.join(', ')}. 이 유형은 평가하지 못했습니다.`));
  }
  const labels = project.classes;
  card.append(trainingMatrixTable(labels, validation.matrix || []));
  card.append(trainingResultDetails(version, labels, validation));
  card.append(trainingVersionActions(project, version, locked));
  return card;
}

// "3. 모델 비교·적용" 구역의 내용: 저장한 버전마다 카드가 하나씩 있고 버전 번호 순서로 오래된 것부터 놓습니다.
// 버전이 없으면 "저장된 모델이 없습니다."를 보여 줍니다. 버전이 둘 이상이면 맨 위에 "같은 Val로 최근 두 모델 비교" 단추가 있습니다.
function trainingCompareBody(project, locked) {
  const wrap = trainingEl('div', 'training-step-body');
  const versions = (project.versions || []).slice().sort((a, b) => a.number - b.number);
  if (versions.length === 0) {
    wrap.append(trainingEl('p', 'training-catalog-note', '저장된 모델이 없습니다.'));
    return wrap;
  }
  if (versions.length >= 2) {
    const compare = document.createElement('button');
    compare.type = 'button';
    compare.className = 'home-button training-compare';
    compare.textContent = '같은 Val로 최근 두 모델 비교';
    compare.disabled = locked;
    compare.addEventListener('click', () => trainingCompare(project.id));
    wrap.append(compare);
  }
  for (const version of versions) wrap.append(trainingVersionCard(project, version, locked));
  return wrap;
}

// 단추 동작에서 쓰는 공통 틀: 화면을 잠그고, 일을 하고, 끝나면 프로젝트를 다시 받아 그립니다.
// work는 안내 줄에 보여 줄 문구를 돌려줍니다. 오류는 "완료하지 못했습니다. (이유)"로 보여 줍니다.
async function trainingTask(startGuide, work) {
  if (trainingState.busy) return;
  trainingState.busy = true;
  trainingState.guide = startGuide;
  trainingDraw();
  let failed = false;
  try {
    trainingState.guide = await work();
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

// 지금 프로젝트와 그 안의 버전을 새로 받아 옵니다(그 사이 사진이나 버전이 바뀌었을 수 있습니다).
async function trainingFreshVersion(projectId, versionId) {
  const project = await api(`/api/tm/projects/${encodeURIComponent(projectId)}`);
  const version = (project.versions || []).find((item) => item.id === versionId);
  if (!version) throw new Error('저장된 모델을 찾을 수 없습니다.');
  return { project, version };
}

// "이 모델을 사건 분류에 적용"
function trainingApply(projectId, versionId) {
  return trainingTask('모델을 확인하고 있어요.', async () => {
    const { project, version } = await trainingFreshVersion(projectId, versionId);
    return trainingApplyVersion(project, version);
  });
}

// 다시 검증할 수 있는지 봅니다. Val 사진이 한 장도 없으면 문구를 돌려줍니다.
function trainingValProblem(project) {
  if (!(project.samples || []).some((sample) => sample.split === 'val')) return '학습에 쓰지 않은 Val 사진도 준비해 주세요.';
  return null;
}

// "현재 Val로 다시 검증": 지금 프로젝트의 Val 사진으로 그 버전을 검증해 카드에 "이번에 확인한" 결과로 보여 주고
// 안내 줄에 "v1: 현재 Val 15장 정확도 86.7%. 모델 저장 당시 결과와 별도입니다."를 보여 줍니다. 저장된 검증 결과는 바꾸지 않습니다.
function trainingRecheck(projectId, versionId) {
  return trainingTask('Val 확인 중 0장', async () => {
    const { project, version } = await trainingFreshVersion(projectId, versionId);
    const problem = trainingValProblem(project);
    if (problem) throw new Error(problem);
    const result = await trainingRevalidate(project, version);
    trainingState.rechecks[version.id] = result;
    return `v${version.number}: 현재 Val ${result.total}장 정확도 ${trainingPercent(result.accuracy)}. 모델 저장 당시 결과와 별도입니다.`;
  });
}

// "같은 Val로 최근 두 모델 비교": 최근 두 버전을 지금 Val로 검증해 정확도를 견줍니다.
// 예: "같은 Val 15장: v1 80.0%, v2 86.7% (+6.7%p). 측정상 향상됐습니다." 나아지지 않았으면 끝을 "향상되지 않았습니다."로 합니다.
function trainingCompare(projectId) {
  return trainingTask('Val 확인 중 0장', async () => {
    const project = await api(`/api/tm/projects/${encodeURIComponent(projectId)}`);
    const versions = (project.versions || []).slice().sort((a, b) => a.number - b.number);
    if (versions.length < 2) throw new Error('비교할 모델이 둘 이상 필요합니다.');
    const problem = trainingValProblem(project);
    if (problem) throw new Error(problem);
    const [older, newer] = versions.slice(-2);
    const olderResult = await trainingRevalidate(project, older);
    const newerResult = await trainingRevalidate(project, newer);
    trainingState.rechecks[older.id] = olderResult;
    trainingState.rechecks[newer.id] = newerResult;
    const gain = (newerResult.accuracy - olderResult.accuracy) * 100;
    const improved = newerResult.accuracy > olderResult.accuracy;
    const sign = gain > 0 ? '+' : '';
    return `같은 Val ${newerResult.total}장: v${older.number} ${trainingPercent(olderResult.accuracy)}, v${newer.number} ${trainingPercent(newerResult.accuracy)} (${sign}${gain.toFixed(1)}%p). ${improved ? '측정상 향상됐습니다.' : '향상되지 않았습니다.'}`;
  });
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

// "모델 가져오기" 구역의 파일 이름 세 개. 공식 Teachable Machine에서 내보낸 파일 이름 그대로입니다.
const TRAINING_IMPORT_FILES = ['model.json', 'metadata.json', 'weights.bin'];

// 고른 파일 세 개를 이름으로 찾습니다. 하나라도 없으면 null입니다.
function trainingPickImportFiles(files) {
  const found = {};
  for (const name of TRAINING_IMPORT_FILES) {
    const file = files.find((item) => item.name === name);
    if (!file) return null;
    found[name] = file;
  }
  return found;
}

// 파일 하나를 JSON으로 읽습니다. 읽지 못하면 이유 문구와 함께 오류를 던집니다.
async function trainingReadJsonFile(file, message) {
  try {
    return JSON.parse(await file.text());
  } catch {
    throw new Error(message);
  }
}

// "공식 TM 모델 가져오기": 고른 model.json, metadata.json, weights.bin 세 파일을 검사하고, 불러와 빈 그림으로 예측을 확인한 뒤
// 입력 방식 "tm-center-crop"인 "가져온 모델" 버전으로 저장합니다. 검사에 걸리면 문구를 보여 주고 멈춥니다.
function trainingImportModel(projectId, files) {
  return trainingTask('모델 파일을 확인하고 있어요.', async () => {
    const project = await api(`/api/tm/projects/${encodeURIComponent(projectId)}`);
    const picked = trainingPickImportFiles(files);
    if (!picked) throw new Error('model.json·metadata.json·weights.bin을 모두 선택해 주세요.');

    const modelJson = await trainingReadJsonFile(picked['model.json'], '모델 파일이 올바르지 않습니다.');
    const metadata = await trainingReadJsonFile(picked['metadata.json'], '모델 파일이 올바르지 않습니다.');

    // 유형 이름이 프로젝트 유형과 같아야 합니다(순서는 달라도 됩니다).
    const labels = Array.isArray(metadata.labels) ? metadata.labels : [];
    if (
      labels.length !== project.classes.length ||
      new Set(labels).size !== labels.length ||
      !labels.every((label) => project.classes.includes(label))
    ) {
      throw new Error('모델 클래스 이름을 이 프로젝트의 유형과 맞춰 주세요.');
    }

    // 가중치 파일은 weights.bin 하나여야 합니다(weightsManifest가 하나이고 그 paths가 weights.bin 하나).
    const manifest = Array.isArray(modelJson.weightsManifest) ? modelJson.weightsManifest : [];
    const paths = manifest.length === 1 && manifest[0] ? manifest[0].paths : null;
    if (!Array.isArray(paths) || paths.length !== 1 || paths[0] !== 'weights.bin') {
      throw new Error('단일 weights.bin 모델을 선택해 주세요.');
    }

    // 불러와 빈 그림으로 예측해 점수가 바른지 확인합니다.
    await trainingLoadRuntime();
    let model;
    try {
      model = await window.tmImage.loadFromFiles(picked['model.json'], picked['weights.bin'], picked['metadata.json']);
      const blank = document.createElement('canvas');
      blank.width = TRAINING_IMAGE_SIZE;
      blank.height = TRAINING_IMAGE_SIZE;
      if (!trainingScoresValid(await model.predict(blank), labels)) throw new Error('모델의 출력이 올바르지 않습니다.');
    } finally {
      trainingDispose(model);
    }

    // 가져온 모델은 base_model, parameters, validation을 보내지 않습니다. 서버가 지금 프로젝트 사진 목록을 버전에 남깁니다.
    const weights = new Uint8Array(await picked['weights.bin'].arrayBuffer());
    await api(`/api/tm/projects/${encodeURIComponent(projectId)}/versions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'import',
        modelTopology: modelJson.modelTopology,
        weightSpecs: manifest[0].weights,
        weights: trainingToBase64(weights),
        metadata,
        preprocessing: 'tm-center-crop'
      })
    });
    return '모델을 가져왔습니다. 사용할 버전을 직접 적용해 주세요.';
  });
}

// "모델 가져오기" 구역의 내용: "공식 TM 모델 가져오기" 파일 칸
function trainingImportBody(project, locked) {
  const wrap = trainingEl('div', 'training-step-body');
  wrap.append(trainingEl('p', 'training-step-note', '공식 Teachable Machine에서 내보낸 model.json, metadata.json, weights.bin 세 파일을 함께 골라 주세요.'));
  const field = trainingEl('div', 'training-class-field');
  const label = trainingEl('label', '', '공식 TM 모델 가져오기');
  label.htmlFor = 'training-import-files';
  const input = document.createElement('input');
  input.id = 'training-import-files';
  input.type = 'file';
  input.multiple = true;
  input.disabled = locked;
  input.addEventListener('change', () => {
    const files = [...input.files];
    input.value = '';
    if (files.length) trainingImportModel(project.id, files);
  });
  field.append(label, input);
  wrap.append(field);
  return wrap;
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
      if (id === 'training-compare-title') section.append(trainingCompareBody(trainingSelectedProject(), locked));
      if (id === 'training-import-title') section.append(trainingImportBody(trainingSelectedProject(), locked));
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

// 홈의 "모델 학습" 단추 옆 문구. 분류마다 적용 모델이 있는지 "택배 발송: 모델 연결됨 · 산업안전: 모델 미연결"처럼 보여 줍니다.
// 홈을 그릴 때마다 app.js가 부르고, 그때마다 서버에서 적용 모델(GET /api/tm/active)을 받아 채웁니다.
// 학습 중이면 대신 학습 진행 문구를 보여 주고, 적용 모델을 받지 못하면 "모델 연결 상태를 확인하지 못했습니다."를 보여 줍니다.
const HOME_MODEL_TRACKS = [
  { track: 'quality', label: '택배 발송' },
  { track: 'safety', label: '산업안전' }
];
let homeModelRequest = 0;

async function renderHomeModelStatus(node) {
  if (!node) return;
  if (trainingState.running) {
    node.textContent = trainingState.guide;
    return;
  }
  // 늦게 온 답이 더 나중에 시작한 요청의 결과를 덮어쓰지 않게 번호를 붙입니다.
  homeModelRequest += 1;
  const request = homeModelRequest;
  let text;
  try {
    const active = await api('/api/tm/active');
    text = HOME_MODEL_TRACKS
      .map(({ track, label }) => `${label}: ${active && active[track] ? '모델 연결됨' : '모델 미연결'}`)
      .join(' · ');
  } catch {
    text = '모델 연결 상태를 확인하지 못했습니다.';
  }
  // 그 사이 홈을 벗어났거나 다시 그려졌거나 학습이 시작됐으면 그 결과는 쓰지 않습니다.
  if (request !== homeModelRequest || !node.isConnected || trainingState.running) return;
  node.textContent = text;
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
