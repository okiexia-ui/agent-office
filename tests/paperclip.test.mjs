import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createWorker, seedState} from '../worker/index.js';
import {createOfficeUpstream} from '../scripts/office-upstream.mjs';
import {MemoryBucket} from './memory-bucket.mjs';

const query = (path, method = 'GET') => new Request('http://localhost:3080' + path, {method});
const list = '/api/companies/office/issues';

function fixture() {
  const state = seedState();
  state.agents[0].completed = 4;
  state.agents[0].officeNotes = 'Private setup instructions';
  state.tasks = [
    ['brief', 'done', '06:31 失败：RuntimeError: HTTP 403', 'high'],
    ['draft', 'reviewing', '草稿已提交', 'normal'],
    ['schedule', 'done', '07:01 失败：未知错误', 'normal'],
    ['final', 'done', '已投递', 'normal']
  ].map(([id, status, result, priority], index) => ({
    id,
    status,
    title: id,
    agentId: 'hermes',
    result,
    priority,
    created: 1000 + index,
    progress: 100,
    ...(status === 'done' && {completedAt: 2000 + index})
  }));
  return state;
}

test('Paperclip HTTP reads preserve Office outcomes, filter by assignee and paginate the filtered list', async () => {
  const bucket = new MemoryBucket();
  bucket.value = JSON.stringify(fixture());
  const worker = createWorker();
  const get = path => worker.fetch(query(path), {BUCKET: bucket});
  assert.deepEqual(await (await get('/api/companies')).json(), [await (await get('/api/companies/office')).json()]);
  const url = list + '?status=blocked,in_review&assigneeAgentId=hermes&limit=2';
  const first = await get(url);
  assert.equal(first.headers.get('X-Paperclip-Has-More'), 'true');
  assert.equal(first.headers.get('X-Paperclip-Next-Offset'), '2');
  const tasks = await first.json();
  assert.deepEqual(
    tasks.map(t => t.id),
    ['brief', 'schedule']
  );
  const issue = await (await get('/api/issues/brief')).json();
  assert.deepEqual(issue, tasks[0]);
  assert.equal(issue.status, 'blocked');
  assert.equal(issue.officeStatus, 'failed');
  assert.equal(issue.completedAt, null);
  assert.equal(issue.officeFailedAt, new Date(2000).toISOString());
  assert.match(issue.officeResult, /HTTP 403/);
  const next = await get(url + '&offset=2');
  assert.equal(next.headers.get('X-Paperclip-Has-More'), 'false');
  assert.deepEqual(
    (await next.json()).map(t => [t.id, t.status, t.priority]),
    [['draft', 'in_review', 'medium']]
  );
  assert.deepEqual(
    (await (await get(list + '?status=done')).json()).map(t => t.id),
    ['final']
  );
  assert.deepEqual(await (await get(list + '?assigneeAgentId=other')).json(), []);
  const agent = await (await get('/api/agents/hermes')).json();
  assert.deepEqual(await (await get('/api/companies/office/agents')).json(), [agent]);
  assert.equal(agent.officeCompleted, 2);
  assert.equal(agent.officeNotes, undefined);
  assert.equal(bucket.calls.put, 0);
});

test('Read views reject unsupported filters, routes and writes', async () => {
  const worker = createWorker();
  const fetch = (path, method) => worker.fetch(query(path, method), {BUCKET: new MemoryBucket()});
  for (const params of ['projectId=x', 'status=failed', 'status=todo&status=done', 'offset=-1', 'limit=0']) {
    assert.equal((await fetch(list + '?' + params)).status, 400, params);
  }
  for (const path of [
    '/api/agents/me',
    '/api/issues/missing',
    '/api/companies/other/issues',
    '/api/issues/id/checkout'
  ]) {
    assert.equal((await fetch(path)).status, 404, path);
  }
  const write = await fetch(list, 'POST');
  assert.equal(write.status, 405);
  assert.equal(write.headers.get('Allow'), 'GET');
});

test('Shared mode serves the same read view from an older remote office and propagates upstream errors', async () => {
  const state = fixture();
  let status = 200;
  const paths = [];
  const proxy = createOfficeUpstream(
    {OFFICE_REMOTE_ORIGIN: 'https://office.example', AGENT_OFFICE_TOKEN: 'test-token'},
    async (url, options) => {
      paths.push(new URL(url).pathname);
      assert.equal(options.method, 'GET');
      return Response.json(status === 200 ? state : {error: 'access denied'}, {status});
    }
  );
  assert.equal((await (await proxy.fetch(query('/api/issues/brief'))).json()).officeStatus, 'failed');
  assert.equal((await (await proxy.fetch(query(list + '?limit=1'))).json()).length, 1);
  assert.equal((await proxy.fetch(query('/api/issues/brief', 'PATCH'))).status, 405);
  status = 403;
  assert.equal((await proxy.fetch(query(list))).status, 403);
  assert.deepEqual(paths, Array(3).fill('/api/state'));
  assert.equal(state.agents[0].completed, 4);
});
