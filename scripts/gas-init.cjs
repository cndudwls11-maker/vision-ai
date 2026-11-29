'use strict';
// npm.cmd run gas:init — 올려 둔 Apps Script 웹앱을 이 PC 쪽에서 준비합니다. 다시 실행해도 됩니다.
//   1) setup 동작: 내 Drive에 Google 시트와 비공개 폴더를 만들거나, 이미 만든 것을 그대로 씁니다.
//   2) set_oneport_key 동작: 설정 파일의 ONEPORT_API_KEY를 Apps Script 스크립트 속성에 보냅니다(값이 있을 때만).
// 웹앱 주소, 키, 긴 ID는 출력하지 않습니다. 실패 줄에는 오류 코드만 쓰고 긴 ID는 가립니다.
// 주소와 키는 설정 파일에서만 읽습니다. 같은 이름의 환경 변수는 읽지 않습니다.
const { requestGas } = require('../server/server.js');
const { readConfig, npmRun } = require('./gas-clasp.cjs');

// gas/Code.gs의 ONEPORT_API_KEY_PATTERN과 같은 모양입니다.
const ONEPORT_API_KEY_PATTERN = /^sk-[A-Za-z0-9_-]{20,200}$/;
// 첫 권한 승인 전에는 웹앱이 JSON 대신 로그인·승인 화면을 돌려줍니다.
const APPROVAL_CODES = new Set(['GAS_AUTH_REQUIRED', 'GAS_NON_JSON_RESPONSE']);

function needsApproval(result) {
  if (APPROVAL_CODES.has(result.error_code)) return true;
  return result.error_code === 'GAS_HTTP_ERROR' && /HTTP 3\d\d/.test(String(result.error || ''));
}

// 비밀 값(주소, 키)을 먼저 가리고, 25글자가 넘는 영문·숫자 덩어리(시트·폴더·배포 ID, 키)를 가립니다.
function redact(text, secrets = []) {
  let out = String(text || '');
  for (const secret of secrets) if (secret) out = out.split(secret).join('***');
  return out.replace(/[A-Za-z0-9_-]{25,}/g, '<ID>');
}

function failureLine(step, result, secrets, platform = process.platform) {
  const code = result && result.error_code ? result.error_code : 'UNKNOWN';
  if (result && needsApproval(result)) {
    return `GAS 웹앱이 아직 권한 승인 전입니다. ${npmRun('gas:open', platform)}으로 웹앱 주소를 한 번 열어 허용하세요. 안 되면 ${npmRun('gas:editor', platform)}로 편집기를 열고 initialSetup을 한 번 실행하세요.`;
  }
  const error = String((result && result.error) || '');
  if (code === 'BAD_REQUEST' && /Unknown action/.test(error)) {
    return `GAS 웹앱이 ${step} 동작을 모릅니다(${code}). 웹앱 코드가 예전 것입니다. ${npmRun('gas:push', platform)}와 ${npmRun('gas:redeploy', platform)}로 최신 코드를 배포한 뒤 다시 실행하세요.`;
  }
  return `GAS ${step} 요청에 실패했습니다(${code}). ${redact(error, secrets)}`.trim();
}

async function init({ platform = process.platform, log = console.log, warn = console.warn, request = requestGas, config = readConfig() } = {}) {
  const url = String(config.GAS_WEBAPP_URL ?? '').trim();
  const key = String(config.ONEPORT_API_KEY ?? '').trim();
  const secrets = [url, key];
  if (!url) {
    warn(`GAS_WEBAPP_URL이 비어 있습니다. ${npmRun('gas:deploy', platform)}로 배포하면 자동으로 적힙니다. 편집기에서 배포했다면 웹 앱 URL을 config/local-connection.json의 GAS_WEBAPP_URL에 넣으세요.`);
    return 1;
  }
  // 아무것도 보내기 전에 키 형식부터 봅니다.
  if (key && !ONEPORT_API_KEY_PATTERN.test(key)) {
    warn('ONEPORT_API_KEY 값이 OnePort API 키 형식이 아닙니다(sk-로 시작하고 영문·숫자·-·_ 20자 이상이 이어짐). sk-로 시작하는 OnePort 키를 따옴표 안에 그대로 넣었는지 확인하세요. 아무것도 보내지 않았습니다.');
    return 1;
  }

  const setup = await request(url, { action: 'setup' });
  if (!setup || setup.success !== true) {
    warn(failureLine('setup', setup, secrets, platform));
    return 1;
  }
  log('Google 시트와 비공개 Drive 폴더를 준비했습니다.');

  if (!key) {
    log(`ONEPORT_API_KEY가 비어 있어 키는 보내지 않았습니다. AI 판독을 쓰려면 config/local-connection.json의 ONEPORT_API_KEY에 OnePort 키를 넣고 ${npmRun('gas:init', platform)}을 다시 실행하세요. 기록 저장은 키 없이도 됩니다.`);
    return 0;
  }
  const saved = await request(url, { action: 'set_oneport_key', api_key: key });
  if (!saved || saved.success !== true) {
    warn(failureLine('set_oneport_key', saved, secrets, platform));
    return 1;
  }
  log('OnePort API 키를 GAS 스크립트 속성 ONEPORT_API_KEY에 저장했습니다.');
  return 0;
}

if (require.main === module) {
  init().then((code) => { process.exitCode = code; }, (error) => {
    // 설정 오류가 아닌 예외는 주소나 ID가 들어 있을 수 있어 가려서 보여 줍니다.
    console.error(`GAS 초기화를 마치지 못했습니다. ${redact(error && error.message)}`);
    process.exitCode = 1;
  });
}

module.exports = { init, needsApproval, redact, failureLine };
