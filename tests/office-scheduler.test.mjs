import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {openOfficeScheduler} from '../scripts/office-scheduler.mjs';
import {startOfficeServer} from '../scripts/dev.mjs';
import {openCoordinator} from '../scripts/coordinator-engine.mjs';
import {openProjectSessions} from '../scripts/project-sessions.mjs';
import {callTool} from '../worker/index.js';
import {MemoryBucket} from './memory-bucket.mjs';

async function fixture(t, options = {}) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'office-slots-')));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const open = () => {
    const s = openOfficeScheduler({dir, ...options});
    t.after(() => s.close());
    return s;
  };
  return {dir, open, s: open()};
}
async function until(predicate) {
  for (let i = 0; i < 500; i++) {
    if (await predicate()) return;
    await delay(10);
  }
  assert.fail('等待状态变化超时');
}
test('20 张混合订单共用三个执行位和两个重型位，紧急订单在下一空位开始', async t => {
  const {s} = await fixture(t);
  const started = [],
    gates = new Map();
  let running = 0,
    heavy = 0;
  const submit = (id, source, priority = 'normal') =>
    s.run({id, title: id, source, priority, heavy: source === 'coding'}, async () => {
      const gate = Promise.withResolvers();
      gates.set(id, gate);
      started.push(id);
      running++;
      if (source === 'coding') heavy++;
      assert.ok(running <= 3 && heavy <= 2);
      await gate.promise;
      running--;
      if (source === 'coding') heavy--;
    });
  const sources = ['coding', 'coding', 'coding', 'coordinator', 'private_chat', 'board'];
  const jobs = Array.from({length: 19}, (_, i) => submit('t' + i, sources[i % 6]));
  await until(() => started.length === 3);
  assert.deepEqual(started, ['t0', 't1', 't3']);
  jobs.push(submit('urgent', 'board', 'urgent'));
  assert.equal(s.summary().queued, 17);
  gates.get('t3').resolve();
  await until(() => started.length === 4);
  assert.equal(started[3], 'urgent');
  assert.equal(heavy, 2);
  await until(() => {
    for (const gate of gates.values()) gate.resolve();
    return started.length === 20;
  });
  await Promise.all(jobs);
  assert.equal(s.summary().running, 0);
});

test('前置任务、优先级、额度和未知读数决定领取顺序，额度恢复后继续', async t => {
  let time = Date.now(),
    spent = true;
  const {s} = await fixture(t, {
    now: () => time,
    allowance: async p => (p === 'claude' ? {windows: [{usedPercent: spent ? 100 : 10}]} : null)
  });
  s.configure({slots: 1, codingSlots: 0});
  const sequence = [];
  const submit = (id, extra = {}) =>
    s.run({id, title: id, ...extra}, async () => {
      sequence.push(id);
    });
  const tasks = [
    submit('child', {priority: 'urgent', deps: ['parent']}),
    submit('exhausted', {priority: 'urgent', provider: 'claude'}),
    submit('low'),
    submit('parent', {priority: 'high'})
  ];
  await until(() => sequence.length === 3);
  assert.deepEqual(sequence, ['parent', 'child', 'low']);
  assert.equal(s.summary().held, 1);
  assert.equal(s.summary().tasks[0].quota, '额度用尽');
  const unknown = s.enqueue({id: 'unknown', provider: 'codex'});
  assert.equal(s.summary().tasks.find(t => t.id === unknown.id).quota, '未知');
  spent = false;
  time += 61000;
  await s.sweep();
  await Promise.all(tasks);
  assert.equal(sequence.at(-1), 'exhausted');
});

test('重启保留队列和设置，过期租约核对本次文件、版本和投递回执，旧租约不能续写', async t => {
  let time = Date.now();
  const {s, open, dir} = await fixture(t, {now: () => time, leaseMs: 10000});
  s.configure({slots: 5, codingSlots: 1});
  const file = path.join(dir, '成品.txt');
  await fs.writeFile(file, '完成');
  const sha256 = createHash('sha256').update('完成').digest('hex');
  for (const [id, proof] of [
    ['file', {files: [{path: file, sha256}]}],
    ['receipt', {receipt: 'channel-65'}],
    ['version', {artifactVersion: 3}],
    ['partial', {files: [{path: file, sha256: '0'.repeat(64)}]}],
    ['missing', null]
  ]) {
    const row = await s.wait(s.enqueue({id, title: id}));
    if (proof) s.evidence(id, row.lease.id, {...proof, complete: true, output: id});
    assert.equal(s.renew(id, row.lease.id), true);
  }
  s.enqueue({id: 'queued', source: 'private_chat', priority: 'urgent', heavy: true, deps: ['file']});
  s.close();
  const again = open();
  const retained = again.enqueue({id: 'queued'});
  assert.equal(retained.heavy, true);
  assert.equal(retained.priority, 'urgent');
  assert.deepEqual(retained.dependencies, ['file']);
  assert.deepEqual(again.summary().settings, {slots: 5, codingSlots: 1});
  assert.equal(again.summary().running, 5);
  const old = again.get('partial').lease.id;
  time += 10001;
  await again.sweep();
  assert.equal(again.get('file').status, 'done');
  assert.equal(again.get('version').artifactVersion, 3);
  assert.equal(await again.run({id: 'receipt'}, () => assert.fail('重复投递')), 'receipt');
  for (const id of ['partial', 'missing']) {
    await assert.rejects(
      again.run({id}, () => assert.fail('重复写入')),
      /待确认/
    );
  }
  assert.equal(again.renew('partial', old), false);
  assert.equal(await again.run({id: 'queued'}, async () => 42), 42);
});

test('看板 MCP、编程会话和私聊目标在真实入口竞争同一执行位', async t => {
  const {dir, s} = await fixture(t);
  s.configure({slots: 1, codingSlots: 1});
  const server = await startOfficeServer({stateDir: path.join(dir, 'office'), scheduler: s, env: {OFFICE_PORT: '0'}});
  t.after(() => server.close());
  async function tool(name, args) {
    const res = await fetch(server.url + '/mcp', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}})
    });
    const {result} = await res.json();
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  }
  await tool('office_register_agent', {agent_id: 'hermes', name: '测试', model: 'Hermes', role: '测试'});
  const {task} = await tool('office_create_task', {
    agent_id: 'hermes',
    title: '看板任务',
    request_id: 'test',
    priority: 'urgent'
  });
  const claim = await tool('office_claim_task', {agent_id: 'hermes'});
  assert.equal(claim.task.id, task.id);
  assert.equal((await tool('office_claim_task', {agent_id: 'hermes'})).task, null);
  assert.equal((await tool('office_claim_task', {agent_id: 'hermes', lease_id: claim.lease.id})).task.id, task.id);
  const modelCalls = [];
  const projectRoot = path.join(dir, 'workspace');
  await fs.mkdir(projectRoot);
  const projects = await openProjectSessions({
    dir: path.join(dir, 'office', 'projects'),
    workspaceRoot: projectRoot,
    scheduler: s,
    localAvailable: () => true,
    generate: async () => {
      modelCalls.push('coding');
      return '已完成';
    }
  });
  t.after(() => projects.close());
  const post = (suffix, body) =>
    projects.fetch(
      new Request('http://localhost/api/studio/projects' + suffix, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body)
      })
    );
  const {session} = await (await post('', {projectPath: projectRoot})).json();
  assert.equal((await post('/' + session.id + '/messages', {content: '改写文档', requestId: 'turn'})).status, 202);
  const members = async () => [
    {id: 'writer', modelKey: 'test-a'},
    {id: 'reader', modelKey: 'test-b'}
  ];
  const engine = await openCoordinator({
    dir: path.join(dir, 'coordinator'),
    scheduler: s,
    members,
    plan: async () => {
      modelCalls.push('plan');
      return {
        usage: 1,
        value: {
          tasks: [
            {
              id: 'node',
              title: '写作',
              agent: 'writer',
              depends_on: [],
              acceptance_criteria: ['有产出'],
              max_attempts: 1,
              token_budget: 100,
              checks: [],
              outward: false
            }
          ]
        }
      };
    },
    execute: async () => ({value: '结果', modelKey: 'test-a', usage: 1}),
    check: async () => ({passed: true, reason: '完成'}),
    review: async () => ({value: {passed: true, reason: '通过'}, modelKey: 'test-b', usage: 1})
  });
  t.after(() => engine.close());
  await engine.create({goal: '整理文档', token_budget: 2000, source: 'private_chat', priority: 'urgent'});
  await engine.tick();
  assert.deepEqual(modelCalls, []);
  assert.equal(s.summary().queued, 2);
  await tool('office_update_task', {agent_id: 'hermes', task_id: task.id, status: 'done', result: '已完成'});
  await until(async () => (await engine.list())[0].status === 'awaiting_acceptance');
  await until(() => s.summary().running === 0);
  assert.deepEqual(modelCalls, ['plan', 'coding']);
});

test('看板租约失效后核对实际发布回执，未发布的任务留给用户确认', async t => {
  let time = Date.now();
  const {s, open} = await fixture(t, {now: () => time, leaseMs: 10000});
  const env = {BUCKET: new MemoryBucket(), OFFICE_SCHEDULER: s};
  const tool = (name, args) => callTool(name, args, env);
  for (const owner of ['writer', 'missing']) {
    const args = {agent_id: owner};
    await tool('office_register_agent', {...args, name: owner, model: 'Hermes'});
    const {task} = await tool('office_create_task', {...args, title: '发布文档', request_id: owner});
    const {lease} = await tool('office_claim_task', args);
    if (owner === 'writer') {
      s.expectBoardVisual(task.id, lease.id, 'final_copy');
      await tool('office_publish_visual', {
        ...args,
        task_id: task.id,
        request_id: 'final_copy',
        require_active_task: true,
        kind: 'document',
        title: '成品',
        content: '已核对的版本'
      });
    }
  }
  s.close();
  env.OFFICE_SCHEDULER = open();
  time += 10001;
  const {tasks} = await tool('office_list_tasks', {});
  assert.equal(tasks.find(t => t.agentId === 'writer').status, 'done');
  assert.match(tasks.find(t => t.agentId === 'writer').result, /成品/);
  assert.equal(tasks.find(t => t.agentId === 'missing').status, 'blocked');
  assert.equal((await tool('office_claim_task', {agent_id: 'missing', task_id: 'task_missing'})).task, null);
  await assert.rejects(
    tool('office_update_task', {agent_id: 'missing', task_id: 'task_missing', status: 'done', result: '迟到的结果'}),
    /待确认/
  );
});

test('应用退出后队列里的编程轮次重新领取且只执行一次', async t => {
  const {dir, s, open} = await fixture(t);
  const root = path.join(dir, 'project');
  await fs.mkdir(root);
  let writes = 0;
  const options = {
    dir: path.join(dir, 'office', 'projects'),
    workspaceRoot: root,
    localAvailable: () => true,
    generate: async () => {
      writes++;
      return '已写入';
    }
  };
  s.configure({slots: 1, codingSlots: 0});
  const first = await openProjectSessions({...options, scheduler: s});
  const request = (service, suffix, body) =>
    service.fetch(
      new Request(
        'http://localhost/api/studio/projects' + suffix,
        body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {}
      )
    );
  const {session} = await (await request(first, '', {projectPath: root})).json();
  const msg = {content: '写入版本说明', requestId: 'same-turn'};
  await request(first, '/' + session.id + '/messages', msg);
  assert.equal(s.summary().queued, 1);
  await first.close();
  s.close();
  const next = open();
  const restored = await openProjectSessions({...options, scheduler: next});
  t.after(() => restored.close());
  await restored.restoreQueued();
  assert.equal(writes, 0);
  next.configure({slots: 1, codingSlots: 1});
  await until(async () => (await (await request(restored, '/' + session.id)).json()).session.status === 'idle');
  const retried = await (await request(restored, '/' + session.id + '/messages', msg)).json();
  assert.equal(retried.session.turns.length, 1);
  assert.equal(retried.session.turns[0].status, 'done');
  assert.equal(writes, 1);
});

test('a delegated private task links to its trace without disclosing its title and survives replay after claim', async t => {
  const {s} = await fixture(t);
  const env = {BUCKET: new MemoryBucket(), OFFICE_SCHEDULER: s};
  const call = (name, args) => callTool(name, args, env);
  const agent_id = 'hermes',
    request_id = 'coord_private',
    task_id = 'task_' + request_id;
  const title = 'private request details';
  s.boardAssignment(task_id, {owner: agent_id, title, source: 'private_chat', goal: 'private goal'});
  const create = () => call('office_create_task', {agent_id, request_id, title});
  await create();
  const item = s.summary().tasks.find(r => r.id === task_id);
  assert.equal(item.traceId, 'task-' + task_id);
  assert.equal(item.title, '私聊任务');
  assert.doesNotMatch(JSON.stringify(s.summary()), /private (request|goal)/);
  const {lease} = await call('office_claim_task', {agent_id, task_id});
  assert.ok(lease?.id);
  const replay = await create();
  assert.equal(replay.task.status, 'active');
  assert.equal(replay.task.source, 'private_chat');
  assert.equal(s.summary().running, 1);
  assert.equal(s.summary().queued, 0);
  await call('office_update_task', {agent_id, task_id, lease_id: lease.id, status: 'done', result: 'ok'});
  assert.equal((await create()).task.result, 'ok');
});
