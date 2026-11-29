'use strict';
// npm.cmd run setup:tm — 브라우저 안에서 모델을 학습하는 데 필요한 파일을 받아 둡니다. 서버 창이 아닌 터미널에서 한 번 실행합니다(인터넷 필요).
//   1) esbuild로 @tensorflow/tfjs와 @teachablemachine/image를 한 파일로 묶어 public/vendor/tm/runtime.js로 저장합니다.
//      브라우저에서 이 파일을 불러오면 window.tf와 window.tmImage로 쓸 수 있습니다.
//   2) 기초 모델 MobileNet v2(0.35)를 받아 public/vendor/tm-v2/에 같은 이름으로 저장합니다.
// 중간에 끊겼으면 같은 명령을 다시 실행해도 됩니다(받은 파일을 덮어씁니다).
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
// 화면 폴더: index.html이 있는 public 폴더
const PUBLIC_ROOT = path.join(ROOT, 'public');
const RUNTIME_FILE = path.join(PUBLIC_ROOT, 'vendor', 'tm', 'runtime.js');
const MOBILENET_DIR = path.join(PUBLIC_ROOT, 'vendor', 'tm-v2');
const MOBILENET_URL = 'https://storage.googleapis.com/teachable-machine-models/mobilenet_v2_weights_tf_dim_ordering_tf_kernels_0.35_224_no_top/';

// 묶는 입구 파일: 두 패키지를 불러와 window.tf와 window.tmImage에 넣는 네 줄
const ENTRY = [
  "import * as tf from '@tensorflow/tfjs';",
  "import * as tmImage from '@teachablemachine/image';",
  'window.tf = tf;',
  'window.tmImage = tmImage;'
].join('\n');

const fail = (message) => { console.error(message); process.exit(1); };

async function bundleRuntime() {
  let esbuild;
  try {
    esbuild = require('esbuild');
  } catch {
    fail('esbuild를 찾지 못했습니다. 먼저 npm.cmd install(macOS: npm install)을 실행하세요.');
  }
  console.log('학습 프로그램을 하나로 묶고 있어요(1~2분 걸릴 수 있습니다)...');
  fs.mkdirSync(path.dirname(RUNTIME_FILE), { recursive: true });
  try {
    await esbuild.build({
      stdin: { contents: ENTRY, resolveDir: ROOT, loader: 'js' },
      outfile: RUNTIME_FILE,
      bundle: true,
      minify: true,
      platform: 'browser',
      logLevel: 'warning'
    });
  } catch (error) {
    fail(`학습 프로그램을 묶지 못했습니다. @tensorflow/tfjs와 @teachablemachine/image가 설치됐는지 확인하세요(npm.cmd install). ${String(error.message || error).split('\n')[0]}`);
  }
  const size = fs.statSync(RUNTIME_FILE).size;
  console.log(`public/vendor/tm/runtime.js를 저장했습니다(${(size / 1024 / 1024).toFixed(1)}MB).`);
}

// 파일 하나를 받아 Buffer로 돌려줍니다. 실패하면 어느 파일이 실패했는지 알리고 멈춥니다.
async function download(name) {
  let response;
  try {
    response = await fetch(MOBILENET_URL + name);
  } catch (error) {
    fail(`기초 모델 파일을 받지 못했습니다: ${name} (${String(error.message || error)}). 인터넷 연결을 확인하고 다시 실행하세요.`);
  }
  if (!response.ok) fail(`기초 모델 파일을 받지 못했습니다: ${name} (HTTP ${response.status}). 다시 실행해도 같으면 알려 주세요.`);
  try {
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    fail(`기초 모델 파일을 끝까지 받지 못했습니다: ${name} (${String(error.message || error)}). 다시 실행하세요.`);
  }
}

// model.json을 읽고 거기 적힌 가중치 파일(weightsManifest 안의 paths)을 모두 받은 뒤, model.json을 마지막에 저장합니다.
async function downloadMobileNet() {
  console.log('기초 모델 MobileNet v2를 받고 있어요...');
  const modelBuffer = await download('model.json');
  let model;
  try {
    model = JSON.parse(modelBuffer.toString('utf8'));
  } catch {
    fail('기초 모델 파일을 읽지 못했습니다: model.json이 올바른 JSON이 아닙니다. 다시 실행하세요.');
  }
  const paths = [...new Set((model.weightsManifest || []).flatMap((group) => group.paths || []))];
  if (paths.length === 0) fail('기초 모델 파일을 읽지 못했습니다: model.json에 가중치 파일 목록이 없습니다.');
  fs.mkdirSync(MOBILENET_DIR, { recursive: true });
  let index = 0;
  for (const name of paths) {
    index += 1;
    const data = await download(name);
    fs.writeFileSync(path.join(MOBILENET_DIR, name), data);
    console.log(`  가중치 파일 ${index}/${paths.length} 저장: ${name}`);
  }
  fs.writeFileSync(path.join(MOBILENET_DIR, 'model.json'), modelBuffer);
  console.log(`public/vendor/tm-v2/에 기초 모델 파일 ${paths.length + 1}개를 저장했습니다.`);
}

async function main() {
  await bundleRuntime();
  await downloadMobileNet();
  console.log('학습 준비를 마쳤습니다. 서버를 켜고 브라우저를 새로고침하면 됩니다.');
}

main().catch((error) => fail(`학습 준비를 마치지 못했습니다. ${String((error && error.message) || error)}`));
