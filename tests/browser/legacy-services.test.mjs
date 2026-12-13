import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {startOfficeServer} from '../../scripts/dev.mjs';

test('workbench shows instructions for detected Harness services and clears the notice on a clean start', async t => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'legacy-services-ui-'));
  const env = {OFFICE_PORT: '0'};
  let browser, server;
  t.after(async () => {
    await browser?.close();
    await server?.close();
    await rm(stateDir, {recursive: true, force: true});
  });
  browser = await chromium.launch({executablePath: process.env.CHROMIUM_EXECUTABLE_PATH});
  const page = await browser.newPage();
  await page.route('**/embed.html', route => route.fulfill({contentType: 'text/html', body: '<!doctype html>'}));
  page.setDefaultTimeout(5000);
  const notice = page.locator('#legacy-services-notice');
  const harness = {label: 'local.agent-office.harness', loaded: true, plist: false};
  const monitor = {label: 'local.agent-office.harness.monitor', loaded: false, plist: true};
  for (const legacyServices of [[harness, monitor], [monitor], []]) {
    server = await startOfficeServer({stateDir, env, legacyServices});
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/sync' && response.ok()),
      page.goto(server.url)
    ]);
    assert.equal(await notice.isVisible(), legacyServices.length > 0);
    if (legacyServices.length) {
      const visible = await notice.innerText();
      assert.match(visible, /旧监控面板已安装.*python3 monitor_service.py disable/);
      assert.equal(visible.includes('旧自动接单已加载'), legacyServices.includes(harness));
      assert.equal(visible.includes('停用自动接单.command'), legacyServices.includes(harness));
      if (legacyServices.includes(harness)) {
        await notice.getByText('原 plist 缺失时，手动停用').click();
        assert.ok((await notice.innerText()).includes('launchctl bootout gui/$(id -u)/local.agent-office.harness'));
      }
    }
    await page.goto('about:blank');
    await server.close();
    server = null;
  }
});
