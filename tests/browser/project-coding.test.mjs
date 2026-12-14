import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {launchOfficeBrowser} from './office-browser.mjs';

// The model is the only stub. Each invocation uses the actual MCP process and
// can only make the second edit when Office returns the failed test's output.
async function fakeCodex() {
  if (process.argv[2] === 'login') return console.log('Logged in using ChatGPT');
  const {spawnSync} = await import('node:child_process');
  const {text} = await import('node:stream/consumers');
  const prompt = await text(process.stdin);
  const repair = prompt.includes('expected-greeting-mismatch');
  const config = process.argv.find(value => value.startsWith('mcp_servers.office='));
  const args = JSON.parse(config.match(/args\s*=\s*(\[.*?\])/)[1]);
  const messages = [
    {
      id: 1,
      method: 'initialize',
      params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'fixture', version: '1'}}
    },
    {method: 'notifications/initialized'},
    {
      id: 2,
      method: 'tools/call',
      params: {
        name: 'office_project',
        arguments: {
          operation: 'edit',
          path: 'greet.cjs',
          oldText: repair ? 'Almost' : 'Hello',
          newText: repair ? 'Welcome' : 'Almost'
        }
      }
    }
  ];
  const input = messages.map(m => JSON.stringify({jsonrpc: '2.0', ...m})).join('\n') + '\n';
  const child = spawnSync(process.execPath, args, {input, encoding: 'utf8', timeout: 10000});
  const response = child.stdout
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
    .find(m => m.id === 2);
  if (child.status !== 0 || !response?.result || response.result.isError) throw Error('Project edit failed');
  const answer = repair ? '已按测试反馈修复问候语。' : '已修改问候语。';
  console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: answer}}));
  console.log(JSON.stringify({type: 'turn.completed', usage: {input_tokens: 50, output_tokens: 12}}));
}

async function fakeClaude() {
  const fs = await import('node:fs');
  const home = process.env.HOME;
  const log = phase => fs.appendFileSync(home + '/phases', phase + '\n');
  if (process.argv[2] === 'auth') {
    console.log(JSON.stringify({loggedIn: true}));
  } else if (!process.argv.includes('--json-schema')) {
    log('plan');
    console.log(JSON.stringify({result: '修改问候语'}));
  } else {
    log('review');
    const ok = fs.existsSync(home + '/reauthenticated');
    console.log(
      JSON.stringify(ok ? {structured_output: {pass: true, issues: []}} : {is_error: true, result: '401 Unauthorized'})
    );
  }
}

async function startOffice(t, team = false) {
  const fixture = await realpath(await mkdtemp(path.join(os.tmpdir(), 'office-coding-ui-')));
  const project = path.join(fixture, 'demo');
  const claude = path.join(fixture, 'claude.mjs');
  const cli = path.join(fixture, 'codex.mjs');
  let service, browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      if (service?.exitCode === null && !service.signalCode) {
        const closed = once(service, 'close');
        service.kill('SIGTERM');
        const force = setTimeout(() => service.kill('SIGKILL'), 5000).unref();
        await closed;
        clearTimeout(force);
      }
      await rm(fixture, {recursive: true, force: true});
    }
  });
  await mkdir(project);
  await mkdir(path.join(fixture, '.agent-office'));
  const {dev, ino} = await stat(project, {bigint: true});
  await writeFile(
    path.join(fixture, '.agent-office/workspace-location.json'),
    JSON.stringify({workspaceRoot: project, device: String(dev), inode: String(ino)})
  );
  if (team) await writeFile(claude, '#!/usr/bin/env node\nawait (' + fakeClaude.toString() + ')();\n', {mode: 0o700});
  await writeFile(cli, '#!/usr/bin/env node\nawait (' + fakeCodex.toString() + ')();\n', {mode: 0o700});
  await writeFile(path.join(project, 'greet.cjs'), "// local change\nmodule.exports = 'Hello';\n");
  await writeFile(path.join(project, 'package.json'), JSON.stringify({scripts: {test: 'node verify.cjs'}}));
  await writeFile(
    path.join(project, 'verify.cjs'),
    "if (require('./greet.cjs') !== 'Welcome') throw Error('expected-greeting-mismatch');\nconsole.log('greeting-ok');\n"
  );
  service = spawn(process.execPath, ['scripts/local.mjs'], {
    cwd: path.resolve(import.meta.dirname, '../..'),
    env: {
      PATH: process.env.PATH,
      HOME: fixture,
      OFFICE_HOME: path.join(fixture, '.agent-office'),
      OFFICE_DATA_DIR: path.join(fixture, 'office'),
      OFFICE_WORKSPACE_ROOT: project,
      OFFICE_PORT: '0',
      OFFICE_PI_BIN: path.join(fixture, 'absent-pi'),
      OFFICE_CODEXBAR_BIN: path.join(fixture, 'absent-quota-reader'),
      OFFICE_CLAUDE_BIN: claude,
      OFFICE_CODEX_BIN: cli
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  for (const stream of [service.stdout, service.stderr]) stream.on('data', data => (log += data));
  for (let n = 0; n < 240 && !log.includes('可以在本地工作台创建 Agent'); n++) {
    assert.equal(service.exitCode, null, log);
    await wait(50);
  }
  assert.match(log, /可以在本地工作台创建 Agent/);
  const origin = log.match(/本机工作台 (http:\/\/127\.0\.0\.1:\d+)/)[1];
  browser = await launchOfficeBrowser();
  const page = await browser.newPage({viewport: {width: 1240, height: 1080}});
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);

  return {fixture, project, page, errors};
}

test(
  'Codex without Pi repairs a failed npm test and restores the coding session and diff',
  {timeout: 120000},
  async t => {
    const {project, page, errors} = await startOffice(t);
    await page.locator('[data-agent="pi-local"]').waitFor();
    await page.getByRole('button', {name: '编程', exact: true}).click();
    await page.locator('#tb-prompt').fill('更新 greet.cjs 的问候语，保留注释。');
    assert.ok(await page.locator('#tb-send').isDisabled());
    await page.locator('#tb-engine').selectOption('codex');
    const auto = page.locator('#tb-auto-test');
    assert.ok(!(await auto.isChecked()));
    await auto.check();
    await page.locator('#tb-send').click();
    await page.locator('.tb-state[data-state="done"], .tb-state[data-state="failed"]').waitFor({timeout: 45000});
    assert.equal(
      await page.locator('.tb-state').getAttribute('data-state'),
      'done',
      await page.locator('#tb-turns').innerText()
    );
    const checks = page.locator('.tb-auto-check');
    assert.deepEqual(await checks.evaluateAll(rows => rows.map(row => row.dataset.state)), ['failed', 'passed']);
    assert.match(await checks.first().locator('pre').textContent(), /expected-greeting-mismatch/);
    assert.match(await checks.last().locator('pre').textContent(), /greeting-ok/);
    assert.equal(
      await readFile(path.join(project, 'greet.cjs'), 'utf8'),
      "// local change\nmodule.exports = 'Welcome';\n"
    );
    await page.reload();
    await page.locator('.tb-state[data-state="done"]').waitFor();
    assert.equal(await page.locator('#tb-engine').inputValue(), 'codex');
    assert.ok(await auto.isChecked());
    assert.equal(await checks.count(), 2);
    await page.locator('.tb-file summary').click();
    const patch = await page.locator('.tb-diff').innerText();
    assert.match(patch, /-module.exports = 'Hello'/);
    assert.match(patch, /\+module.exports = 'Welcome'/);
    assert.doesNotMatch(patch, /Almost/);
    await page.setViewportSize({width: 390, height: 780});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.deepEqual(errors, []);
  }
);

test('Harness opens from the office and resumes a stale review from the task board', {timeout: 90000}, async t => {
  const {fixture, project, page, errors} = await startOffice(t, true);
  await page.locator('.conversation-row[data-agent="harness"]').waitFor();
  await page.getByRole('button', {name: '编程', exact: true}).click();
  await page.locator('#tb-engine:enabled').waitFor();
  assert.equal(await page.locator('#tb-engine').inputValue(), 'harness');
  assert.equal(await page.locator('#tb-engine option[value="member"]').evaluate(el => el.hidden), true);
  await page.locator('#tb-prompt').fill('更新问候语并审核');
  await page.locator('#tb-send').click();
  const login = page.locator('#tb-auth-wait');
  await login.waitFor();
  assert.match(await login.innerText(), /Claude.*登录/s);
  assert.equal(
    await readFile(path.join(project, 'greet.cjs'), 'utf8'),
    "// local change\nmodule.exports = 'Almost';\n"
  );
  await page.locator('[data-quick-tab="tasks"]').click();
  const card = page.locator('#task-list .task-item').filter({hasText: '更新问候语并审核'});
  await card.getByText('等待 Claude 登录').waitFor();
  assert.equal(await card.locator('[data-task-action]').count(), 0);
  await card.locator('[data-coding-session]').click();
  await login.waitFor();
  await writeFile(path.join(fixture, 'reauthenticated'), 'ok');
  await page.getByRole('button', {name: '我已重新登录，继续'}).click();
  await page.locator('.tb-state[data-state="done"]').waitFor();
  assert.ok(await login.isHidden());
  assert.match(await page.locator('.tb-verdict').innerText(), /通过/);
  assert.equal(await readFile(path.join(fixture, 'phases'), 'utf8'), 'plan\nreview\nreview\n');
  await page.reload();
  await page.locator('.tb-state[data-state="done"]').waitFor();
  await page.locator('[data-quick-tab="tasks"]').click();
  await card.getByText('已完成').waitFor();
  assert.deepEqual(errors, []);
});
