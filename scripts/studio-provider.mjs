import {projectToolSpec} from './pi-project-extension.mjs';
import {projectOperation} from './pi-documents.mjs';
// The local office sends only this agent's instructions and the current conversation to its configured API.
export class ModelServiceError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function validateBaseUrl(value) {
  const invalid = '请填写模型 API 的 HTTPS 基础地址。本机回环地址也可以使用 HTTP。';
  if (typeof value !== 'string') throw new Error(invalid);
  const base = value.trim();
  if (!/^https?:\/\//i.test(base) || /[\s\\?#]/.test(base) || !URL.canParse(base)) throw new Error(invalid);
  const url = new URL(base);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !local) || url.username || url.password) throw new Error(invalid);
  return url.origin + url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
}

function httpError(status) {
  const hint = {
    400: '请检查模型 ID 与接口兼容性。',
    401: '请检查 API Key。',
    402: '请检查服务账户余额。',
    403: '请检查凭证权限与模型访问权限。',
    404: '请检查基础地址和模型 ID。',
    429: '请检查配额或稍后重试。'
  }[status];
  return new ModelServiceError(`模型服务返回 HTTP ${status}。${hint || '请检查模型服务状态。'}`, status);
}

async function readJson(response, limit) {
  // Count decoded bytes while reading. This also bounds compressed and chunked responses.
  const chunks = [];
  let bytes = 0;
  if (!response.body) throw new ModelServiceError('模型服务返回了空响应。');
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > limit) throw new ModelServiceError(`模型服务的响应超过了 ${limit / 1024 / 1024} MiB。`);
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } catch {
    throw new ModelServiceError('模型服务未返回可读取的 JSON。');
  }
}

export async function providerRequest(connection, route, {signal, send, body, timeout, limit = 1024 * 1024}) {
  const url = validateBaseUrl(connection.baseUrl) + route;
  const deadline = AbortSignal.timeout(timeout);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  signal?.throwIfAborted();
  try {
    const response = await send(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(body && {'Content-Type': 'application/json'}),
        Accept: 'application/json',
        ...(connection.apiKey && {Authorization: 'Bearer ' + connection.apiKey})
      },
      ...(body && {body: JSON.stringify(body)}),
      redirect: 'manual',
      signal: requestSignal
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw httpError(response.status);
    }
    return await readJson(response, limit);
  } catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted) throw new ModelServiceError('模型服务请求超时，请稍后重试。');
    if (error instanceof ModelServiceError) throw error;
    const {hostname, host} = new URL(url);
    if (['127.0.0.1', 'localhost', '[::1]'].includes(hostname))
      throw new ModelServiceError(`连不上本机 ${host} 上的模型服务。请确认 Ollama、LM Studio 等服务已经启动。`);
    throw new ModelServiceError('连接模型服务失败，请检查 API 地址和网络。');
  }
}

const STREAM_LIMIT = 4 * 1024 * 1024;
const OPEN_THINK = '<think>';
const CLOSE_THINK = '</think>';
const OPEN_THINK_RE = /<think>/i;
const CLOSE_THINK_RE = /<\/think>/i;
const NO_STREAM_OPTIONS = new Set();

export function clearStreamOptionsCache() {
  NO_STREAM_OPTIONS.clear();
}

export function createThinkParser() {
  let inThink = false;
  let pending = '';

  return {
    push(chunk) {
      if (typeof chunk !== 'string' || !chunk) return {contentDelta: '', reasoningDelta: ''};
      let buf = pending + chunk;
      pending = '';
      let contentDelta = '';
      let reasoningDelta = '';

      while (buf.length) {
        const match = (inThink ? CLOSE_THINK_RE : OPEN_THINK_RE).exec(buf);
        if (match) {
          if (match.index > 0) {
            const text = buf.slice(0, match.index);
            if (inThink) reasoningDelta += text;
            else contentDelta += text;
          }
          inThink = !inThink;
          buf = buf.slice(match.index + match[0].length);
          continue;
        }

        const target = inThink ? CLOSE_THINK : OPEN_THINK;
        const lastLt = buf.lastIndexOf('<');
        if (lastLt !== -1) {
          const tail = buf.slice(lastLt);
          if (tail.length < target.length && /^[</a-z]+$/i.test(tail) && target.startsWith(tail.toLowerCase())) {
            if (lastLt > 0) {
              const text = buf.slice(0, lastLt);
              if (inThink) reasoningDelta += text;
              else contentDelta += text;
            }
            pending = tail;
            break;
          }
        }

        if (inThink) reasoningDelta += buf;
        else contentDelta += buf;
        break;
      }

      return {contentDelta, reasoningDelta};
    },
    flush() {
      const rest = pending;
      pending = '';
      return inThink
        ? {contentDelta: '', reasoningDelta: rest, unclosed: true}
        : {contentDelta: rest, reasoningDelta: '', unclosed: false};
    }
  };
}

export function stripThinking(text) {
  if (typeof text !== 'string' || !text) return {content: '', reasoning: '', unclosed: false};
  const parser = createThinkParser();
  const a = parser.push(text);
  const b = parser.flush();
  return {
    content: (a.contentDelta + b.contentDelta).trim(),
    reasoning: (a.reasoningDelta + b.reasoningDelta).trim(),
    unclosed: b.unclosed
  };
}

function readReasoning(part) {
  if (typeof part?.reasoning_content === 'string' && part.reasoning_content) return part.reasoning_content;
  if (typeof part?.reasoning === 'string' && part.reasoning) return part.reasoning;
  return '';
}

function buildMessages(prompt, instructions) {
  const messages = [];
  if (instructions.trim()) messages.push({role: 'system', content: instructions});
  messages.push({role: 'user', content: prompt});
  return messages;
}

function checkAbort(signal, deadline) {
  signal?.throwIfAborted();
  if (deadline.aborted) throw new ModelServiceError('模型服务请求超时，请稍后重试。');
}

function wrapTransportError(error, {url, signal, deadline}) {
  checkAbort(signal, deadline);
  if (error instanceof ModelServiceError) return error;
  const {hostname, host} = new URL(url);
  if (['127.0.0.1', 'localhost', '[::1]'].includes(hostname))
    return new ModelServiceError(`连不上本机 ${host} 上的模型服务。请确认 Ollama、LM Studio 等服务已经启动。`);
  return new ModelServiceError('连接模型服务失败，请检查 API 地址和网络。');
}

// Token counts the service reports for one request (OpenAI-style or input/output names).
function reportUsage(usage, onUsage) {
  if (!onUsage || !usage || typeof usage !== 'object') return;
  const input = Math.max(0, Number(usage.prompt_tokens ?? usage.input_tokens) || 0);
  const output = Math.max(0, Number(usage.completion_tokens ?? usage.output_tokens) || 0);
  if (input || output) onUsage({input, output});
}

export async function streamApi(
  connection,
  prompt,
  {signal, instructions = '', send = fetch, onUsage, onDelta, tools, executeTool, onToolStep} = {}
) {
  if (Array.isArray(tools) && tools.length > 0 && typeof executeTool === 'function') {
    return runApiWithTools(connection, prompt, {
      signal,
      instructions,
      send,
      onUsage,
      onDelta,
      tools,
      executeTool,
      onToolStep
    });
  }
  const baseUrl = validateBaseUrl(connection.baseUrl);
  const url = baseUrl + '/chat/completions';
  const origin = new URL(baseUrl).origin;
  const messages = buildMessages(prompt, instructions);
  const deadline = AbortSignal.timeout(120000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  signal?.throwIfAborted();

  const sendStreamRequest = async includeStreamOptions => {
    const body = {
      model: connection.model,
      messages,
      stream: true,
      ...(includeStreamOptions && {stream_options: {include_usage: true}})
    };
    try {
      return await send(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          ...(connection.apiKey && {Authorization: 'Bearer ' + connection.apiKey})
        },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: requestSignal
      });
    } catch (error) {
      throw wrapTransportError(error, {url, signal, deadline});
    }
  };

  const useStreamOptions = !NO_STREAM_OPTIONS.has(origin);
  let response = await sendStreamRequest(useStreamOptions);
  if (!response.ok && useStreamOptions && (response.status === 400 || response.status === 422)) {
    await response.body?.cancel().catch(() => {});
    checkAbort(signal, deadline);
    response = await sendStreamRequest(false);
    if (response.ok) NO_STREAM_OPTIONS.add(origin);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw httpError(response.status);
  }

  const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    let data;
    try {
      data = await readJson(response, STREAM_LIMIT);
    } catch (error) {
      throw wrapTransportError(error, {url, signal, deadline});
    }
    reportUsage(data?.usage, onUsage);
    const message = data?.choices?.[0]?.message;
    const parsed = stripThinking(typeof message?.content === 'string' ? message.content : '');
    const extraReasoning = readReasoning(message).trim();
    const reasoning = [extraReasoning, parsed.reasoning].filter(Boolean).join('\n');
    if (!parsed.content) {
      if (parsed.unclosed) throw new ModelServiceError('模型回复中的思考块未闭合，未输出最终回复。');
      throw new ModelServiceError('模型服务未返回文本回复，请检查模型和接口格式。');
    }
    onDelta?.({content: parsed.content, reasoning, contentDelta: parsed.content, reasoningDelta: reasoning});
    return parsed.content;
  }

  if (!response.body) throw new ModelServiceError('模型服务返回了空响应。');

  const thinkParser = createThinkParser();
  const decoder = new TextDecoder('utf-8');
  let content = '';
  let reasoning = '';
  let bytes = 0;
  let buffer = '';
  let pendingData = [];
  let done = false;

  const processFrame = frame => {
    if (!frame || typeof frame !== 'object') return;
    reportUsage(frame.usage, onUsage);
    const delta = frame.choices?.[0]?.delta;
    if (!delta || typeof delta !== 'object') return;
    const rawReasoning = readReasoning(delta);
    const rawContent = typeof delta.content === 'string' ? delta.content : '';
    const parsed = rawContent ? thinkParser.push(rawContent) : {contentDelta: '', reasoningDelta: ''};
    const reasoningDelta = rawReasoning + parsed.reasoningDelta;
    const contentDelta = parsed.contentDelta;
    if (contentDelta || reasoningDelta) {
      content += contentDelta;
      reasoning += reasoningDelta;
      onDelta?.({content, reasoning, contentDelta, reasoningDelta});
    }
  };

  const flushPendingData = () => {
    if (!pendingData.length) return;
    const joined = pendingData.join('\n').trim();
    pendingData = [];
    if (!joined || joined === '[DONE]') return;
    try {
      processFrame(JSON.parse(joined));
    } catch {
      // Ignore malformed SSE event payloads.
    }
  };

  const handleLine = line => {
    if (!line) {
      flushPendingData();
      return false;
    }
    if (line.startsWith(':') || !line.startsWith('data:')) return false;
    let payload = line.slice(5);
    if (payload.startsWith(' ')) payload = payload.slice(1);
    const trimmed = payload.trim();
    if (trimmed === '[DONE]') {
      flushPendingData();
      return true;
    }
    if (!pendingData.length) {
      if (!trimmed) return false;
      try {
        processFrame(JSON.parse(trimmed));
        return false;
      } catch {
        pendingData.push(payload);
        return false;
      }
    }
    pendingData.push(payload);
    return false;
  };

  const reader = response.body.getReader();
  let eof = false;
  const onAbort = () => {
    reader.cancel(requestSignal.reason).catch(() => {});
  };
  requestSignal.addEventListener('abort', onAbort, {once: true});
  try {
    while (!done) {
      checkAbort(signal, deadline);
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        throw wrapTransportError(error, {url, signal, deadline});
      }
      checkAbort(signal, deadline);
      if (chunk.done) {
        eof = true;
        break;
      }
      const value = chunk.value;
      const chunkBytes = typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength;
      bytes += chunkBytes;
      if (bytes > STREAM_LIMIT) {
        throw new ModelServiceError(`模型服务的响应超过了 ${STREAM_LIMIT / 1024 / 1024} MiB。`);
      }
      buffer += typeof value === 'string' ? value : decoder.decode(value, {stream: true});
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        let line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (handleLine(line)) {
          done = true;
          break;
        }
      }
    }
  } finally {
    requestSignal.removeEventListener('abort', onAbort);
    if (!eof) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  if (!done) {
    buffer += decoder.decode();
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      let line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (handleLine(line)) {
        done = true;
        break;
      }
    }
    if (!done && buffer.length) {
      const line = buffer.endsWith('\r') ? buffer.slice(0, -1) : buffer;
      handleLine(line);
    }
    flushPendingData();
  }

  const tail = thinkParser.flush();
  if (tail.contentDelta || tail.reasoningDelta) {
    content += tail.contentDelta;
    reasoning += tail.reasoningDelta;
    if (!tail.unclosed || content.trim()) {
      onDelta?.({
        content,
        reasoning,
        contentDelta: tail.contentDelta,
        reasoningDelta: tail.reasoningDelta
      });
    }
  }

  const finalContent = content.trim();
  if (!finalContent) {
    if (tail.unclosed) throw new ModelServiceError('模型回复中的思考块未闭合，未输出最终回复。');
    throw new ModelServiceError('模型服务未返回文本回复，请检查模型和接口格式。');
  }
  return finalContent;
}

async function runApiWithTools(
  connection,
  prompt,
  {signal, instructions = '', send = fetch, onUsage, onDelta, tools, executeTool, onToolStep}
) {
  const messages = buildMessages(prompt, instructions);
  const allowedToolNames = new Set(tools.map(t => t?.function?.name).filter(n => typeof n === 'string' && n));
  const deadline = AbortSignal.timeout(240000);
  const runSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
  let totalInput = 0;
  let totalOutput = 0;
  const collectUsage = usage => {
    if (!usage || typeof usage !== 'object') return;
    totalInput += Math.max(0, Number(usage.prompt_tokens ?? usage.input_tokens) || 0);
    totalOutput += Math.max(0, Number(usage.completion_tokens ?? usage.output_tokens) || 0);
  };
  const emitStep = step => {
    try {
      onToolStep?.(step);
    } catch {
      // Tool step observer errors must not interrupt reply generation.
    }
  };
  try {
    for (let round = 0; round < 8; round++) {
      runSignal.throwIfAborted();
      const data = await providerRequest(connection, '/chat/completions', {
        signal: runSignal,
        send,
        timeout: 120000,
        body: {model: connection.model, messages, tools, stream: false}
      });
      collectUsage(data?.usage);
      const message = data?.choices?.[0]?.message;
      const calls = message?.tool_calls;
      if (!Array.isArray(calls) || !calls.length) {
        const parsed = stripThinking(typeof message?.content === 'string' ? message.content : '');
        const extraReasoning = readReasoning(message).trim();
        const reasoning = [extraReasoning, parsed.reasoning].filter(Boolean).join('\n');
        if (!parsed.content) {
          if (parsed.unclosed) throw new ModelServiceError('模型回复中的思考块未闭合，未输出最终回复。');
          throw new ModelServiceError('模型服务未返回文本回复，请检查模型和接口格式。');
        }
        onDelta?.({content: parsed.content, reasoning, contentDelta: parsed.content, reasoningDelta: reasoning});
        return parsed.content;
      }
      if (
        calls.length > 8 ||
        calls.some(c => !c || typeof c.id !== 'string' || typeof c.function?.name !== 'string' || !c.function.name)
      ) {
        throw new ModelServiceError('模型返回了格式无效的工具调用。');
      }
      messages.push({
        role: 'assistant',
        content: typeof message.content === 'string' ? message.content : null,
        tool_calls: calls
      });
      for (const call of calls) {
        runSignal.throwIfAborted();
        const toolName = call.function.name;
        const rawArgs = call.function.arguments ?? '{}';
        emitStep({name: toolName, status: 'started', summary: '正在调用工具 ' + toolName});
        let output = '';
        let failed = false;
        if (!allowedToolNames.has(toolName)) {
          failed = true;
          output = '该工具未在当前授权列表中。';
        } else {
          try {
            let parsedArgs = {};
            if (typeof rawArgs === 'string' && rawArgs.trim()) {
              parsedArgs = JSON.parse(rawArgs);
            } else if (rawArgs && typeof rawArgs === 'object') {
              parsedArgs = rawArgs;
            }
            const result = await executeTool(toolName, parsedArgs, {signal: runSignal});
            if (typeof result === 'string') {
              output = result;
            } else if (result && typeof result === 'object') {
              if (result.ok === false) failed = true;
              output = typeof result.text === 'string' ? result.text : JSON.stringify(result);
            } else {
              output = String(result ?? '');
            }
          } catch (error) {
            runSignal.throwIfAborted();
            failed = true;
            output = '工具调用失败：' + (error?.message || '未知错误');
          }
        }
        const capped = output.slice(0, 20000);
        emitStep({
          name: toolName,
          status: failed ? 'failed' : 'completed',
          summary: capped.slice(0, 160)
        });
        messages.push({role: 'tool', tool_call_id: call.id, content: capped});
      }
    }
    throw new ModelServiceError('这轮已达到外部工具调用上限，可以分步继续。');
  } finally {
    if (onUsage && (totalInput || totalOutput)) onUsage({input: totalInput, output: totalOutput});
  }
}

export async function generateApi(connection, prompt, opts = {}) {
  const options = opts || {};
  if (Array.isArray(options.tools) && options.tools.length > 0 && typeof options.executeTool === 'function')
    return runApiWithTools(connection, prompt, options);
  if (typeof options.onDelta === 'function') return streamApi(connection, prompt, options);
  const {signal, instructions = '', send = fetch, onUsage} = options;
  const messages = buildMessages(prompt, instructions);
  const data = await providerRequest(connection, '/chat/completions', {
    signal,
    send,
    timeout: 120000,
    body: {model: connection.model, messages, stream: false}
  });
  reportUsage(data?.usage, onUsage);
  const reply = data?.choices?.[0]?.message?.content;
  if (typeof reply !== 'string' || !reply.trim())
    throw new ModelServiceError('模型服务未返回文本回复，请检查模型和接口格式。');
  return reply.trim();
}

// A project assignment explicitly grants this member the same scoped text tools
// as Pi. The API connection never controls the root directory or the journal.
export async function generateApiProject(
  connection,
  prompt,
  {signal, instructions = '', project, send = fetch, onUsage}
) {
  const messages = [
    {
      role: 'system',
      content: [instructions, '使用 office_project 实际读取或修改当前项目的相对路径。只报告工具证实的改动。']
        .filter(Boolean)
        .join('\n')
    },
    {role: 'user', content: prompt}
  ];
  const tools = [{type: 'function', function: {name: 'office_project', ...projectToolSpec}}];
  const deadline = AbortSignal.timeout(360000);
  const runSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
  for (let round = 0; round < 24; round++) {
    const data = await providerRequest(connection, '/chat/completions', {
      signal: runSignal,
      send,
      timeout: 120000,
      body: {model: connection.model, messages, tools, stream: false}
    });
    reportUsage(data?.usage, onUsage);
    const message = data?.choices?.[0]?.message;
    const calls = message?.tool_calls;
    if (!Array.isArray(calls) || !calls.length) {
      if (typeof message?.content === 'string' && message.content.trim()) return message.content.trim();
      throw new ModelServiceError('模型没有返回回复或项目工具调用。');
    }
    if (calls.length > 8 || calls.some(c => !c || c.function?.name !== 'office_project' || typeof c.id !== 'string'))
      throw new ModelServiceError('模型返回了不支持的项目工具调用。');
    messages.push({
      role: 'assistant',
      content: typeof message.content === 'string' ? message.content : null,
      tool_calls: calls
    });
    for (const call of calls) {
      runSignal.throwIfAborted();
      let result;
      try {
        const args = JSON.parse(call.function.arguments);
        if (!projectToolSpec.parameters.properties.operation.enum.includes(args.operation))
          throw Error('不支持的项目文件操作。');
        result = await projectOperation(
          {...args, root: project.projectPath, identity: project.identity, journal: project.journal},
          {signal: runSignal}
        );
      } catch (error) {
        runSignal.throwIfAborted();
        result = {error: error.message};
      }
      messages.push({role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 20000)});
    }
  }
  throw new ModelServiceError('这轮已达到项目工具调用上限，可以分步继续。');
}

// Gateways such as OpenCode list embedding, image and other-protocol models next to chat
// models. Keep entries that say nothing about this, or that declare Chat Completions.
const NOT_CHAT = new Set(
  'embedding embeddings image images video audio speech tts transcription rerank moderation realtime'.split(' ')
);
function chatModel(item) {
  if (typeof item?.type === 'string' && NOT_CHAT.has(item.type.toLowerCase())) return false;
  const api = item?.api;
  const routes = api && typeof api === 'object' && !Array.isArray(api) ? Object.keys(api) : [];
  return !routes.length || routes.includes('chat-completions');
}

export async function listApiModels(connection, {signal, send = fetch} = {}) {
  let catalog;
  try {
    // OpenRouter describes several hundred models in close to 1 MiB.
    catalog = await providerRequest(connection, '/models', {signal, send, timeout: 30000, limit: 4 * 1024 * 1024});
  } catch (error) {
    if (error.status === 404 || error.status === 405)
      throw new ModelServiceError(
        `这个地址没有提供模型列表（HTTP ${error.status}）。请核对基础地址，或直接手动填写模型 ID。`
      );
    throw error;
  }
  if (!Array.isArray(catalog?.data)) throw new ModelServiceError('该服务未返回兼容的模型列表。可以手动填写模型 ID。');
  const ids = new Set();
  for (const item of catalog.data) {
    if (!chatModel(item)) continue;
    const id = item?.id;
    if (typeof id !== 'string' || !id.trim() || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) continue;
    if (id === connection.apiKey || (connection.apiKey?.length >= 12 && id.includes(connection.apiKey))) continue;
    ids.add(id.trim());
    if (ids.size === 1000) break;
  }
  return [...ids];
}
