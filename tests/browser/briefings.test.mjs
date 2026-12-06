import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {startOfficeServer} from '../../scripts/dev.mjs';
import {localBucket} from '../../scripts/local-bucket.mjs';
import {callTool} from '../../worker/index.js';

test('workbench schedules an edition and recovers delivery against the approved draft', {timeout: 60000}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-briefing-ui-'));
  const env = {BUCKET: await localBucket(dir), OFFICE_LOCAL: true};
  for (const id of ['kimi', 'writer', 'chatgpt', 'hermes'])
    await callTool('office_register_agent', {agent_id: id, name: id}, env);
  const server = await startOfficeServer({stateDir: dir, env: {OFFICE_PORT: '0'}});
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-swiftshader']
  });
  const page = await browser.newPage({viewport: {width: 1200, height: 800}});
  page.setDefaultTimeout(15000);
  await page.goto(server.url);
  await page.locator('#expand-results').click();
  await page.getByRole('tab', {name: '目标与流程', exact: true}).click();
  await page.getByRole('tab', {name: '每日晨报', exact: true, selected: true}).waitFor();
  await page.getByText('还没有已排期的晨报。').waitFor();
  await page.getByRole('button', {name: '排一期晨报'}).click();
  const date = '2026-12-02';
  await page.getByLabel('期号日期').fill(date);
  await page.getByLabel('投递截止').fill('2020-12-02T08:00');
  await page.getByRole('button', {name: '创建并分派选题'}).click();
  const card = page.locator('.briefing-card');
  await card.getByText('选题中', {exact: true}).waitFor();
  const read = async () => (await callTool('office_list_briefings', {date}, env)).briefings[0];
  const change = async (action, agent_id, fields) =>
    callTool(
      'office_update_briefing',
      {action, agent_id, date, request_id: crypto.randomUUID(), task_id: (await read()).taskId, ...fields},
      env
    );
  await change('sources', 'kimi', {sources: [{title: '样本新闻', url: 'https://example.org/news'}]});
  await change('draft', 'writer', {content: '已校对的样本稿件'});
  await change('approve', 'chatgpt', {version: 1, note: '核对了样本来源'});
  await change('fail', 'hermes', {note: '渠道暂时离线'});
  await card.getByText('投递失败 · 渠道暂时离线', {exact: true}).waitFor();
  await card.getByRole('button', {name: '重新分派投递'}).click();
  await card.getByText('待投递', {exact: true}).waitFor();
  assert.equal((await read()).drafts.length, 1);
  await change('deliver', 'hermes', {version: 1, receipt: 'test-receipt-18'});
  await card.getByText(/投递回执 · test-receipt-18/).waitFor();
  await card.getByText('来源、稿件与执行记录').click();
  assert.equal(await card.getByRole('link', {name: '样本新闻'}).getAttribute('href'), 'https://example.org/news');
  await card.getByText(/第 1 版 · writer ·/).click();
  await card.getByText('已校对的样本稿件').waitFor();
  assert.match(await page.locator('#briefing-rate').innerText(), /0%/);
});
