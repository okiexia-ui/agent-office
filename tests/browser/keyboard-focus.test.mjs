import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {localBucket} from '../../scripts/local-bucket.mjs';
import {startOfficeServer} from '../../scripts/dev.mjs';
import {openOfficeMemory} from '../../scripts/office-memory.mjs';
import {callTool} from '../../worker/index.js';

test(
  'syncing keeps keyboard focus in the member list and the messages already on screen',
  {timeout: 40000},
  async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-render-stability-'));
    const env = {BUCKET: await localBucket(dir), OFFICE_LOCAL: true, PI_OFFICE: true};
    await callTool('office_register_agent', {agent_id: 'writer', name: '产品编辑', model: 'API', role: '写文档'}, env);
    await callTool('office_register_agent', {agent_id: 'review', name: '代码审校', model: 'Claude', role: '审校'}, env);
    await callTool(
      'office_post_channel_message',
      {agent_id: 'writer', request_id: 'first', content: '第一条消息'},
      env
    );
    const server = await startOfficeServer({
      stateDir: dir,
      env: {OFFICE_PORT: '0', OFFICE_PI_LOCAL: '1'},
      studioFetch: () => Response.json({agents: [], connections: []})
    });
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
    const page = await browser.newPage({viewport: {width: 1140, height: 740}});
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(server.url + '/');
    const first = page.locator('.message').filter({hasText: '第一条消息'});
    await first.waitFor();
    const office = (tool, args) =>
      fetch(server.url + '/mcp', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: tool, arguments: args}})
      });

    // Tag the elements on screen with a property, which leaves their markup alone; a rewrite would
    // replace them with untagged copies.
    const row = page.locator('.conversation-row[data-agent="review"]');
    await row.focus();
    await first.evaluate(node => (node.probe = 'kept'));
    // A member goes online and busy, then a new message arrives: the member list changes.
    await office('office_heartbeat', {agent_id: 'writer', status: 'working'});
    await page.locator('.conversation-row[data-agent="writer"] .online-dot:not(.away)').waitFor();
    await office('office_post_channel_message', {agent_id: 'review', request_id: 'second', content: '第二条消息'});
    await page.locator('.message').filter({hasText: '第二条消息'}).waitFor();
    const focusedMember = () => page.evaluate(() => document.activeElement?.dataset?.agent);
    assert.equal(await focusedMember(), 'review', 'keyboard focus followed the rebuilt member row');
    assert.equal(await first.evaluate(node => node.probe), 'kept', 'the earlier message was not rebuilt');
    assert.deepEqual(
      await page
        .locator('#message-log .message')
        .evaluateAll(nodes => nodes.map(n => n.textContent.includes('第二条消息'))),
      [false, true],
      'messages stay in order'
    );

    // With nothing new, two regular syncs leave the member list and messages untouched.
    await row.evaluate(node => (node.probe = 'kept'));
    await page.waitForTimeout(8500);
    assert.equal(await row.evaluate(node => node.probe), 'kept', 'the member row was not rebuilt');
    assert.equal(await first.evaluate(node => node.probe), 'kept', 'the earlier message was not rebuilt');
    assert.equal(await focusedMember(), 'review');
    assert.deepEqual(errors, []);
  }
);

async function openOffice(t, {memory = false} = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-keyboard-focus-'));
  const env = {BUCKET: await localBucket(dir), OFFICE_LOCAL: true, PI_OFFICE: true};
  await callTool('office_register_agent', {agent_id: 'writer', name: '产品编辑', model: 'API'}, env);
  const notes = memory ? openOfficeMemory({dir}) : undefined;
  const server = await startOfficeServer({
    stateDir: dir,
    env: {OFFICE_PORT: '0', OFFICE_PI_LOCAL: '1'},
    studioFetch: () => Response.json({agents: [], connections: []}),
    memory: notes
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.close();
    notes?.close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-swiftshader']
  });
  const page = await browser.newPage({viewport: {width: 1140, height: 740}});
  page.setDefaultTimeout(12000);
  await page.goto(server.url + '/');
  await page.getByRole('heading', {name: '办公室群聊'}).waitFor();
  return page;
}
const focused = page =>
  page.evaluate(() => document.activeElement?.closest('[id]')?.id || document.activeElement?.localName);

test('the create-member form takes keyboard focus and gives it back', {timeout: 30000}, async t => {
  const page = await openOffice(t);
  await page.locator('#connect-button').focus();
  await page.keyboard.press('Enter');
  const field = page.locator('#member-settings input:visible').first();
  await field.waitFor();
  assert.equal(await field.evaluate(node => node === document.activeElement), true, 'the first field has focus');
  await page.locator('#cancel-create').focus();
  await page.keyboard.press('Enter');
  await page.locator('#create-navigation').waitFor({state: 'hidden'});
  assert.equal(await focused(page), 'connect-button');
});

test('the team memory drawer takes keyboard focus and gives it back', {timeout: 30000}, async t => {
  const page = await openOffice(t, {memory: true});
  await page.locator('.office-options summary').click();
  await page.locator('#open-memory-drawer').click();
  await page.locator('#memory-drawer').waitFor();
  assert.equal(
    await page.evaluate(() => document.querySelector('#memory-drawer').contains(document.activeElement)),
    true,
    'focus moved into the drawer'
  );
  assert.equal(await page.evaluate(() => document.activeElement.localName), 'input');
  await page.keyboard.press('Escape');
  await page.locator('#memory-drawer').waitFor({state: 'hidden'});
  assert.equal(
    await page.evaluate(() => document.activeElement === document.querySelector('.office-options summary')),
    true,
    'focus returned to the menu button'
  );
});
