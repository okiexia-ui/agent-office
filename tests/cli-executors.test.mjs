import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createCliTaskExecutor} from '../scripts/coordinator-executors.mjs';
import {createCoordinatorRuntime} from '../scripts/coordinator-runtime.mjs';
import {openCoordinator} from '../scripts/coordinator-engine.mjs';
import {createAgyReviewer} from '../scripts/project-agy.mjs';

async function fake() {
  const fs = require('node:fs');
  const path = require('node:path');
  const assert = require('node:assert/strict');
  const args = process.argv.slice(2);
  const provider = path.basename(process.argv[1]);
  const arg = key => args[args.indexOf(key) + 1];
  const usage = {input_tokens: 12, output_tokens: 8, cache_read_input_tokens: 3};
  let input;
  if (provider === 'agy') {
    assert.equal(arg('--agent'), 'office-reader');
    assert.deepEqual(
      JSON.parse(arg('--settings')).permissions.deny.sort(),
      [
        'command(*)',
        'unsandboxed(*)',
        'write_file(*)',
        'mcp(*)',
        'read_url(*)',
        'execute_url(*)',
        'download_url(*)'
      ].sort()
    );
    assert.match(
      fs.readFileSync('.agents/agents/office-reader.md', 'utf8'),
      /commandExecutionPolicy: "off"\ntools: \[read_file\]/
    );
    assert(args.includes('--sandbox') && args.includes('--disable-slash-commands'));
    input = fs.readFileSync('handoff.txt', 'utf8');
  } else {
    input = fs.readFileSync(0, 'utf8');
    if (provider === 'claude') {
      assert.equal(arg('--max-budget-usd'), '0.50');
      assert.equal(arg('--tools'), '');
      assert(args.includes('--restricted'));
    } else {
      assert(args.includes('mcp_servers={}'));
      assert.equal(arg('--sandbox'), 'read-only');
      assert(args.includes('shell_tool') && args.includes('unified_exec'));
    }
  }
  if (input === 'timeout') return setTimeout(() => {}, 60000);
  if (input === 'auth') {
    process.stderr.write('401 invalid_grant');
    process.exitCode = 1;
    return;
  }
  let text = input === 'empty' ? ' ' : provider + ' 成果';
  if (input.includes('in-house Coordinator')) {
    text = JSON.stringify({
      tasks: ['claude', 'codex', 'agy'].map((agent, i) => ({
        id: 'step' + i,
        title: '交付 ' + agent,
        agent,
        outward: false,
        depends_on: i ? ['step' + (i - 1)] : [],
        acceptance_criteria: ['提交成果'],
        checks: [],
        token_budget: 10000,
        max_attempts: 1
      }))
    });
  } else if (input.includes('Independently evaluate')) text = JSON.stringify({passed: true, reason: '通过验收'});
  else if (input.includes('审核实际差异')) text = JSON.stringify({pass: true, issues: []});
  if (provider === 'codex') {
    console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text}}));
    console.log(JSON.stringify({type: 'turn.completed', usage}));
  } else
    console.log(
      JSON.stringify(provider === 'agy' ? {status: 'SUCCESS', response: text, usage} : {result: text, usage})
    );
}

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-cli-test-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  for (const name of ['claude', 'codex', 'agy'])
    await fs.writeFile(
      path.join(dir, name),
      '#!' + process.execPath + '\n(' + fake.toString() + ')().catch(e=>{console.error(e);process.exitCode=1});',
      {mode: 0o700}
    );
  const env = {HOME: dir, PATH: dir};
  return {dir, env, cli: createCliTaskExecutor({env})};
}

test('三种 CLI 通过 PATH 派单，限制工具，解析真实用量并识别登录、超时与空回复', async t => {
  const {dir, env, cli} = await fixture(t);
  const members = await cli.members();
  assert.deepEqual(
    members.map(m => m.id),
    ['claude', 'codex', 'agy']
  );
  for (const member of members) {
    const run = (input, executor = cli) => executor.execute({member, messages: [{content: input}], limit: 10000});
    const result = await run('请交付');
    assert.equal(result.value, member.id + ' 成果');
    assert.equal(result.usage, member.id === 'claude' ? 23 : 20);
    await assert.rejects(run('auth'), /登录已失效/);
    await assert.rejects(run('empty'), /空回复/);
    await assert.rejects(run('timeout', createCliTaskExecutor({env, timeoutMs: 100})), /超时/);
    await fs.rename(path.join(dir, member.id), path.join(dir, member.id + '.bak'));
    await assert.rejects(
      run(
        '请交付',
        createCliTaskExecutor({
          env: {...env, ['OFFICE_' + member.id.toUpperCase() + '_BIN']: path.join(dir, member.id)}
        })
      ),
      /未检测到.*CLI/
    );
  }
});

test('三个假 CLI 通过正式 Coordinator 完成依赖、独立验收和交付', async t => {
  const {dir, cli} = await fixture(t);
  const runtime = createCoordinatorRuntime({profiles: async () => [], localModel: () => null, cliExecutor: cli});
  const engine = await openCoordinator({dir: path.join(dir, 'goals'), ...runtime});
  t.after(() => engine.close());
  const created = await engine.create({goal: '整理三份材料', token_budget: 65000, request_id: 'fake-cli'});
  await engine.tick();
  let [w] = await engine.list();
  assert.equal(w.status, 'awaiting_approval', w.reason);
  await engine.act(created.id, {action: 'approve', revision: w.revision, plan_version: w.plan_version});
  await engine.tick();
  [w] = await engine.list();
  assert.equal(w.status, 'awaiting_acceptance', JSON.stringify(w.history));
  assert.deepEqual(
    w.tasks.map(t => t.artifact),
    ['claude 成果', 'codex 成果', 'agy 成果']
  );
  assert(w.tasks.every(t => t.execution_model !== t.review_model));
  await engine.act(w.id, {action: 'accept', revision: w.revision});
  assert.equal((await engine.list())[0].status, 'delivered');
});

test('团队编程的 Antigravity 审核器用只读交接返回结构化意见', async t => {
  const {env} = await fixture(t);
  const review = await createAgyReviewer(env);
  assert.deepEqual(await review({input: {plan: '更新页面', changes: []}, signal: new AbortController().signal}), {
    pass: true,
    issues: []
  });
});
