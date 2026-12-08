import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {chromium} from 'playwright-core';
import {startOfficeServer} from '../../scripts/dev.mjs';

test('live coding seats open their project and the four shortcuts fit on small screens', {timeout: 45000}, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'office-coding-scene-'));
  const member = {
    id: 'harness',
    kind: 'coding',
    name: 'Harness 团队',
    role: '项目编程',
    model: 'Claude',
    enabled: true
  };
  const session = {
    id: 'live',
    agentId: 'harness',
    title: '检查项目',
    projectPath: '/project/app',
    engine: 'harness',
    status: 'running'
  };
  const task = {
    id: 'coding-turn',
    sessionId: session.id,
    title: session.title,
    updatedAt: Date.now() / 1000,
    owner: 'claude',
    status: 'active',
    steps: [{from: ['claude'], to: 'codex', kind: 'dispatch', label: '第 1 轮 · 编程', status: 'started'}]
  };
  const projects = {
    fetch(req) {
      if (new URL(req.url).pathname.endsWith('/live')) {
        const turn = {
          id: 'turn',
          status: task.status === 'active' ? 'running' : 'done',
          prompt: '检查项目',
          flow: task.steps,
          kind: 'harness'
        };
        return Response.json({session: {...session, turns: [turn]}});
      }
      return Response.json({
        member,
        workspaceRoot: '/project',
        sessions: [session],
        codingTasks: [task],
        harnessAvailable: true,
        codexAvailable: true
      });
    }
  };
  const server = await startOfficeServer({
    stateDir: dir,
    env: {OFFICE_PORT: '0', OFFICE_PI_LOCAL: '1'},
    studioFetch: () => Response.json({codingMembers: [member], agents: [], connections: []}),
    projects
  });
  let browser;
  t.after(async () => {
    await browser?.close();
    await server.close();
    await rm(dir, {recursive: true, force: true});
  });
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-swiftshader']
  });
  const page = await browser.newPage({viewport: {width: 1140, height: 800}});
  page.setDefaultTimeout(18000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.goto(server.url);
  const row = page.locator('.conversation-row[data-agent=harness]');
  await row.filter({hasText: '团队编程中'}).waitFor();
  await row.locator('.online-dot:not(.away)').waitFor();
  const room = page.frameLocator('#office-frame');
  const seat = room.locator('.agent-label[data-agent-id=harness-codex]');
  await seat.locator('.label-state').filter({hasText: '工作中'}).waitFor();
  await seat.click();
  await page.locator('#tb-title').filter({hasText: session.title}).waitFor();
  assert.equal(await page.locator('#tb-engine').inputValue(), 'harness');
  assert.equal(await page.locator('#member-tabs').isVisible(), false);
  assert.equal(await page.locator('#office-messages').isVisible(), false);
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event('office-project-change')));
  task.authWait = 'Codex';
  await refresh();
  await row.filter({hasText: '等待 Codex 登录'}).waitFor();
  await seat.locator('.label-state').filter({hasText: '等待登录'}).waitFor();
  delete task.authWait;
  task.status = 'done';
  session.status = 'idle';
  await refresh();
  await seat.waitFor({state: 'detached'});
  await row.locator('.online-dot.away').waitFor();
  for (const width of [390, 320]) {
    await page.setViewportSize({width, height: 800});
    const nav = page.locator('.office-quick-nav button');
    assert.equal(await nav.count(), 4);
    const fits = await page
      .locator('.office-heading')
      .evaluate(
        header =>
          header.scrollWidth <= header.clientWidth &&
          [...header.querySelectorAll('h2, button:not([hidden]), summary')].every(
            node => !node.offsetWidth || node.scrollWidth <= node.clientWidth
          )
      );
    assert.ok(fits, 'title and actions fit at ' + width);
  }
  assert.deepEqual(errors, []);
});
