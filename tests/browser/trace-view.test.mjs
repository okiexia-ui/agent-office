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
