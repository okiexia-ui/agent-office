import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createWorker, callTool, seedState, setOfficeMemberAppearance, TOOLS} from '../worker/index.js';
import {MemoryBucket} from './memory-bucket.mjs';
const env = () => ({BUCKET: new MemoryBucket()});
const origin = 'https://office.example';
const req = (path, body, headers = {}) =>
  new Request(origin + path, {
    method: body ? 'POST' : 'GET',
    headers: {'Content-Type': 'application/json', ...headers},
    ...(body ? {body: JSON.stringify(body)} : {})
  });
const rpc = (method, params = {}, id = 1) => req('/mcp', {jsonrpc: '2.0', id, method, params});
const register = (e, agent_id = 'hermes') => callTool('office_register_agent', {agent_id, name: agent_id}, e);
const create = (e, request_id = 'one', agent_id = 'hermes', priority = 'normal') =>
  callTool('office_create_task', {agent_id, request_id, title: 'Task ' + request_id, priority}, e);
test('MCP discovery, legacy handshake and tool annotations', async () => {
  const w = createWorker(),
    e = env();
  const d = await (await w.fetch(rpc('server/discover'), e)).json();
  assert.ok(d.result.supportedVersions.includes('2026-07-28'));
  const i = await (await w.fetch(rpc('initialize', {protocolVersion: '2025-06-18'}), e)).json();
  assert.equal(i.result.protocolVersion, '2025-06-18');
  const list = await (await w.fetch(rpc('tools/list'), e)).json();
  assert.equal(list.result.tools.length, 19);
  assert.equal(TOOLS.find(t => t.name === 'office_get_state').annotations.readOnlyHint, true);
  assert.equal(TOOLS.find(t => t.name === 'office_register_agent').annotations.readOnlyHint, false);
  const head = await w.fetch(new Request(origin + '/mcp', {method: 'HEAD'}), e);
  assert.equal(head.status, 405);
  assert.match(head.headers.get('content-type'), /json/);
});
test('Registration and actual presence persist without simulated data', async () => {
  const e = env();
  let s = await callTool('office_get_state', {}, e);
  assert.equal(s.agents.length, 1);
  assert.equal(s.agents[0].lastSeen, null);
  assert.equal(s.tasks.length, 0);
  await register(e);
  s = await callTool('office_get_state', {}, e);
  assert.ok(s.agents[0].lastSeen > 0);
  assert.equal(s.agents.length, 1);
  await register(e);
  assert.equal((await callTool('office_get_state', {}, e)).agents.length, 1);
  await callTool('office_heartbeat', {agent_id: 'hermes', status: 'thinking', message: 'Thinking about the task'}, e);
  s = await callTool('office_get_state', {}, e);
  assert.equal(s.agents[0].status, 'thinking');
  assert.equal(s.activities[0].text, 'Thinking about the task');
});
test('Create, idempotent retry, claim, progress, completion and result', async () => {
  const e = env();
  await register(e);
  const a = await create(e);
  assert.equal(a.task.status, 'queued');
  const retry = await create(e);
  assert.equal(a.task.id, retry.task.id);
  assert.equal((await callTool('office_list_tasks', {}, e)).tasks.length, 1);
  await assert.rejects(
    callTool('office_create_task', {agent_id: 'hermes', request_id: 'one', title: 'Something else'}, e),
    /already belongs/
  );
  const claim = await callTool('office_claim_task', {agent_id: 'hermes'}, e);
  assert.equal(claim.task.status, 'active');
  const progress = await callTool('office_update_task', {agent_id: 'hermes', task_id: a.task.id, progress: 67}, e);
  assert.equal(progress.task.progress, 67);
  const done = await callTool(
    'office_update_task',
    {agent_id: 'hermes', task_id: a.task.id, status: 'done', result: 'Completed the assigned work'},
    e
  );
  assert.equal(done.task.progress, 100);
  assert.equal(done.task.result, 'Completed the assigned work');
  await callTool('office_update_task', {agent_id: 'hermes', task_id: a.task.id, status: 'done'}, e);
  const s = await callTool('office_get_state', {}, e);
  assert.equal(s.agents[0].completed, 1);
  assert.equal(s.agents[0].status, 'resting');
  await assert.rejects(
    callTool('office_update_task', {agent_id: 'hermes', task_id: a.task.id, status: 'active'}, e),
    /cannot be reopened/
  );
});
test('Priority claim, one active task and assignee enforcement', async () => {
  const e = env();
  await register(e);
  await register(e, 'other');
  await create(e, 'low');
  const high = await create(e, 'high', 'hermes', 'high');
  const claim = await callTool('office_claim_task', {agent_id: 'hermes'}, e);
  assert.equal(claim.task.id, high.task.id);
  const again = await callTool('office_claim_task', {agent_id: 'hermes'}, e);
  assert.equal(again.task.id, high.task.id);
  await assert.rejects(
    callTool('office_update_task', {agent_id: 'other', task_id: high.task.id, progress: 10}, e),
    /another Agent/
  );
  await assert.rejects(
    callTool('office_update_task', {agent_id: 'hermes', task_id: high.task.id, progress: 101}, e),
    /between 0 and 100/
  );
});
test('Review, block, resume and report an unsuccessful terminal outcome', async () => {
  const e = env();
  const {task} = await create(e);
  const args = {agent_id: 'hermes', task_id: task.id};
  const update = fields => callTool('office_update_task', {...args, ...fields}, e);
  await callTool('office_claim_task', args, e);
  await update({status: 'reviewing', progress: 90, result: 'Draft delivered'});
  assert.equal((await callTool('office_list_tasks', {status: 'reviewing'}, e)).tasks[0].id, task.id);
  await update({status: 'blocked', expected_status: 'reviewing', result: 'Waiting for access'});
  assert.equal((await callTool('office_claim_task', {agent_id: 'hermes'}, e)).task, null);
  assert.equal((await callTool('office_claim_task', args, e)).task.status, 'active');
  const failed = await update({status: 'failed', expected_status: 'active', result: 'Access denied'});
  assert.equal(failed.task.progress, 90);
  assert.ok(failed.task.failedAt);
  assert.equal(failed.task.completedAt, undefined);
  assert.deepEqual((await update({status: 'failed', expected_status: 'active'})).task, failed.task);
  await assert.rejects(update({status: 'done'}), /cannot be reopened/);
  assert.equal((await callTool('office_list_tasks', {status: 'failed'}, e)).tasks.length, 1);
  assert.equal((await callTool('office_get_state', {}, e)).agents[0].completed, 0);
});
test('Legacy failed cron results correct reads, counters and subsequent writes exactly once', async () => {
  const e = env();
  const state = seedState();
  state.agents[0].completed = 348;
  state.tasks = [
    '06:31 失败：RuntimeError: HTTP 403: An active OpenCode Go subscription is required',
    '07:01 失败：未知错误',
    '已交付；重试前曾失败：HTTP 403'
  ].map((result, i) => ({
    id: 'cron_' + i,
    agentId: 'hermes',
    title: '定时任务',
    status: 'done',
    priority: 'normal',
    progress: 100,
    result,
    created: 10,
    completedAt: 100
  }));
  e.BUCKET.value = JSON.stringify(state);
  const w = createWorker();
  const fresh = await w.fetch(req('/api/state', null, {'If-None-Match': `"${e.BUCKET.etag}.state"`}), e);
  assert.equal(fresh.status, 200, 'the pre-upgrade view tag cannot suppress corrected results');
  const old = await fresh.json();
  assert.deepEqual(
    old.tasks.map(t => t.status),
    ['failed', 'failed', 'done']
  );
  assert.equal(old.tasks[0].failedAt, 100);
  assert.equal(old.tasks[0].completedAt, undefined);
  assert.equal(old.agents[0].completed, 346);
  assert.equal(e.BUCKET.calls.put, 0);
  assert.equal((await callTool('office_list_tasks', {status: 'failed'}, e)).tasks.length, 2);
  const {task} = await create(e);
  const args = {agent_id: 'hermes', task_id: task.id, status: 'done', result: '07:01 失败：未知错误'};
  const [a, b] = await Promise.all([callTool('office_update_task', args, e), callTool('office_update_task', args, e)]);
  assert.equal(a.task.status, 'failed');
  assert.equal(b.task.failedAt, a.task.failedAt);
  const stored = JSON.parse(e.BUCKET.value);
  assert.deepEqual(
    stored.tasks.map(t => t.status),
    ['failed', 'failed', 'done', 'failed']
  );
  assert.equal(stored.agents[0].completed, 346);
  assert.equal((await callTool('office_get_state', {}, e)).agents[0].completed, 346);
});
test('REST state writes distinguish accepted, reviewing and failed tasks and guard terminal states', async () => {
  const e = env(),
    w = createWorker();
  await create(e, 'success');
  await create(e, 'failure');
  const read = async () => (await w.fetch(req('/api/state'), e)).json();
  const write = body =>
    w.fetch(
      new Request(origin + '/api/state', {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body)
      }),
      e
    );
  let state = await read();
  state.tasks[0].status = 'reviewing';
  Object.assign(state.tasks[1], {status: 'done', result: '06:31 失败：未交付'});
  assert.equal((await write(state)).status, 200);
  state = await read();
  assert.equal(state.agents[0].completed, 0);
  assert.equal(state.tasks[1].status, 'failed');
  assert.ok(state.tasks[1].failedAt);
  state.tasks[0].status = 'done';
  const accepted = await (await write(state)).json();
  assert.equal(accepted.agents[0].completed, 1);
  assert.ok(accepted.tasks[0].completedAt);
  accepted.tasks[1].status = 'active';
  assert.equal((await write(accepted)).status, 409);
});
test('Concurrent updates use compare-and-swap and preserve both agents', async () => {
  const e = env();
  await Promise.all([register(e, 'alpha'), register(e, 'beta')]);
  const s = await callTool('office_get_state', {}, e);
  assert.ok(s.agents.some(a => a.id === 'alpha'));
  assert.ok(s.agents.some(a => a.id === 'beta'));
  assert.equal(s.revision, 2);
});
test('Browser state revisions prevent overwriting concurrent Agent updates', async () => {
  const e = env(),
    w = createWorker();
  await register(e);
  const snapshot = await callTool('office_get_state', {}, e);
  await callTool('office_heartbeat', {agent_id: 'hermes', status: 'working'}, e);
  const stale = await w.fetch(
    new Request(origin + '/api/state', {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(snapshot)
    }),
    e
  );
  assert.equal(stale.status, 409);
  assert.equal((await callTool('office_get_state', {}, e)).agents[0].status, 'working');
});
test('Browser changes cannot forge presence and new tasks must be queued', async () => {
  const e = env(),
    w = createWorker();
  const s = seedState();
  s.agents[0].lastSeen = Date.now();
  s.tasks.push({
    id: 'browser-task',
    title: 'Browser task',
    description: '',
    agentId: 'hermes',
    progress: 99,
    priority: 'normal',
    status: 'active',
    created: 1
  });
  const r = await w.fetch(
    new Request(origin + '/api/state', {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(s)
    }),
    e
  );
  assert.equal(r.status, 200);
  const result = await r.json();
  assert.equal(result.agents[0].lastSeen, null);
  assert.equal(result.tasks[0].status, 'queued');
  assert.equal(result.tasks[0].progress, 0);
});
test('Cross-origin writes, malformed payloads, unknown arguments and errors', async () => {
  const e = env(),
    w = createWorker();
  assert.equal((await w.fetch(rpc('tools/list', {}, 1), e)).status, 200);
  const bad = await w.fetch(
    req('/mcp', {jsonrpc: '2.0', id: 1, method: 'tools/list'}, {Origin: 'https://other.test'}),
    e
  );
  assert.equal(bad.status, 403);
  const malformed = await w.fetch(
    new Request(origin + '/mcp', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{'}),
    e
  );
  assert.equal(malformed.status, 400);
  const unknown = await w.fetch(
    rpc('tools/call', {name: 'office_register_agent', arguments: {agent_id: 'x', password: 'not-accepted'}}),
    e
  );
  assert.equal((await unknown.json()).result.isError, true);
  const missing = await w.fetch(req('/api/state'), {});
  assert.equal(missing.status, 503);
  await assert.rejects(register(e, 'bad/path'), /Invalid/);
});
test('Static assets stay available and no session token is exposed', async () => {
  const w = createWorker({'/index.html': {body: '<html>office</html>', type: 'text/html'}});
  const r = await w.fetch(req('/'), env());
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '<html>office</html>');
  const health = await (await w.fetch(req('/api/health'), env())).json();
  assert.deepEqual(Object.keys(health).sort(), ['mode', 'ok', 'storage', 'version']);
});
test('Hermes service endpoint supports MCP and credential download requires browser identity', async () => {
  const w = createWorker(),
    e = {...env(), HERMES_SITE_ACCESS_TOKEN: 'fixture-secret-not-real'};
  const response = await w.fetch(req('/api/hermes/mcp', {jsonrpc: '2.0', id: 1, method: 'tools/list'}), e);
  assert.equal((await response.json()).result.tools.length, 19);
  const denied = await w.fetch(req('/api/hermes/credentials'), e);
  assert.equal(denied.status, 403);
  const allowed = await w.fetch(
    new Request(origin + '/api/hermes/credentials', {headers: {'oai-authenticated-user-id': 'fixture-owner'}}),
    e
  );
  assert.equal(allowed.status, 200);
  assert.match(allowed.headers.get('cache-control'), /no-store/);
  assert.match(allowed.headers.get('content-disposition'), /attachment/);
  assert.equal(await allowed.text(), 'AGENT_OFFICE_TOKEN=fixture-secret-not-real\n');
  const crossOrigin = await w.fetch(
    new Request(origin + '/api/hermes/credentials', {
      headers: {'oai-authenticated-user-id': 'fixture-owner', Origin: 'https://other.test'}
    }),
    e
  );
  assert.equal(crossOrigin.status, 403);
});
test('Unchanged static assets revalidate with 304 instead of being sent again', async () => {
  const w = createWorker({'/app.js': {body: 'office', type: 'text/javascript', etag: '"v1"'}});
  const first = await w.fetch(req('/app.js'), env());
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('etag'), '"v1"');
  assert.equal(first.headers.get('cache-control'), 'no-cache');
  const ask = tags => w.fetch(req('/app.js', null, {'If-None-Match': tags}), env());
  const same = await ask('W/"v1", "other"');
  assert.equal(same.status, 304);
  assert.equal(await same.text(), '');
  assert.equal(same.headers.get('etag'), '"v1"');
  const stale = await ask('"v0"');
  assert.equal(stale.status, 200);
  assert.equal(await stale.text(), 'office');
});

test('A member look is validated, stored without defaults, kept by board saves and sent with the office', async () => {
  const e = {...env(), PI_OFFICE: true},
    w = createWorker();
  await register(e, 'alpha');
  await register(e, 'beta');
  const look = {face: 'sand', headwear: 'headphones', eyewear: 'none'};
  assert.deepEqual(await setOfficeMemberAppearance(e, 'alpha', look), {
    id: 'alpha',
    appearance: {headwear: 'headphones', face: 'sand'}
  });
  const revision = (await callTool('office_get_state', {}, e)).revision;
  // The same look in another key order is not written again.
  await setOfficeMemberAppearance(e, 'alpha', {headwear: 'headphones', face: 'sand'});
  assert.equal((await callTool('office_get_state', {}, e)).revision, revision);
  for (const [value, message] of [
    [{hat: 'cap'}, '外观设置包含未知项目。'],
    [{neckwear: 'cape'}, '请为「颈饰」选择列表中的选项。'],
    [{face: 3}, '请为「脸色」选择列表中的选项。'],
    ['crown', '外观设置格式不正确。']
  ])
    await assert.rejects(setOfficeMemberAppearance(e, 'alpha', value), {status: 400, message});
  await assert.rejects(setOfficeMemberAppearance(e, 'nobody', look), {status: 404});
  await assert.rejects(setOfficeMemberAppearance(env(), 'alpha', look), {status: 403});

  const sync = await (await w.fetch(req('/api/sync'), e)).json();
  assert.deepEqual(sync.state.agents.find(a => a.id === 'alpha').appearance, {headwear: 'headphones', face: 'sand'});
  assert.equal(sync.state.agents.find(a => a.id === 'beta').appearance, undefined);
  // A task board save sends the members back without looks; the stored look stays.
  const board = {
    ...sync.state,
    agents: sync.state.agents.map(({appearance, ...a}) => ({...a, appearance: {face: 'cocoa'}}))
  };
  const saved = await w.fetch(
    new Request(origin + '/api/state', {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(board)
    }),
    e
  );
  assert.equal(saved.status, 200);
  const after = await callTool('office_get_state', {}, e);
  assert.deepEqual(after.agents.find(a => a.id === 'alpha').appearance, {headwear: 'headphones', face: 'sand'});
  assert.equal(after.agents.find(a => a.id === 'beta').appearance, undefined);
  const listed = await (await w.fetch(req('/api/agents/alpha'), e)).json();
  assert.deepEqual(listed.officeAppearance, {headwear: 'headphones', face: 'sand'});

  // The default look, or null, clears it.
  assert.deepEqual(await setOfficeMemberAppearance(e, 'alpha', {headwear: 'antenna', face: 'cream'}), {id: 'alpha'});
  assert.equal((await callTool('office_get_state', {}, e)).agents[0].appearance, undefined);
  await setOfficeMemberAppearance(e, 'alpha', {eyewear: 'round'});
  await setOfficeMemberAppearance(e, 'alpha', null);
  assert.equal((await callTool('office_get_state', {}, e)).agents[0].appearance, undefined);
});
