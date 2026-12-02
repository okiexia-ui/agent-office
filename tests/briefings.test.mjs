import test from 'node:test';
import assert from 'node:assert/strict';
import {callTool, createWorker} from '../worker/index.js';
import {MemoryBucket} from './memory-bucket.mjs';

const roles = {researcher: 'kimi', writer: 'editor', reviewer: 'gpt', dispatcher: 'hermes'};
const date = '2026-12-02';
const deadline = Date.parse(date + 'T00:00:00Z');
const sources = [{title: '发布公告', url: 'https://example.org/changelog'}];
const create = {action: 'create', date, request_id: 'create', roles, deadline};

async function fixture() {
  const env = {BUCKET: new MemoryBucket()};
  const tool = (name, args = {}) => callTool(name, args, env);
  for (const agent_id of Object.values(roles)) await tool('office_register_agent', {agent_id, name: agent_id});
  const worker = createWorker();
  const http = (path, method = 'GET', body) =>
    worker.fetch(
      new Request('https://office.example' + path, {
        method,
        headers: {'Content-Type': 'application/json'},
        ...(body !== undefined && {body: JSON.stringify(body)})
      }),
      env
    );
  const update = (action, agent_id, task_id, fields = {}) =>
    tool('office_update_briefing', {date, action, agent_id, task_id, request_id: action + '-' + task_id, ...fields});
  return {tool, http, update};
}

test('operator creation, real queue ownership and full-state save preserve the workflow', async () => {
  const {tool, http, update} = await fixture();
  await assert.rejects(tool('office_update_briefing', create), /Missing argument: agent_id/);
  await assert.rejects(tool('office_update_briefing', {...create, agent_id: 'kimi'}), err => err.status === 403);
  await assert.rejects(
    tool('office_update_briefing', {...create, agent_id: 'hermes', roles: {...roles, reviewer: 'editor'}}),
    /作者和验收人/
  );
  await assert.rejects(
    tool('office_update_briefing', {...create, agent_id: 'hermes', roles: {...roles, researcher: 'missing'}}),
    err => err.status === 404
  );
  const response = await http('/api/briefings', 'POST', create);
  assert.equal(response.status, 200);
  const {briefing, revision} = await response.json();
  assert.equal(briefing.createdBy, null);
  assert.equal(briefing.status, 'researching');
  assert.equal((await (await http('/api/briefings', 'POST', create)).json()).revision, revision);
  assert.equal((await http('/api/briefings', 'POST', {...create, deadline: deadline + 1})).status, 409);
  const {task} = await tool('office_claim_task', {agent_id: 'kimi'});
  assert.equal(task.id, briefing.taskId);
  assert.equal(task.briefingStage, 'research');
  assert.equal(task.briefingDate, date);
  await assert.rejects(
    tool('office_update_task', {agent_id: 'kimi', task_id: task.id, status: 'done'}),
    /office_update_briefing/
  );
  await assert.rejects(update('sources', 'hermes', task.id, {sources}), err => err.status === 403);
  await assert.rejects(
    update('sources', 'kimi', task.id, {sources: [{title: 'empty', url: 'javascript:void(0)'}]}),
    /链接/
  );
  const state = await tool('office_get_state');
  assert.equal(state.briefings, undefined);
  assert.equal((await http('/api/state', 'PUT', {...state, tasks: []})).status, 409);
  assert.equal((await http('/api/state', 'PUT', {...state, tasks: [{...task, status: 'done'}]})).status, 409);
  assert.equal(
    (await http('/api/state', 'PUT', {...state, agents: state.agents.filter(a => a.id !== 'editor')})).status,
    409
  );
  assert.equal((await http('/api/state', 'PUT', {...state, briefings: []})).status, 200);
  assert.equal((await (await http('/api/briefings?date=' + date)).json()).briefings[0].taskId, task.id);
  assert.equal((await http('/api/briefings?date=2026-02-30')).status, 400);
});

test('stage failures release workers; only reviewed draft version with confirmed receipt can be delivered', async context => {
  let now = deadline - 1000;
  context.mock.method(Date, 'now', () => now);
  const {tool, http, update} = await fixture();
  let {briefing} = await tool('office_update_briefing', {...create, agent_id: 'hermes'});
  ({briefing} = await update('sources', 'kimi', briefing.taskId, {sources}));
  const writing = briefing.taskId;
  await tool('office_claim_task', {agent_id: 'editor'});
  await tool('office_update_task', {agent_id: 'editor', task_id: writing, status: 'failed', result: '模型返回 403'});
  ({
    briefings: [briefing]
  } = await tool('office_list_briefings', {date}));
  assert.equal(briefing.status, 'failed');
  assert.equal(briefing.failure.reason, '模型返回 403');
  assert.equal((await tool('office_get_state')).agents.find(a => a.id === 'editor').status, 'resting');
  const operatorRetry = {action: 'retry', date, task_id: writing, request_id: 'operator'};
  ({briefing} = await (await http('/api/briefings', 'POST', operatorRetry)).json());
  assert.equal(briefing.retries[0].by, null);
  assert.equal(briefing.retries[0].fromAgentId, 'editor');
  assert.equal(briefing.retries[0].toAgentId, 'editor');
  assert.deepEqual(briefing.sources, sources);
  assert.notEqual(briefing.taskId, writing);
  await assert.rejects(update('draft', 'editor', writing, {content: '迟到回复'}), err => err.status === 409);
  ({briefing} = await update('draft', 'editor', briefing.taskId, {content: '初稿'}));
  await assert.rejects(update('approve', 'editor', briefing.taskId, {version: 1}), err => err.status === 403);
  ({briefing} = await update('reject', 'gpt', briefing.taskId, {version: 1, note: '补上公告日期'}));
  ({briefing} = await update('draft', 'editor', briefing.taskId, {content: '修订稿'}));
  await assert.rejects(update('approve', 'gpt', briefing.taskId, {version: 1}), err => err.status === 409);
  ({briefing} = await update('approve', 'gpt', briefing.taskId, {version: 2}));
  assert.deepEqual(
    briefing.drafts.map(d => [d.version, d.content]),
    [
      [1, '初稿'],
      [2, '修订稿']
    ]
  );
  assert.deepEqual(
    briefing.reviews.map(r => [r.version, r.reviewerId, r.decision]),
    [
      [1, 'gpt', 'rejected'],
      [2, 'gpt', 'approved']
    ]
  );
  assert.equal(briefing.approvedVersion, 2);
  const delivery = briefing.taskId,
    key = briefing.deliveryKey;
  await assert.rejects(update('deliver', 'hermes', delivery, {version: 2, receipt: '  '}), /receipt/);
  await assert.rejects(
    update('deliver', 'hermes', delivery, {version: 1, receipt: 'mail-001'}),
    err => err.status === 409
  );
  ({briefing} = await update('fail', 'hermes', delivery, {note: 'SMTP 超时'}));
  assert.equal(briefing.deliveredAt, null);
  assert.equal(briefing.failure.version, 2);
  const retryResults = await Promise.all([update('retry', 'hermes', delivery), update('retry', 'hermes', delivery)]);
  assert.equal(retryResults[0].revision, retryResults[1].revision);
  briefing = retryResults[0].briefing;
  assert.equal(briefing.approvedVersion, 2);
  assert.equal(briefing.deliveryKey, key);
  assert.equal(briefing.status, 'ready_to_deliver');
  assert.equal(briefing.drafts.length, 2);
  assert.equal(briefing.reviews.length, 2);
  await assert.rejects(
    update('deliver', 'hermes', delivery, {version: 2, receipt: 'stale'}),
    err => err.status === 409
  );
  const finalTask = briefing.taskId;
  const [one, two] = await Promise.all([
    update('deliver', 'hermes', finalTask, {version: 2, receipt: 'smtp-123'}),
    update('deliver', 'hermes', finalTask, {receipt: 'smtp-123', version: 2})
  ]);
  assert.equal(one.revision, two.revision);
  assert.equal(one.briefing.status, 'delivered');
  assert.equal(one.briefing.receipt, 'smtp-123');
  assert.equal(one.briefing.deliveredAt, now);
  assert.deepEqual(
    one.briefing.attempts.filter(a => a.stage === 'delivery').map(a => [a.status, a.version]),
    [
      ['failed', 2],
      ['done', 2]
    ]
  );
  assert.equal((await tool('office_get_state')).agents.find(a => a.id === 'hermes').completed, 1);
  assert.deepEqual((await tool('office_list_briefings')).metrics, {due: 0, onTime: 0, rate: null});
  now = deadline;
  assert.deepEqual((await tool('office_list_briefings')).metrics, {due: 1, onTime: 1, rate: 1});
  await tool('office_update_briefing', {
    ...create,
    agent_id: 'hermes',
    date: '2026-12-01',
    deadline: deadline - 86400000
  });
  const filtered = await (await http('/api/briefings?date=' + date)).json();
  assert.equal(filtered.briefings.length, 1);
  assert.deepEqual(filtered.metrics, {due: 2, onTime: 1, rate: 0.5});
});

test('two different competing submissions cannot complete one briefing task twice', async () => {
  const {tool, update} = await fixture();
  const {briefing} = await tool('office_update_briefing', {...create, agent_id: 'hermes'});
  const results = await Promise.allSettled([
    update('sources', 'kimi', briefing.taskId, {sources}),
    update('fail', 'kimi', briefing.taskId, {note: '上游离线'})
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  const edition = (await tool('office_list_briefings')).briefings[0];
  assert.equal(edition.attempts.length, 1);
});

test('reassignment applies only to the failed stage, preserves delivery key and records late receipts', async context => {
  context.mock.method(Date, 'now', () => deadline + 10);
  const {tool, update} = await fixture();
  let {briefing} = await tool('office_update_briefing', {...create, agent_id: 'hermes'});
  ({briefing} = await update('sources', 'kimi', briefing.taskId, {sources}));
  ({briefing} = await update('draft', 'editor', briefing.taskId, {content: '待验收'}));
  ({briefing} = await update('fail', 'gpt', briefing.taskId, {note: '无法访问来源'}));
  await assert.rejects(update('retry', 'hermes', briefing.taskId, {assignee: 'editor'}), /作者和验收人/);
  ({briefing} = await update('retry', 'hermes', briefing.taskId, {assignee: 'kimi'}));
  assert.deepEqual(briefing.roles, {...roles, reviewer: 'kimi'});
  assert.deepEqual(briefing.retries[0], {
    at: deadline + 10,
    by: 'hermes',
    taskId: briefing.attempts.at(-1).taskId,
    fromAgentId: 'gpt',
    toAgentId: 'kimi'
  });
  await assert.rejects(update('approve', 'gpt', briefing.taskId, {version: 1}), err => err.status === 403);
  ({briefing} = await update('approve', 'kimi', briefing.taskId, {version: 1}));
  const key = briefing.deliveryKey;
  ({briefing} = await update('fail', 'hermes', briefing.taskId, {note: '投递账户已停用'}));
  await assert.rejects(update('retry', 'gpt', briefing.taskId, {assignee: 'gpt'}), err => err.status === 403);
  ({briefing} = await update('retry', 'hermes', briefing.taskId, {assignee: 'gpt'}));
  assert.equal(briefing.deliveryKey, key);
  await assert.rejects(
    update('deliver', 'hermes', briefing.taskId, {version: 1, receipt: 'wrong'}),
    err => err.status === 403
  );
  ({briefing} = await update('deliver', 'gpt', briefing.taskId, {version: 1, receipt: 'smtp-002'}));
  assert.equal(briefing.receipt, 'smtp-002');
  assert.equal(briefing.deliveredAt, deadline + 10);
  assert.deepEqual((await tool('office_list_briefings')).metrics, {due: 1, onTime: 0, rate: 0});
});

test('a full board archives only finished briefing stages and rolls back when every slot is needed', async () => {
  const {tool, http, update} = await fixture();
  const state = await tool('office_get_state');
  const ordinary = Array.from({length: 199}, (_, i) => ({
    id: 'ordinary_' + i,
    title: '既有任务 ' + i,
    agentId: 'kimi',
    description: '',
    priority: 'normal',
    status: 'queued',
    progress: 0
  }));
  assert.equal((await http('/api/state', 'PUT', {...state, tasks: ordinary})).status, 200);
  let {briefing} = await tool('office_update_briefing', {...create, agent_id: 'hermes'});
  const initial = briefing.taskId;
  ({briefing} = await update('fail', 'kimi', initial, {note: '检索暂时离线'}));
  const before = await tool('office_get_state');
  const blocked = await http('/api/briefings', 'POST', {...create, date: '2026-12-03'});
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).error, /已满/);
  assert.equal((await tool('office_get_state')).revision, before.revision);
  assert.equal((await tool('office_list_briefings')).briefings.length, 1);

  ({briefing} = await update('retry', 'hermes', initial));
  const history = briefing.attempts[0].archivedTask;
  assert.equal(history.id, initial);
  assert.equal(history.status, 'failed');
  assert.equal(history.result, '检索暂时离线');
  assert.equal(history.failedAt, briefing.attempts[0].at);
  ({briefing} = await update('sources', 'kimi', briefing.taskId, {sources}));
  ({briefing} = await update('draft', 'editor', briefing.taskId, {content: '容量回归稿件'}));
  ({briefing} = await update('approve', 'gpt', briefing.taskId, {version: 1}));
  ({briefing} = await update('deliver', 'hermes', briefing.taskId, {version: 1, receipt: 'smtp-full'}));
  await tool('office_update_briefing', {...create, agent_id: 'hermes', date: '2026-12-03'});
  const [
    {
      briefings: [archived]
    },
    after
  ] = await Promise.all([tool('office_list_briefings', {date}), tool('office_get_state')]);
  assert.deepEqual(
    archived.attempts.map(a => a.archivedTask.status),
    ['failed', 'done', 'done', 'done', 'done']
  );
  assert.equal(archived.drafts[0].content, '容量回归稿件');
  assert.equal(archived.reviews[0].decision, 'approved');
  assert.equal(archived.receipt, 'smtp-full');
  assert.equal(after.tasks.length, 200);
  assert.deepEqual(
    after.tasks.filter(t => !t.briefingDate).map(t => t.id),
    ordinary.map(t => t.id)
  );
  assert.deepEqual(
    after.agents.map(a => a.completed),
    [1, 1, 1, 1]
  );
});
