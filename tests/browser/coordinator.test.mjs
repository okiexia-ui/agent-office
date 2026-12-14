import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {launchOfficeBrowser} from './office-browser.mjs';
import {openCoordinator} from '../../scripts/coordinator-engine.mjs';
import {createPrivateChatIntake} from '../../scripts/coordinator-intake.mjs';
import {coordinatorService} from '../../scripts/coordinator-service.mjs';
import {startOfficeServer} from '../../scripts/dev.mjs';
import {localBucket} from '../../scripts/local-bucket.mjs';
import {callTool} from '../../worker/index.js';

test(
  'Coordinator exposes the plan and final gates; a rejected first attempt returns through the real scheduler',
  {timeout: 60000},
  async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-coordinator-ui-'));
    const members = async () => [
      {id: 'writer', name: '编辑', modelKey: 'writer-model'},
      {id: 'critic', name: '审校', modelKey: 'critic-model'}
    ];
    const release = Promise.withResolvers();
    let calls = 0;
    const first = {
      id: 'outline',
      title: '拟定提纲',
      agent: 'writer',
      depends_on: [],
      acceptance_criteria: ['有两个论点'],
      max_attempts: 2,
      token_budget: 500
    };
    const second = {
      id: 'report',
      title: '合并成稿',
      agent: 'critic',
      depends_on: ['outline'],
      acceptance_criteria: ['交付正文'],
      max_attempts: 1,
      token_budget: 500
    };
    const report = '<article>交付的正文</article>';
    const engine = await openCoordinator({
      dir,
      members,
      plan: async () => ({value: {tasks: [first, second]}, usage: 30}),
      execute: async ({task, member, dependencies, feedback}) => {
        calls++;
        if (task.id === 'outline' && task.attempts === 1) await release.promise;
        if (task.id === 'outline' && task.attempts === 2) assert.equal(feedback, '请增加一个论点');
        if (task.id === 'report') assert.match(dependencies[0].artifact, /修订/);
        return {
          value: task.id === 'report' ? report : task.attempts === 1 ? '初稿' : '修订提纲',
          usage: 10,
          modelKey: member.modelKey
        };
      },
      check: async () => ({passed: true, reason: '格式正确'}),
      review: async ({task, member}) => ({
        value: {
          passed: task.id !== 'outline' || task.attempts === 2,
          reason: task.id === 'outline' && task.attempts === 1 ? '请增加一个论点' : '符合标准'
        },
        usage: 8,
        modelKey: member.modelKey
      })
    });
    const coordinator = coordinatorService({engine, members});
    coordinator.start();
    const env = {BUCKET: await localBucket(dir), OFFICE_LOCAL: true};
    for (const {id, name} of await members()) await callTool('office_register_agent', {agent_id: id, name}, env);
    const server = await startOfficeServer({stateDir: dir, env: {OFFICE_PORT: '0'}, coordinator});
    let browser;
    t.after(async () => {
      release.resolve();
      await browser?.close();
      await coordinator.close();
      await server.close();
      await fs.rm(dir, {recursive: true, force: true});
    });
    browser = await launchOfficeBrowser();
    const page = await browser.newPage({viewport: {width: 1200, height: 800}});
    page.setDefaultTimeout(15000);
    await page.goto(server.url);
    await page.getByRole('button', {name: '打开目标与流程'}).click();
    // The engine accepted the first POST, but the browser never received its acknowledgement.
    let dropped = false;
    await page.route('**/api/coordinator/goals', async route => {
      if (!dropped && route.request().method() === 'POST') {
        dropped = true;
        assert.equal((await route.fetch()).status(), 201);
        await route.abort();
      } else await route.continue();
    });
    await page.getByLabel('一句话目标').fill('准备一份内部摘要');
    await page.getByRole('button', {name: '生成计划'}).click();
    await page.locator('#coordinator-action-error').waitFor();
    assert.equal(await page.getByLabel('一句话目标').inputValue(), '准备一份内部摘要');
    await page.getByRole('button', {name: '生成计划'}).click();
    const panel = page.locator('#panel-coordinator');
    await panel.getByText('待批准计划', {exact: true}).waitFor();
    assert.equal(calls, 0);
    assert.equal((await engine.list()).length, 1);
    await panel.getByText('查看计划 JSON', {exact: true}).click();
    await panel.locator('pre').filter({hasText: 'acceptance_criteria'}).waitFor();
    await panel.getByRole('button', {name: 'outline', exact: true}).click();
    await panel.getByText('有两个论点', {exact: true}).waitFor();
    await panel.getByRole('button', {name: '批准计划并执行'}).click();
    await page
      .locator('#work-strip')
      .getByText(/执行目标任务/)
      .waitFor({state: 'attached'});
    release.resolve();
    await panel.getByText('待终验', {exact: true}).waitFor();
    assert.equal(calls, 3);
    await panel.getByText('最终交付物', {exact: true}).waitFor();
    assert.equal(await panel.locator('.coordinator-delivery pre').innerText(), report);
    assert.equal(await panel.locator('.coordinator-delivery article').count(), 0);
    const review = panel.locator('details[data-key="records:outline"]');
    await review.locator('summary').first().click();
    await review.getByText(/第 1 次/).click();
    await review.getByText('请增加一个论点', {exact: true}).waitFor();
    const link = panel.getByRole('link', {name: /下载交付文件/});
    const download = await page.request.get(await link.getAttribute('href').then(p => new URL(p, server.url).href));
    assert.equal(download.status(), 200);
    assert.match(await download.text(), /<article>交付的正文<\/article>/);
    await panel.getByRole('button', {name: '验收并交付'}).click();
    await panel.getByText('已交付', {exact: true}).waitFor();
    const [saved] = await engine.list();
    assert.equal(saved.status, 'delivered');
    assert.equal(saved.tasks[0].review_model, 'critic-model');
    assert.deepEqual((await callTool('office_get_state', {}, env)).tasks, []);
    await page.setViewportSize({width: 390, height: 844});
    await page.reload();
    await page.getByRole('button', {name: '打开目标与流程'}).click();
    await panel.getByText('已交付', {exact: true}).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.locator('#close-visual').click();
    await page.goto(server.url + '/?demo=1');
    await page.getByRole('button', {name: '打开目标与流程'}).click();
    await panel.getByText('已交付', {exact: true}).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /演示/);
  }
);

test(
  'With fewer than two models the goal form explains what is missing, keeps the draft and re-enables after members change',
  {timeout: 60000},
  async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-coordinator-ready-ui-'));
    const pi = {id: 'pi-local', name: 'Pi', modelKey: 'office-9b'};
    const critic = {id: 'critic', name: '审校', modelKey: 'critic-model'};
    let roster = [pi, critic];
    const members = async () => roster;
    const never = async () => assert.fail('no model call in this test');
    const engine = await openCoordinator({dir, members, plan: never, execute: never, review: never, check: never});
    // A record saved before the second model left keeps showing exactly as it was.
    await engine.create({goal: '旧目标', token_budget: 8000});
    roster = [pi];
    await engine.tick();
    assert.equal((await engine.list())[0].status, 'needs_attention');
    const coordinator = coordinatorService({engine, members});
    const server = await startOfficeServer({stateDir: dir, env: {OFFICE_PORT: '0'}, coordinator});
    let browser;
    t.after(async () => {
      await browser?.close();
      await coordinator.close();
      await server.close();
      await fs.rm(dir, {recursive: true, force: true});
    });
    browser = await launchOfficeBrowser();
    const page = await browser.newPage({viewport: {width: 1200, height: 800}});
    page.setDefaultTimeout(15000);
    await page.goto(server.url);
    await page.getByRole('button', {name: '打开目标与流程'}).click();
    const panel = page.locator('#panel-coordinator');
    await panel.locator('.coordinator-status[data-state="needs_attention"]').waitFor();
    await panel.getByText('请配置使用不同模型的执行成员和独立验收成员。', {exact: true}).waitFor();
    await panel.getByText(/尚未生成有效计划/).waitFor();
    await panel.locator('#coordinator-new > summary').click();
    const note = panel.locator('#coordinator-readiness');
    await note.waitFor();
    assert.equal(
      await note.innerText(),
      '需要至少两位已连接、使用不同模型的成员：一位执行，一位独立验收。现在可用的模型：1 种。可点右上角「创建 Agent」添加成员。'
    );
    const submit = panel.getByRole('button', {name: '生成计划'});
    assert.equal(await submit.isDisabled(), true);
    const draft = panel.getByLabel('一句话目标');
    await draft.fill('等第二位成员加入后再规划');
    const refused = await page.request.post(server.url + '/api/coordinator/goals', {
      data: {goal: '绕过按钮', token_budget: 8000}
    });
    assert.equal(refused.status(), 409);
    assert.match((await refused.json()).error, /现在可用的模型：1 种/);
    assert.equal((await engine.list()).length, 1);
    // A second model joins; the next sync lifts the block without touching the draft.
    roster = [pi, critic];
    await note.waitFor({state: 'hidden'});
    assert.equal(await submit.isEnabled(), true);
    assert.equal(await draft.inputValue(), '等第二位成员加入后再规划');
    assert.equal(await panel.locator('.coordinator-status[data-state="needs_attention"]').count(), 1);
  }
);

test(
  'private chat approval opens the exact plan and downloads the result in the same conversation',
  {timeout: 60000},
  async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-chat-gate-'));
    const members = async () => [
      {id: 'writer', name: '写作', modelKey: 'model-a'},
      {id: 'critic', name: '校对', modelKey: 'model-b'}
    ];
    const engine = await openCoordinator({
      dir: path.join(dir, 'coordinator'),
      members,
      plan: async () => ({
        value: {
          tasks: [
            {
              id: 'draft',
              title: '撰写说明',
              agent: 'writer',
              depends_on: [],
              outward: true,
              acceptance_criteria: ['清晰易读'],
              checks: [],
              max_attempts: 1,
              token_budget: 1000
            }
          ]
        },
        usage: 1
      }),
      execute: async () => ({value: '测试专用交付文档', usage: 1}),
      check: async () => ({passed: true, reason: '检查通过'}),
      review: async () => ({value: {passed: true, reason: '校对完成'}, usage: 1})
    });
    const coordinator = coordinatorService({engine, members});
    const env = {BUCKET: await localBucket(dir), OFFICE_LOCAL: true};
    const officeCall = (name, args) => callTool(name, args, env);
    await officeCall('office_register_agent', {agent_id: 'harness', name: 'Harness'});
    const server = await startOfficeServer({
      stateDir: dir,
      env: {OFFICE_PORT: '0', OFFICE_HARNESS_DIR: dir},
      coordinator
    });
    const intake = createPrivateChatIntake({
      officeCall,
      coordinator: engine,
      saveGoalReply: server.saveGoalReply,
      legacyCheck: async () => '',
      baseUrl: () => server.url
    });
    let browser;
    t.after(async () => {
      await browser?.close();
      await intake.stop();
      await coordinator.close();
      await server.close();
      await fs.rm(dir, {recursive: true, force: true});
    });
    await engine.create({goal: '另一份待确认的计划', request_id: 'other', token_budget: 10000});
    const response = await fetch(server.url + '/api/chat', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({agentId: 'harness', requestId: 'from-chat', content: '为部署撰写一份说明'})
    });
    assert.equal(response.status, 201);
    await intake.start();
    await engine.tick();
    await intake.poll();
    const order = (await engine.list()).find(g => g.source === 'private_chat');
    assert.equal(order.status, 'awaiting_approval');
    coordinator.start();
    browser = await launchOfficeBrowser();
    const page = await browser.newPage({viewport: {width: 1200, height: 800}});
    page.setDefaultTimeout(12000);
    const chat = server.url + '/?agent=harness';
    await page.goto(chat);
    const log = page.locator('#message-log');
    const approval = log.getByRole('link', {name: '查看计划并批准'});
    await approval.waitFor();
    assert.equal(await approval.getAttribute('href'), '/?coordinator=' + order.id);
    assert.doesNotMatch(await log.innerText(), /http:\/\/127\.0\.0\.1/);
    await approval.click();
    const plan = page.locator('#panel-coordinator');
    await plan.getByRole('button', {name: '批准计划并执行'}).waitFor();
    assert.equal(await page.locator('#coordinator-picker').inputValue(), order.id);
    await plan.getByRole('button', {name: '批准计划并执行'}).click();
    await plan.getByText('待终验', {exact: true}).waitFor();
    await intake.poll();
    await page.goto(chat);
    const link = log.getByRole('link', {name: '下载私聊成果'});
    await link.waitFor();
    assert.equal(await log.locator('.message.agent').count(), 1);
    const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
    assert.match(await fs.readFile(await download.path(), 'utf8'), /测试专用交付文档/);
    assert.deepEqual((await officeCall('office_get_channel_messages', {agent_id: 'harness'})).messages, []);
    await page.goto(server.url + '/?coordinator=missing-record');
    await plan.getByText(/没有找到指定目标/).waitFor();
    assert.equal(await plan.getByRole('button', {name: '批准计划并执行'}).count(), 0);
  }
);
