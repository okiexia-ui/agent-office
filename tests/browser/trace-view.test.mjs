import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {startOfficeServer} from '../../scripts/dev.mjs';

test('顶部打开链路额度，回放交接、打开轮次和成果，切换后台或关闭后停止轮询', {timeout: 45000}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-monitor-ui-'));
  const server = await startOfficeServer({stateDir: dir, env: {OFFICE_PORT: '0', OFFICE_HARNESS_DIR: dir}});
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-swiftshader']
  });
  t.after(async () => {
    await browser.close();
    await server.close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  const page = await browser.newPage();
  const row = {
    id: 'coding-1',
    kind: 'coding',
    title: '团队编程记录',
    status: 'done',
    sessionId: 'session-1',
    turnId: 'turn-1',
    steps: [
      {from: [], to: 'claude', label: '规划', status: 'completed'},
      {from: ['codex'], to: 'agy', label: '只读审核', status: 'completed'}
    ]
  };
  let reads = 0;
  await page.route('**/api/local/trace', route => {
    reads++;
    return route.fulfill({
      json: {
        rows: [row, {id: 'private', kind: 'task', title: '私聊派单', status: 'done', steps: [], visualId: 'result-1'}],
        notes: []
      }
    });
  });
  await page.route('**/api/local/quota', route =>
    route.fulfill({
      json: {
        providers: [
          {
            id: 'claude',
            name: 'Claude',
            source: 'CodexBar',
            quota: {
              windows: [{label: '5 小时', usedPercent: 62}],
              stale: true,
              asOf: Date.now() - 61000,
              note: '查询超时。'
            },
            today: {total: 1200}
          },
          {id: 'codex', name: 'Codex', source: 'CodexBar', quota: {note: '未取得账户额度。'}, today: {}},
          {id: 'agy', name: 'Antigravity', source: 'Antigravity CLI', quota: {note: '未安装 agy。'}, today: {}}
        ]
      }
    })
  );
  await page.clock.install();
  await page.goto(server.url);
  await page.getByRole('button', {name: '链路与额度', exact: true}).click();
  const view = page.getByRole('dialog', {name: '链路与额度'});
  await view.getByText(/执行中 0 \/ 3/).waitFor();
  await view.getByText('执行位设置', {exact: true}).click();
  await view.getByLabel('执行位总数').fill('4');
  await view.getByLabel('重型编程上限').fill('1');
  await view.getByRole('button', {name: '保存设置'}).click();
  await view.getByText(/执行中 0 \/ 4（重型编程 0 \/ 1）/).waitFor();
  await view.getByText('上次成功', {exact: false}).waitFor();
  assert.match(await view.innerText(), /今日 Token · 1,200/);
  await view.getByText('未安装 agy。').waitFor();
  await view.getByRole('button', {name: '回放'}).click();
  await view.getByText('Codex → Antigravity').waitFor();
  assert.match(await view.getByRole('link', {name: '查看代码'}).getAttribute('href'), /task=session-1&turn=turn-1/);
  await view.getByRole('combobox').selectOption('private');
  assert.match(await view.getByRole('link', {name: '查看成果'}).getAttribute('href'), /visual=result-1/);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', {configurable: true, value: true});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const before = reads;
  await page.clock.fastForward(16000);
  assert.equal(reads, before);
  const resumed = page.waitForResponse(r => r.url().endsWith('/api/local/trace'));
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await resumed;
  assert.equal(reads, before + 1);
  await view.getByRole('button', {name: '关闭链路与额度'}).click();
  await view.waitFor({state: 'hidden'});
  const atClose = reads;
  await page.clock.fastForward(31000);
  assert.equal(reads, atClose);
});

test('20 条任务优先显示待确认步骤，窄屏保留额度和队列操作，刷新不覆盖手动选择', {timeout: 45000}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-queue-'));
  const server = await startOfficeServer({stateDir: dir, env: {OFFICE_PORT: '0', OFFICE_HARNESS_DIR: dir}});
  t.after(async () => {
    await server.close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-swiftshader']
  });
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 1366, height: 768}});
  const jobs = Array.from({length: 20}, (_, i) => ({
    id: 'item_' + i,
    title: i === 19 ? '交付本周项目简报' : '整理材料 ' + (i + 1),
    state: i === 19 ? 'confirmation' : i < 3 ? 'running' : 'queued',
    quota: '可用',
    traceId: 'task-item_' + i,
    reason: i === 19 ? '未找到交付回执，请先核对原会话。' : ''
  }));
  const rows = jobs.map(({title, traceId}, i) => ({
    kind: 'task',
    id: traceId,
    title,
    status: i === 19 ? 'blocked' : 'queued',
    steps: [
      {label: '梳理需求', from: [], to: 'claude', status: 'completed'},
      {label: '整理资料', from: ['claude'], to: 'agy', status: 'completed'},
      {label: '核对交付回执', from: ['agy'], to: 'claude', status: i === 19 ? 'blocked' : 'queued'}
    ]
  }));
  let deepReads = 0;
  await page.route('**/api/local/trace*', route => {
    const deep = new URL(route.request().url()).searchParams.get('task') === 'item_10';
    if (deep) deepReads++;
    return route.fulfill({json: {rows: deep ? rows : rows.filter(r => r.id !== 'task-item_10'), notes: []}});
  });
  await page.route('**/api/local/scheduler', route =>
    route.fulfill({
      json: {
        running: 3,
        queued: 16,
        held: 0,
        confirmation: 1,
        coding: 1,
        settings: {slots: 3, codingSlots: 2},
        tasks: jobs
      }
    })
  );
  await page.route('**/api/local/quota', route =>
    route.fulfill({
      json: {
        providers: ['Claude', 'Codex', 'Antigravity'].map((name, i) => ({
          name,
          id: ['claude', 'codex', 'agy'][i],
          source: '本机 CLI',
          quota: {windows: [{label: '5 小时', usedPercent: [20, 31, 42][i]}], asOf: Date.now() - 61000, stale: i === 1},
          today: {total: [12000, 6400, 3800][i]}
        }))
      }
    })
  );
  await page.clock.install();
  await page.goto(server.url);
  const view = page.getByRole('dialog', {name: '链路与额度'});
  await page.getByRole('button', {name: '链路与额度', exact: true}).click();
  await view.getByText('核对交付回执', {exact: true}).waitFor();
  await view.getByText(/上次成功/).waitFor();
  const picker = view.getByRole('combobox');
  assert.equal(await picker.inputValue(), 'task-item_19');
  assert.equal(await view.locator('#trace-slot-holds li').count(), 20);
  assert.equal(await view.locator('#trace-queue').evaluate(n => n.open), false);
  for (const [width, height] of [
    [1366, 768],
    [390, 844],
    [320, 640]
  ]) {
    await page.setViewportSize({width, height});
    const sizes = await view.evaluate(d => ({
      clip: d.scrollWidth - d.clientWidth,
      bottom: d.getBoundingClientRect().bottom,
      action: d.querySelector('#trace-attention button').getBoundingClientRect().bottom,
      steps: d.querySelector('.trace-controls').getBoundingClientRect().bottom,
      stale: d.querySelector('.trace-warning').getBoundingClientRect().bottom
    }));
    assert.ok(sizes.clip <= 1, JSON.stringify({width, sizes}));
    assert.ok(Math.max(sizes.action, sizes.steps) < sizes.bottom, JSON.stringify({width, sizes}));
    if (width >= 390) assert.ok(sizes.stale < sizes.bottom, JSON.stringify({width, sizes}));
  }
  await picker.selectOption('task-item_0');
  await view.getByRole('button', {name: '查看执行步骤'}).click();
  assert.equal(await picker.inputValue(), 'task-item_19');
  assert.match(await view.locator('.trace-step').innerText(), /第 3 \/ 3 步/);
  await view.locator('#trace-queue-label').click();
  await view.locator('#trace-slot-holds button[data-trace="task-item_10"]').click();
  await page.waitForFunction(() => document.querySelector('#trace-select').value === 'task-item_10');
  await view.getByRole('button', {name: '上一步'}).click();
  const read = page.waitForResponse(r => r.url().includes('/api/local/trace?task=item_10'));
  await page.clock.fastForward(16000);
  await read;
  assert.ok(deepReads >= 2);
  assert.equal(await picker.inputValue(), 'task-item_10');
  assert.match(await view.locator('.trace-step').innerText(), /第 2 \/ 3 步/);
});
