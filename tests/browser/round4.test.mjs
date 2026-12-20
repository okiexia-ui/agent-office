// Browser regression only. Acceptance still requires both runs in OfficeWindow.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {launchOfficeBrowser} from './office-browser.mjs';
import {codeGoal, missingFeatures, round4Fixture, tenderSource, until} from '../../macos/round4.mjs';

const missing = await missingFeatures();
function options(...dependencies) {
  const blockers = missing.filter(feature => dependencies.includes(feature));
  if (process.platform !== 'darwin' && dependencies.includes('sandbox')) blockers.push('macOS 项目测试沙箱');
  return {timeout: 90000, skip: blockers.length ? '未就绪：' + blockers.join('、') : false};
}

async function setup(t) {
  const f = await round4Fixture();
  let browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      await f.close();
    }
  });
  let origin = await f.start();
  browser = await launchOfficeBrowser();
  const page = await browser.newPage({viewport: {width: 1340, height: 960}, serviceWorkers: 'block'});
  page.setDefaultTimeout(15000);
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === origin && !url.pathname.startsWith('/api/local/pi') ? route.continue() : route.abort();
  });
  await page.goto(origin);
  await page.getByRole('button', {name: '打开目标与流程'}).click();
  await page.locator('#coordinator-form').waitFor();
  const panel = page.locator('#panel-coordinator');
  async function restart(id) {
    await page.context().setOffline(true);
    await f.stop();
    origin = await f.start();
    const goal = await f.replay(id);
    await page.context().setOffline(false);
    await page.goto(origin + '/?coordinator=' + id);
    return goal;
  }
  return {...f, page, panel, restart};
}

async function submit(f, id, goal, project) {
  const {page, panel} = f;
  const form = page.locator('#coordinator-form');
  const chip = form.locator('[data-template-id="' + id + '"]');
  await chip.click();
  assert.equal(await chip.getAttribute('aria-pressed'), 'true');
  await form.locator('[name="goal"]').fill(goal);
  const button = form.getByRole('button', {name: '生成计划'});
  if (project) {
    const field = form.locator('[name="project_path"]');
    if (id === 'parallel-code') {
      if (await button.isEnabled()) await button.click();
      assert.equal((await f.api('/api/coordinator/goals')).goals.length, 0, '未选项目时不应生成计划');
    }
    await field.fill(project);
  }
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/coordinator/goals') && r.request().method() === 'POST'),
    button.click()
  ]);
  const body = response.request().postDataJSON();
  assert.equal(response.status(), 201, await response.text());
  const created = (await response.json()).goal;
  if (['tender', 'parallel-code'].includes(id)) {
    assert.equal(body.template_id, id);
    assert.equal(created.template_id, id);
  }
  if (project) assert.equal(created.project_path, project);
  await panel.getByText('待批准计划', {exact: true}).waitFor();
  assert.ok(!f.provider.events.some(e => ['execute', 'write-request'].includes(e.event)));
  await panel.getByRole('button', {name: '批准计划并执行'}).click();
  return created.id;
}

async function accept(f, id) {
  const {page, panel} = f;
  const route = '/api/coordinator/goals/' + id;
  const ready = await until('等待终验', async () => {
    const {goal} = await f.api(route);
    assert.notEqual(goal.status, 'needs_attention', JSON.stringify({goal, events: f.provider.events}));
    return goal.status === 'awaiting_acceptance' && goal;
  });
  for (const task of ready.tasks) {
    assert.equal(task.status, 'succeeded');
    assert.ok(task.review_model && task.execution_model && task.review_model !== task.execution_model);
    assert.ok(task.records.at(-1).passed && task.records.at(-1).checks.passed);
  }
  await panel.getByRole('button', {name: '验收并交付'}).click();
  await panel.getByText('已交付', {exact: true}).waitFor();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    panel.getByRole('link', {name: /下载交付文件/}).click()
  ]);
  const content = await fs.readFile(await download.path(), 'utf8');
  const {goal} = await f.api(route);
  assert.equal(goal.status, 'delivered');
  for (const task of goal.tasks) assert.ok(content.includes(task.artifact));
  return {content, goal};
}

test('基线脚手架自检 · 旧模板、回环成员、真实沙箱和下载（不计第四轮验收）', options('sandbox'), async t => {
  const f = await setup(t);
  const id = await submit(f, 'code-review', 'R4-PROBE 修复一个空搜索结果', f.project);
  const {content, goal} = await accept(f, id);
  assert.match(content, /guard\.test\.mjs/);
  assert.match(goal.tasks[0].check_result.reason, /退出码 0.*隔离环境/);
  assert.deepEqual(
    f.provider.events.map(e => e.event),
    ['plan', 'write-request', 'written', 'review']
  );
});

test('tender · 从有冲突的摘录创建目标，复核并下载', options('B/tender', 'D/template_id'), async t => {
  const f = await setup(t);
  const id = await submit(f, 'tender', tenderSource);
  const {panel, page} = f;
  await panel.getByText('待终验', {exact: true}).waitFor();
  const deadline = panel.getByLabel('补充确认 · 投标截止时间');
  const row = deadline.locator('xpath=ancestor::li[1]');
  for (const term of ['第1页', '3月8日', '第3页', '3月9日', '冲突'])
    assert.ok((await row.innerText()).includes(term), term);
  const answer = '经核实，以第3页补充通知为准，2027年3月9日 15:00 截止。';
  await deadline.fill(answer);
  assert.ok(await panel.getByRole('button', {name: '验收并交付'}).isHidden());
  await panel.getByRole('button', {name: '确认补充并提交复核'}).click();
  await panel.getByRole('button', {name: '批准计划并执行'}).click();
  const {goal} = await accept(f, id);
  assert.equal(goal.template_id, 'tender');
  assert.equal(goal.plan_version, 2);
  assert.ok(goal.tasks.at(-1).artifact.includes(answer));
  assert.equal(f.provider.events.filter(e => e.event === 'review').length, 2);
  const files = {};
  for (const name of ['招标清单', '待确认项', '邮件草稿']) {
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      panel.getByRole('button', {name: '下载' + name}).click()
    ]);
    files[name] = await fs.readFile(await download.path(), 'utf8');
  }
  for (const term of ['第1页', '3月8日', '第3页', '3月9日', '第2页', '营业执照', '第4页', '授权委托书', answer])
    assert.ok(files.招标清单.includes(term), term);
  assert.match(files.待确认项, /授权委托书/);
  assert.doesNotMatch(files.待确认项, /截止时间冲突/);
  assert.match(files.邮件草稿, /未发送[\s\S]*授权委托书/);
});

const parallelOptions = options('B/parallel-code', 'C/readWorktreeEvidence', 'D/template_id', 'sandbox');
test('parallel-code · 两棵树同时写入、分别测试与复核，断线重启后重投并终验', parallelOptions, async t => {
  const f = await setup(t);
  f.provider.hold();
  const id = await submit(f, 'parallel-code', codeGoal, f.project);
  // Neither model can finish until BOTH have returned successful file tool results.
  await until('两个并发文件写入', () => f.provider.pending.size === 2);
  const paths = await f.trees();
  assert.equal(paths.length, 2);
  await f.unchanged();
  f.provider.resume();
  await f.panel.getByText('待终验', {exact: true}).waitFor();
  const before = await f.receipts((await f.api('/api/coordinator/goals/' + id)).goal);
  assert.equal((await f.restart(id)).status, 'awaiting_acceptance');
  const {goal, content} = await accept(f, id);
  assert.equal(content.match(/npm test 退出码 0/g)?.length, 2);
  const receipts = await f.receipts(goal);
  assert.deepEqual(receipts, before);
  assert.equal(receipts.length, 2);
  assert.deepEqual(receipts.map(r => r.projectPath).sort(), paths.sort());
  for (const receipt of receipts) {
    const task = goal.tasks.find(t => t.id === receipt.taskId);
    assert.equal(receipt.baseCommit, f.baseCommit);
    assert.equal(receipt.attempt, 1);
    assert.ok(receipt.current && receipt.summary && receipt.review.passed && receipt.review.reason);
    assert.equal(receipt.review.reviewer, task.reviewer);
    assert.equal(receipt.checks.exitCode, 0);
    assert.ok(receipt.checks.passed);
    assert.match(receipt.checks.reason, /隔离环境/);
    assert.ok(receipt.diff.includes(task.id + '.test.mjs'));
    assert.match(receipt.diff, /first\(\[\]\)/);
    assert.match(await fs.readFile(path.join(receipt.projectPath, task.id + '.test.mjs'), 'utf8'), /first\(\[\]\)/);
  }
  const replayed = await f.replay(id);
  assert.equal(replayed.history.filter(e => e.event === 'delivered').length, 1);
  const {goals} = await f.api('/api/coordinator/goals');
  assert.deepEqual(
    goals.map(g => [g.id, g.status]),
    [[id, 'delivered']]
  );
  assert.deepEqual(await f.receipts(goals[0]), receipts);
  assert.equal(f.provider.events.filter(e => e.event === 'write-request').length, 2);
  await f.unchanged();
});

test('同目录互斥 · 有空余执行位时团队编程仍须排队，放行后才可写入', parallelOptions, async t => {
  const f = await setup(t);
  f.provider.hold('guard');
  const id = await submit(f, 'parallel-code', codeGoal, f.project);
  await until('第一项写入', () => f.provider.pending.size === 1);
  const projectPath = await until('另一个执行位已释放', async () => {
    const {goal} = await f.api('/api/coordinator/goals/' + id);
    return (
      goal.tasks.find(t => t.id === 'fallback').status === 'succeeded' &&
      goal.tasks.find(t => t.id === 'guard').worktree.projectPath
    );
  });
  const projects = '/api/studio/projects';
  const {session} = await f.api(projects, {agentId: 'harness', engine: 'harness', projectPath});
  const url = projects + '/' + session.id;
  await f.api(url + '/messages', {content: 'R4-QUEUE 创建 queue.txt', requestId: crypto.randomUUID()});
  const turn = async () => (await f.api(url)).session.turns.at(-1);
  await delay(500);
  const state = await f.api('/api/local/scheduler');
  assert.ok(state.settings.codingSlots > state.coding && state.settings.slots > state.running);
  assert.equal((await turn()).dispatchStatus, 'queued');
  const marker = path.join(projectPath, 'queue.txt');
  await assert.rejects(fs.stat(marker), {code: 'ENOENT'});
  f.provider.resume();
  await until('团队编程放行', async () => {
    const latest = await turn();
    assert.notEqual(latest.status, 'failed', latest.error);
    return latest.status === 'done';
  });
  assert.equal(await fs.readFile(marker, 'utf8'), 'R4-QUEUE\n');
  await f.unchanged();
});

test('写后模拟模型断线 · 保留未完成的差异，重启重投后等待确认', parallelOptions, async t => {
  const f = await setup(t);
  f.provider.hold();
  const id = await submit(f, 'parallel-code', codeGoal, f.project);
  await until('写后暂停', () => f.provider.pending.size === 2);
  f.provider.resume(true);
  const before = await until('缺少完整回执时待确认', async () => {
    const {goal} = await f.api('/api/coordinator/goals/' + id);
    return goal.status === 'needs_attention' && !goal.tokens_reserved && goal;
  });
  const receipts = await f.receipts(before);
  assert.equal(receipts.length, 2);
  for (const receipt of receipts) {
    assert.ok(receipt.current && receipt.diff.includes('first([])'));
    assert.ok(!receipt.review?.passed);
  }
  const resumed = await f.restart(id);
  assert.equal(resumed.status, 'needs_attention');
  assert.match(resumed.reason, /确认|核对/);
  assert.deepEqual(await f.receipts(resumed), receipts);
  assert.equal(f.provider.events.filter(e => e.event === 'write-request').length, 2);
  assert.ok(!resumed.history.some(e => e.event === 'delivered'));
  await f.unchanged();
});

test('同文件冲突 · 两份候选均保留，交人工裁决', parallelOptions, async t => {
  const f = await setup(t);
  const id = await submit(f, 'parallel-code', 'R4-CONFLICT 两种方案都修复 search.mjs 空结果', f.project);
  await f.panel.locator('.coordinator-status[data-state="needs_attention"]').waitFor();
  const {goal} = await f.api('/api/coordinator/goals/' + id);
  assert.equal(goal.status, 'needs_attention');
  assert.match(goal.reason, /冲突.*裁决.*search\.mjs/);
  await f.panel.getByText(goal.reason, {exact: true}).first().waitFor();
  assert.ok(await f.panel.getByRole('button', {name: '验收并交付'}).isHidden());
  const versions = await Promise.all(
    [f.project, ...(await f.trees())].map(dir => fs.readFile(path.join(dir, 'search.mjs'), 'utf8'))
  );
  assert.equal(new Set(versions).size, 3);
  await f.unchanged();
});
