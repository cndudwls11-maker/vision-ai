// Apps Script 명령의 도우미 스크립트. clasp(내 컴퓨터의 연결 도구)를 불러 Google에 Apps Script 프로젝트를 만들고,
// 웹앱으로 배포하고(deploy), 같은 주소로 갱신하고(redeploy), 웹앱 주소를 브라우저로 엽니다(open).
// 사용: node scripts/gas-clasp.cjs create|deploy|redeploy|open (npm.cmd run gas:create 같은 명령이 부릅니다)
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const CLASP = ['--yes', '@google/clasp@3.4.1'];
const GAS_DIR = 'gas';
const CONFIG = 'config/local-connection.json';
const BOM = /^\uFEFF/;
const fail = (message) => { console.error(message); process.exit(1); };

// 안내 문장에 쓰는 npm 명령. Windows는 npm.cmd, 그 밖은 npm입니다.
const npmRun = (name, platform = process.platform) => `${platform === 'win32' ? 'npm.cmd' : 'npm'} run ${name}`;

const NO_ID = `clasp 출력에서 배포 ID를 찾지 못했습니다. 위 출력을 확인하고, 로그인이 만료됐으면 ${npmRun('gas:login')}을 다시 실행하세요.`;
const NO_URL = `${CONFIG}에 GAS_WEBAPP_URL이 없습니다. 먼저 ${npmRun('gas:deploy')}를 실행하세요.`;

// Windows에서 npx는 셸로만 실행되고, 셸은 명령 줄을 띄어쓰기로 나눕니다. 띄어쓰기가 있는 값은 부르는 쪽이 큰따옴표까지 함께 넘깁니다.
// clasp 출력은 그대로 보여 주고, 성공 결과는 표준 출력(stdout)에서만 읽습니다(오류 출력의 ID나 성공 문구는 쓰지 않습니다).
function clasp(args) {
  const result = spawnSync('npx ' + [...CLASP, ...args].join(' '), { encoding: 'utf8', shell: true, stdio: ['inherit', 'pipe', 'pipe'] });
  process.stdout.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  if (result.error || result.signal || result.status !== 0) fail('clasp 명령을 완료하지 못했습니다. 위 출력을 확인하세요.');
  return result.stdout ?? '';
}

// 배포 ID(AKfyc…)가 표준 출력에 정확히 하나일 때만 그 ID를 돌려줍니다. clasp가 0으로 끝나도 ID가 없으면 실패입니다.
function deploymentId(text) {
  const ids = new Set(String(text).match(/AKfyc[\w-]+/g));
  return ids.size === 1 ? [...ids][0] : null;
}

// 표준 출력의 한 줄 전체가 "(Deployed 또는 Redeployed) (배포 ID) @(버전)"일 때만 성공입니다. 버전은 숫자 또는 HEAD이고 끝의 마침표는 있어도 됩니다.
// 성공 줄이 정확히 하나이고 출력에 나온 배포 ID도 그 하나뿐이어야 합니다(오류 문장 속 ID, 중복 줄은 실패).
function deployedId(text, verb) {
  const matches = [...String(text).matchAll(new RegExp(`^${verb} (AKfyc[\\w-]+) @(?:[0-9]+|HEAD)\\.?\\r?$`, 'gm'))];
  return matches.length === 1 && deploymentId(text) === matches[0][1] ? matches[0][1] : null;
}

// 설정 파일을 읽습니다. 파일이 없으면 예시 파일의 키를 빈 값으로 시작하고(예시 값은 복사하지 않음), 맨 앞의 BOM은 지웁니다.
// JSON이 깨졌으면 명령을 멈춥니다. 환경 변수는 읽지 않습니다.
function readConfig(file = CONFIG) {
  if (!fs.existsSync(file)) {
    const example = JSON.parse(fs.readFileSync(file.replace(/\.json$/, '.example.json'), 'utf8').replace(BOM, ''));
    return Object.fromEntries(Object.keys(example).map((key) => [key, '']));
  }
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8').replace(BOM, '')); } catch { /* 아래에서 알립니다. */ }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    fail(`${file}의 JSON 형식이 올바르지 않습니다. 쉼표와 따옴표를 고친 뒤 다시 실행하세요.`);
  }
  return config;
}

// GAS_WEBAPP_URL 값이 https:// 주소일 때 그 주소, 아니면 null.
const readUrl = (file = CONFIG) => /^https:\/\/\S+$/.exec(String(readConfig(file).GAS_WEBAPP_URL ?? '').trim())?.[0] ?? null;

// GAS_WEBAPP_URL을 적고, STORAGE_MODE가 비어 있으면 live로 같이 적습니다. 다른 키는 그대로 둡니다.
function writeUrl(url, file = CONFIG) {
  const config = readConfig(file);
  fs.writeFileSync(file, JSON.stringify({ ...config, GAS_WEBAPP_URL: url, STORAGE_MODE: config.STORAGE_MODE || 'live' }, null, 2) + '\n', { mode: 0o600 });
}

const commands = {
  // clasp가 프로젝트를 만들 때 지정한 폴더에 기본 appsscript.json을 받아 우리 파일을 덮어쓰므로, 빈 임시 폴더에서 만들고
  // 끝난 뒤 .clasp.json의 rootDir만 gas 폴더로 바꿉니다.
  create() {
    if (fs.existsSync('.clasp.json')) {
      fail(`Google 연결 설정 파일(.clasp.json)이 이미 있습니다. 새로 만들지 않았습니다. 기존 프로젝트를 쓰려면 ${npmRun('gas:push')}를 실행하세요.`);
    }
    fs.rmSync('runtime/gas-create', { recursive: true, force: true });
    fs.mkdirSync('runtime/gas-create', { recursive: true });
    const output = clasp(['create-script', '--type', 'standalone', '--title', '"비전 리스크 대시보드"', '--rootDir', 'runtime/gas-create']);
    const created = [...output.matchAll(/^Created new script: https:\/\/script\.google\.com\/d\/([\w-]+)\/edit\r?$/gm)];
    let settings;
    try { settings = JSON.parse(fs.readFileSync('.clasp.json', 'utf8').replace(BOM, '')); } catch { /* 아래에서 확인합니다. */ }
    if (created.length !== 1 || !settings || settings.scriptId !== created[0][1]) {
      fail(`clasp가 프로젝트를 만들지 못했습니다. 생성 결과와 .clasp.json의 scriptId를 확인하세요. 로그인이 만료됐으면 ${npmRun('gas:login')}을 다시 실행하세요.`);
    }
    // 확인을 통과했을 때만 바꿉니다. 실패하면 원래 만든 gas/appsscript.json은 고치지 않습니다.
    fs.writeFileSync('.clasp.json', JSON.stringify({ ...settings, rootDir: GAS_DIR }, null, 2) + '\n');
    console.log(`.clasp.json이 gas 폴더를 가리키게 했습니다.\n다음: ${npmRun('gas:push')}`);
  },

  // 새 웹앱 배포를 만듭니다. 두 번째 배포는 새 주소가 생기므로, 설정 파일에 주소가 있으면 배포하지 않습니다.
  deploy() {
    if (readUrl()) fail(`이미 배포 주소가 있습니다. ${npmRun('gas:redeploy')}로 갱신하세요.`);
    const id = deployedId(clasp(['create-deployment', '--description', 'vision-risk']), 'Deployed') || fail(NO_ID);
    writeUrl(`https://script.google.com/macros/s/${id}/exec`);
    console.log(`${CONFIG}에 GAS_WEBAPP_URL을 적었습니다.\n다음: ${npmRun('gas:open')}`);
  },

  // 설정 파일 주소의 배포 ID로 같은 배포를 새 버전으로 갱신합니다. 주소는 그대로입니다.
  redeploy() {
    const id = deploymentId(readUrl() || '') || fail(NO_URL);
    if (deployedId(clasp(['update-deployment', id, '--description', 'vision-risk']), 'Redeployed') !== id) fail(NO_ID);
    console.log('같은 배포를 새 버전으로 갱신했습니다. 주소는 그대로입니다.');
  },

  // 웹앱 주소를 기본 브라우저로 엽니다. 처음에는 Google 권한 승인 화면이 나옵니다.
  // Windows는 명령 전체를 문자열로 넘겨 Node가 cmd.exe에 따옴표를 그대로 전달하게 합니다(배열 인수로 바꾸면 주소 앞에 역슬래시가 붙을 수 있음).
  open() {
    const url = readUrl() || fail(NO_URL);
    console.log(`브라우저로 엽니다. 권한 승인 화면이 나오면 허용하세요.\n${url}`);
    const opener = { win32: 'start ""', darwin: 'open' }[process.platform] || 'xdg-open';
    const result = spawnSync(`${opener} "${url}"`, { shell: true });
    if (result.error || result.signal || result.status !== 0) fail('브라우저를 열지 못했습니다. 위 주소를 브라우저 주소창에 붙여 넣어 여세요.');
  }
};

if (require.main === module) {
  const command = commands[process.argv[2]] || fail('사용법: node scripts/gas-clasp.cjs create|deploy|redeploy|open');
  command();
}

module.exports = { CLASP, CONFIG, clasp, npmRun, deploymentId, deployedId, readConfig, readUrl, writeUrl };
