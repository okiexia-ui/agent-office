import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {chromium} from 'playwright-core';
import worker from '../../dist/server/index.js';
import {callTool} from '../../worker/index.js';
import {MemoryBucket} from '../memory-bucket.mjs';

let browser;
before(async () => {
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-swiftshader']
  });
});
after(() => browser?.close());

async function office(t, serviceWorkers = 'block') {
  const env = {BUCKET: new MemoryBucket(), OFFICE_LOCAL: true};
  await callTool('office_heartbeat', {agent_id: 'hermes'}, env);
  const server = http.createServer(async (req, res) => {
    try {
      const init = {method: req.method, headers: req.headers};
      if (!['GET', 'HEAD'].includes(req.method)) Object.assign(init, {body: req, duplex: 'half'});
      const response = await worker.fetch(new Request(new URL(req.url, origin), init), env);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.destroy(error);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  function stopServer() {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    return closed;
  }
  t.after(stopServer);
  const context = await browser.newContext({serviceWorkers, viewport: {width: 1280, height: 800}});
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  return {env, origin, context, page, stopServer};
}

async function openLiveOffice(page, origin) {
  await page.goto(origin + '/office.html');
  await page.locator('#sync-pill.live').waitFor();
}
async function recruit(page, name) {
  await page.locator('#recruit-btn').click();
  await page.locator('#agent-name').fill(name);
  await page.locator('#recruit-form button[type=submit]').click();
}
const unavailable = {status: 503, json: {error: 'Temporary storage failure'}};
const stateResponse = (page, method, status) =>
  page.waitForResponse(
    response =>
      new URL(response.url()).pathname === '/api/state' &&
      response.request().method() === method &&
      response.status() === status
  );

test('An idle office reconnects after a failed poll and can dispatch a task', async t => {
  const {page, origin} = await office(t);
  await openLiveOffice(page, origin);
  let failing = true;
  await page.route('**/api/state', route => (failing ? route.fulfill(unavailable) : route.continue()));
  await page.locator('#refresh-btn').click();
  await page.locator('#sync-pill.down').waitFor();
  failing = false;
  const [reconnected] = await Promise.all([stateResponse(page, 'GET', 200), page.locator('#refresh-btn').click()]);
  assert.equal(await reconnected.request().headerValue('if-none-match'), null);
  await page.locator('#sync-pill.live').waitFor();
  await page.locator('.new-task-trigger:visible').first().click();
  await page.locator('#task-dialog[open]').waitFor();
});

test('an occupied legacy desk shows the queue and dispatches to its owner', async t => {
  const {page, origin, env} = await office(t);
  const agent = {agent_id: 'hermes'};
  const create = async (request_id, title, priority = 'normal') =>
    (await callTool('office_create_task', {...agent, request_id, title, priority}, env)).task;
  const review = await create('review-me', '检查首稿');
  await callTool('office_claim_task', agent, env);
  await callTool('office_update_task', {...agent, task_id: review.id, status: 'reviewing'}, env);
  await create('current', '撰写续稿');
  await callTool('office_claim_task', agent, env);
  await create('later', '常规任务');
  await create('urgent', '紧急任务', 'high');
  await openLiveOffice(page, origin);
  await page.locator('#desks-btn').click();
  await page.locator('#desk-map button').filter({hasText: 'Hermes'}).click();
  const summary = page.locator('#desk-task-summary');
  for (const title of ['撰写续稿', '紧急任务', '检查首稿']) await summary.getByText(title).waitFor();
  await page.locator('#desk-assign').click();
  assert.equal(await page.locator('#task-agent').inputValue(), 'hermes');
  await page.locator('#task-title').fill('下一次排队');
  await Promise.all([stateResponse(page, 'PUT', 200), page.locator('#task-form button[type=submit]').click()]);
  const state = JSON.parse(env.BUCKET.value);
  assert.equal(state.tasks.find(t => t.title === '下一次排队').status, 'queued');
  assert.equal(state.tasks.filter(t => t.status === 'active').length, 1);
});

test('a managed delivery task opens its briefing from the legacy board', async t => {
  const {page, origin, env} = await office(t);
  await callTool('office_register_agent', {agent_id: 'reviewer', name: '审校'}, env);
  const date = '2026-12-02';
  const {briefing} = await callTool(
    'office_update_briefing',
    {
      date,
      action: 'create',
      agent_id: 'hermes',
      request_id: 'create-edition',
      deadline: Date.now() + 60000,
      roles: {researcher: 'hermes', writer: 'hermes', reviewer: 'reviewer', dispatcher: 'hermes'}
    },
    env
  );
  await openLiveOffice(page, origin);
  await page.locator('.view-link[data-view=tasks]').click();
  const card = page.locator(`[data-task-card="${briefing.taskId}"]`);
  const link = card.getByRole('link', {name: '查看本期晨报'});
  await link.waitFor();
  assert.equal(await card.locator('[data-task-action]').count(), 0);
  await link.click();
  await page.getByRole('tab', {name: '晨报', selected: true}).waitFor();
  await page.locator('#briefing-list details[open][data-date="2026-12-02"]').waitFor();
});

test('A rejected recruit rolls back while offline and stays out of the next successful save', async t => {
  const {page, origin, env} = await office(t);
  await openLiveOffice(page, origin);
  await page.locator('.view-link[data-view=members]').click();
  let rejectWrites = true,
    rejectReads = false;
  await page.route('**/api/state', route => {
    if (route.request().method() === 'PUT' && rejectWrites) {
      rejectReads = true;
      return route.fulfill(unavailable);
    }
    return rejectReads ? route.fulfill(unavailable) : route.continue();
  });
  await recruit(page, 'Failed recruit');
  await page.locator('#sync-pill.down').waitFor();
  assert.equal(await page.locator('#nav-member-count').textContent(), '1');
  assert.deepEqual(
    JSON.parse(env.BUCKET.value).agents.map(a => a.name),
    ['Hermes']
  );
  rejectReads = rejectWrites = false;
  await page.locator('#refresh-btn').click();
  await page.locator('#sync-pill.live').waitFor();
  await Promise.all([stateResponse(page, 'PUT', 200), recruit(page, 'Saved recruit')]);
  assert.deepEqual(
    JSON.parse(env.BUCKET.value).agents.map(a => a.name),
    ['Hermes', 'Saved recruit']
  );
});

test('a full roster renders 16 characters and a member without a desk can receive a task', async t => {
  const {page, origin, env} = await office(t);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  for (let n = 2; n < 32; n++) await callTool('office_register_agent', {agent_id: 'member-' + n}, env);
  await openLiveOffice(page, origin);
  await page.locator('#recruit-btn').click();
  assert.match(await page.locator('#agent-seat option:checked').textContent(), /未入座/);
  await page.locator('#agent-name').fill('第 32 位成员');
  const [saved] = await Promise.all([
    stateResponse(page, 'PUT', 200),
    page.locator('#recruit-form button[type=submit]').click()
  ]);
  const last = (await saved.json()).agents.at(-1);
  assert.equal(last.seatId, null);
  await page.locator('#recruit-btn').click();
  await page.locator('#toast').filter({hasText: '最多容纳 32 位成员'}).waitFor();
  assert.equal(await page.locator('#recruit-dialog').isVisible(), false);
  await page.locator('#desks-btn').click();
  assert.match(await page.locator('#desk-summary').textContent(), /16 个已分配 · 0 个空位/);
  assert.equal(await page.locator('#desk-map [data-desk]').count(), 16);
  await page.locator('[data-close="desks-dialog"]').click();
  const officeLabels = page.locator('#agent-labels [data-agent-id]');
  await officeLabels.nth(15).waitFor({state: 'attached'});
  assert.equal(await officeLabels.count(), 16);

  await page.goto(origin + '/');
  await page.locator('#conversations [data-agent="' + last.id + '"]').click();
  assert.equal(await page.locator('#conversations [data-agent]').count(), 32);
  const labels = page.frameLocator('#office-frame').locator('#agent-labels [data-agent-id]');
  await labels.nth(15).waitFor({state: 'attached'});
  assert.equal(await labels.count(), 16);
  assert.ok(!(await labels.evaluateAll(nodes => nodes.map(n => n.dataset.agentId))).includes(last.id));
  await page.locator('#assign-task').click();
  assert.equal(await page.locator('#task-agent').inputValue(), last.id);
  await page.locator('#task-title').fill('校验交付内容');
  await Promise.all([stateResponse(page, 'PUT', 200), page.locator('#task-submit').click()]);
  await page.reload();
  await page.locator('#conversation-title').filter({hasText: last.name}).waitFor();
  const [task] = JSON.parse(env.BUCKET.value).tasks;
  assert.equal(task.agentId, last.id);
  assert.equal(task.title, '校验交付内容');
  assert.deepEqual(errors, []);
});

test('A late poll cannot overwrite the outcome of a newer save', {timeout: 30000}, async t => {
  const {page, origin} = await office(t);
  await openLiveOffice(page, origin);
  await page.locator('.view-link[data-view=members]').click();
  let captured, release;
  const capturedRead = new Promise(resolve => {
    captured = resolve;
  });
  const finishRead = new Promise(resolve => {
    release = resolve;
  });
  await page.route('**/api/state', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const stale = await route.fetch({headers: {accept: 'application/json', 'if-none-match': ''}});
    captured();
    await finishRead;
    await route.fulfill({response: stale});
  });
  try {
    await page.locator('#refresh-btn').click();
    await capturedRead;
    await Promise.all([stateResponse(page, 'PUT', 200), recruit(page, 'New member')]);
    await page.locator('#sync-pill.live').waitFor();
    const delivered = stateResponse(page, 'GET', 200);
    release();
    await delivered;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.locator('#nav-member-count').textContent(), '2');
  } finally {
    release();
  }
});

test('Reloading a link to an older visual retains the selected result and its URL', async t => {
  const {page, origin, env} = await office(t);
  const publish = title =>
    callTool(
      'office_publish_visual',
      {
        agent_id: 'hermes',
        request_id: title,
        title,
        kind: 'document',
        content: title
      },
      env
    );
  const {visual} = await publish('First');
  await publish('Second');
  await page.goto(origin + '/');
  await page.locator('#visual-picker button').filter({hasText: 'First'}).click();
  const heading = page.locator('#visual-content .artifact-header h3');
  await heading.filter({hasText: 'First'}).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('visual'), visual.id);
  await page.reload();
  await heading.waitFor();
  assert.equal(await heading.textContent(), 'First');
  assert.equal(new URL(page.url()).searchParams.get('visual'), visual.id);
});

test('After a first visit the office and its 3D scene reopen offline; an unvisited page gets the offline notice', async t => {
  const {page, origin, context, stopServer} = await office(t, 'allow');
  await page.goto(origin + '/');
  await page.locator('#conversations [data-agent="hermes"]').waitFor();
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await context.setOffline(true);
  await stopServer();
  await page.reload();
  await page.locator('#sync-status').filter({hasText: '连接中断'}).waitFor();
  assert.equal(await page.locator('#conversation-title').textContent(), '办公室群聊');
  const scene = page.frameLocator('#office-frame');
  await scene.locator('#canvas-container canvas').waitFor();
  assert.equal(await scene.locator('#scene-loading').isHidden(), true);
  await page.goto(origin + '/office.html');
  assert.equal(await page.locator('h1').textContent(), '暂时连不上办公室');
});

test('A ?demo=1 link opens the live office on both pages', async t => {
  const {page, origin} = await office(t);
  await page.goto(origin + '/?demo=1');
  await page.locator('#conversations [data-agent="hermes"]').waitFor();
  assert.equal(await page.locator('#conversations [data-agent]').count(), 1);
  assert.match(await page.locator('#sync-status').textContent(), /^● /);
  assert.doesNotMatch(await page.locator('body').innerText(), /演示/);
  await page.goto(origin + '/office.html?demo=1');
  await page.locator('#sync-pill.live').waitFor();
  assert.deepEqual(await page.locator('#team-list [data-chat]').evaluateAll(rows => rows.map(r => r.dataset.chat)), [
    'hermes'
  ]);
  assert.doesNotMatch(await page.locator('body').innerText(), /演示/);
});
