import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {coordinatorReadiness, openCoordinator} from '../scripts/coordinator-engine.mjs';

const members = async () => [
  {id: 'writer', modelKey: 'model-a'},
  {id: 'peer', modelKey: 'model-a'},
  {id: 'reader', modelKey: 'model-b'}
];
const spec = (id, extra = {}) => ({
  id,
  title: id,
  agent: 'writer',
  depends_on: [],
  acceptance_criteria: ['可核实的成果'],
  max_attempts: 2,
  token_budget: 600,
  checks: [],
  ...extra
});
async function fixture(t, args = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-coordinator-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const callbacks = {
    dir,
    members,
    plan: async () => ({value: {tasks: [spec('a')]}, usage: 10}),
    execute: async ({task}) => ({value: 'result ' + task.id, usage: 7}),
    check: async () => ({passed: true, reason: '程序检查通过'}),
    review: async () => ({value: {passed: true, reason: '符合标准'}, usage: 5}),
    ...args
  };
  const engine = await openCoordinator(callbacks);
  t.after(() => engine.close());
  const read = async () => (await engine.list())[0];
  async function start() {
    const goal = await engine.create({goal: '完成可验收的交付', token_budget: 8000, request_id: 'initial'});
    await engine.tick();
    return goal.id;
  }
  async function approve() {
    const w = await read();
    return engine.act(w.id, {action: 'approve', revision: w.revision, plan_version: w.plan_version});
  }
  return {engine, start, read, approve, callbacks, dir};
}

test('approval gates, deterministic fan-out, independent model, rejection feedback and durable delivery', async t => {
  const calls = [];
  const {start, engine, read, approve, callbacks} = await fixture(t, {
    plan: async () => ({value: {tasks: [spec('second', {depends_on: ['first']}), spec('first')]}, usage: 11}),
    execute: async ({task, feedback, dependencies}) => {
      if (task.id === 'second') assert.deepEqual(dependencies, [{id: 'first', title: 'first', artifact: 'pass'}]);
      if (task.attempts === 2) assert.equal(feedback, '必须修复该数字');
      calls.push('execute:' + task.id);
      return {value: task.id === 'first' && task.attempts === 1 ? 'miss' : 'pass', usage: 7};
    },
    review: async ({member, task, artifact}) => {
      assert.equal(member.id, 'reader');
      assert.notEqual(member.modelKey, task.execution_model);
      calls.push('review:' + task.id);
      return {value: {passed: artifact === 'pass', reason: artifact === 'pass' ? '通过' : '必须修复该数字'}, usage: 5};
    }
  });
  const id = await start();
  assert.equal((await read()).status, 'awaiting_approval');
  assert.deepEqual(calls, []);
  assert.equal((await engine.create({goal: '完成可验收的交付', token_budget: 8000, request_id: 'initial'})).id, id);
  await assert.rejects(engine.act(id, {action: 'approve', revision: 0}), e => e.status === 409);
  await approve();
  const other = await openCoordinator(callbacks);
  await Promise.all([engine.tick(), engine.tick(), other.tick()]);
  const w = await read();
  assert.equal(w.status, 'awaiting_acceptance');
  assert.equal(w.tokens_used, 11 + 3 * 12);
  assert.deepEqual(calls, [
    'execute:first',
    'review:first',
    'execute:first',
    'review:first',
    'execute:second',
    'review:second'
  ]);
  assert.equal(w.tasks[1].records[0].passed, false);
  assert.equal(w.tasks[1].records[1].review_model, 'model-b');
  assert.equal(w.tasks[0].status, 'succeeded');
  assert.equal(w.tokens_reserved, 0);
  await other.act(id, {action: 'accept', revision: w.revision});
  await other.close();
  assert.equal((await read()).status, 'delivered');
});

test('malformed plans are returned with feedback; cycles, missing agents and overspending exhaust the planning retry cap', async t => {
  const feedback = [];
  const {start, read} = await fixture(t, {
    plan: async args => {
      feedback.push(args.feedback);
      const tasks =
        feedback.length === 1
          ? [spec('loop', {depends_on: ['loop']})]
          : feedback.length === 2
            ? [spec('a', {agent: 'absent'})]
            : [spec('big', {token_budget: 10000})];
      return {value: {tasks}, usage: 3};
    }
  });
  await start();
  const w = await read();
  assert.equal(w.status, 'needs_attention');
  assert.equal(w.tokens_used, 9);
  assert.match(feedback[1], /循环/);
  assert.match(feedback[2], /成员/);
  assert.match(w.reason, /预算/);
  assert.deepEqual(w.tasks, []);
});

test('failed checks skip model review and replan once while retaining successful upstream output, cost and versions', async t => {
  let plans = 0;
  const executions = [],
    reviews = [];
  const {engine, start, approve, read} = await fixture(t, {
    plan: async ({previous, feedback}) => {
      plans++;
      if (plans > 1) {
        assert.match(feedback, /程序退回/);
        assert.equal(previous.find(t => t.id === 'seed').artifact, 'seed');
      }
      return {
        value: {
          tasks:
            plans === 1
              ? [spec('seed'), spec('bad', {depends_on: ['seed'], max_attempts: 1})]
              : [spec('fixed', {depends_on: ['seed'], agent: 'reader', max_attempts: 1})]
        },
        usage: 13
      };
    },
    execute: async ({task}) => {
      executions.push(task.id);
      return {value: task.id, usage: 8};
    },
    check: async ({artifact}) => ({passed: artifact === 'seed', reason: artifact === 'seed' ? '通过' : '程序退回'}),
    review: async ({task}) => {
      reviews.push(task.id);
      return {value: {passed: true, reason: '已核验'}, usage: 4};
    }
  });
  await start();
  await approve();
  await engine.tick();
  const w = await read();
  assert.equal(w.status, 'needs_attention');
  assert.equal(w.plan_version, 2);
  assert.equal(w.replans, 1);
  assert.deepEqual(executions, ['seed', 'bad', 'fixed']);
  assert.deepEqual(reviews, ['seed']);
  assert.equal(w.plans[0].tasks[1].records[0].reason, '程序退回');
  assert.equal(w.tasks.find(t => t.id === 'seed').artifact, 'seed');
  assert.equal(w.tokens_used, 54);
});

test('program checks and confirmed model identity prevent false approval after model aliases resolve identically', async t => {
  const {start, read, engine, approve} = await fixture(t, {
    plan: async () => ({value: {tasks: [spec('x', {max_attempts: 1})]}, usage: 10}),
    review: async () => ({value: {passed: true, reason: 'looks good'}, usage: 5, modelKey: 'MODEL-A'})
  });
  await start();
  await approve();
  await engine.tick();
  const w = await read();
  assert.equal(w.status, 'needs_attention');
  assert.equal(w.tasks[0].status, 'failed');
  assert.match(w.tasks[0].records[0].reason, /相同模型/);
});

test('a torn-down provider call remains reserved on disk; restart conservatively charges it without repeating the same attempt', async t => {
  const {start, approve, dir, callbacks, read} = await fixture(t);
  const id = await start();
  await approve();
  const file = path.join(dir, 'coordinator.json'),
    db = JSON.parse(await fs.readFile(file, 'utf8'));
  const w = db.workflows[0],
    task = w.tasks[0];
  task.status = 'running';
  task.attempts = 1;
  task.records = [{attempt: 1}];
  w.inflight = [
    {kind: 'execute', id: 'interrupted-op', task_id: 'a', limit: 200, member_id: 'writer', modelKey: 'model-a'}
  ];
  await fs.writeFile(file, JSON.stringify(db));
  const resumed = await openCoordinator({
    ...callbacks,
    execute: async ({task, feedback, operationId}) => {
      assert.equal(task.attempts, 2);
      assert.match(feedback, /重启/);
      assert.notEqual(operationId, 'interrupted-op');
      return {value: 'recovered', usage: 3};
    }
  });
  await resumed.tick();
  const final = await read();
  assert.equal(final.id, id);
  assert.equal(final.status, 'awaiting_acceptance');
  assert.equal(final.tokens_used, 10 + 200 + 3 + 5);
  assert.equal(final.tasks[0].tokens_used, 208);
  await resumed.close();
});

test('while ready members execute in parallel readers can observe both reservations and independently create another goal', async t => {
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  let workers = 0;
  const {engine, start, approve, read} = await fixture(t, {
    plan: async () => ({value: {tasks: [spec('p'), spec('q', {agent: 'reader'})]}, usage: 4}),
    execute: async ({task}) => {
      if (++workers === 2) started.resolve();
      await release.promise;
      return {value: task.id, usage: 3};
    }
  });
  await start();
  await approve();
  const running = engine.tick();
  await started.promise;
  try {
    const w = await read();
    assert.equal(w.tasks.filter(t => t.status === 'running').length, 2);
    assert.ok(w.tokens_reserved > 0);
    assert.ok(w.tokens_reserved + w.tokens_used <= w.token_budget);
    const another = await engine.create({goal: 'other', token_budget: 5000});
    assert.equal(another.status, 'planning');
  } finally {
    release.resolve();
  }
  await running;
  assert.equal((await read()).status, 'awaiting_acceptance');
});

test('a real over-budget meter stops new spending and an independent parallel result is retained', async t => {
  const fail = Promise.withResolvers();
  const {start, engine, approve, read} = await fixture(t, {
    plan: async () => ({value: {tasks: [spec('a'), spec('b', {agent: 'reader'})]}, usage: 12}),
    execute: async ({task, limit}) => {
      if (task.id === 'a') {
        fail.resolve();
        return {value: 'untrusted', usage: limit + 10};
      }
      await fail.promise;
      return {value: 'independent result', usage: 2};
    }
  });
  await start();
  await approve();
  await engine.tick();
  const w = await read();
  assert.equal(w.status, 'needs_attention');
  assert.match(w.reason, /超过/);
  assert.equal(w.tasks[1].artifact, 'independent result');
  assert.equal(w.tasks[0].status, 'failed');
  assert.ok(w.tasks[0].tokens_used > 400);
  assert.equal(w.tokens_reserved, 0);
});

test('automatic plans cannot add external probe targets beyond those in the user-approved version', async t => {
  let n = 0;
  const {start, engine, approve, read} = await fixture(t, {
    plan: async () => {
      const replacing = n++ > 0;
      return {
        value: {
          tasks: [
            spec(replacing ? 'different' : 'first', {
              max_attempts: 1,
              checks: [{type: 'link', url: replacing ? 'https://new.example.com/' : 'https://original.example.com/'}]
            })
          ]
        },
        usage: 1
      };
    },
    check: async () => ({passed: false, reason: '来源错误'})
  });
  await start();
  await approve();
  await engine.tick();
  const w = await read();
  assert.equal(w.status, 'needs_attention');
  assert.match(w.reason, /未经批准/);
  assert.equal(w.plan_version, 1);
  assert.equal(w.tasks[0].attempts, 1);
});

test('changing an upstream input invalidates its approved consumers through the dependency chain', async t => {
  const runs = [];
  let plans = 0;
  const {start, engine, approve, read} = await fixture(t, {
    plan: async () => {
      const seed = spec('source', {title: plans++ ? 'corrected source' : 'original source', max_attempts: 3});
      const middle = spec('middle', {depends_on: ['source'], max_attempts: 3});
      const doc = spec('document', {depends_on: ['middle'], max_attempts: 3});
      const orphan = spec('removed', {max_attempts: 1});
      const final =
        plans === 1
          ? spec('bad', {depends_on: ['document', 'removed'], max_attempts: 1})
          : spec('final', {depends_on: ['document']});
      return {value: {tasks: plans === 1 ? [seed, middle, doc, orphan, final] : [seed, final]}, usage: 7};
    },
    execute: async ({task, dependencies}) => {
      runs.push(task.id);
      return {
        value: task.id === 'source' ? task.title : task.id + ':' + dependencies.map(d => d.artifact).join('|'),
        usage: 2
      };
    },
    check: async ({task}) => ({passed: task.id !== 'bad', reason: task.id === 'bad' ? 'replace source' : 'OK'})
  });
  await start();
  await approve();
  await engine.tick();
  const w = await read();
  assert.equal(w.status, 'awaiting_acceptance');
  assert.equal(w.tasks.find(t => t.id === 'final').artifact, 'final:document:middle:corrected source');
  assert.deepEqual(
    ['source', 'middle', 'document'].map(id => runs.filter(x => x === id).length),
    [2, 2, 2]
  );
  assert.deepEqual(
    w.tasks.find(t => t.id === 'middle').records.map(r => r.attempt),
    [1, 2]
  );
  assert.equal(
    w.tasks.some(t => t.id === 'removed'),
    false
  );
  assert.ok(w.plans[0].tasks.some(t => t.id === 'removed' && t.artifact));
});

test('automatic split cannot remove approved criteria/checks; an integration task can retain the entire contract', async t => {
  const criteria = ['归档纠错后的记录', '包含已批准的主键'],
    checks = [{type: 'json'}, {type: 'json_equals', pointer: '/id', value: 5}];
  let n = 0;
  const {engine, start, approve, read} = await fixture(t, {
    plan: async ({feedback}) => {
      n++;
      if (n === 1)
        return {value: {tasks: [spec('orig', {max_attempts: 1, acceptance_criteria: criteria, checks})]}, usage: 5};
      if (n === 2) return {value: {tasks: [spec('replace', {acceptance_criteria: [criteria[0]], checks})]}, usage: 5};
      if (n === 3) {
        assert.match(feedback, /orig/);
        return {value: {tasks: [spec('replace', {acceptance_criteria: criteria, checks: [checks[0]]})]}, usage: 5};
      }
      assert.match(feedback, /程序检查/);
      return {
        value: {
          tasks: [
            spec('prepare'),
            spec('merge', {
              depends_on: ['prepare'],
              agent: 'reader',
              acceptance_criteria: [...criteria, '新输出'],
              checks
            })
          ]
        },
        usage: 5
      };
    },
    check: async ({task}) => ({passed: task.id !== 'orig', reason: task.id === 'orig' ? '修改输入' : 'OK'})
  });
  await start();
  await approve();
  await engine.tick();
  const w = await read();
  assert.equal(n, 4);
  assert.equal(w.status, 'awaiting_acceptance');
  assert.equal(w.tasks.find(t => t.id === 'merge').status, 'succeeded');
  assert.equal(w.history.filter(h => h.event === 'plan_rejected').length, 2);
  assert.equal(w.plan_version, 2);
});

test('a single underlying model stops before paying a planner, including under multiple member identities', async t => {
  let calls = 0;
  let roster = [
    {id: 'two', modelKey: 'one'},
    {id: 'four', modelKey: 'other'}
  ];
  const {engine, read} = await fixture(t, {
    members: async () => roster,
    plan: async () => {
      calls++;
      throw Error('must not invoke');
    }
  });
  // The goal was accepted while two models were connected; the second one left before planning.
  await engine.create({goal: '完成可验收的交付', token_budget: 8000});
  roster = [
    {id: 'two', modelKey: 'one'},
    {id: 'three', modelKey: 'ONE'}
  ];
  await engine.tick();
  const w = await read();
  assert.equal(w.status, 'needs_attention');
  assert.equal(w.reason, '请配置使用不同模型的执行成员和独立验收成员。');
  assert.equal(w.tokens_used, 0);
  assert.equal(calls, 0);
});

test('readiness counts distinct usable models with the same rule that assigns executors and reviewers', () => {
  const none = coordinatorReadiness([]);
  assert.deepEqual([none.ready, none.models, none.members], [false, 0, 0]);
  assert.match(none.message, /现在可用的模型：0 种。$/);
  const one = coordinatorReadiness([{id: 'pi', modelKey: 'office-9b'}]);
  assert.deepEqual([one.ready, one.models, one.members], [false, 1, 1]);
  assert.equal(one.message, '需要至少两位已连接、使用不同模型的成员：一位执行，一位独立验收。现在可用的模型：1 种。');
  // The same model under two identities counts once; members without a usable model do not count.
  const same = coordinatorReadiness([
    {id: 'a', modelKey: 'gpt-unit'},
    {id: 'b', modelKey: ' GPT-UNIT '},
    {id: 'c', modelKey: ''},
    {id: 'd'}
  ]);
  assert.deepEqual([same.ready, same.models, same.members], [false, 1, 2]);
  assert.equal(coordinatorReadiness(undefined).ready, false);
  const two = coordinatorReadiness([
    {id: 'a', modelKey: 'gpt-unit'},
    {id: 'b', modelKey: 'gpt-unit'},
    {id: 'c', modelKey: 'office-9b'}
  ]);
  assert.deepEqual(two, {ready: true, models: 2, members: 3, message: ''});
});

test('a goal is refused with 409 and nothing is written until two distinct models are available', async t => {
  let roster = [
    {id: 'pi', modelKey: 'office-9b'},
    {id: 'copy', modelKey: 'OFFICE-9B'}
  ];
  const {engine, dir} = await fixture(t, {members: async () => roster});
  await assert.rejects(
    engine.create({goal: '完成可验收的交付', token_budget: 8000, request_id: 'early'}),
    e => e.status === 409 && /现在可用的模型：1 种/.test(e.message)
  );
  assert.deepEqual(await engine.list(), []);
  await assert.rejects(fs.access(path.join(dir, 'coordinator.json')), {code: 'ENOENT'});
  roster = [...roster, {id: 'critic', modelKey: 'gpt-unit'}];
  const goal = await engine.create({goal: '完成可验收的交付', token_budget: 8000, request_id: 'early'});
  assert.equal(goal.status, 'planning');
  // Repeating an already accepted request still answers with that goal after a member leaves.
  roster = roster.slice(0, 1);
  assert.equal((await engine.create({goal: '完成可验收的交付', token_budget: 8000, request_id: 'early'})).id, goal.id);
  assert.equal((await engine.list()).length, 1);
});

test('a revised plan cannot swap an approved project test for a passing run from a different session', async t => {
  const sid = 'cc750fa4-90aa-4a00-a00f-bbe4cdebbad2',
    rid = '571ab5b3-570e-49c4-a2b8-2ca41ab14a56',
    other = '700a52fe-3cdb-436a-9e9a-b88ec8aebc3e';
  let version = 0;
  const {engine, start, approve, read} = await fixture(t, {
    plan: async () => {
      version++;
      return {
        value: {
          tasks: [
            spec(version === 1 ? 'old' : 'new', {
              max_attempts: 1,
              checks: [{type: 'project_test', session_id: version === 1 ? sid : other, run_id: rid}]
            })
          ]
        },
        usage: 9
      };
    },
    check: async () => ({passed: false, reason: '此前测试未通过'})
  });
  await start();
  await approve();
  await engine.tick();
  const w = await read();
  assert.equal(w.status, 'needs_attention');
  assert.match(w.reason, /未经批准的外部检查/);
  assert.equal(w.plan_version, 1);
});
