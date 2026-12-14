import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {startOfficeServer} from '../../scripts/dev.mjs';
import {openOfficeMemory} from '../../scripts/office-memory.mjs';
import {archiveEntryFor} from '../../scripts/task-archive.mjs';
import {seedState} from '../../worker/index.js';

test('任务面板检索看板和归档任务，筛选后可回放归档任务并打开成果', {timeout: 60000}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-task-history-'));
  const memory = openOfficeMemory({dir});
  const state = {
    ...seedState(),
    agents: [{id: 'hermes', name: 'Hermes', model: 'Hermes', role: '写手', status: 'resting', completed: 1}],
    tasks: [
      {
        id: 'task_live',
        requestId: 'live',
        title: '编写周报',
        description: '本周进展',
        agentId: 'hermes',
        progress: 0,
        priority: 'normal',
        status: 'queued',
        created: Date.now()
      }
    ]
  };
  const archived = {
    id: 'task_old',
    requestId: 'hf_msg_old',
    title: '市场调研报告',
    description: '整理竞品价格',
    agentId: 'hermes',
    progress: 100,
    priority: 'normal',
    status: 'done',
    result: '调研完成',
    created: Date.now() - 86400000,
    completedAt: Date.now() - 3600000
  };
  memory.taskArchive.put([
    archiveEntryFor(
      {
        ...state,
        tasks: [archived],
        visuals: [{id: 'visual-old', taskId: 'task_old', title: '调研结论', kind: 'document'}],
        steps: [{id: 's1', taskId: 'task_old', title: '收集竞品数据', status: 'completed', agentName: 'Hermes'}]
      },
      archived
    )
  ]);
  await fs.writeFile(path.join(dir, 'state.json'), JSON.stringify(state));
  const server = await startOfficeServer({stateDir: dir, memory, env: {OFFICE_PORT: '0', OFFICE_HARNESS_DIR: dir}});
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-swiftshader']
  });
  t.after(async () => {
    await browser.close();
    await server.close();
    memory.close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  const page = await browser.newPage();
  await page.route('**/api/local/quota', route => route.fulfill({json: {providers: []}}));
  await page.goto(server.url + '/?tasks=1');
  const history = page.getByRole('region', {name: '任务历史与检索'});
  await history.getByText('市场调研报告').waitFor();
  await history.getByText('编写周报').waitFor();
  assert.match(await history.innerText(), /共 2 项（看板 1 项，归档 1 项）/);

  await history.getByRole('searchbox', {name: '搜索任务（含已归档）'}).fill('竞品');
  await history.getByText('共 1 项', {exact: false}).waitFor();
  assert.equal(await history.getByText('编写周报').count(), 0);
  await history.getByRole('searchbox').fill('');
  await history.getByRole('combobox', {name: '全部状态'}).selectOption('queued');
  await history.getByText('共 1 项', {exact: false}).waitFor();
  await history.getByText('编写周报').waitFor();
  await history.getByRole('combobox', {name: '全部状态'}).selectOption('');
  await history.getByRole('combobox', {name: '全部来源'}).selectOption('private_chat');
  await history.getByText('共 1 项', {exact: false}).waitFor();

  const item = history.locator('article', {hasText: '市场调研报告'});
  await item.getByText('已归档').waitFor();
  assert.match(await item.getByRole('link', {name: '查看成果'}).getAttribute('href'), /visual=visual-old/);
  await item.getByRole('button', {name: '回放'}).click();
  const view = page.getByRole('dialog', {name: '链路与额度'});
  await view.getByText('收集竞品数据').waitFor();
  assert.equal(await view.getByRole('combobox').inputValue(), 'task-task_old');
  assert.match(await view.getByRole('link', {name: '查看成果'}).getAttribute('href'), /visual=visual-old/);
});
