import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {checkCoordinatorArtifact, validateCoordinatorCheck} from '../scripts/coordinator-checks.mjs';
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

test('file_exists, file_contains and auto_project_test validate paths, block symlink escapes and enforce size caps', async t => {
  for (const good of [
    {type: 'file_exists', path: 'src/index.js'},
    {type: 'file_exists', path: 'notes..v2.txt'},
    {type: 'file_contains', path: 'README.md', value: 'Agent Office'},
    {type: 'auto_project_test'}
  ])
    assert.deepEqual(validateCoordinatorCheck(good), good);

  for (const bad of [
    {type: 'file_exists', path: ''},
    {type: 'file_exists', path: '   '},
    {type: 'file_exists', path: '/etc/passwd'},
    {type: 'file_exists', path: '../secret.txt'},
    {type: 'file_exists', path: 'src/../secret.txt'},
    {type: 'file_exists', path: 'src/..'},
    {type: 'file_exists', path: 'src\\index.js'},
    {type: 'file_exists', path: 'src/\u0000bad.js'},
    {type: 'file_exists', path: 'a'.repeat(513)},
    {type: 'file_contains', path: '../secret.txt', value: 'x'},
    {type: 'file_contains', path: 'README.md', value: '   '},
    {type: 'file_contains', path: 'README.md', value: 'x'.repeat(4097)},
    {type: 'auto_project_test', extra: true}
  ])
    assert.throws(() => validateCoordinatorCheck(bad));

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'office-proj-checks-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const project = path.join(root, 'proj');
  const outside = path.join(root, 'outside');
  await fs.mkdir(path.join(project, 'src'), {recursive: true});
  await fs.mkdir(outside, {recursive: true});
  await fs.writeFile(path.join(project, 'src', 'app.js'), 'export const answer = 42;\n', 'utf8');
  await fs.writeFile(path.join(project, 'huge.txt'), 'a'.repeat(1024 * 1024 + 1), 'utf8');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'TOP_SECRET', 'utf8');
  await fs.symlink(path.join(project, 'src', 'app.js'), path.join(project, 'internal-link.js'));
  await fs.symlink(path.join(outside, 'secret.txt'), path.join(project, 'escape-file.txt'));
  await fs.symlink(outside, path.join(project, 'escape-dir'));

  const ok = await checkCoordinatorArtifact(
    {
      task: {
        checks: [
          {type: 'file_exists', path: 'src/app.js'},
          {type: 'file_exists', path: 'internal-link.js'},
          {type: 'file_contains', path: 'src/app.js', value: 'answer = 42'},
          {type: 'auto_project_test'}
        ]
      },
      artifact: 'done',
      projectPath: project
    },
    undefined,
    undefined,
    {
      runProjectTest: async p => {
        assert.equal(p, project);
        return {passed: true, reason: 'npm test 全部通过。'};
      }
    }
  );
  assert.equal(ok.passed, true);
  assert.match(ok.reason, /4 项程序检查通过/);
  assert.match(ok.reason, /npm test 全部通过/);

  // Missing file, directory target, and missing projectPath fail cleanly.
  assert.equal(
    (
      await checkCoordinatorArtifact({
        task: {checks: [{type: 'file_exists', path: 'src/missing.js'}]},
        artifact: 'done',
        projectPath: project
      })
    ).passed,
    false
  );
  assert.equal(
    (
      await checkCoordinatorArtifact({
        task: {checks: [{type: 'file_exists', path: 'src'}]},
        artifact: 'done',
        projectPath: project
      })
    ).passed,
    false
  );
  assert.equal(
    (
      await checkCoordinatorArtifact({
        task: {checks: [{type: 'file_exists', path: 'src/app.js'}]},
        artifact: 'done'
      })
    ).passed,
    false
  );

  // Symlink escapes (direct file and directory traversal) are rejected for both file_exists and file_contains.
  for (const check of [
    {type: 'file_exists', path: 'escape-file.txt'},
    {type: 'file_contains', path: 'escape-file.txt', value: 'TOP_SECRET'},
    {type: 'file_exists', path: 'escape-dir/secret.txt'},
    {type: 'file_contains', path: 'escape-dir/secret.txt', value: 'TOP_SECRET'}
  ]) {
    const res = await checkCoordinatorArtifact({task: {checks: [check]}, artifact: 'done', projectPath: project});
    assert.equal(res.passed, false);
    assert.match(res.reason, /符号链接|项目目录之外/);
  }

  // file_contains enforces 1 MiB limit and literal match.
  const tooBig = await checkCoordinatorArtifact({
    task: {checks: [{type: 'file_contains', path: 'huge.txt', value: 'aaa'}]},
    artifact: 'done',
    projectPath: project
  });
  assert.equal(tooBig.passed, false);
  assert.match(tooBig.reason, /1 MiB/);

  const missingText = await checkCoordinatorArtifact({
    task: {checks: [{type: 'file_contains', path: 'src/app.js', value: 'not-present'}]},
    artifact: 'done',
    projectPath: project
  });
  assert.equal(missingText.passed, false);

  // auto_project_test failures and missing helper/projectPath fail cleanly.
  const failedTest = await checkCoordinatorArtifact(
    {task: {checks: [{type: 'auto_project_test'}]}, artifact: 'done', projectPath: project},
    undefined,
    undefined,
    {runProjectTest: async () => ({passed: false, reason: '退出码 1'})}
  );
  assert.equal(failedTest.passed, false);
  assert.match(failedTest.reason, /退出码 1/);

  const noHelper = await checkCoordinatorArtifact({
    task: {checks: [{type: 'auto_project_test'}]},
    artifact: 'done',
    projectPath: project
  });
  assert.equal(noHelper.passed, false);
});

test('project_path binding validates folders, preserves idempotency and propagates context to callbacks', async t => {
  const seen = [];
  const {engine, dir} = await fixture(t, {
    members: async () => [
      {id: 'writer', modelKey: 'model-a', kind: 'api', capabilities: ['text', 'project'], reviewable: true},
      {id: 'reader', modelKey: 'model-b', kind: 'pi', capabilities: ['text', 'project'], reviewable: true}
    ],
    validateProjectPath: async raw => {
      if (raw.includes('outside')) throw Object.assign(new Error('位于工作区之外'), {status: 403});
      return {projectPath: raw.replace(/\/+$/, ''), identity: 'dev1:ino9'};
    },
    plan: async args => {
      seen.push({kind: 'plan', goalId: args.goalId, project_path: args.project_path, id: args.project_identity});
      return {value: {tasks: [spec('code', {mode: 'project', checks: [{type: 'auto_project_test'}]})]}, usage: 5};
    },
    execute: async args => {
      seen.push({kind: 'execute', goalId: args.goalId, project_path: args.project_path, id: args.project_identity});
      return {value: 'diff summary', usage: 5};
    },
    check: async args => {
      seen.push({
        kind: 'check',
        goalId: args.goalId,
        projectPath: args.projectPath,
        project_path: args.project_path,
        id: args.project_identity
      });
      return {passed: true, reason: 'ok'};
    },
    review: async args => {
      seen.push({kind: 'review', goalId: args.goalId, project_path: args.project_path});
      return {value: {passed: true, reason: 'ok'}, usage: 5};
    }
  });

  // Blank project_path normalizes to null without calling validateProjectPath.
  const plain = await engine.create({goal: '纯文本目标', token_budget: 4000, request_id: 'plain', project_path: '   '});
  assert.equal(plain.project_path, null);
  assert.equal(plain.project_identity, undefined);

  // Outside workspace fails with 403 before saving.
  await assert.rejects(
    engine.create({goal: '越界目标', token_budget: 4000, project_path: '/outside/repo'}),
    e => e.status === 403
  );

  // Valid project binding stores canonical path, hides internal identity, and enforces idempotency.
  const bound = await engine.create({
    goal: '修改项目',
    token_budget: 8000,
    request_id: 'bound-1',
    project_path: '/ws/demo/'
  });
  assert.equal(bound.project_path, '/ws/demo');
  assert.equal(bound.project_identity, undefined);

  const replay = await engine.create({
    goal: '修改项目',
    token_budget: 8000,
    request_id: 'bound-1',
    project_path: '/ws/demo'
  });
  assert.equal(replay.id, bound.id);

  await assert.rejects(
    engine.create({goal: '修改项目', token_budget: 8000, request_id: 'bound-1', project_path: '/ws/other'}),
    e => e.status === 409
  );
  await assert.rejects(
    engine.create({goal: '修改项目', token_budget: 8000, request_id: 'bound-1'}),
    e => e.status === 409
  );

  // Without validateProjectPath configured, project_path binding is refused with 409.
  const unsupportedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-no-proj-'));
  t.after(() => fs.rm(unsupportedDir, {recursive: true, force: true}));
  const plainEngine = await openCoordinator({
    dir: unsupportedDir,
    members,
    plan: async () => ({value: {tasks: [spec('a')]}, usage: 1}),
    execute: async () => ({value: 'x', usage: 1}),
    check: async () => ({passed: true, reason: 'ok'}),
    review: async () => ({value: {passed: true, reason: 'ok'}, usage: 1})
  });
  t.after(() => plainEngine.close());
  await assert.rejects(
    plainEngine.create({goal: '绑定项目', token_budget: 4000, project_path: '/ws/demo'}),
    e => e.status === 409
  );
  await assert.rejects(fs.access(path.join(unsupportedDir, 'coordinator.json')), {code: 'ENOENT'});

  // Drive the bound goal end-to-end and verify callbacks received project context.
  await engine.tick();
  const goals = await engine.list();
  const target = goals.find(g => g.id === bound.id);
  await engine.act(target.id, {action: 'approve', revision: target.revision, plan_version: target.plan_version});
  await engine.tick();
  const final = (await engine.list()).find(g => g.id === bound.id);
  assert.equal(final.status, 'awaiting_acceptance');
  assert.ok(seen.some(s => s.kind === 'plan' && s.goalId === bound.id && s.project_path === '/ws/demo'));
  assert.ok(
    seen.some(
      s => s.kind === 'execute' && s.goalId === bound.id && s.project_path === '/ws/demo' && s.id === 'dev1:ino9'
    )
  );
  assert.ok(seen.some(s => s.kind === 'check' && s.goalId === bound.id && s.projectPath === '/ws/demo'));
  assert.ok(seen.some(s => s.kind === 'review' && s.goalId === bound.id && s.project_path === '/ws/demo'));
  assert.ok(dir);
});

test('mode: project rejects unbound goals or non-project members and serializes concurrent project executions', async t => {
  // 1) Reject mode: project and project checks when goal has no project_path.
  const unboundFeedback = [];
  const unbound = await fixture(t, {
    members: async () => [
      {id: 'writer', modelKey: 'model-a', kind: 'api', capabilities: ['text', 'project'], reviewable: true},
      {id: 'reader', modelKey: 'model-b', kind: 'api', capabilities: ['text'], reviewable: true}
    ],
    plan: async ({feedback}) => {
      unboundFeedback.push(feedback);
      const tasks =
        unboundFeedback.length === 1
          ? [spec('p', {mode: 'project'})]
          : unboundFeedback.length === 2
            ? [spec('c', {checks: [{type: 'file_exists', path: 'README.md'}]})]
            : [spec('ok')];
      return {value: {tasks}, usage: 2};
    }
  });
  await unbound.start();
  assert.match(unboundFeedback[1], /未绑定项目目录/);
  assert.match(unboundFeedback[2], /未绑定项目目录/);
  assert.equal((await unbound.read()).status, 'awaiting_approval');

  // 2) Reject mode: project for a member without 'project' capability (including legacy mock without capabilities).
  const capFeedback = [];
  const noCap = await fixture(t, {
    members: async () => [
      {id: 'writer', modelKey: 'model-a'},
      {id: 'reader', modelKey: 'model-b', capabilities: ['text', 'project']}
    ],
    validateProjectPath: async p => ({projectPath: p, identity: 'id:1'}),
    plan: async ({feedback}) => {
      capFeedback.push(feedback);
      const tasks =
        capFeedback.length === 1
          ? [spec('p', {agent: 'writer', mode: 'project'})]
          : [spec('p', {agent: 'reader', mode: 'project'})];
      return {value: {tasks}, usage: 2};
    }
  });
  await noCap.engine.create({goal: '改代码', token_budget: 8000, project_path: '/ws/repo'});
  await noCap.engine.tick();
  assert.match(capFeedback[1], /不支持项目任务/);
  assert.equal((await noCap.read()).status, 'awaiting_approval');

  // 3) Serial lock: two parallel project tasks run one per wave while an independent text task runs alongside.
  let activeProject = 0,
    maxActiveProject = 0,
    sawParallelTextWithProject = false;
  const projectGate = Promise.withResolvers(),
    textGate = Promise.withResolvers();
  const serial = await fixture(t, {
    members: async () => [
      {id: 'writer', modelKey: 'model-a', kind: 'api', capabilities: ['text', 'project'], reviewable: true},
      {id: 'reader', modelKey: 'model-b', kind: 'pi', capabilities: ['text', 'project'], reviewable: true},
      {id: 'scribe', modelKey: 'model-c', kind: 'api', capabilities: ['text'], reviewable: true}
    ],
    validateProjectPath: async p => ({projectPath: p, identity: 'id:2'}),
    plan: async () => ({
      value: {
        tasks: [
          spec('p1', {agent: 'writer', mode: 'project'}),
          spec('p2', {agent: 'reader', mode: 'project'}),
          spec('doc', {agent: 'scribe', mode: 'text'})
        ]
      },
      usage: 5
    }),
    execute: async ({task}) => {
      if (task.mode === 'project') {
        activeProject++;
        maxActiveProject = Math.max(maxActiveProject, activeProject);
        if (task.id === 'p1') {
          projectGate.resolve();
          await textGate.promise;
        }
        activeProject--;
        return {value: 'edited ' + task.id, usage: 5};
      }
      await projectGate.promise;
      if (activeProject === 1) sawParallelTextWithProject = true;
      textGate.resolve();
      return {value: 'doc text', usage: 5};
    }
  });
  await serial.engine.create({goal: '并行项目与文档', token_budget: 8000, project_path: '/ws/app'});
  await serial.engine.tick();
  await serial.approve();
  await serial.engine.tick();
  assert.equal((await serial.read()).status, 'awaiting_acceptance');
  assert.equal(maxActiveProject, 1);
  assert.equal(sawParallelTextWithProject, true);
});

test('automatic replanning preserves approved project checks and blocks unapproved auto_project_test additions', async t => {
  let version = 0;
  const dropAttempt = await fixture(t, {
    members: async () => [
      {id: 'writer', modelKey: 'model-a', capabilities: ['text', 'project'], reviewable: true},
      {id: 'reader', modelKey: 'model-b', capabilities: ['text', 'project'], reviewable: true}
    ],
    validateProjectPath: async p => ({projectPath: p, identity: 'id:3'}),
    plan: async () => {
      version++;
      if (version === 1)
        return {
          value: {
            tasks: [
              spec('orig', {
                mode: 'project',
                max_attempts: 1,
                checks: [{type: 'file_exists', path: 'src/app.js'}, {type: 'auto_project_test'}]
              })
            ]
          },
          usage: 3
        };
      if (version === 2)
        return {
          value: {
            tasks: [spec('rep', {mode: 'project', checks: [{type: 'file_exists', path: 'src/app.js'}]})]
          },
          usage: 3
        };
      return {
        value: {
          tasks: [
            spec('rep', {
              mode: 'project',
              checks: [{type: 'file_exists', path: 'src/app.js'}, {type: 'auto_project_test'}]
            })
          ]
        },
        usage: 3
      };
    },
    check: async ({task}) => ({passed: task.id !== 'orig', reason: task.id === 'orig' ? '测试失败' : 'ok'})
  });
  await dropAttempt.engine.create({goal: '修复构建', token_budget: 8000, project_path: '/ws/repo'});
  await dropAttempt.engine.tick();
  await dropAttempt.approve();
  await dropAttempt.engine.tick();
  const done = await dropAttempt.read();
  assert.equal(done.status, 'awaiting_acceptance');
  assert.equal(done.history.filter(h => h.event === 'plan_rejected').length, 1);

  // Adding auto_project_test during replan when v1 did not approve it is blocked.
  let addVer = 0;
  const addAttempt = await fixture(t, {
    members: async () => [
      {id: 'writer', modelKey: 'model-a', capabilities: ['text', 'project'], reviewable: true},
      {id: 'reader', modelKey: 'model-b', capabilities: ['text', 'project'], reviewable: true}
    ],
    validateProjectPath: async p => ({projectPath: p, identity: 'id:4'}),
    plan: async () => {
      addVer++;
      return {
        value: {
          tasks: [
            spec(addVer === 1 ? 'v1' : 'v2', {
              mode: 'project',
              max_attempts: 1,
              checks: addVer === 1 ? [] : [{type: 'auto_project_test'}]
            })
          ]
        },
        usage: 3
      };
    },
    check: async () => ({passed: false, reason: '需要重试'})
  });
  await addAttempt.engine.create({goal: '无需测试的任务', token_budget: 8000, project_path: '/ws/repo'});
  await addAttempt.engine.tick();
  await addAttempt.approve();
  await addAttempt.engine.tick();
  const blocked = await addAttempt.read();
  assert.equal(blocked.status, 'needs_attention');
  assert.match(blocked.reason, /未经批准的外部检查/);
});

test('mode: mcp assigns external non-reviewable member while an independent reviewable member reviews it', async t => {
  // Readiness rejects two external non-reviewable members, but accepts 1 external + 1 different-model reviewable member.
  const onlyExternal = coordinatorReadiness([
    {id: 'ext1', modelKey: 'external:ext1', kind: 'external', capabilities: ['mcp'], reviewable: false},
    {id: 'ext2', modelKey: 'external:ext2', kind: 'external', capabilities: ['mcp'], reviewable: false}
  ]);
  assert.equal(onlyExternal.ready, false);
  assert.equal(onlyExternal.models, 2);

  const mixed = coordinatorReadiness([
    {id: 'claude-ext', modelKey: 'external:claude-ext', kind: 'external', capabilities: ['mcp'], reviewable: false},
    {id: 'reviewer', modelKey: 'gpt-5', kind: 'api', capabilities: ['text', 'project'], reviewable: true}
  ]);
  assert.equal(mixed.ready, true);

  const reviewersUsed = [];
  const planFeedback = [];
  let planTurn = 0;
  const {engine, start, approve, read} = await fixture(t, {
    members: async () => [
      {id: 'claude-ext', modelKey: 'external:claude-ext', kind: 'external', capabilities: ['mcp'], reviewable: false},
      {id: 'codex-ext', modelKey: 'external:codex-ext', kind: 'external', capabilities: ['mcp'], reviewable: false},
      {id: 'local-rev', modelKey: 'office-9b', kind: 'pi', capabilities: ['text', 'project'], reviewable: true}
    ],
    plan: async ({feedback}) => {
      planFeedback.push(feedback);
      planTurn++;
      // First attempt wrongly assigns mode: 'mcp' to local-rev; second wrongly assigns mode: 'text' to claude-ext; third succeeds.
      const tasks =
        planTurn === 1
          ? [spec('m', {agent: 'local-rev', mode: 'mcp'})]
          : planTurn === 2
            ? [spec('m', {agent: 'claude-ext', mode: 'text'})]
            : [spec('m', {agent: 'claude-ext', mode: 'mcp'})];
      return {value: {tasks}, usage: 4};
    },
    execute: async ({task, member}) => {
      assert.equal(task.mode, 'mcp');
      assert.equal(member.id, 'claude-ext');
      return {value: 'external mcp result', usage: 1, modelKey: member.modelKey};
    },
    review: async ({member, task}) => {
      reviewersUsed.push(member.id);
      assert.equal(member.id, 'local-rev');
      assert.notEqual(member.modelKey, task.execution_model);
      return {value: {passed: true, reason: '独立审核通过'}, usage: 5};
    }
  });
  await start();
  assert.match(planFeedback[1], /不支持外部 MCP 任务/);
  assert.match(planFeedback[2], /不支持文本任务/);
  await approve();
  await engine.tick();
  const w = await read();
  assert.equal(w.status, 'awaiting_acceptance');
  assert.deepEqual(reviewersUsed, ['local-rev']);
  assert.equal(w.tasks[0].mode, 'mcp');
  assert.equal(w.tasks[0].records[0].reviewer, 'local-rev');
});

test('project disk checks and auto_project_test serialize across tasks and never overlap project executions', async t => {
  let activeProjectOps = 0,
    maxActiveProjectOps = 0,
    activeChecks = 0,
    maxActiveChecks = 0,
    checkCalls = 0;
  const {engine, approve, read} = await fixture(t, {
    members: async () => [
      {id: 'writer', modelKey: 'model-a', kind: 'api', capabilities: ['text', 'project'], reviewable: true},
      {id: 'reader', modelKey: 'model-b', kind: 'pi', capabilities: ['text', 'project'], reviewable: true},
      {id: 'scribe', modelKey: 'model-c', kind: 'api', capabilities: ['text'], reviewable: true}
    ],
    validateProjectPath: async p => ({projectPath: p, identity: 'id:serial-check'}),
    plan: async () => ({
      value: {
        tasks: [
          spec('p1', {agent: 'writer', mode: 'project', checks: [{type: 'auto_project_test'}]}),
          spec('t2', {agent: 'scribe', mode: 'text', checks: [{type: 'auto_project_test'}]}),
          spec('p2', {agent: 'reader', mode: 'project', checks: [{type: 'auto_project_test'}]})
        ]
      },
      usage: 5
    }),
    execute: async ({task}) => {
      if (task.mode === 'project') {
        activeProjectOps++;
        maxActiveProjectOps = Math.max(maxActiveProjectOps, activeProjectOps);
        await new Promise(resolve => setTimeout(resolve, 15));
        activeProjectOps--;
      }
      return {value: 'artifact ' + task.id, usage: 5};
    },
    check: async () => {
      checkCalls++;
      activeChecks++;
      activeProjectOps++;
      maxActiveChecks = Math.max(maxActiveChecks, activeChecks);
      maxActiveProjectOps = Math.max(maxActiveProjectOps, activeProjectOps);
      try {
        await new Promise(resolve => setTimeout(resolve, 15));
        if (activeChecks > 1) return {passed: false, reason: '该项目已有测试正在运行。'};
        return {passed: true, reason: 'npm test 通过'};
      } finally {
        activeChecks--;
        activeProjectOps--;
      }
    }
  });
  await engine.create({goal: '串行项目检查', token_budget: 8000, project_path: '/ws/repo'});
  await engine.tick();
  await approve();
  await engine.tick();
  const final = await read();
  assert.equal(final.status, 'awaiting_acceptance');
  assert.equal(checkCalls, 3);
  assert.equal(maxActiveChecks, 1);
  assert.equal(maxActiveProjectOps, 1);
});
