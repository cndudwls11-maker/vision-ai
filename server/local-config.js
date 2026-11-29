'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CONFIG_PATH = path.resolve(__dirname, '../config/local-connection.json');
const EXAMPLE_PATH = path.resolve(__dirname, '../config/local-connection.example.json');
const KEY_PATTERN = /^[A-Z0-9_]{1,40}$/;
const ALLOWED_KEYS = new Set([
  'GAS_WEBAPP_URL',
  'ONEPORT_API_KEY',
  'STORAGE_MODE',
  'GEMINI_MODE',
  'NOTEBOOKLM_MODE',
  'NOTEBOOKLM_NOTEBOOK_ID',
  'NOTEBOOKLM_SOURCE_IDS',
  'NOTEBOOKLM_MCP_COMMAND',
  'VISION_TM_ROOT'
]);
const RENAMED_KEYS = {
  GEMINI_API_KEY: '설정 키 GEMINI_API_KEY는 더 이상 쓰지 않는다. 사진 판독은 OnePort를 거치므로 OnePort 키를 ONEPORT_API_KEY에 넣고 npm run gas:init을 다시 실행한다. GEMINI_API_KEY 줄은 지운다.'
};
const MODE_VALUES = {
  STORAGE_MODE: ['live', 'mock'],
  GEMINI_MODE: ['off', 'mock', 'live'],
  NOTEBOOKLM_MODE: ['off', 'mock', 'live']
};

class LocalConfigError extends Error {}

function formatPosition(text, position) {
  const before = text.slice(0, position);
  const lines = before.split('\n');
  return `${lines.length}행 ${lines[lines.length - 1].length + 1}열`;
}

function findJsonErrorPosition(text) {
  const stack = [];
  let inString = false;
  let escaped = false;
  let lastSignificant = -1;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') {
      inString = true;
      continue;
    }
    if (/\s/.test(character)) continue;
    if (character === '{' || character === '[') stack.push(character);
    else if (character === '}' || character === ']') stack.pop();
    else if (character === ',') {
      lastSignificant = index;
      continue;
    }
    lastSignificant = index;
  }

  if (inString || escaped) return text.length;
  const last = text.trimEnd().length - 1;
  if (last >= 0 && (text[last] === ',' || text[last] === ':')) return last;
  if (stack.length > 0) return text.length;
  return Math.max(0, lastSignificant);
}

function loadLocalConfig(configPath = CONFIG_PATH) {
  if (!fs.existsSync(configPath)) {
    return resolveLocalConfig({}, []);
  }

  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    throw new LocalConfigError('설정 파일을 읽지 못했습니다.');
  }

  let config;
  try {
    config = JSON.parse(text);
  } catch (error) {
    const positionMatch = /(?:position|at position) (\d+)/i.exec(error.message);
    const position = positionMatch ? Number(positionMatch[1]) : findJsonErrorPosition(text);
    const location = `${formatPosition(text, position)}`;
    throw new LocalConfigError(`설정 파일의 JSON 형식이 올바르지 않습니다: ${location}`);
  }

  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new LocalConfigError('설정 파일은 { } 로 감싼 JSON 객체여야 한다.');
  }

  const warnings = [];
  const values = {};
  let malformedKeys = 0;
  for (const [key, value] of Object.entries(config)) {
    if (!KEY_PATTERN.test(key)) {
      malformedKeys += 1;
      continue;
    }
    if (RENAMED_KEYS[key]) {
      warnings.push(RENAMED_KEYS[key]);
      continue;
    }
    if (!ALLOWED_KEYS.has(key)) {
      warnings.push(`알 수 없는 설정 키 ${key}는 무시한다.`);
      continue;
    }
    if (typeof value !== 'string') {
      warnings.push(`${key} 값은 문자열이어야 한다. 이 값은 무시한다.`);
      continue;
    }
    values[key] = value;
  }
  if (malformedKeys > 0) {
    warnings.push(`형식이 맞지 않는 키 ${malformedKeys}개는 무시한다. 키 이름은 대문자·숫자·밑줄로 쓴다.`);
  }

  return resolveLocalConfig(values, warnings);
}

function resolveLocalConfig(values, warnings) {
  const settings = {};
  for (const key of ALLOWED_KEYS) {
    settings[key] = values[key] || process.env[key] || '';
  }

  // 저장소 스위치는 비워 두면 live이고, Gemini·NotebookLM 스위치는 비워 두면 저장소 스위치와 같은 값입니다.
  settings.STORAGE_MODE = modeValue(settings, 'STORAGE_MODE') || 'live';
  settings.GEMINI_MODE = modeValue(settings, 'GEMINI_MODE') || settings.STORAGE_MODE;
  settings.NOTEBOOKLM_MODE = modeValue(settings, 'NOTEBOOKLM_MODE') || settings.STORAGE_MODE;
  checkModes({ storage: settings.STORAGE_MODE, gemini: settings.GEMINI_MODE, notebooklm: settings.NOTEBOOKLM_MODE });

  return { warnings, settings };
}

function modeValue(settings, key) {
  const value = String(settings[key] || '').trim().toLowerCase();
  if (value && !MODE_VALUES[key].includes(value)) {
    throw new LocalConfigError(`${key} 값을 알아볼 수 없다. 허용 값은 ${MODE_VALUES[key].join(', ')}이다. 설정 파일이나 환경 변수의 ${key}를 고친다.`);
  }
  return value;
}

// 모의 결과가 실제 Google 시트 기록에 섞이지 않게 하고, Gemini는 Apps Script 안에서 부르므로 함께 쓸 수 없는 조합을 막습니다.
function checkModes(modes) {
  if (modes.storage === 'live' && modes.gemini === 'mock') {
    throw new LocalConfigError('STORAGE_MODE=live에서는 GEMINI_MODE=mock을 쓸 수 없다. 모의 사진 설명이 실제 Google 시트 기록에 저장되기 때문이다. GEMINI_MODE를 live나 off로 바꾸거나 STORAGE_MODE=mock으로 시작한다.');
  }
  if (modes.storage === 'live' && modes.notebooklm === 'mock') {
    throw new LocalConfigError('STORAGE_MODE=live에서는 NOTEBOOKLM_MODE=mock을 쓸 수 없다. 모의 근거가 실제 Google 시트 기록에 저장되기 때문이다. NOTEBOOKLM_MODE를 live나 off로 바꾸거나 STORAGE_MODE=mock으로 시작한다.');
  }
  if (modes.storage === 'mock' && modes.gemini === 'live') {
    throw new LocalConfigError('STORAGE_MODE=mock에서는 GEMINI_MODE=live를 쓸 수 없다. Gemini는 GAS 안에서 호출하므로 Google 시트 저장소 없이는 실제로 부를 수 없다. GEMINI_MODE를 mock이나 off로 바꾸거나 STORAGE_MODE=live로 시작한다.');
  }
  return modes;
}

// geminiModel(GAS에서 물어 온 판독 모델)을 주면 Gemini가 live일 때 "Gemini live(모델)"로 보여 줍니다.
function describeModes(modes, geminiModel) {
  const label = (mode) => (mode === 'off' ? '꺼짐' : mode);
  const gemini = modes.gemini === 'live' && geminiModel ? `live(${geminiModel})` : label(modes.gemini);
  return `연동 상태: 저장소 ${modes.storage === 'mock' ? '로컬 저장' : 'Google 시트'} · Gemini ${gemini} · NotebookLM ${label(modes.notebooklm)}`;
}

module.exports = { loadLocalConfig, LocalConfigError, CONFIG_PATH, EXAMPLE_PATH, checkModes, describeModes };