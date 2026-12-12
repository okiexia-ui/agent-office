import {strict as assert} from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {projectOperation} from '../scripts/pi-documents.mjs';
import {createHarnessLead} from '../scripts/project-harness.mjs';
import {generateCodex} from '../scripts/project-codex.mjs';
import {openProjectSessions} from '../scripts/project-sessions.mjs';

async function temp(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'office-lead-test-')));
  t.after(() => fs.rm(base, {recursive: true, force: true}));
  return base;
}

async function fixture(t, options = {}) {
  const base = await temp(t);
  const root = path.join(base, 'project');
  const dir = path.join(base, 'office', 'projects');
  await fs.mkdir(root);
  const api = await openProjectSessions({
    dir,
    workspaceRoot: root,
    localAvailable: () => false,
    codexAvailable: true,
    resolveMember: id => ({id, name: 'Claude', enabled: true, kind: 'external', available: false}),
    ...options
  });
  t.after(() => api.close());
  async function call(route = '', body, status = 200) {
    const res = await api.fetch(
      new Request(
        'http://127.0.0.1/api/studio/projects' + route,
        body && {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}
      )
    );
    const data = await res.json();
    assert.equal(res.status, status, data.error);
    return data;
  }
  async function start(engine = 'harness', autoTest = false) {
    const {session} = await call('', {agentId: 'harness', engine, autoTest, title: '重构'}, 201);
    const route = '/' + session.id;
    await call(route + '/messages', {requestId: 'first', content: '重构功能'}, 202);
    return route;
  }
  async function finish(route) {
    for (let n = 0; n < 500; n++) {
      const {session} = await call(route);
      if (session.status === 'idle') return session.turns.at(-1);
      await delay(20);
    }
    assert.fail('Timed out waiting for project turn');
  }
  async function waiting(route) {
    for (let n = 0; n < 350; n++) {
      const {session} = await call(route);
      const turn = session.turns.at(-1);
      if (turn.authWait) return turn;
      assert.equal(turn.status, 'running', turn.error);
      await delay(20);
    }
    assert.fail('Timed out waiting for sign-in');
  }
  return {call, start, finish, waiting, root, dir};
}

test('Claude plans and independently reviews the actual work even with tests disabled', async t => {
  const prompts = [],
    reviews = [];
  const {call, start, finish, dir} = await fixture(t, {
    harnessLead: async ({phase, input}) => {
      if (phase === 'plan') return '拆出 greet';
      reviews.push(input);
      return reviews.length === 1 ? {pass: false, issues: ['补上名字']} : {pass: true, issues: []};
    },
    generate: async (prompt, {member, project}) => {
      assert.equal(member.kind, 'codex');
      prompts.push(prompt);
      await projectOperation({
        root: project.projectPath,
        identity: project.identity,
        journal: project.journal,
        path: 'greet.js',
        ...(prompts.length === 1
          ? {operation: 'write', text: 'hello'}
          : {operation: 'edit', oldText: 'hello', newText: 'hello world'})
      });
      return '已修改';
    }
  });
  await call('', {agentId: 'other', engine: 'harness'}, 400);
  const route = await start();
  const turn = await finish(route);
  assert.equal(turn.status, 'done', turn.error);
  assert.match(prompts[0], /拆出 greet/);
  assert.match(prompts[1], /补上名字/);
  assert.match(reviews[0].changes[0].diff, /\+hello/);
  assert.equal(reviews[0].test, null);
  assert.deepEqual(reviews[1].changes, turn.changes);
  assert.deepEqual(
    turn.reviews.map(r => r.pass),
    [false, true]
  );
  const catalog = await call('?agentId=other');
  assert.equal(catalog.harnessAvailable, true);
  assert.equal(catalog.sessions.length, 0);
  const [task] = catalog.codingTasks;
  assert.equal(task.id, 'coding-' + turn.id);
  assert.equal(task.owner, 'claude');
  assert.equal(task.status, 'done');
  assert.deepEqual(
    task.steps.map(s => s.kind),
    ['plan', 'dispatch', 'review', 'rework', 'review', 'delivery']
  );
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, task.sessionId + '.json'))).turns[0].flow, task.steps);
});

test('unavailable isolation stops both coding engines before tests, review or rework', async t => {
  for (const engine of ['harness', 'codex']) {
    const calls = [];
    const {root, start, finish, call} = await fixture(t, {
      resolveMember: id => ({id, kind: 'coding', enabled: true, available: false}),
      unattendedRunner: async () => null,
      harnessLead: async ({phase}) => {
        calls.push(phase);
        return '计划';
      },
      generate: async () => {
        calls.push('code');
        return '变更';
      }
    });
    await call('', {agentId: 'harness', engine: 'member'}, 400);
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({scripts: {test: 'node probe.cjs'}}));
    await fs.writeFile(path.join(root, 'probe.cjs'), "require('fs').writeFileSync('ran', '1')");
    const turn = await finish(await start(engine, true));
    assert.equal(turn.status, 'failed');
    assert.match(turn.error, /无法把测试隔离.*手动运行测试/);
    assert.deepEqual(calls, engine === 'harness' ? ['plan', 'code'] : ['code']);
    assert.equal(turn.checks.length, 1);
    assert.equal(turn.checks[0].exitCode, null);
    assert.equal(turn.flow.at(-1).status, 'failed');
    await assert.rejects(fs.stat(path.join(root, 'ran')), {code: 'ENOENT'});
  }
});

test('test failures and review rejections use one shared repair budget', async t => {
  const prompts = [],
    statuses = [];
  const {root, start, finish} = await fixture(t, {
    harnessLead: async ({phase, input}) => {
      if (phase === 'plan') return '修复脚本';
      statuses.push(input.test.status);
      return statuses.length === 2 ? {pass: false, issues: ['第二次审核退回']} : {pass: true, issues: []};
    },
    generate: async prompt => {
      prompts.push(prompt);
      await fs.writeFile(
        path.join(root, 'test.cjs'),
        prompts.length === 2 ? '' : "console.log('test-failed'); process.exitCode=1;"
      );
      return '变更';
    }
  });
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({scripts: {test: 'node test.cjs'}}));
  const turn = await finish(await start('harness', true));
  assert.equal(turn.status, 'failed');
  assert.deepEqual(statuses, ['failed', 'passed', 'failed']);
  assert.match(prompts[1], /test-failed/);
  assert.match(prompts[2], /第二次审核退回/);
  assert.equal(
    turn.flow.some(s => s.kind === 'delivery'),
    false
  );
  assert.equal(turn.checks.length, 3);
});

test('live review is visible, cancellable and leaves changes without a delivery', async t => {
  const entered = Promise.withResolvers();
  let updates = 0;
  const {start, call} = await fixture(t, {
    onCodingChange: () => updates++,
    harnessLead: async ({phase, signal}) => {
      if (phase === 'plan') return '更改文件';
      entered.resolve();
      await delay(10000, null, {signal});
    },
    generate: async (_, {project}) => {
      await projectOperation({
        root: project.projectPath,
        journal: project.journal,
        operation: 'write',
        path: 'a.txt',
        text: 'ok'
      });
      return '已改';
    }
  });
  const route = await start();
  await entered.promise;
  const [active] = (await call()).codingTasks;
  assert.equal(active.status, 'active');
  assert.equal(active.steps.at(-1).kind, 'review');
  assert.equal(active.steps.at(-1).status, 'started');
  const beforeStop = updates;
  assert.ok(beforeStop > 0);
  const turn = (await call(route + '/stop', {})).session.turns[0];
  assert.equal(turn.status, 'stopped');
  assert.equal(turn.changes[0].path, 'a.txt');
  assert.equal(turn.flow.at(-1).status, 'failed');
  assert.equal((await call()).codingTasks[0].status, 'paused');
  assert.ok(updates > beforeStop);
});

test('Codex alone has no invented lead and malformed reviews never deliver', async t => {
  const absent = await fixture(t, {generate: async () => '独立执行'});
  await absent.call('', {agentId: 'harness', engine: 'harness'}, 503);
  const solo = await absent.finish(await absent.start('codex'));
  assert.deepEqual(
    solo.flow.map(s => [s.from, s.to, s.kind]),
    [[[], 'codex', 'work']]
  );
  assert.equal((await absent.call()).codingTasks[0].owner, 'codex');
  const invalid = await fixture(t, {
    harnessLead: async ({phase}) => (phase === 'plan' ? '计划' : {pass: true, issues: ['待处理']}),
    generate: async () => 'reply'
  });
  const turn = await invalid.finish(await invalid.start());
  assert.equal(turn.status, 'failed');
  assert.match(turn.error, /审核结果/);
  assert.equal(turn.flow.at(-1).kind, 'review');
});

test('Claude CLI receives handoffs on stdin, with no tools and an isolated directory', async t => {
  const base = await temp(t);
  const binary = path.join(base, 'fake-claude');
  assert.equal(await createHarnessLead({OFFICE_CLAUDE_BIN: binary}), null);
  await fs.writeFile(
    binary,
    `#!${process.execPath}
const args = process.argv.slice(2);
const input = require('node:fs').readFileSync(0, 'utf8');
if (!args.includes('--restricted') || args[args.indexOf('--tools')+1] !== '' ||
    Number(args[args.indexOf('--max-budget-usd')+1]) !== 0.5 || args.join(' ').includes('secret') ||
    !input.includes('secret')) process.exit(1);
console.log(JSON.stringify(args.includes('--json-schema') ? {structured_output:{pass:true,issues:[]}} : {result:process.cwd()}));
`,
    {mode: 0o700}
  );
  const lead = await createHarnessLead({...process.env, OFFICE_CLAUDE_BIN: binary});
  const cwd = await lead({phase: 'plan', input: 'secret'});
  assert.notEqual(cwd, process.cwd());
  await assert.rejects(fs.stat(cwd), {code: 'ENOENT'});
  assert.deepEqual(await lead({phase: 'review', input: 'secret'}), {pass: true, issues: []});
});

test('stale Claude login waits for a fresh receipt and only resumes the pending review', async t => {
  const base = await temp(t);
  const binary = path.join(base, 'claude');
  const receipt = path.join(base, '.agent-office', 'login-claude.stamp');
  await fs.mkdir(path.dirname(receipt));
  await fs.writeFile(
    binary,
    `#!${process.execPath}
const fs = require('node:fs');
const file = process.env.HOME + '/calls';
if (process.argv[2] === 'auth') {
  console.log(JSON.stringify({loggedIn:true}));
} else if (!process.argv.includes('--json-schema')) {
  fs.appendFileSync(file,'plan\\n');
  console.log(JSON.stringify({result:'plan'}));
} else {
  fs.appendFileSync(file,'review\\n');
  const ok = fs.existsSync(process.env.HOME + '/.agent-office/login-claude.stamp');
  console.log(JSON.stringify(ok ? {structured_output:{pass:true,issues:[]}} : {is_error:true,result:'401 Failed to authenticate private-diagnostic'}));
}
`,
    {mode: 0o700}
  );
  let writes = 0;
  const api = await fixture(t, {
    harnessLead: await createHarnessLead({HOME: base, PATH: process.env.PATH, OFFICE_CLAUDE_BIN: binary}),
    generate: async (_, {project}) => {
      writes++;
      await projectOperation({
        root: project.projectPath,
        journal: project.journal,
        operation: 'write',
        path: 'a.txt',
        text: 'ok'
      });
      return '已改';
    }
  });
  await fs.writeFile(path.join(api.root, 'package.json'), JSON.stringify({scripts: {test: 'node verify.cjs'}}));
  await fs.writeFile(path.join(api.root, 'verify.cjs'), "require('node:fs').appendFileSync('count', 'x')");
  const route = await api.start('harness', true);
  const turn = await api.waiting(route);
  assert.equal(turn.authWait.provider, 'Claude');
  assert.equal(turn.authWait.requiresReceipt, true);
  assert.equal(turn.checks[0].status, 'passed');
  assert.equal((await api.call()).codingTasks[0].authWait, 'Claude');
  assert.doesNotMatch(JSON.stringify(turn), /private-diagnostic/);
  await fs.writeFile(receipt, '1');
  const done = await api.finish(route);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.authWait, undefined);
  assert.equal(writes, 1);
  assert.equal(await fs.readFile(path.join(api.root, 'count'), 'utf8'), 'x');
  assert.equal(await fs.readFile(path.join(base, 'calls'), 'utf8'), 'plan\nreview\nreview\n');
  assert.equal(done.flow.filter(s => s.kind === 'review').length, 1);
  assert.equal(done.changes[0].path, 'a.txt');
});

test('signed-out Codex waits before execution, then resumes or stops without calling the model', async t => {
  const base = await temp(t);
  const binary = path.join(base, 'codex');
  await fs.writeFile(
    binary,
    `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === 'login') {
  const ready = fs.existsSync(__dirname + '/ready');
  console.error(ready ? 'Logged in using ChatGPT' : 'Not logged in');
  process.exitCode = ready ? 0 : 1;
} else {
  fs.appendFileSync(__dirname+'/count','x');
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'done'}}));
  console.log(JSON.stringify({type:'turn.completed'}));
}
`,
    {mode: 0o700}
  );
  const api = await fixture(t, {generate: (prompt, options) => generateCodex(binary, prompt, options)});
  const stoppedRoute = await api.start('codex');
  assert.equal((await api.waiting(stoppedRoute)).authWait.provider, 'Codex');
  assert.equal((await api.call()).sessions[0].authWait, 'Codex');
  const stopped = (await api.call(stoppedRoute + '/stop', {})).session.turns[0];
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.authWait, undefined);
  const route = await api.start('codex');
  assert.equal((await api.waiting(route)).authWait.requiresReceipt, false);
  await assert.rejects(fs.stat(path.join(base, 'count')), {code: 'ENOENT'});
  await fs.writeFile(path.join(base, 'ready'), '1');
  const done = await api.finish(route);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.authWait, undefined);
  assert.equal(await fs.readFile(path.join(base, 'count'), 'utf8'), 'x');
});

test('unsupported auth status and a quota failure never pause or repeat a CLI invocation', async t => {
  const base = await temp(t);
  const binary = path.join(base, 'codex');
  await fs.writeFile(
    binary,
    `#!${process.execPath}
if (process.argv[2] === 'login') process.exit(2);
require('node:fs').appendFileSync(__dirname+'/count','x');
console.log(JSON.stringify({type:'turn.failed',error:{message:'429 quota exceeded, please sign in'}}));
`,
    {mode: 0o700}
  );
  const api = await fixture(t, {generate: (prompt, options) => generateCodex(binary, prompt, options)});
  const turn = await api.finish(await api.start('codex'));
  assert.equal(turn.status, 'failed');
  assert.match(turn.error, /额度/);
  assert.equal(turn.authWait, undefined);
  assert.equal(await fs.readFile(path.join(base, 'count'), 'utf8'), 'x');
});

test('团队编程保存所选只读审核成员，旧会话继续使用 Claude', async t => {
  const fixtureOptions = {
    harnessLead: async ({phase}) => {
      assert.equal(phase, 'plan');
      return '实施计划';
    },
    agyReviewer: async ({input}) => {
      assert.equal(input.plan, '实施计划');
      return {pass: true, issues: []};
    },
    generate: async () => '已完成'
  };
  const {call, finish} = await fixture(t, fixtureOptions);
  const form = {requestId: 'reviewer', agentId: 'harness', engine: 'harness', reviewer: 'agy'};
  const {session} = await call('', form, 201);
  assert.equal(session.reviewer, 'agy');
  await call('', {...form, reviewer: 'claude'}, 409);
  await call('/' + session.id + '/messages', {requestId: 'first', content: '执行'}, 202);
  const turn = await finish('/' + session.id);
  assert.equal(turn.status, 'done', turn.error);
  assert.deepEqual(
    turn.flow.map(s => s.to),
    ['claude', 'codex', 'agy', 'claude']
  );
  assert.equal(turn.reviews[0].reviewer, 'agy');
  const unavailable = await fixture(t, {...fixtureOptions, agyReviewer: null});
  assert.match((await unavailable.call('', form, 503)).error, /未检测到 Antigravity/);
});
