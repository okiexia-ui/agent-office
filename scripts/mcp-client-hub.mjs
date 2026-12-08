import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {chmodSync, mkdirSync, readFileSync} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {validateBaseUrl} from './studio-provider.mjs';

const MAX_SERVERS = 32;
const MAX_TOOLS_PER_SERVER = 64;
const MAX_ARGS = 32;
const MAX_HEADERS = 16;
const MAX_ENV = 32;
const MAX_BODY_BYTES = 65536;
const MAX_RPC_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 20000;
const DISCOVER_TIMEOUT_MS = 15000;
const CALL_TIMEOUT_MS = 30000;
const SERVER_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const TOOL_NAME_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection']);
const INITIALIZE_PARAMS = {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: {name: 'agent-office', version: '3.0.0'}
};

class HubError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const json = (data, status = 200, extra = {}) =>
  Response.json(data, {
    status,
    headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra}
  });

function textField(value, label, max, optional = false) {
  if (optional && (value === undefined || value === null)) return '';
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim()))
    throw new HubError(`${label}请填写${optional ? '不超过' : '1 至'} ${max} 个字符。`);
  return value.trim();
}

function checkedHeaders(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new HubError('请求头必须是键值对象。');
  const entries = Object.entries(value);
  if (entries.length > MAX_HEADERS) throw new HubError(`请求头最多允许 ${MAX_HEADERS} 项。`);
  const out = {};
  for (const [key, val] of entries) {
    const k = key.trim();
    if (!HEADER_NAME_RE.test(k) || FORBIDDEN_HEADERS.has(k.toLowerCase()))
      throw new HubError(`无效或不允许的请求头名称：${k.slice(0, 32)}`);
    if (typeof val !== 'string' || val.length > 4096 || /[\r\n\0]/.test(val))
      throw new HubError(`请求头 ${k} 的值无效。`);
    if (val.trim()) out[k] = val;
  }
  return out;
}

function checkedArgs(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_ARGS)
    throw new HubError(`命令行参数必须是数组且最多 ${MAX_ARGS} 项。`);
  return value.map(item => {
    if (typeof item !== 'string' || item.length > 1024 || /\0/.test(item)) throw new HubError('命令行参数格式无效。');
    return item;
  });
}

function checkedEnv(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new HubError('环境变量必须是键值对象。');
  const entries = Object.entries(value);
  if (entries.length > MAX_ENV) throw new HubError(`环境变量最多允许 ${MAX_ENV} 项。`);
  const out = {};
  for (const [key, val] of entries) {
    if (!ENV_KEY_RE.test(key)) throw new HubError(`无效的环境变量名：${key.slice(0, 32)}`);
    if (typeof val !== 'string' || val.length > 4096 || /\0/.test(val))
      throw new HubError(`环境变量 ${key} 的值无效。`);
    out[key] = val;
  }
  return out;
}

function normalizeInputSchema(schema) {
  if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
    return {type: 'object', properties: {}, ...schema};
  }
  return {type: 'object', properties: {}};
}

function normalizeTools(rawTools) {
  if (!Array.isArray(rawTools)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawTools) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name || !TOOL_NAME_RE.test(name) || seen.has(name)) continue;
    seen.add(name);
    const description = typeof item.description === 'string' ? item.description.trim().slice(0, 500) : '';
    out.push({
      name,
      description,
      inputSchema: normalizeInputSchema(item.inputSchema)
    });
    if (out.length >= MAX_TOOLS_PER_SERVER) break;
  }
  return out;
}

function collectSecrets(server) {
  const secrets = [];
  for (const map of [server?.headers, server?.env]) {
    if (!map || typeof map !== 'object') continue;
    for (const val of Object.values(map)) {
      if (typeof val !== 'string') continue;
      const trimmed = val.trim();
      if (trimmed.length >= 4) secrets.push(trimmed);
      const bearer = trimmed.replace(/^Bearer\s+/i, '').trim();
      if (bearer.length >= 4 && bearer !== trimmed) secrets.push(bearer);
    }
  }
  return secrets;
}

function redactSecrets(text, server) {
  let out = typeof text === 'string' ? text : String(text ?? '');
  for (const secret of collectSecrets(server)) {
    if (secret && out.includes(secret)) out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

function visibleServer(server) {
  return {
    id: server.id,
    name: server.name,
    transport: server.transport,
    ...(server.transport === 'http'
      ? {url: server.url}
      : {command: server.command, args: Array.isArray(server.args) ? server.args : []}),
    enabled: server.enabled !== false,
    status: server.status || 'idle',
    ...(server.error ? {error: server.error} : {}),
    tools: Array.isArray(server.tools) ? server.tools : [],
    hasHeaders: Boolean(server.headers && Object.keys(server.headers).length > 0),
    ...(server.transport === 'stdio' ? {hasEnv: Boolean(server.env && Object.keys(server.env).length > 0)} : {}),
    ...(server.discoveredAt ? {discoveredAt: server.discoveredAt} : {})
  };
}

async function readJsonBody(request, limit = MAX_BODY_BYTES) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new HubError('请使用 application/json 提交 MCP 服务配置。', 415);
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw new HubError('提交的内容超过大小限制。', 413);
  const reader = request.body?.getReader();
  if (!reader) throw new HubError('请求中缺少配置内容。', 400);
  let bytes = 0;
  const chunks = [];
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => {});
        throw new HubError('提交的内容超过大小限制。', 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  throw new HubError('需要一个有效的 JSON 对象。', 400);
}

async function readBoundedText(response, limit = MAX_RPC_RESPONSE_BYTES) {
  if (!response.body) return '';
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > limit) {
      await response.body?.cancel().catch(() => {});
      throw new Error('MCP 服务响应超过大小限制。');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes).toString('utf8');
}

function parseSseRpc(text, targetId) {
  let pending = [];
  let fallback = null;
  const flush = () => {
    if (!pending.length) return null;
    const raw = pending.join('\n').trim();
    pending = [];
    if (!raw || raw === '[DONE]') return null;
    try {
      const msg = JSON.parse(raw);
      if (msg && typeof msg === 'object') {
        if (targetId !== undefined && msg.id === targetId) return msg;
        if ('result' in msg || 'error' in msg) fallback = msg;
      }
    } catch {}
    return null;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine) {
      const hit = flush();
      if (hit) return hit;
      continue;
    }
    if (rawLine.startsWith('data:')) {
      let payload = rawLine.slice(5);
      if (payload.startsWith(' ')) payload = payload.slice(1);
      pending.push(payload);
    }
  }
  return flush() || fallback;
}

function flattenToolResult(result, server) {
  const isError = Boolean(result?.isError);
  let text = '';
  if (Array.isArray(result?.content)) {
    const parts = [];
    for (const part of result.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text);
      else if (part.type === 'resource' && typeof part.resource?.text === 'string') parts.push(part.resource.text);
      else parts.push(JSON.stringify(part));
    }
    text = parts.join('\n');
  } else if (result?.structuredContent !== undefined) {
    text = JSON.stringify(result.structuredContent);
  } else if (typeof result === 'string') {
    text = result;
  } else if (result !== undefined && result !== null) {
    text = JSON.stringify(result);
  }
  const clean = redactSecrets(text, server).slice(0, MAX_TOOL_OUTPUT_CHARS);
  return {ok: !isError, text: clean || (isError ? '外部工具执行失败。' : '(empty)')};
}

function parseToolArgs(rawArgs) {
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') return {};
  if (typeof rawArgs === 'string') {
    const parsed = JSON.parse(rawArgs);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('工具参数必须是 JSON 对象。');
    return parsed;
  }
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  throw new Error('工具参数必须是 JSON 对象。');
}

function sanitizeToolFnPart(toolName) {
  return toolName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'tool';
}

export function openMcpClientHub({dir, send = fetch, spawnProcess = spawn, onChange = null} = {}) {
  if (typeof dir !== 'string' || !dir.trim()) throw new Error('openMcpClientHub requires a directory path.');
  mkdirSync(dir, {recursive: true, mode: 0o700});
  chmodSync(dir, 0o700);
  const file = path.join(dir, 'mcp-servers.json');
  let data = {version: 1, servers: []};
  try {
    const raw = readFileSync(file, 'utf8');
    chmodSync(file, 0o600);
    const parsed = JSON.parse(raw);
    if (parsed && parsed.version === 1 && Array.isArray(parsed.servers)) {
      data = {version: 1, servers: parsed.servers};
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw new Error('无法读取外部 MCP 服务配置。');
  }

  let tail = Promise.resolve();
  let closed = false;
  let nextRpcId = 1;
  // HTTP servers this process has initialized: the session ID each returned, or null when the
  // server keeps no sessions. Sessions live only in memory, so a restart starts new ones.
  const httpSessions = new Map();
  const stdioClients = new Map();

  function enqueue(fn) {
    const next = tail.then(fn);
    tail = next.catch(() => {});
    return next;
  }

  function notifyChange() {
    if (typeof onChange !== 'function') return;
    try {
      onChange();
    } catch {
      // Observer errors must never break hub state changes.
    }
  }

  async function persist(next) {
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      await fs.writeFile(temp, JSON.stringify(next, null, 2), {mode: 0o600, flag: 'wx'});
      await fs.rename(temp, file);
      data = next;
    } finally {
      await fs.rm(temp, {force: true});
    }
  }

  async function stopStdioClient(serverId) {
    const client = stdioClients.get(serverId);
    if (!client) return;
    stdioClients.delete(serverId);
    await client.close();
  }

  function createStdioClient(server) {
    let child;
    try {
      child = spawnProcess(server.command, Array.isArray(server.args) ? server.args : [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {...process.env, ...(server.env || {})},
        windowsHide: true
      });
    } catch (error) {
      throw new Error('无法启动本地 MCP 进程：' + redactSecrets(error?.message || 'spawn failed', server));
    }

    const pending = new Map();
    let stdoutBuf = '';
    let exited = false;
    let initPromise = null;
    let exitResolve;
    const exitPromise = new Promise(resolve => {
      exitResolve = resolve;
    });

    const failAll = reason => {
      for (const [id, waiter] of pending) {
        clearTimeout(waiter.timer);
        if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
        waiter.reject(reason);
        pending.delete(id);
      }
    };

    const handleLine = line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || msg.id === undefined) return;
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      if (msg.error) {
        waiter.reject(new Error(redactSecrets(msg.error.message || 'MCP 服务返回错误。', server)));
      } else {
        waiter.resolve(msg.result);
      }
    };

    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', chunk => {
      stdoutBuf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (stdoutBuf.length > MAX_RPC_RESPONSE_BYTES) {
        stdoutBuf = '';
        failAll(new Error('本地 MCP 进程输出超过大小限制。'));
        void close();
        return;
      }
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        handleLine(line);
      }
    });
    // Drain stderr so child processes never block on a full pipe.
    child.stderr?.on('data', () => {});
    child.stdin?.on('error', () => {});

    const onTerminate = reason => {
      if (exited) return;
      exited = true;
      if (stdioClients.get(server.id) === client) stdioClients.delete(server.id);
      failAll(reason);
      exitResolve();
    };

    child.once('error', err => {
      onTerminate(new Error('本地 MCP 进程异常：' + redactSecrets(err?.message || 'error', server)));
    });
    child.once('exit', (code, sig) => {
      onTerminate(new Error(`本地 MCP 进程已退出（${sig || code || 0}）。`));
    });

    function request(method, params, {timeoutMs, signal} = {}) {
      if (exited || closed) return Promise.reject(new Error('本地 MCP 进程未在运行。'));
      if (signal?.aborted) return Promise.reject(signal.reason || new DOMException('Aborted', 'AbortError'));
      const id = nextRpcId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          reject(new Error(`MCP 请求 ${method} 超时。`));
        }, timeoutMs);
        timer.unref?.();
        const onAbort = () => {
          pending.delete(id);
          clearTimeout(timer);
          reject(signal.reason || new DOMException('Aborted', 'AbortError'));
        };
        if (signal) signal.addEventListener('abort', onAbort, {once: true});
        pending.set(id, {resolve, reject, timer, signal, onAbort});
        try {
          child.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n');
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(new Error('向本地 MCP 进程写入失败：' + redactSecrets(error?.message || 'write error', server)));
        }
      });
    }

    function notify(method, params = {}) {
      if (exited || closed || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(JSON.stringify({jsonrpc: '2.0', method, params}) + '\n');
      } catch {}
    }

    async function ensureInitialized({timeoutMs = DISCOVER_TIMEOUT_MS, signal} = {}) {
      if (!initPromise) {
        initPromise = (async () => {
          await request('initialize', INITIALIZE_PARAMS, {timeoutMs, signal});
          notify('notifications/initialized', {});
        })().catch(error => {
          initPromise = null;
          throw error;
        });
      }
      return initPromise;
    }

    async function close() {
      failAll(new Error('本地 MCP 进程已关闭。'));
      try {
        child.stdin?.end();
      } catch {}
      if (!exited) {
        try {
          child.kill('SIGTERM');
        } catch {}
        let killTimer;
        let giveUpTimer;
        await Promise.race([
          exitPromise,
          new Promise(resolve => {
            killTimer = setTimeout(() => {
              if (!exited) {
                try {
                  child.kill('SIGKILL');
                } catch {}
              }
            }, 600);
            killTimer.unref?.();
            giveUpTimer = setTimeout(resolve, 1200);
            giveUpTimer.unref?.();
          })
        ]);
        clearTimeout(killTimer);
        clearTimeout(giveUpTimer);
      }
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
    }

    const client = {request, notify, ensureInitialized, close, isExited: () => exited};
    stdioClients.set(server.id, client);
    return client;
  }

  async function httpRpc(server, method, params, {timeoutMs, signal, notification = false} = {}) {
    const id = notification ? undefined : nextRpcId++;
    const deadline = AbortSignal.timeout(timeoutMs);
    const reqSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    signal?.throwIfAborted();
    const sessionId = httpSessions.get(server.id);
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(server.headers || {}),
      ...(sessionId ? {'Mcp-Session-Id': sessionId} : {})
    };
    const payload = notification
      ? {jsonrpc: '2.0', method, ...(params !== undefined ? {params} : {})}
      : {jsonrpc: '2.0', id, method, ...(params !== undefined ? {params} : {})};
    let response;
    try {
      response = await send(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: reqSignal
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new Error(`MCP 服务请求 ${method} 超时。`);
      throw new Error('连接外部 MCP 服务失败，请检查地址与网络。');
    }
    const returnedSession = response.headers?.get?.('mcp-session-id');
    if (returnedSession) httpSessions.set(server.id, returnedSession);
    if (notification) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error(`外部 MCP 服务返回 HTTP ${response.status}。`), {
        status: response.status,
        sessionId: sessionId || null
      });
    }
    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    const raw = await readBoundedText(response);
    let dataObj;
    if (contentType.includes('text/event-stream')) {
      dataObj = parseSseRpc(raw, id);
    } else {
      try {
        dataObj = JSON.parse(raw);
      } catch {
        throw new Error('外部 MCP 服务未返回可解析的 JSON-RPC 响应。');
      }
    }
    if (!dataObj || typeof dataObj !== 'object') throw new Error('外部 MCP 服务返回了空响应。');
    if (dataObj.error) {
      throw new Error(redactSecrets(dataObj.error.message || '外部 MCP 服务返回错误。', server));
    }
    if (!('result' in dataObj)) throw new Error('外部 MCP 服务缺少 result 字段。');
    return dataObj.result;
  }

  // Servers that keep sessions accept requests only inside an initialized session.
  async function initializeHttp(server, {signal} = {}) {
    httpSessions.delete(server.id);
    try {
      await httpRpc(server, 'initialize', INITIALIZE_PARAMS, {timeoutMs: DISCOVER_TIMEOUT_MS, signal});
      await httpRpc(server, 'notifications/initialized', {}, {timeoutMs: 5000, signal, notification: true}).catch(
        () => {}
      );
    } catch (error) {
      httpSessions.delete(server.id);
      throw error;
    }
    if (!httpSessions.has(server.id)) httpSessions.set(server.id, null);
  }

  async function callHttpTool(server, params, {signal} = {}) {
    if (!httpSessions.has(server.id)) await initializeHttp(server, {signal});
    try {
      return await httpRpc(server, 'tools/call', params, {timeoutMs: CALL_TIMEOUT_MS, signal});
    } catch (error) {
      // A server answers 404 to a session it no longer knows, and the client must start a new
      // one. The tool did not run, so sending the call again in the new session is safe.
      if (error?.status !== 404 || !error.sessionId) throw error;
      if (!httpSessions.has(server.id) || httpSessions.get(server.id) === error.sessionId)
        await initializeHttp(server, {signal});
      return httpRpc(server, 'tools/call', params, {timeoutMs: CALL_TIMEOUT_MS, signal});
    }
  }

  function findServer(id) {
    return data.servers.find(s => s.id === id) || null;
  }

  function buildServerRecord(fields, previous) {
    const name = textField(fields.name, '服务名称', 80);
    const transport = fields.transport;
    if (transport !== 'http' && transport !== 'stdio') throw new HubError('transport 必须是 "http" 或 "stdio"。');
    if (fields.enabled !== undefined && typeof fields.enabled !== 'boolean')
      throw new HubError('enabled 必须是布尔值。');
    if (fields.clearHeaders !== undefined && typeof fields.clearHeaders !== 'boolean')
      throw new HubError('clearHeaders 必须是布尔值。');
    if (fields.clearEnv !== undefined && typeof fields.clearEnv !== 'boolean')
      throw new HubError('clearEnv 必须是布尔值。');

    let id = previous?.id;
    if (!id) {
      if (fields.id !== undefined && fields.id !== null && fields.id !== '') {
        if (typeof fields.id !== 'string' || !SERVER_ID_RE.test(fields.id.trim()))
          throw new HubError('服务 ID 格式无效。');
        id = fields.id.trim();
      } else {
        id = 'mcp-' + randomUUID().slice(0, 8);
      }
    }

    const base = {
      id,
      name,
      transport,
      enabled: fields.enabled !== undefined ? fields.enabled : (previous?.enabled ?? true),
      status: previous?.status || 'idle',
      error: previous?.error || '',
      tools: Array.isArray(previous?.tools) ? previous.tools : [],
      ...(previous?.discoveredAt ? {discoveredAt: previous.discoveredAt} : {})
    };

    if (transport === 'http') {
      let url;
      try {
        url = validateBaseUrl(textField(fields.url, 'MCP 服务地址', 2048));
      } catch {
        throw new HubError('请填写 HTTPS 或本机回环 HTTP 的 MCP 服务地址，且不能包含凭证或查询参数。');
      }
      const nextHeaders = checkedHeaders(fields.headers);
      const sameOrigin =
        previous?.transport === 'http' && previous.url && new URL(previous.url).origin === new URL(url).origin;
      const headers = fields.clearHeaders
        ? {}
        : nextHeaders !== undefined
          ? nextHeaders
          : sameOrigin && previous?.headers
            ? previous.headers
            : {};
      return {
        ...base,
        url,
        ...(Object.keys(headers).length ? {headers} : {})
      };
    }

    const command = textField(fields.command, '启动命令', 256);
    if (/[\0\r\n]/.test(command)) throw new HubError('启动命令包含不允许的控制字符。');
    const args = checkedArgs(fields.args);
    const nextEnv = checkedEnv(fields.env);
    const sameCommand = previous?.transport === 'stdio' && previous.command === command;
    const env = fields.clearEnv
      ? {}
      : nextEnv !== undefined
        ? nextEnv
        : sameCommand && previous?.env
          ? previous.env
          : {};
    return {
      ...base,
      command,
      args,
      ...(Object.keys(env).length ? {env} : {})
    };
  }

  async function upsertServer(fields) {
    return enqueue(async () => {
      if (closed) throw new HubError('MCP 客户端中心正在关闭。', 503);
      const requestedId = typeof fields.id === 'string' && fields.id.trim() ? fields.id.trim() : null;
      const previous = requestedId ? findServer(requestedId) : null;
      if (!previous && data.servers.length >= MAX_SERVERS)
        throw new HubError(`最多可配置 ${MAX_SERVERS} 个外部 MCP 服务。`, 409);
      const record = buildServerRecord(fields, previous);
      if (previous) {
        httpSessions.delete(previous.id);
        await stopStdioClient(previous.id);
      }
      const servers = previous
        ? data.servers.map(item => (item.id === record.id ? record : item))
        : [...data.servers, record];
      await persist({...data, servers});
      notifyChange();
      return {server: visibleServer(record), created: !previous};
    });
  }

  async function removeServer(serverId) {
    return enqueue(async () => {
      if (closed) throw new HubError('MCP 客户端中心正在关闭。', 503);
      const existing = findServer(serverId);
      if (!existing) throw new HubError('找不到这个外部 MCP 服务。', 404);
      httpSessions.delete(serverId);
      await stopStdioClient(serverId);
      await persist({...data, servers: data.servers.filter(item => item.id !== serverId)});
      notifyChange();
      return {deleted: true};
    });
  }

  async function discover(serverId, {signal} = {}) {
    return enqueue(async () => {
      if (closed) throw new HubError('MCP 客户端中心正在关闭。', 503);
      const server = findServer(serverId);
      if (!server) throw new HubError('找不到这个外部 MCP 服务。', 404);
      let updated;
      try {
        let listed;
        if (server.transport === 'http') {
          await initializeHttp(server, {signal});
          listed = await httpRpc(server, 'tools/list', {}, {timeoutMs: DISCOVER_TIMEOUT_MS, signal});
        } else {
          await stopStdioClient(server.id);
          const client = createStdioClient(server);
          await client.ensureInitialized({timeoutMs: DISCOVER_TIMEOUT_MS, signal});
          listed = await client.request('tools/list', {}, {timeoutMs: DISCOVER_TIMEOUT_MS, signal});
        }
        const tools = normalizeTools(listed?.tools);
        updated = {...server, status: 'connected', error: '', tools, discoveredAt: Date.now()};
      } catch (error) {
        if (server.transport === 'stdio') await stopStdioClient(server.id).catch(() => {});
        const msg = redactSecrets(error?.message || '发现工具失败。', server).slice(0, 300);
        updated = {...server, status: 'error', error: msg};
      }
      const servers = data.servers.map(item => (item.id === server.id ? updated : item));
      await persist({...data, servers});
      notifyChange();
      return {server: visibleServer(updated), tools: updated.tools};
    });
  }

  function resolveAuthorizedEntries(allowedToolIds) {
    if (!Array.isArray(allowedToolIds) || !allowedToolIds.length) return [];
    const seenIds = new Set();
    const entries = [];
    for (const rawId of allowedToolIds) {
      if (typeof rawId !== 'string') continue;
      const sep = rawId.indexOf(':');
      if (sep <= 0) continue;
      const serverId = rawId.slice(0, sep);
      const toolName = rawId.slice(sep + 1);
      const canonical = `${serverId}:${toolName}`;
      if (seenIds.has(canonical)) continue;
      const server = findServer(serverId);
      if (!server || server.enabled === false) continue;
      const tool = (server.tools || []).find(t => t.name === toolName);
      if (!tool) continue;
      seenIds.add(canonical);
      const index = entries.length;
      const mappedName = `mcp__${index}__${sanitizeToolFnPart(tool.name)}`;
      entries.push({mappedName, serverId: server.id, server, toolName: tool.name, tool});
    }
    return entries;
  }

  function toolsForMember(allowedToolIds) {
    return resolveAuthorizedEntries(allowedToolIds).map(({mappedName, server, tool}) => ({
      type: 'function',
      function: {
        name: mappedName,
        description: `[${server.name}] ${tool.description || tool.name}`.slice(0, 512),
        parameters: normalizeInputSchema(tool.inputSchema)
      }
    }));
  }

  async function callAuthorizedTool(allowedToolIds, mappedName, rawArgs, {signal} = {}) {
    if (closed) return {ok: false, text: 'MCP 客户端中心已关闭。', serverId: null, toolName: null};
    const entries = resolveAuthorizedEntries(allowedToolIds);
    const match = entries.find(item => item.mappedName === mappedName);
    if (!match) {
      return {ok: false, text: '该成员未被授权调用此外部 MCP 工具。', serverId: null, toolName: null};
    }
    const {server, serverId, toolName} = match;
    let parsedArgs;
    try {
      parsedArgs = parseToolArgs(rawArgs);
    } catch (error) {
      return {ok: false, text: error.message, serverId, toolName};
    }
    try {
      let result;
      if (server.transport === 'http') {
        result = await callHttpTool(server, {name: toolName, arguments: parsedArgs}, {signal});
      } else {
        let client = stdioClients.get(server.id);
        if (!client || client.isExited()) {
          client = createStdioClient(server);
        }
        await client.ensureInitialized({timeoutMs: DISCOVER_TIMEOUT_MS, signal});
        result = await client.request(
          'tools/call',
          {name: toolName, arguments: parsedArgs},
          {timeoutMs: CALL_TIMEOUT_MS, signal}
        );
      }
      const flat = flattenToolResult(result, server);
      return {ok: flat.ok, text: flat.text, serverId, toolName};
    } catch (error) {
      signal?.throwIfAborted();
      const message = redactSecrets(error?.message || '外部 MCP 工具调用失败。', server).slice(
        0,
        MAX_TOOL_OUTPUT_CHARS
      );
      return {ok: false, text: message, serverId, toolName};
    }
  }

  async function handleFetch(request) {
    try {
      const url = new URL(request.url);
      if (
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
        request.headers.get('sec-fetch-site') === 'cross-site' ||
        (request.headers.has('origin') && request.headers.get('origin') !== url.origin)
      ) {
        return json({error: 'MCP 客户端接口仅接受本机同源请求。'}, 403);
      }
      if (closed) return json({error: 'MCP 客户端中心正在关闭。'}, 503);

      if (url.pathname === '/api/local/mcp-servers') {
        if (request.method === 'GET') {
          return json({servers: data.servers.map(visibleServer)});
        }
        if (request.method === 'POST') {
          const fields = await readJsonBody(request);
          const {server, created} = await upsertServer(fields);
          return json({server}, created ? 201 : 200);
        }
        return json({error: 'Method not allowed.'}, 405, {Allow: 'GET, POST'});
      }

      const discoverRoute = /^\/api\/local\/mcp-servers\/([a-zA-Z0-9_-]{1,64})\/discover$/.exec(url.pathname);
      if (discoverRoute) {
        if (request.method !== 'POST') return json({error: 'Method not allowed.'}, 405, {Allow: 'POST'});
        const result = await discover(discoverRoute[1], {signal: request.signal});
        return json(result, 200);
      }

      const itemRoute = /^\/api\/local\/mcp-servers\/([a-zA-Z0-9_-]{1,64})$/.exec(url.pathname);
      if (itemRoute) {
        if (request.method !== 'DELETE') return json({error: 'Method not allowed.'}, 405, {Allow: 'DELETE'});
        const result = await removeServer(itemRoute[1]);
        return json(result, 200);
      }

      return json({error: 'MCP 客户端接口不存在。'}, 404);
    } catch (error) {
      if (error instanceof HubError) return json({error: error.message}, error.status);
      return json({error: '外部 MCP 服务配置处理失败。'}, 500);
    }
  }

  async function close() {
    closed = true;
    await enqueue(async () => {
      const ids = [...stdioClients.keys()];
      await Promise.allSettled(ids.map(id => stopStdioClient(id)));
      stdioClients.clear();
      httpSessions.clear();
    });
  }

  return {
    list: () => data.servers.map(visibleServer),
    upsert: upsertServer,
    remove: removeServer,
    discover,
    toolsForMember,
    callAuthorizedTool,
    fetch: handleFetch,
    close
  };
}
