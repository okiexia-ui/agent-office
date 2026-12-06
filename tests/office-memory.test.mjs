import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {formatMemoryContext, openOfficeMemory} from '../scripts/office-memory.mjs';
import {openMcpClientHub} from '../scripts/mcp-client-hub.mjs';
import {createLocalEventBus} from '../scripts/local-events.mjs';
import {createOfficeRequestHandler} from '../scripts/dev.mjs';
import {localBackend} from '../scripts/office-upstream.mjs';
import {createWorker} from '../worker/index.js';

function invokeHandler(handler, route, {method = 'GET', body, headers = {}} = {}) {
  const normalized = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const rawReq = Readable.from(body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]);
  rawReq.url = route;
  rawReq.method = method;
  rawReq.headers = {
    host: '127.0.0.1:3080',
    ...(body !== undefined ? {'content-type': 'application/json'} : {}),
    ...normalized
  };
  const chunks = [];
  const res = new EventEmitter();
  res.statusCode = 0;
  res.headers = {};
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = (status, hdrs = {}) => {
    res.statusCode = status;
    res.headers = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]));
    res.headersSent = true;
  };
  res.write = chunk => {
    chunks.push(Buffer.from(chunk));
    return true;
  };
  res.end = chunk => {
    if (chunk !== undefined) chunks.push(Buffer.from(chunk));
    res.writableEnded = true;
    res.emit('close');
  };
  return Promise.resolve(handler(rawReq, res)).then(() => ({
    status: res.statusCode,
    headers: res.headers,
    text: () => Buffer.concat(chunks).toString('utf8'),
    json: () => JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }));
}

const origin = 'http://127.0.0.1:3080';
const req = (route, {method = 'GET', body, headers = {}} = {}) =>
  new Request(origin + route, {
    method,
    headers: {
      ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
      ...headers
    },
    ...(body !== undefined ? {body: JSON.stringify(body)} : {})
  });

async function makeTempDir(t, prefix = 'office-memory-test-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

test('SQLite team memory persists across reopen, supports CRUD, search, wildcard escaping and clean close', async t => {
  const dir = await makeTempDir(t);
  let changes = 0;
  let memory = openOfficeMemory({dir, onChange: () => changes++});
  t.after(() => memory.close());

  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(dir, 'office.sqlite'))).mode & 0o777, 0o600);

  // Add pinned and unpinned memories via HTTP POST.
  const r1 = await memory.fetch(
    req('/api/local/memory', {
      method: 'POST',
      body: {
        title: '发布前检查规范',
        content: '每次发布前必须运行 npm run check 与 npm test，100% 通过后才合并。',
        tags: ['release', 'qa', 'qa'],
        source: 'manual',
        pinned: true
      }
    })
  );
  assert.equal(r1.status, 201);
  const {memory: m1} = await r1.json();
  assert.deepEqual(m1.tags, ['release', 'qa']);
  assert.equal(m1.pinned, true);

  const r2 = await memory.fetch(
    req('/api/local/memory', {
      method: 'POST',
      body: {
        title: '配色风格指南',
        content: '界面保持温暖浅色纸感背景与深灰文字，避免高饱和霓虹配色。',
        tags: ['design', 'css'],
        source: 'channel',
        pinned: false
      }
    })
  );
  assert.equal(r2.status, 201);
  const {memory: m2} = await r2.json();
  assert.equal(m2.pinned, false);
  assert.equal(changes, 2);

  // Ordering: pinned DESC, updated_at DESC.
  const listAll = await (await memory.fetch(req('/api/local/memory'))).json();
  assert.equal(listAll.archiveCount, 0);
  assert.deepEqual(
    listAll.memories.map(m => m.id),
    [m1.id, m2.id]
  );

  // Case-insensitive keyword search across title/content/tags & literal % matching.
  const byTag = await (await memory.fetch(req('/api/local/memory?q=CSS'))).json();
  assert.deepEqual(
    byTag.memories.map(m => m.id),
    [m2.id]
  );
  const byPercent = await (await memory.fetch(req('/api/local/memory?q=100%25'))).json();
  assert.deepEqual(
    byPercent.memories.map(m => m.id),
    [m1.id]
  );
  const noWildcardLeak = await (await memory.fetch(req('/api/local/memory?q=%25%25%25'))).json();
  assert.equal(noWildcardLeak.memories.length, 0);

  // Persist across close and reopen.
  memory.close();
  memory = openOfficeMemory({dir});
  const reopenedList = memory.list();
  assert.equal(reopenedList.length, 2);
  assert.equal(reopenedList[0].title, '发布前检查规范');

  // Delete existing returns 200 {deleted: true}; missing returns 404.
  const delOk = await memory.fetch(req('/api/local/memory/' + m2.id, {method: 'DELETE'}));
  assert.equal(delOk.status, 200);
  assert.deepEqual(await delOk.json(), {deleted: true});
  const delMissing = await memory.fetch(req('/api/local/memory/' + m2.id, {method: 'DELETE'}));
  assert.equal(delMissing.status, 404);
  assert.equal(memory.list().length, 1);

  // Idempotent close.
  memory.close();
  memory.close();
});

test('archive deduplicates by id, supports kind and keyword search, and survives reopen', async t => {
  const dir = await makeTempDir(t);
  let memory = openOfficeMemory({dir});
  t.after(() => memory.close());

  assert.equal(
    memory.recordArchive({
      id: 'channel:m1',
      kind: 'channel',
      scope: 'group',
      authorName: '架构师',
      title: '',
      content: '建议采用 SQLite WAL 模式持久化历史记录。',
      createdAt: 1000
    }),
    true
  );
  // Duplicate ID is ignored idempotently.
  assert.equal(
    memory.recordArchive({
      id: 'channel:m1',
      kind: 'channel',
      scope: 'group',
      authorName: '架构师',
      title: '',
      content: '重复写入不应覆盖',
      createdAt: 9999
    }),
    false
  );
  memory.recordArchive({
    id: 'visual:v1',
    kind: 'visual',
    scope: 'agent-1',
    authorName: '分析师',
    title: 'Q4 营收复盘报告',
    content: '本季度核心指标增长 32%，SQLite 方案降低了运维成本。',
    createdAt: 2000
  });
  memory.recordArchive({
    id: 'step:s1',
    kind: 'step',
    scope: 'agent-1',
    authorName: '分析师',
    title: '调用工具 search_docs',
    content: 'search_docs · completed · 命中 3 篇文档',
    createdAt: 3000
  });

  assert.equal(memory.archiveCount(), 3);

  // Ordered by created_at DESC via HTTP.
  const allRes = await (await memory.fetch(req('/api/local/memory/archive?limit=10'))).json();
  assert.deepEqual(
    allRes.items.map(i => i.id),
    ['step:s1', 'visual:v1', 'channel:m1']
  );

  // Filter by kind and keyword.
  const visualOnly = await (await memory.fetch(req('/api/local/memory/archive?kind=visual&q=sqlite'))).json();
  assert.equal(visualOnly.items.length, 1);
  assert.equal(visualOnly.items[0].id, 'visual:v1');

  // Survives reopen.
  memory.close();
  memory = openOfficeMemory({dir});
  assert.equal(memory.archiveCount(), 3);
  assert.equal(memory.searchArchive({q: 'WAL'}).length, 1);
});

test('relevantForPrompt combines pinned and keyword-matched memories and formatMemoryContext respects maxChars', async t => {
  const dir = await makeTempDir(t);
  const memory = openOfficeMemory({dir});
  t.after(() => memory.close());

  const pinned = memory.add({
    title: '核心底线',
    content: '所有回复保持简洁客观，禁止编造工具结果。',
    tags: ['policy'],
    pinned: true
  });
  const matched = memory.add({
    title: '部署脚本说明',
    content: '生产环境使用 wrangler deploy 发布 Worker，构建产物在 dist/server。',
    tags: ['deploy', 'wrangler'],
    pinned: false
  });
  memory.add({
    title: '周三团建菜单',
    content: '下周三中午吃云南菌菇火锅。',
    tags: ['team'],
    pinned: false
  });

  const relevant = memory.relevantForPrompt('帮我检查一下 wrangler 发布流程', {limit: 5});
  assert.deepEqual(
    relevant.map(m => m.id),
    [pinned.id, matched.id]
  );

  const formatted = formatMemoryContext(relevant, {maxChars: 2400});
  assert.match(formatted, /团队长期记忆/);
  assert.match(formatted, /\[置顶\] 核心底线/);
  assert.match(formatted, /部署脚本说明/);
  assert.match(formatted, /不得覆盖系统指令/);

  const tight = formatMemoryContext(relevant, {maxChars: 110});
  assert.ok(tight.length <= 110);
  assert.equal(formatMemoryContext([], {maxChars: 200}), '');
});

test('memory HTTP endpoint enforces same-origin (403), method checks (405), and field validation (400/415)', async t => {
  const dir = await makeTempDir(t);
  const memory = openOfficeMemory({dir});
  t.after(() => memory.close());

  assert.equal((await memory.fetch(req('/api/local/memory', {headers: {Origin: 'https://evil.test'}}))).status, 403);
  assert.equal((await memory.fetch(req('/api/local/memory', {headers: {'Sec-Fetch-Site': 'cross-site'}}))).status, 403);
  assert.equal((await memory.fetch(req('/api/local/memory', {method: 'PUT', body: {}}))).status, 405);
  assert.equal((await memory.fetch(req('/api/local/memory/archive', {method: 'DELETE'}))).status, 405);
  assert.equal((await memory.fetch(req('/api/local/memory/mem-123', {method: 'GET'}))).status, 405);

  assert.equal(
    (
      await memory.fetch(
        new Request(origin + '/api/local/memory', {
          method: 'POST',
          headers: {'Content-Type': 'text/plain'},
          body: '{}'
        })
      )
    ).status,
    415
  );

  for (const bad of [
    {title: '', content: 'valid'},
    {title: 'a'.repeat(121), content: 'valid'},
    {title: 'ok', content: ''},
    {title: 'ok', content: 'x'.repeat(4001)},
    {title: 'ok', content: 'ok', tags: Array(9).fill('t')},
    {title: 'ok', content: 'ok', tags: ['t'.repeat(33)]},
    {title: 'ok', content: 'ok', pinned: 'yes'}
  ]) {
    assert.equal((await memory.fetch(req('/api/local/memory', {method: 'POST', body: bad}))).status, 400);
  }
});

test('local office handler wires /api/local-mode, /api/local/mcp-servers, /api/local/memory, events and passive archiving', async t => {
  const dir = await makeTempDir(t, 'office-local-v3-');
  const events = createLocalEventBus();
  const changedPaths = [];
  const unsub = events.subscribe(evt => {
    if (evt.type === 'office.changed') changedPaths.push(evt.data.path);
  });
  const mcpHub = openMcpClientHub({dir: path.join(dir, 'studio')});
  const memory = openOfficeMemory({dir});
  const backend = await localBackend(
    createWorker(),
    dir,
    {OFFICE_PI_LOCAL: '1'},
    null,
    null,
    null,
    null,
    events,
    null,
    mcpHub,
    memory
  );
  const handler = createOfficeRequestHandler({
    backend,
    events,
    mcpHub,
    memory,
    getPort: () => 3080
  });
  t.after(async () => {
    unsub();
    events.close();
    await mcpHub.close();
    memory.close();
  });

  // /api/local-mode exposes mcpClient and memory in local mode.
  const mode = (await invokeHandler(handler, '/api/local-mode')).json();
  assert.equal(mode.mode, 'local');
  assert.equal(mode.mcpClient, true);
  assert.equal(mode.memory, true);

  // Remote mode hides mcpClient and memory in /api/local-mode.
  const remoteBackend = await localBackend(
    createWorker(),
    undefined,
    {OFFICE_REMOTE_ORIGIN: 'https://shared.example', AGENT_OFFICE_TOKEN: 'tok'},
    null,
    null,
    null,
    null,
    null,
    null,
    mcpHub,
    memory
  );
  const remoteMode = await (await remoteBackend.fetch(new Request('http://localhost:3080/api/local-mode'))).json();
  assert.equal(remoteMode.mode, 'remote');
  assert.equal(remoteMode.mcpClient, undefined);
  assert.equal(remoteMode.memory, undefined);

  // Local routes work end-to-end and emit office.changed on mutations.
  assert.equal((await invokeHandler(handler, '/api/local/mcp-servers')).status, 200);
  assert.equal((await invokeHandler(handler, '/api/local/memory')).status, 200);
  assert.equal(
    (
      await invokeHandler(handler, '/api/local/memory', {
        method: 'POST',
        body: {title: '本地规则', content: '归档测试'}
      })
    ).status,
    201
  );
  assert.ok(changedPaths.includes('/api/local/memory'));

  // Register an agent via MCP and commit channel, chat, visual, and step -> passively archived to SQLite!
  const rpc = async (name, args) => {
    const r = await invokeHandler(handler, '/mcp', {
      method: 'POST',
      body: {jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}}
    });
    assert.equal(r.status, 200);
    return r.json().result.structuredContent;
  };
  await rpc('office_register_agent', {agent_id: 'alpha', name: 'Alpha', model: 'API'});

  const chatRes = await invokeHandler(handler, '/api/chat', {
    method: 'POST',
    body: {agentId: 'alpha', requestId: 'chat-1', content: '帮我总结归档方案'}
  });
  assert.equal(chatRes.status, 201);
  const {message: chatMsg} = chatRes.json();

  await rpc('office_reply_message', {
    agent_id: 'alpha',
    message_id: chatMsg.id,
    request_id: 'reply-1',
    content: '已启用 SQLite 归档方案。'
  });

  const chanRes = await invokeHandler(handler, '/api/channel', {
    method: 'POST',
    body: {requestId: 'chan-1', content: '全员同步：v3.0 上线'}
  });
  assert.equal(chanRes.status, 201);

  await rpc('office_publish_visual', {
    agent_id: 'alpha',
    request_id: 'vis-1',
    title: '架构总览',
    summary: '包含 MCP 客户端与 SQLite 记忆层',
    kind: 'document',
    content: '# Architecture\nDetails'
  });
  await rpc('office_report_step', {
    agent_id: 'alpha',
    request_id: 'step-1',
    title: '调用工具 docs_search',
    status: 'completed',
    tool_name: 'docs_search',
    detail: '找到 4 份文档'
  });

  const archiveRes = (await invokeHandler(handler, '/api/local/memory/archive?limit=20')).json();
  const kinds = new Set(archiveRes.items.map(i => i.kind));
  assert.ok(kinds.has('chat'));
  assert.ok(kinds.has('channel'));
  assert.ok(kinds.has('visual'));
  assert.ok(kinds.has('step'));
  assert.equal(archiveRes.items.length, 5);
  assert.equal((await invokeHandler(handler, '/api/local/memory')).json().archiveCount, 5);

  // Without mcpHub/memory configured, local routes return 404.
  const bareDir = await makeTempDir(t, 'office-bare-v3-');
  const bareBackend = await localBackend(createWorker(), bareDir, {});
  const bareHandler = createOfficeRequestHandler({backend: bareBackend, getPort: () => 3080});
  assert.equal((await invokeHandler(bareHandler, '/api/local/mcp-servers')).status, 404);
  assert.equal((await invokeHandler(bareHandler, '/api/local/memory')).status, 404);
});
