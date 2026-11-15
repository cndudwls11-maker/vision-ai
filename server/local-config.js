'use strict';

const fs = require('node:fs');
const path = require('node:path');

const CONFIG_PATH = path.resolve(__dirname, '../config/local-connection.json');
const EXAMPLE_PATH = path.resolve(__dirname, '../config/local-connection.example.json');
const KEY_PATTERN = /^[A-Z0-9_]{1,40}$/;
const ALLOWED_KEYS = new Set();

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
    return { warnings: [] };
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
  let malformedKeys = 0;
  for (const [key, value] of Object.entries(config)) {
    if (!KEY_PATTERN.test(key)) {
      malformedKeys += 1;
      continue;
    }
    if (!ALLOWED_KEYS.has(key)) {
      warnings.push(`알 수 없는 설정 키 ${key}는 무시한다.`);
      continue;
    }
    if (typeof value !== 'string') {
      warnings.push(`${key} 값은 문자열이어야 한다. 이 값은 무시한다.`);
    }
  }
  if (malformedKeys > 0) {
    warnings.push(`형식이 맞지 않는 키 ${malformedKeys}개는 무시한다. 키 이름은 대문자·숫자·밑줄로 쓴다.`);
  }

  return { warnings };
}

module.exports = { loadLocalConfig, LocalConfigError, CONFIG_PATH, EXAMPLE_PATH };