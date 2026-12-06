import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {openCoordinator} from '../scripts/coordinator-engine.mjs';
import {coordinatorService} from '../scripts/coordinator-service.mjs';
import {localBackend} from '../scripts/office-upstream.mjs';

const id = 'fixture';
function fixture(status) {
  const goal = {
    id,
    goal: '结果',
    status,
    plan_version: 1,
    tasks: [
      {id: 'one', agent: 'a', status: 'succeeded', title: '上游', artifact: '素材', depends_on: []},
      {
        id: 'two',
        agent: 'b',
        status: status === 'running' ? 'reviewing' : 'succeeded',
        reviewer: 'a',
        title: '成稿',
        artifact: '交付 XYZ',
        depends_on: ['one'],
        attempts: 2
      }
    ]
  };
  let actions = 0;
  const engine = {
    list: async () => [goal],
    act: async () => {
      actions++;
      return goal;
    }
  };
  const service = coordinatorService({
    engine,
    members: async () => [{id: 'a', name: '作者', modelKey: 'm1', connection: {apiKey: 'private-fixture'}}]
  });
  const fetch = (path, init) => service.fetch(new Request('http://localhost/api/coordinator/' + path, init));
  return {service, fetch, actions: () => actions};
}
test('local coordinator discloses public roster, gates the download and projects reviewer activity', async () => {
  const early = fixture('running');
  assert.equal((await early.fetch('goals/' + id + '/delivery')).status, 409);
  const {members} = await (await early.fetch('goals')).json();
  assert.equal(members[0].connection, undefined);
  assert.equal((await (await early.fetch('activity')).json()).activities[0].agentId, 'a');
  for (const state of ['awaiting_acceptance', 'delivered']) {
    const res = await fixture(state).fetch('goals/' + id + '/delivery');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /attachment/);
    const file = await res.text();
    assert.match(file, /交付 XYZ/);
    assert.doesNotMatch(file, /素材/);
  }
});
test('other origins and actions against an unspecified plan version cannot approve goals', async () => {
  const svc = fixture('awaiting_approval');
  const data = {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'approve'})
  };
  assert.equal(
    (await svc.fetch('goals/' + id, {...data, headers: {...data.headers, Origin: 'https://elsewhere.example'}})).status,
    403
  );
  assert.equal((await svc.fetch('goals/' + id, data)).status, 400);
  assert.equal(svc.actions(), 0);
});
test('shared offices do not proxy or advertise local Coordinator routes', async () => {
  const backend = await localBackend(
    {},
    undefined,
    {OFFICE_REMOTE_ORIGIN: 'https://office.example', AGENT_OFFICE_TOKEN: 'fixture'},
    undefined,
    undefined,
    undefined,
    fixture('delivered').service
  );
  const mode = await (await backend.fetch(new Request('http://localhost/api/local-mode'))).json();
  assert.equal(mode.coordinator, undefined);
  assert.equal((await backend.fetch(new Request('http://localhost/api/coordinator/goals'))).status, 404);
});
test('without two distinct models the goal list reports why and creation answers 409 without saving', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-coordinator-ready-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  let roster = [{id: 'pi', name: 'Pi', modelKey: 'office-9b'}];
  const members = async () => roster;
  const never = async () => assert.fail('no model call before a goal exists');
  const engine = await openCoordinator({dir, members, plan: never, execute: never, review: never, check: never});
  const service = coordinatorService({engine, members});
  t.after(() => service.close());
  const fetch = (path, init) => service.fetch(new Request('http://localhost/api/coordinator/' + path, init));
  const create = () =>
    fetch('goals', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({goal: '整理一份摘要', token_budget: 8000, request_id: 'draft'})
    });
  const before = await (await fetch('goals')).json();
  assert.deepEqual(before.goals, []);
  assert.equal(before.readiness.ready, false);
  assert.equal(before.readiness.models, 1);
  const refused = await create();
  assert.equal(refused.status, 409);
  assert.equal(
    (await refused.json()).error,
    '需要至少两位已连接、使用不同模型的成员：一位执行，一位独立验收。现在可用的模型：1 种。'
  );
  assert.deepEqual(await engine.list(), []);
  await assert.rejects(fs.access(path.join(dir, 'coordinator.json')), {code: 'ENOENT'});
  roster = [...roster, {id: 'critic', name: '审校', modelKey: 'gpt-unit'}];
  const after = await (await fetch('goals')).json();
  assert.deepEqual(after.readiness, {ready: true, models: 2, members: 2, message: ''});
  assert.equal((await create()).status, 201);
  assert.equal((await engine.list()).length, 1);
});

test('coordinator service exposes workspaceRoot, member capabilities, activity links and triggers onChange', async t => {
  let rootValue = '/tmp/authorized-ws';
  const goals = [
    {
      id: 'g-running',
      goal: '端到端项目交付',
      status: 'running',
      plan_version: 1,
      project_path: '/tmp/authorized-ws/demo',
      tasks: [
        {id: 't1', agent: 'planner', status: 'succeeded', title: '拆解需求', depends_on: [], attempts: 1},
        {id: 't2', agent: 'planner', status: 'succeeded', title: '补充清单', depends_on: [], attempts: 1},
        {id: 't3', agent: 'writer', status: 'succeeded', title: '自依赖', depends_on: [], attempts: 1},
        {
          id: 't4',
          agent: 'writer',
          status: 'running',
          title: '实现核心模块',
          depends_on: ['t1', 't2', 't3'],
          attempts: 2,
          records: [
            {attempt: 1, agent: 'writer', reviewer: 'reviewer', passed: false, reason: '补充边界测试'},
            {attempt: 2, agent: 'writer'}
          ]
        },
        {
          id: 't5',
          agent: 'ext-claude',
          status: 'reviewing',
          reviewer: 'reviewer',
          title: '生成架构说明',
          depends_on: ['t1'],
          attempts: 1
        }
      ]
    },
    {
      id: 'g-idle',
      goal: '已交付',
      status: 'delivered',
      plan_version: 1,
      tasks: [{id: 'done', agent: 'planner', status: 'running', title: '忽略', depends_on: [], attempts: 1}]
    }
  ];
  let changes = 0,
    ticks = 0;
  const tickDone = Promise.withResolvers();
  const engine = {
    list: async () => goals,
    create: async fields => ({id: 'g-new', ...fields}),
    act: async (goalId, fields) => ({id: goalId, ...fields}),
    tick: async () => {
      ticks++;
      if (ticks === 1) tickDone.resolve();
    }
  };
  const service = coordinatorService({
    engine,
    workspaceRoot: () => rootValue,
    onChange: () => changes++,
    members: async () => [
      {
        id: 'writer',
        name: 'Pi',
        modelKey: 'office-9b',
        role: '实现',
        kind: 'pi',
        capabilities: ['text', 'project'],
        reviewable: true,
        connection: {apiKey: 'secret'}
      },
      {
        id: 'ext-claude',
        name: 'Claude',
        modelKey: 'external:ext-claude',
        role: '外部代理',
        kind: 'external',
        capabilities: ['mcp'],
        reviewable: false
      }
    ]
  });
  t.after(() => service.close());
  const fetch = (p, init) => service.fetch(new Request('http://localhost/api/coordinator/' + p, init));

  // GET /api/coordinator/goals includes workspaceRoot and member capabilities without leaking connection.
  const listRes = await (await fetch('goals')).json();
  assert.equal(listRes.workspaceRoot, '/tmp/authorized-ws');
  assert.equal(listRes.members[0].connection, undefined);
  assert.deepEqual(listRes.members[0], {
    id: 'writer',
    name: 'Pi',
    modelKey: 'office-9b',
    role: '实现',
    kind: 'pi',
    capabilities: ['text', 'project'],
    reviewable: true
  });
  assert.deepEqual(listRes.members[1], {
    id: 'ext-claude',
    name: 'Claude',
    modelKey: 'external:ext-claude',
    role: '外部代理',
    kind: 'external',
    capabilities: ['mcp'],
    reviewable: false
  });

  // GET /api/coordinator/activity returns handoff (deduped, no self-link), rework, and review links.
  const actRes = await (await fetch('activity')).json();
  assert.equal(actRes.activities.length, 2);
  assert.deepEqual(actRes.links, [
    {
      from: 'planner',
      to: 'writer',
      kind: 'handoff',
      label: '实现核心模块',
      goalId: 'g-running',
      taskId: 't4'
    },
    {
      from: 'reviewer',
      to: 'writer',
      kind: 'rework',
      label: '退回修改 · 实现核心模块',
      goalId: 'g-running',
      taskId: 't4'
    },
    {
      from: 'ext-claude',
      to: 'reviewer',
      kind: 'review',
      label: '独立验收 · 生成架构说明',
      goalId: 'g-running',
      taskId: 't5'
    }
  ]);

  // onChange fires after create, act, and tick().
  const created = await fetch('goals', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({goal: '新目标', token_budget: 5000, project_path: '/tmp/authorized-ws/demo'})
  });
  assert.equal(created.status, 201);
  assert.equal(changes, 1);

  const acted = await fetch('goals/g-running', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'approve', plan_version: 1})
  });
  assert.equal(acted.status, 200);
  assert.equal(changes, 2);

  service.start();
  await tickDone.promise;
  // Wait a microtask tick for post-tick notify() to execute.
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(changes >= 3);

  rootValue = '';
  const emptyRoot = await (await fetch('goals')).json();
  assert.equal(emptyRoot.workspaceRoot, null);
});
