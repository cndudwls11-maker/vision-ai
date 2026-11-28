'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport, getDefaultEnvironment } = require('@modelcontextprotocol/sdk/client/stdio.js');

function findExecutable(command, env = process.env) {
  const name = String(command || '').trim().replace(/^"|"$/g, '');
  if (!name) return null;
  const isPath = path.isAbsolute(name) || name.includes('/') || name.includes('\\');
  const envPath = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] || '';
  const directories = isPath ? [''] : envPath.split(path.delimiter).filter(Boolean);
  const names = process.platform === 'win32' && !path.extname(name) ? [name, `${name}.exe`] : [name];
  for (const directory of directories) {
    for (const candidateName of names) {
      const candidate = isPath ? candidateName : path.join(directory.replace(/^"|"$/g, ''), candidateName);
      try {
        if (fs.statSync(candidate).isFile()) {
          if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
          return candidate;
        }
      } catch {
        // 다음 경로를 확인합니다.
      }
    }
  }
  return null;
}

function withoutEmails(value) {
  const email = /[^\s@"'<>()[\]{},;:]+@[^\s@"'<>()[\]{},;:]+\.[A-Za-z]{2,}/g;
  const wholeEmail = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;
  if (typeof value === 'string') return wholeEmail.test(value) ? undefined : value.replace(email, '(메일 생략)');
  if (Array.isArray(value)) return value.map(withoutEmails).filter((item) => item !== undefined);
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (key.toLowerCase() === 'email') continue;
      const clean = withoutEmails(item);
      if (clean !== undefined) result[key] = clean;
    }
    return result;
  }
  return value;
}

async function validateLiveCitation({ sourceId, quote, sourceIds, getContent }) {
  const source = typeof sourceId === 'string' ? sourceId.trim() : '';
  const citation = typeof quote === 'string' ? quote.trim() : '';
  const insufficient = (notes) => ({ match: false, sufficient: false, notes });
  if (!source) return insufficient('질의 응답에 구체적인 출처 참조(source_id)가 명시되지 않은 출처 불명이므로 근거 부족(insufficient_evidence)으로 판정합니다.');
  if (!citation) return insufficient('질의 응답에 기준 원문 인용(cited_text)이 포함되지 않아 근거 부족(insufficient_evidence)으로 판정합니다.');
  if (!sourceIds.includes(source)) return insufficient(`허용되지 않은 외부 출처(${source}) 인용으로 근거 부족(insufficient_evidence)으로 판정합니다.`);

  let response;
  try {
    response = await getContent(source);
  } catch (error) {
    throw new Error(`가상 공장 소스 원문 조회 실패: ${error.message}`);
  }
  if (!response || response.status !== 'success') {
    throw new Error(`가상 공장 소스 원문 조회 실패 (상태: ${response?.status || '알 수 없음'}): ${response?.error || response?.message || '원문 없음'}`);
  }
  const content = typeof response.content === 'string' ? response.content : '';
  const normalize = (text) => text.replace(/\s+/g, ' ').trim();
  if (!normalize(content)) return insufficient('출처 원문이 비어 있거나 불명확하여 근거 부족(insufficient_evidence)으로 판정합니다.');
  if (!normalize(content).includes(normalize(citation))) {
    return insufficient('인용문이 조회된 실제 소스 원문에 정확히 부합하지 않거나 임의 추가 문장이 포함되어 근거 부족으로 판정합니다.');
  }
  return { match: true, sufficient: true, notes: '허용된 소스의 기준 원문 인용 일치 확인 완료' };
}

function createNotebookLMConnection({ mode, settings = {}, env = process.env }) {
  let client = null;
  let transport = null;
  let connecting = null;
  let closing = false;
  let authChecked = false;
  const configuredCommand = String(settings.NOTEBOOKLM_MCP_COMMAND || '').trim();
  const command = configuredCommand || (process.platform === 'win32' ? 'notebooklm-mcp.exe' : 'notebooklm-mcp');
  const executable = findExecutable(command, env);
  const missing = configuredCommand
    ? 'NOTEBOOKLM_MCP_COMMAND에 지정한 실행 파일을 찾지 못했습니다. 경로를 확인하거나 notebooklm-mcp를 설치하세요.'
    : 'PATH에서 notebooklm-mcp 실행 파일을 찾지 못했습니다. notebooklm-mcp를 설치하거나 NOTEBOOKLM_MCP_COMMAND를 지정하세요.';

  async function connect() {
    if (client) return client;
    if (connecting) return connecting;
    if (closing) throw new Error('서버가 종료 중입니다.');
    if (!executable) throw new Error(missing);
    connecting = (async () => {
      const childEnv = { ...getDefaultEnvironment() };
      for (const [key, value] of Object.entries(env)) {
        if (key.toUpperCase().startsWith('NOTEBOOKLM_') && typeof value === 'string') childEnv[key] = value;
      }
      Object.assign(childEnv, { NOTEBOOKLM_HL: 'ko', NOTEBOOKLM_RATE_LIMIT_MAX_RETRIES: '0', NOTEBOOKLM_DISABLE_HEADLESS_REFRESH: '1' });
      const nextTransport = new StdioClientTransport({ command: executable, args: ['--transport', 'stdio'], env: childEnv, stderr: 'pipe' });
      const nextClient = new Client({ name: 'vision-risk-dashboard', version: '1.0.0' });
      nextClient.onclose = () => {
        if (client === nextClient) { client = null; transport = null; }
      };
      try {
        await nextClient.connect(nextTransport, { timeout: 10000 });
        if (closing) throw new Error('서버가 종료 중입니다.');
        client = nextClient;
        transport = nextTransport;
        return nextClient;
      } catch (error) {
        await nextTransport.close().catch(() => {});
        throw error;
      }
    })();
    try { return await connecting; } finally { connecting = null; }
  }

  return {
    executableFound: Boolean(executable),
    async query({ standard, query }) {
      const notebookId = String(settings.NOTEBOOKLM_NOTEBOOK_ID || '').trim();
      const sourceIds = String(settings.NOTEBOOKLM_SOURCE_IDS || '').split(',').map((value) => value.trim()).filter(Boolean);
      const missingKeys = [];
      if (!notebookId) missingKeys.push('NOTEBOOKLM_NOTEBOOK_ID');
      if (!sourceIds.length) missingKeys.push('NOTEBOOKLM_SOURCE_IDS');
      if (missingKeys.length) throw new Error(`${missingKeys.join(', ')} 설정을 채운 뒤 로컬 서버를 다시 시작하세요.`);
      let active;
      try {
        active = await connect();
      } catch (error) {
        throw new Error(`NotebookLM 질의가 실패했습니다: ${error.message}`);
      }
      if (!authChecked) {
        const status = await this.status();
        if (!status.connected) throw new Error(`NotebookLM 질의가 실패했습니다: ${status.error}`);
        if (status.authStatus !== 'configured') {
          throw new Error('NotebookLM 로그인이 필요하거나 만료되었습니다. nlm login --storage protected로 로그인한 뒤 로컬 서버를 다시 시작하세요.');
        }
        authChecked = true;
      }
      try {
        const response = await active.callTool({
          name: 'notebook_query',
          arguments: {
            notebook_id: notebookId,
            source_ids: sourceIds,
            query: `현장 기준 ${standard.id}(${standard.name}) 관련: ${query} 답변 끝에 추가 질문이나 제안을 붙이지 마세요.`,
            timeout: 120
          }
        }, undefined, { timeout: 135000 });
        const text = (response.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');
        let result;
        try { result = JSON.parse(text); } catch { throw new Error('응답을 읽을 수 없습니다.'); }
        if (response.isError || result.status === 'error') {
          const reason = String(result.error || result.message || '이유 없음');
          if (result.error_details?.category === 'deadline_exceeded' || /timeout|timed out|deadline.exceeded/i.test(reason)) {
            const error = new Error(reason);
            error.code = 'NOTEBOOKLM_TIMEOUT';
            throw error;
          }
          throw new Error(reason);
        }
        const reference = Array.isArray(result.references) ? result.references[0] || {} : {};
        const sourceId = typeof reference.source_id === 'string' ? reference.source_id.trim() : '';
        const quote = typeof reference.cited_text === 'string' ? reference.cited_text : '';
        const verification = await validateLiveCitation({
          sourceId,
          quote,
          sourceIds,
          getContent: async (id) => {
            const sourceResponse = await active.callTool({ name: 'source_get_content', arguments: { source_id: id } }, undefined, { timeout: 135000 });
            const sourceText = (sourceResponse.content || []).filter((item) => item.type === 'text').map((item) => item.text).join('\n');
            let parsed;
            try { parsed = JSON.parse(sourceText); } catch { throw new Error('원문 응답을 읽을 수 없습니다.'); }
            if (sourceResponse.isError && parsed.status === 'success') throw new Error(parsed.error || '원문 요청에 실패했습니다.');
            return parsed;
          }
        });
        return {
          query,
          notebook_id: notebookId,
          source_id: sourceId,
          answer: typeof result.answer === 'string' ? result.answer : '',
          quote,
          ...verification
        };
      } catch (error) {
        if ((error.message || '').startsWith('가상 공장 소스 원문 조회 실패')) throw error;
        if (error.code === -32001 || error.code === 'NOTEBOOKLM_TIMEOUT' || /timeout|timed out|deadline.exceeded/i.test(error.message || '')) {
          throw new Error('NotebookLM 응답 시간이 지났습니다. 잠시 뒤 관련 기준 찾기를 다시 눌러 주세요.');
        }
        if (/auth|login|로그인|unauthenticated|stale/i.test(error.message || '')) {
          authChecked = false;
          throw new Error('NotebookLM 로그인이 필요하거나 만료되었습니다. nlm login --storage protected로 로그인한 뒤 로컬 서버를 다시 시작하세요.');
        }
        throw new Error(`NotebookLM 질의가 실패했습니다: ${error.message}`);
      }
    },
    async status() {
      if (mode === 'off') return { connected: false, authStatus: 'off' };
      try {
        const active = await connect();
        const tools = await active.listTools({}, { timeout: 10000 });
        const availableTools = (tools.tools || []).map((tool) => tool.name);
        let authStatus = 'unknown';
        let serverInfo = null;
        if (availableTools.includes('server_info')) {
          try {
            const response = await active.callTool({ name: 'server_info', arguments: {} }, undefined, { timeout: 10000 });
            const text = (response.content || []).filter((item) => item.type === 'text').map((item) => item.text).join(' ');
            const info = JSON.parse(text);
            if (typeof info.auth_status === 'string') authStatus = info.auth_status;
            serverInfo = withoutEmails(info);
          } catch {
            // 서버 정보가 없으면 연결은 유지하고 인증 상태만 unknown으로 둡니다.
          }
        }
        return { connected: true, authStatus, availableTools, serverInfo };
      } catch (error) {
        return { connected: false, authStatus: 'unreachable', error: executable
          ? `NotebookLM MCP 연결에 실패했습니다: ${error.message}. 실행 파일과 NOTEBOOKLM_MCP_COMMAND를 확인하세요.`
          : missing };
      }
    },
    async close() {
      closing = true;
      if (connecting) await connecting.catch(() => {});
      const active = client;
      const activeTransport = transport;
      client = null;
      transport = null;
      if (active) await active.close().catch(() => {});
      else if (activeTransport) await activeTransport.close().catch(() => {});
    }
  };
}

module.exports = { createNotebookLMConnection, findExecutable, withoutEmails, validateLiveCitation };