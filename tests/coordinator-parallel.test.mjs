import test from 'node:test';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {openCoordinator} from '../scripts/coordinator-engine.mjs';
import {createCoordinatorRuntime} from '../scripts/coordinator-runtime.mjs';
import {coordinatorService} from '../scripts/coordinator-service.mjs';
import {openOfficeScheduler} from '../scripts/office-scheduler.mjs';
import {openProjectSessions} from '../scripts/project-sessions.mjs';
import {checkCoordinatorArtifact} from '../scripts/coordinator-checks.mjs';
import {createProjectTaskExecutor} from '../scripts/coordinator-executors.mjs';
import {readWorktreeEvidence} from '../scripts/project-worktrees.mjs';

const exec = promisify(execFile);
const members = async () =>
  ['alice', 'bob'].map(id => ({
    id,
    modelKey: 'model-' + id,
    capabilities: ['text', 'project']
  }));
const task = (id, agent, extra = {}) => ({
  id,
  agent,
  title: id === 'fix' ? '修复搜索空结果报错' : '补充搜索空结果回归用例',
  mode: 'project',
  depends_on: [],
  acceptance_criteria: ['空结果返回空数组'],
  checks: [],
  max_attempts: 2,
  token_budget: 2000,
  outward: false,
  ...extra
});
const pair = () => [task('fix', 'alice'), task('test', 'bob')];
async function until(read) {
  for (let i = 0; i < 500; i++) {
    const result = await read();
    if (result) return result;
    await delay(10);
  }
  assert.fail('等待状态变化超时');
}
async function waitOn(gate, signal) {
  signal.throwIfAborted();
  await Promise.race([
    gate.promise,
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}))
  ]);
}

// Use real detached Git worktrees, project execution/checks and durable receipts.
// Only model responses and the npm runner are fixtures. The runner executes
// the fixed Node assertions below in the temporary checkout, never user code.
async function fixture(t, options = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'office-parallel-')));
  const project = path.join(root, 'workspace', 'source');
  const dir = path.join(root, 'state', 'coordinator');
  await fs.mkdir(project, {recursive: true});
  const git = async (...args) =>
    (
      await exec(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'core.hooksPath=' + os.devNull,
          ...args
        ],
        {
          cwd: project,
          env: {PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_ALLOW_PROTOCOL: ''}
        }
      )
    ).stdout;
  await git('init', '-q');
  for (const file of ['search.js', 'preview.js'])
    await fs.writeFile(path.join(project, file), 'export function search(results) { return [results[0].name]; }\n');
  await git('add', 'search.js', 'preview.js');
  await git('commit', '-qm', 'Search fixture');
  await fs.writeFile(path.join(project, 'search.js'), 'original');
  const form = {
    template_id: 'parallel-code',
    project_path: project,
    goal: '修复搜索空结果报错并补回归用例',
    token_budget: 24000,
    request_id: 'request-1'
  };
  const writes = [],
    tests = [],
    reviews = [],
    plans = [],
    trees = [],
    cleanup = [];
  const sessions = await openProjectSessions({
    dir: path.join(root, 'state', 'validation'),
    workspaceRoot: options.projectOnly ? project : path.dirname(project)
  });
  cleanup.push(() => sessions.close());
  const validateProjectPath = folder => sessions.validateFolder(folder);
  const executor = createProjectTaskExecutor({
    validateFolder: validateProjectPath,
    tempDir: path.join(dir, 'tmp'),
    async generateProject(prompt, {project, onUsage}) {
      const {task} = JSON.parse(prompt.split('\n').at(-1));
      const file = task.id === 'fix' || options.conflict ? 'search.js' : 'preview.js';
      const source =
        task.id === 'fix'
          ? 'return results.length ? [results[0].name] : [];'
          : 'if (!results.length) return []; return [results[0].name];';
      await fs.writeFile(path.join(project.projectPath, file), 'export function search(results) { ' + source + ' }\n');
      await fs.writeFile(
        path.join(project.projectPath, task.id + '.test.mjs'),
        [
          'import assert from "node:assert/strict";',
          'import {search} from "./' + file + '";',
          'assert.deepEqual(search([]), []);',
          'assert.deepEqual(search([{name:"a"}]), ["a"]);'
        ].join('\n')
      );
      onUsage({input: 15, output: 5});
      if (options.noReceipt) throw Error('写后断网，未收到执行总结');
      return task.title;
    }
  });
  let engine,
    scheduler,
    now = Date.now();
  const optionsFor = () => ({
    dir,
    scheduler: options.direct ? undefined : scheduler,
    members,
    validateProjectPath,
    plan: async input => {
      plans.push(input);
      return {value: {tasks: options.plan?.(input) || pair()}, usage: 10};
    },
    execute: async input => {
      const {task, worktree, project_path} = input;
      writes.push(input);
      if (options.execute) return options.execute(input);
      assert.equal(input.dir, dir);
      assert.equal(input.project_identity, worktree.identity);
      assert.equal(project_path, worktree.projectPath);
      assert.equal(worktree.taskId, task.id);
      assert.equal(worktree.goalId, input.goalId);
      trees.push(worktree);
      const result = await executor.execute(input);
      await options.afterWrite?.(input);
      return result;
    },
    check: async input => {
      tests.push(input);
      if (options.check) return options.check(input);
      const {worktree, task} = input;
      assert.equal(input.dir, dir);
      assert.equal(input.projectPath, worktree.projectPath);
      assert.equal(input.project_path, worktree.projectPath);
      assert.equal(input.project_identity, worktree.identity);
      assert.ok(task.checks.some(c => c.type === 'auto_project_test'));
      const checks = await checkCoordinatorArtifact(input, undefined, undefined, {
        async runProjectTest(folder) {
          assert.equal(folder, worktree.projectPath);
          if (options.verdict) return options.verdict;
          const exitCode = await exec(process.execPath, [task.id + '.test.mjs'], {
            cwd: folder,
            env: {PATH: process.env.PATH},
            timeout: 5000
          }).then(
            () => 0,
            error => error.code
          );
          return {passed: exitCode === 0, reason: '回归用例退出码 ' + exitCode, exitCode};
        }
      });
      await options.afterCheck?.(input);
      return checks;
    },
    review: async input => {
      reviews.push(input);
      assert.notEqual(input.task.agent, input.member.id);
      const value = options.review?.(input) ?? {passed: true, reason: '独立检查通过'};
      return {value, usage: 5, modelKey: input.member.modelKey};
    }
  });
  async function open() {
    scheduler = openOfficeScheduler({dir: path.join(root, 'state', 'jobs'), now: () => now});
    engine = await openCoordinator(optionsFor());
  }
  async function close() {
    await engine.close();
    scheduler.close();
  }
  await open();
  t.after(async () => {
    for (const fn of cleanup) await fn();
    await close();
    await fs.rm(root, {force: true, recursive: true});
  });
  const read = async () => (await engine.list())[0];
  const status = expected =>
    until(async () => {
      const state = await read();
      return state?.status === expected && state;
    });
  async function start(request = form) {
    const goal = await engine.create(request);
    await engine.tick();
    await status('awaiting_approval');
    assert.equal(trees.length, 0);
    assert.deepEqual(await fs.readdir(path.dirname(project)), ['source']);
    await engine.act(goal.id, {action: 'approve'});
    await engine.tick();
    return goal;
  }
  async function restart(change, expired = false, request = form) {
    await close();
    await change?.();
    if (expired) now += 200000;
    await open();
    await scheduler.sweep();
    const replay = await engine.create(request);
    await engine.tick();
    return replay;
  }
  return {
    root,
    git,
    evidence: (worktree, attempt = 1) => readWorktreeEvidence({dir, worktree, attempt}),
    form,
    start,
    status,
    read,
    plans,
    writes,
    tests,
    reviews,
    trees,
    restart,
    cleanup,
    get engine() {
      return engine;
    },
    get scheduler() {
      return scheduler;
    }
  };
}

test('搜索空结果修复和回归用例并行占用两个独立目录，分别测试、审核并交付', async t => {
  const write = Promise.withResolvers(),
    check = Promise.withResolvers();
  const f = await fixture(t, {
    afterWrite: ({signal}) => waitOn(write, signal),
    afterCheck: ({signal}) => waitOn(check, signal)
  });
  const goal = await f.start();
  assert.equal(f.plans[0].template_id, 'parallel-code');
  assert.equal(f.plans[0].max_tasks, 2);
  await until(() => f.writes.length === 2);
  assert.equal(f.scheduler.summary().coding, 2);
  assert.equal(new Set(f.writes.map(w => w.project_path)).size, 2);
  for (const job of f.writes) assert.equal(f.scheduler.get(job.operationId).directory, job.project_path);
  write.resolve();
  await until(() => f.tests.length === 2);
  for (const job of f.tests) assert.equal(f.scheduler.get(job.operationId).directory, job.worktree.projectPath);
  check.resolve();
  const state = await f.status('awaiting_acceptance');
  assert.equal(state.tokens_reserved, 0);
  assert.equal(state.tokens_used, 60);
  assert.equal(f.reviews.length, 2);
  for (const tree of f.trees) {
    const proof = await f.evidence(tree);
    assert.equal(proof.current, true);
    assert.equal(proof.checks.exitCode, 0);
    assert.equal(proof.review.reason, '独立检查通过');
    assert.match(proof.diff, /assert.deepEqual\(search\(\[\]\)/);
  }
  assert.equal(await fs.readFile(path.join(f.form.project_path, 'search.js'), 'utf8'), 'original');
  for (const node of state.tasks) {
    assert.equal(node.records[0].checks.exitCode, 0);
    assert.equal(node.records[0].reason, '独立检查通过');
    assert.equal(node.worktree.identity, undefined);
  }
  const service = coordinatorService({engine: f.engine, members});
  const download = await service.fetch(new Request('http://localhost/api/coordinator/goals/' + goal.id + '/delivery'));
  const text = await download.text();
  assert.match(text, /return results/);
  assert.match(text, /assert.deepEqual/);
  assert.equal(text.match(/npm test 退出码 0/g).length, 2);
  assert.equal(text.match(/独立检查通过/g).length, 2);
});

test('直接调度时独立审核退回只重试对应任务，同一棵工作树分别保留两次意见', async t => {
  const f = await fixture(t, {
    direct: true,
    review: ({task}) => (task.id === 'fix' && task.attempts === 1 ? {passed: false, reason: '补充边界说明'} : undefined)
  });
  await f.start();
  const state = await f.status('awaiting_acceptance');
  const attempts = f.writes.filter(input => input.task.id === 'fix');
  assert.equal(attempts.length, 2);
  assert.equal(f.writes.length, 3);
  assert.equal(attempts[0].project_path, attempts[1].project_path);
  assert.equal(attempts[1].feedback, '补充边界说明');
  assert.equal((await f.evidence(attempts[0].worktree)).review.passed, false);
  assert.equal((await f.evidence(attempts[1].worktree, 2)).review.passed, true);
  assert.deepEqual(
    state.tasks.find(t => t.id === 'fix').records.map(r => r.passed),
    [false, true]
  );
});

test('写后掉线并重启，租约已过期时凭每次回执续跑，两次重投都不重复写入或交付', async t => {
  const saved = new Set(),
    gate = Promise.withResolvers();
  const f = await fixture(t, {
    async afterWrite({task, signal}) {
      saved.add(task.id);
      await waitOn(gate, signal);
    }
  });
  const goal = await f.start();
  await until(() => saved.size === 2);
  const replay = await f.restart(null, true);
  assert.equal(replay.id, goal.id);
  assert.equal(replay.template_id, 'parallel-code');
  const ready = await f.status('awaiting_acceptance');
  assert.equal(ready.tokens_used, 60);
  assert.equal(f.scheduler.summary().confirmation, 0);
  await f.engine.act(goal.id, {action: 'accept', revision: ready.revision});
  assert.equal((await f.restart()).status, 'delivered');
  assert.equal((await f.read()).history.filter(h => h.event === 'delivered').length, 1);
  assert.deepEqual([f.plans.length, f.writes.length, f.tests.length, f.reviews.length], [1, 2, 2, 2]);
});

test('测试回执已落盘但响应中断，重启只做独立审核', async t => {
  const saved = new Set(),
    gate = Promise.withResolvers();
  const f = await fixture(t, {
    async afterCheck({task, signal}) {
      saved.add(task.id);
      await waitOn(gate, signal);
    }
  });
  await f.start();
  await until(() => saved.size === 2);
  await f.restart();
  await f.status('awaiting_acceptance');
  assert.deepEqual([f.writes.length, f.tests.length, f.reviews.length], [2, 2, 2]);
});

test('写入后的网络错误只采信本次完整回执，缺失时转人工确认', async t => {
  for (const noReceipt of [true, false]) {
    const f = await fixture(t, {
      noReceipt,
      afterWrite: async () => {
        throw Error('连接断开');
      }
    });
    await f.start();
    const state = await f.status(noReceipt ? 'needs_attention' : 'awaiting_acceptance');
    if (noReceipt) {
      assert.match(state.reason, /待确认/);
      await until(async () => !(await f.read()).tokens_reserved);
      assert.equal((await f.restart()).status, 'needs_attention');
      assert.equal(f.reviews.length, 0);
    }
    assert.equal(f.plans.length, 1);
    assert.ok(f.writes.length <= 2);
  }
});

test('停机期间文件变化，拒收旧回执并留下工作树待确认', async t => {
  const saved = new Set(),
    gate = Promise.withResolvers();
  const f = await fixture(t, {
    afterWrite: async ({task, signal}) => {
      saved.add(task.id);
      await waitOn(gate, signal);
    }
  });
  await f.start();
  await until(() => saved.size === 2);
  const file = path.join(f.trees.find(t => t.taskId === 'fix').projectPath, 'search.js');
  await f.restart(() => fs.writeFile(file, 'changed'));
  const state = await f.status('needs_attention');
  assert.match(state.reason, /待确认/);
  assert.equal(await fs.readFile(file, 'utf8'), 'changed');
  assert.equal(f.writes.length, 2);
  assert.equal(
    f.tests.some(input => input.task.id === 'fix'),
    false
  );
});

test('同文件冲突留给用户裁决，两个工作树和原目录均保留', async t => {
  const f = await fixture(t, {conflict: true});
  const goal = await f.start();
  const state = await f.status('needs_attention');
  assert.match(state.reason, /冲突.*裁决.*search.js/);
  await assert.rejects(f.engine.act(goal.id, {action: 'accept'}), {status: 409});
  const files = await Promise.all(
    [f.form.project_path, ...f.trees.map(t => t.projectPath)].map(p => fs.readFile(path.join(p, 'search.js'), 'utf8'))
  );
  assert.equal(new Set(files).size, 3);
  assert.equal(f.reviews.length, 2);
});

test('人工验收前再次验证两个工作树，不能接受已修改的成果', async t => {
  const f = await fixture(t);
  const goal = await f.start();
  await f.status('awaiting_acceptance');
  await fs.writeFile(path.join(f.trees[0].projectPath, 'search.js'), 'later change');
  const state = await f.engine.act(goal.id, {action: 'accept'});
  assert.equal(state.status, 'needs_attention');
  assert.match(state.reason, /待确认/);
});

test('自动测试没有退出码时保留文件和原因，不通过重写代码重试基础设施错误', async t => {
  const gate = Promise.withResolvers();
  const f = await fixture(t, {
    afterWrite: ({signal}) => waitOn(gate, signal),
    verdict: {passed: false, reason: '测试沙箱不可用', exitCode: null}
  });
  await f.start();
  await until(() => f.writes.length === 2);
  gate.resolve();
  const state = await f.status('needs_attention');
  assert.match(state.reason, /自动测试退出码.*沙箱/);
  assert.equal(f.writes.length, 2);
  assert.equal(f.plans.length, 1);
  assert.equal(f.reviews.length, 0);
});

test('旧租约过期后写入仍在退出，子目录和父目录继续互斥', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'parallel-lease-'));
  let now = Date.now();
  const scheduler = openOfficeScheduler({dir: root, now: () => now});
  t.after(async () => {
    scheduler.close();
    await fs.rm(root, {force: true, recursive: true});
  });
  const gate = Promise.withResolvers();
  const events = [];
  const first = scheduler.run({id: 'first', directory: path.join(root, 'src')}, async () => {
    events.push('first');
    await gate.promise;
  });
  await until(() => events.length);
  now += 200000;
  await scheduler.sweep();
  const second = scheduler.run({id: 'second', directory: root + path.sep}, async () => events.push('second'));
  await scheduler.sweep();
  assert.equal(scheduler.get('second').status, 'queued');
  assert.deepEqual(events, ['first']);
  gate.resolve();
  await assert.rejects(first, /待确认/);
  await second;
  assert.deepEqual(events, ['first', 'second']);
});

test('同目录的 Coordinator 写入、团队编程和程序检查依次排队，即使还有空余重型位', async t => {
  const events = [],
    writer = Promise.withResolvers(),
    team = Promise.withResolvers();
  const f = await fixture(t, {
    plan: () => [task('fix', 'alice', {checks: [{type: 'auto_project_test'}]})],
    async execute({signal, project_path}) {
      events.push('coordinator');
      await waitOn(writer, signal);
      await fs.writeFile(path.join(project_path, 'search.js'), 'fixed');
      return {value: 'fixed', usage: 10};
    },
    async check({projectPath, operationId}) {
      events.push('check');
      assert.equal(f.scheduler.get(operationId).directory, projectPath);
      assert.equal(await fs.readFile(path.join(projectPath, 'search.js'), 'utf8'), 'fixed and tested');
      return {passed: true, reason: 'passed'};
    }
  });
  const projects = await openProjectSessions({
    scheduler: f.scheduler,
    workspaceRoot: path.dirname(f.form.project_path),
    dir: path.join(f.root, 'state', 'projects'),
    codexAvailable: true,
    resolveMember: id => ({id, name: '测试成员', kind: 'coding', available: true}),
    harnessLead: async ({phase}) => (phase === 'plan' ? '补测试' : {pass: true, issues: []}),
    async generate(prompt, {project, signal}) {
      events.push('team');
      await waitOn(team, signal);
      await fs.appendFile(path.join(project.projectPath, 'search.js'), ' and tested');
      return '已补充测试';
    }
  });
  f.cleanup.push(() => projects.close());
  const post = (suffix, body) =>
    projects.fetch(
      new Request('http://localhost/api/studio/projects' + suffix, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body)
      })
    );
  const {session} = await (
    await post('', {
      projectPath: f.form.project_path,
      agentId: 'harness',
      engine: 'harness'
    })
  ).json();
  await f.start({...f.form, template_id: undefined});
  await until(() => events.length === 1);
  const response = await post('/' + session.id + '/messages', {content: '写回归用例', requestId: 'team'});
  assert.equal(response.status, 202);
  const queued = source => f.scheduler.summary().tasks.some(job => job.source === source && job.state === 'queued');
  await until(() => queued('coding'));
  assert.deepEqual(events, ['coordinator']);
  assert.equal(f.scheduler.summary().coding, 1);
  writer.resolve();
  await until(() => events.includes('team') && queued('coordinator'));
  assert.deepEqual(events, ['coordinator', 'team']);
  team.resolve();
  await f.status('awaiting_acceptance');
  const finished = await until(async () => {
    const response = await projects.fetch(new Request('http://localhost/api/studio/projects/' + session.id));
    const detail = (await response.json()).session;
    return detail.status === 'idle' && detail.turns[0];
  });
  assert.equal(finished.status, 'done', finished.error);
  assert.deepEqual(events, ['coordinator', 'team', 'check']);
  assert.equal(f.trees.length, 0);
});

test('模板在请求重投时保持不变，项目必选，错误的串行计划不会获批', async t => {
  const f = await fixture(t, {plan: () => [task('fix', 'alice'), task('test', 'bob', {depends_on: ['fix']})]});
  await assert.rejects(f.engine.create({...f.form, project_path: ''}), /Git 项目/);
  await assert.rejects(f.engine.create({...f.form, template_id: 'unknown'}), /模板/);
  const goal = await f.engine.create(f.form);
  assert.equal(goal.template_id, 'parallel-code');
  await assert.rejects(f.engine.create({...f.form, template_id: undefined}), {status: 409});
  await f.engine.tick();
  const state = await f.status('needs_attention');
  assert.match(state.reason, /互不依赖/);
  assert.equal(f.writes.length, 0);
});

test('只授权项目本身时，提示工作树需要同级目录和重新授权方式，未越界创建', async t => {
  const f = await fixture(t, {projectOnly: true});
  await f.start();
  const state = await f.status('needs_attention');
  assert.match(state.reason, /同级目录.*授权上一级文件夹/);
  assert.ok(state.reason.includes(path.dirname(f.form.project_path)));
  assert.deepEqual(await fs.readdir(path.dirname(f.form.project_path)), ['source']);
  assert.equal(f.writes.length, 0);
});

test('全局 LFS 过滤器和 include 不阻止并行编程，工作树保留基线中的 LFS 指针', async t => {
  const f = await fixture(t);
  const global = path.join(f.root, 'gitconfig');
  const included = path.join(f.root, 'included');
  await fs.writeFile(included, '[filter "lfs"]\n required = true\n smudge = git-lfs smudge -- %f\n');
  await fs.writeFile(global, '[include]\n path = ' + included + '\n[filter "lfs"]\n clean = git-lfs clean -- %f\n');
  const pointer = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + '1'.repeat(64) + '\nsize 23\n';
  await fs.writeFile(path.join(f.form.project_path, '.gitattributes'), '*.bin filter=lfs diff=lfs -text\n');
  await fs.writeFile(path.join(f.form.project_path, 'sample.bin'), pointer);
  await f.git('add', '.gitattributes', 'sample.bin');
  await f.git('commit', '-qm', 'Use an LFS pointer');
  const prior = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = global;
  try {
    await f.start();
    await f.status('awaiting_acceptance');
    for (const tree of f.trees)
      assert.equal(await fs.readFile(path.join(tree.projectPath, 'sample.bin'), 'utf8'), pointer);
  } finally {
    if (prior === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prior;
  }
});

test('仓库本地 LFS 过滤器或 include 会在执行前明确提示原因', async t => {
  for (const [key, value] of [
    ['filter.lfs.required', 'true'],
    ['include.path', 'local.cfg']
  ]) {
    const f = await fixture(t);
    await f.git('config', '--local', key, value);
    await f.start();
    const state = await f.status('needs_attention');
    assert.match(state.reason, /仓库.*过滤器.*配置引入.*无法安全创建工作树/);
    assert.equal(f.writes.length, 0);
  }
});

test('招标模板只运行文本任务，拒绝草稿的对外投递和链接检查', async t => {
  let calls = 0;
  const f = await fixture(t, {
    plan: () => [
      task('draft', 'alice', {
        mode: 'text',
        ...[{outward: true}, {checks: [{type: 'link', url: 'https://example.org/'}]}, {}][calls++]
      })
    ],
    execute: async () => ({value: '邮件草稿', usage: 10}),
    check: async () => ({passed: true, reason: '通过'})
  });
  await f.start({...f.form, goal: '第 1 页 截止时间待确认', template_id: 'tender', project_path: null});
  const state = await f.status('awaiting_acceptance');
  assert.equal(state.template_id, 'tender');
  assert.equal(calls, 3);
  assert.equal(f.plans[0].template_id, 'tender');
  assert.equal(f.writes[0].template_id, 'tender');
  assert.equal(f.reviews[0].template_id, 'tender');
  assert.equal(f.trees.length, 0);
});

test('招标模板拒绝绑定目录、项目写入、命令测试和外部 MCP 任务', async t => {
  const attempts = [{mode: 'project'}, {mode: 'text', checks: [{type: 'auto_project_test'}]}, {mode: 'mcp'}];
  const f = await fixture(t, {plan: () => [task('draft', 'alice', attempts.shift())]});
  const request = {...f.form, template_id: 'tender'};
  await assert.rejects(f.engine.create(request), /招标整理只接受文本/);
  await f.engine.create({...request, project_path: undefined});
  await f.engine.tick();
  const state = await f.status('needs_attention');
  assert.match(state.reason, /招标整理只生成文本/);
  assert.equal(f.plans.length, 3);
  assert.deepEqual([f.trees.length, f.writes.length, f.tests.length], [0, 0, 0]);
});

test('招标补齐后重启，目标列表和重投均保留模板与逐项确认原文，新计划再经独立复核', async t => {
  const f = await fixture(t, {
    plan: input => [task(input.feedback ? 'updated' : 'draft', 'alice', {mode: 'text'})],
    execute: async () => ({value: '未发送的邮件草稿', usage: 10}),
    check: async () => ({passed: true, reason: '通过'})
  });
  const request = {goal: '第 1 页 截止时间待确认', template_id: 'tender', token_budget: 24000, request_id: 'bid'};
  const goal = await f.start(request);
  const first = await f.status('awaiting_acceptance');
  const note =
    '【招标逐项确认】请将以下人工补充逐项纳入验收标准并独立复核，保留原文和未确认项。只起草，不发送。\n{"投标截止时间":"第3页补充通知，3月9日"}';
  await f.engine.act(goal.id, {action: 'reject', note, revision: first.revision});
  const replay = await f.restart(null, false, request);
  assert.equal(replay.template_id, 'tender');
  assert.equal(replay.id, goal.id);
  const next = await f.status('awaiting_approval');
  assert.equal(next.template_id, 'tender');
  assert.equal(next.history.findLast(e => e.event === 'returned').message, note);
  assert.equal(f.plans.at(-1).feedback, note);
  await f.engine.act(goal.id, {action: 'approve', revision: next.revision});
  await f.engine.tick();
  const ready = await f.status('awaiting_acceptance');
  assert.equal(ready.history.findLast(e => e.event === 'returned').message, note);
  assert.equal(f.writes.at(-1).revision_note, note);
  assert.equal(f.reviews.at(-1).revision_note, note);
  assert.equal(f.reviews.length, 2);
});

test('运行时把模板、项目和独立任务要求交给规划器，不调用真实模型', async () => {
  const prompts = [];
  const runtime = createCoordinatorRuntime({
    localModel: () => null,
    profiles: async () =>
      (await members()).map(m => ({
        id: m.id,
        connection: {model: m.modelKey, baseUrl: 'https://example.org/v1'}
      })),
    send: async (_, init) => {
      const {messages, model} = JSON.parse(init.body);
      prompts.push(messages.map(m => m.content));
      return Response.json({
        model,
        usage: {prompt_tokens: 10, completion_tokens: 10},
        choices: [{message: {content: JSON.stringify({tasks: pair()})}}]
      });
    }
  });
  for (const template_id of ['parallel-code', 'tender']) {
    await runtime.plan({
      template_id,
      goal: '模板',
      ...(template_id === 'parallel-code' && {project_path: '/workspace/demo'}),
      members: await runtime.members(),
      budget: 10000,
      limit: 8000
    });
  }
  assert.match(prompts[0][0], /two independent project tasks/);
  assert.equal(JSON.parse(prompts[0][1]).template_id, 'parallel-code');
  assert.equal(JSON.parse(prompts[0][1]).project_path, '/workspace/demo');
  assert.match(prompts[1][0], /without sending/);
  assert.equal(JSON.parse(prompts[1][1]).template_id, 'tender');
});
