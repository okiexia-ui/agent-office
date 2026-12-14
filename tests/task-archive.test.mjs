import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {callTool} from '../worker/index.js';
import {MAX_TASKS} from '../public/limits.js';
import {localBucket} from '../scripts/local-bucket.mjs';
import {openOfficeMemory} from '../scripts/office-memory.mjs';
import {openOfficeScheduler} from '../scripts/office-scheduler.mjs';
import {protectOfficeData} from '../scripts/office-backup.mjs';
import {createOfficeTrace} from '../scripts/office-trace.mjs';
import {reconcileOfficeDirs} from '../scripts/reconcile-office-data.mjs';
import {archiveEntryFor, archiveOverflow} from '../scripts/task-archive.mjs';
import {FINISHED_TASK_STATUSES, TASK_SOURCES, normalizeTaskRecord, taskSourceOf} from '../scripts/task-record.mjs';
import {createTaskSearch, parseTaskFilters} from '../scripts/task-search.mjs';
import {SCHEMA_VERSION} from '../worker/schema-version.js';

async function office(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-archive-'));
  const memory = openOfficeMemory({dir});
  t.after(async () => {
    memory.close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  const env = {BUCKET: await localBucket(dir), TASK_ARCHIVE: memory.taskArchive};
  const call = (name, args) => callTool(name, args, env);
  const state = async () => JSON.parse(await fs.readFile(path.join(dir, 'state.json'), 'utf8'));
  const search = createTaskSearch({stateDir: dir, archive: memory.taskArchive});
  return {dir, memory, env, call, state, search};
}

async function order(call, agent, n, extra = {}) {
  const {task} = await call('office_create_task', {
    agent_id: agent,
    request_id: 'r' + String(n).padStart(4, '0'),
    title: '订单 ' + n,
    description: '目标 ' + n,
    ...extra
  });
  return task;
}

async function finish(call, agent, taskId, result = '已完成') {
  const {task, lease} = await call('office_claim_task', {agent_id: agent, task_id: taskId});
  assert.equal(task?.id, taskId);
  await call('office_update_task', {agent_id: agent, task_id: taskId, lease_id: lease?.id, status: 'done', result});
}

test('the shared task record normalizes board cards and Coordinator nodes into one shape', () => {
  assert.deepEqual(TASK_SOURCES, ['private_chat', 'board', 'coordinator', 'coding']);
  assert.deepEqual(FINISHED_TASK_STATUSES, ['done', 'failed', 'cancelled']);
  const card = normalizeTaskRecord({
    id: 'task_a',
    requestId: 'hf_msg_1',
    title: '周报',
    description: '整理本周进展',
    agentId: 'harness',
    status: 'done',
    created: 1000,
    completedAt: 2000
  });
  assert.equal(card.goal, '整理本周进展');
  assert.equal(card.owner, 'harness');
  assert.equal(card.source, 'private_chat');
  assert.equal(card.progress, 100);
  assert.equal(card.finishedAt, 2_000_000);
  for (const key of [
    'goal',
    'preconditions',
    'deps',
    'owner',
    'acceptance',
    'budget',
    'attempts',
    'artifactVersion',
    'status',
    'source'
  ])
    assert.ok(Object.hasOwn(card, key), key);
  const node = normalizeTaskRecord({
    id: 't2',
    status: 'running',
    depends_on: ['t1'],
    acceptance_criteria: ['有数据来源'],
    token_budget: 5000,
    records: [{}, {}],
    source: 'goal'
  });
  assert.deepEqual(
    [node.status, node.deps, node.acceptance, node.budget, node.attempts, node.source],
    ['active', ['t1'], ['有数据来源'], {tokens: 5000, seconds: null}, 2, 'coordinator']
  );
  assert.equal(taskSourceOf({requestId: 'coord_x'}), 'coordinator');
  assert.equal(taskSourceOf({}), 'board');
  assert.equal(normalizeTaskRecord({status: 'canceled'}).status, 'cancelled');
  assert.equal(normalizeTaskRecord({status: 'weird'}).status, 'queued');
});

test('a leased task archived on completion still releases its dependents, including on a fresh scheduler', async t => {
  const {dir, env, call, state, search} = await office(t);
  await call('office_register_agent', {agent_id: 'writer', name: '写手'});
  const first = await order(call, 'writer', 1, {priority: 'urgent'});
  const board = await state();
  board.tasks = [
    first,
    ...Array.from({length: MAX_TASKS - 1}, (_, i) => ({
      ...first,
      id: 'next_' + i,
      requestId: 'next_' + i,
      priority: 'normal',
      deps: [first.id]
    }))
  ];
  await fs.writeFile(path.join(dir, 'state.json'), JSON.stringify(board));
  const startScheduler = name => {
    const scheduler = openOfficeScheduler({dir: path.join(dir, name)});
    env.OFFICE_SCHEDULER = scheduler;
    t.after(() => scheduler.close());
    return scheduler;
  };
  const scheduler = startScheduler('scheduler');
  await finish(call, 'writer', first.id);
  const archived = await search.lookup(first.id);
  assert.equal(archived.archived, true);
  assert.equal(scheduler.get('board/' + first.id).status, 'done');
  assert.equal(archived.priority, 'urgent');
  assert.equal(archived.artifactVersion, 1);
  assert.equal(archived.attempts, 1);
  await finish(call, 'writer', 'next_0');
  scheduler.close();
  // A migrated office can have an archived prerequisite before its first scheduler starts.
  startScheduler('fresh-scheduler');
  const {task} = await call('office_claim_task', {agent_id: 'writer', task_id: 'next_1'});
  assert.equal(task?.id, 'next_1');
});

test('201+ cumulative orders stay retrievable while the board never holds more than 200 cards', async t => {
  const {call, state, search, memory} = await office(t);
  await call('office_register_agent', {agent_id: 'writer', name: '写手'});
  const ids = [];
  let most = 0;
  for (let n = 1; n <= 260; n++) {
    const task = await order(call, 'writer', n);
    ids.push(task.id);
    if (n % 3) await finish(call, 'writer', task.id, '成果 ' + n);
    most = Math.max(most, (await state()).tasks.length);
  }
  assert.ok(most <= MAX_TASKS, 'board peaked at ' + most);
  const live = (await state()).tasks;
  assert.ok(memory.taskArchive.count() >= 60);
  assert.equal(live.length + memory.taskArchive.count(), 260);
  // Unfinished orders (every third one) are never archived and remain claimable.
  for (const [i, id] of ids.entries())
    if ((i + 1) % 3 === 0) assert.equal(live.find(task => task.id === id)?.status, 'queued', id);
  for (const id of ids) assert.ok(await search.lookup(id), id);
  const all = await search.search(parseTaskFilters(new URLSearchParams('limit=200')));
  assert.equal(all.total, 260);
  const page2 = await search.search(parseTaskFilters(new URLSearchParams('limit=200&offset=200')));
  assert.equal(new Set([...all.items, ...page2.items].map(item => item.id)).size, 260);
  const claimed = await call('office_claim_task', {agent_id: 'writer'});
  assert.equal(claimed.task.status, 'active');
});

test('a board full of unfinished work refuses new orders instead of archiving them', async t => {
  const {call, state, memory} = await office(t);
  await call('office_register_agent', {agent_id: 'a'});
  for (let n = 1; n <= MAX_TASKS; n++) await order(call, 'a', n);
  await assert.rejects(order(call, 'a', 999), /Task capacity is 200/);
  assert.equal((await state()).tasks.length, MAX_TASKS);
  assert.equal(memory.taskArchive.count(), 0);
  // Without an archive store the cap stays as it was, nothing moves.
  const s = {tasks: Array.from({length: MAX_TASKS}, (_, i) => ({id: 't' + i, status: 'done'}))};
  assert.deepEqual(archiveOverflow(s, null, MAX_TASKS), []);
});

test('an archived task keeps its outputs, steps and handoffs, and still replays', async t => {
  const {dir, call, memory, search} = await office(t);
  await call('office_register_agent', {agent_id: 'w', name: '写手'});
  await call('office_register_agent', {agent_id: 'r', name: '审核'});
  const first = await order(call, 'w', 1);
  await call('office_claim_task', {agent_id: 'w', task_id: first.id});
  await call('office_report_step', {
    agent_id: 'w',
    request_id: 's1',
    title: '收集资料',
    status: 'completed',
    task_id: first.id
  });
  const {visual} = await call('office_publish_visual', {
    agent_id: 'w',
    request_id: 'v1',
    title: '季度报告',
    kind: 'document',
    content: '# 季度报告',
    summary: '营收增长',
    task_id: first.id
  });
  await call('office_post_channel_message', {
    agent_id: 'w',
    request_id: 'c1',
    content: '请审核',
    mentions: ['r'],
    task_id: first.id
  });
  await call('office_update_task', {agent_id: 'w', task_id: first.id, status: 'done', result: '报告已交付'});
  for (let n = 2; n <= MAX_TASKS + 1; n++) await order(call, 'r', n);
  const archived = memory.taskArchive.get(first.id);
  assert.ok(archived, 'first finished card moved to the archive');
  assert.equal(archived.archived, true);
  assert.equal(archived.links.visuals[0].id, visual.id);
  assert.equal(archived.links.steps[0].title, '收集资料');
  assert.deepEqual(archived.links.handoffs[0].to, ['r']);
  assert.match(archived.outputs, /报告已交付[\s\S]*季度报告/);
  assert.equal(archived.card.result, '报告已交付');
  assert.equal((await search.lookup(first.id)).archived, true);

  const trace = createOfficeTrace({stateDir: dir, archive: memory.taskArchive, env: {OFFICE_HARNESS_DIR: dir}});
  const {rows} = await trace({taskId: first.id});
  const row = rows.find(r => r.id === 'task-' + first.id);
  assert.ok(row?.archived);
  assert.equal(row.visualId, visual.id);
  assert.deepEqual(
    row.steps.map(s => s.label),
    ['收集资料', '群聊交接']
  );
  // 「查看成果」 still opens the visual by its id.
  const shown = await call('office_get_visual', {visual_id: visual.id});
  assert.equal(shown.visual.taskId, first.id);
});

test('search covers live and archived tasks with status, source, member and date filters', async t => {
  const {call, search, env, memory} = await office(t);
  await call('office_register_agent', {agent_id: 'a', name: '甲'});
  await call('office_register_agent', {agent_id: 'b', name: '乙'});
  const chat = await order(call, 'a', 1, {title: '私聊 市场调研'});
  await call('office_update_task', {agent_id: 'a', task_id: chat.id, status: 'failed', result: '数据源不可用'});
  // Give the private-chat card its intake request id by archiving a hand-made entry.
  memory.taskArchive.put([
    {
      id: 'task_hf_msg_old',
      record: normalizeTaskRecord({
        id: 'task_hf_msg_old',
        requestId: 'hf_msg_old',
        title: '旧的私聊订单',
        description: '整理竞品价格',
        agentId: 'b',
        status: 'done',
        created: Date.parse('2026-01-05T10:00:00'),
        completedAt: Date.parse('2026-01-05T12:00:00')
      }),
      card: {id: 'task_hf_msg_old'},
      outputs: '价格表',
      links: {},
      archivedAt: Date.now()
    }
  ]);
  await order(call, 'b', 2, {title: '编写周报'});
  const run = async query => (await search.search(parseTaskFilters(new URLSearchParams(query)))).items.map(i => i.id);
  assert.deepEqual(await run('q=市场'), [chat.id]);
  assert.deepEqual(await run('q=价格表'), ['task_hf_msg_old']);
  assert.deepEqual(await run('q=竞品'), ['task_hf_msg_old']);
  assert.deepEqual(await run('q=不可用'), [chat.id]);
  assert.deepEqual(await run('status=failed'), [chat.id]);
  assert.deepEqual(await run('source=private_chat'), ['task_hf_msg_old']);
  assert.deepEqual((await run('member=b')).sort(), ['task_hf_msg_old', 'task_r0002']);
  assert.deepEqual(await run('from=2026-01-05&to=2026-01-05'), ['task_hf_msg_old']);
  assert.deepEqual(await run('to=2026-01-04'), []);
  assert.throws(() => parseTaskFilters(new URLSearchParams('status=nope')), /不支持的筛选条件/);
  assert.throws(() => parseTaskFilters(new URLSearchParams('from=5/1')), /YYYY-MM-DD/);

  const get = (url, init) => search.fetch(new Request('http://127.0.0.1' + url, init));
  const listed = await (await get('/api/local/tasks?q=周报')).json();
  assert.equal(listed.items[0].title, '编写周报');
  assert.equal((await get('/api/local/tasks', {method: 'POST'})).status, 405);
  assert.equal((await get('/api/local/tasks/task_hf_msg_old')).status, 200);
  assert.equal((await get('/api/local/tasks/missing')).status, 404);
  assert.equal((await get('/api/local/tasks', {headers: {'sec-fetch-site': 'cross-site'}})).status, 403);
  assert.ok(env.TASK_ARCHIVE);
});

test('schemaVersion 2 → 3 backs up first, archives finished cards and reconciles without loss', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-migrate-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const dir = path.join(root, 'Office');
  await fs.mkdir(dir);
  const tasks = Array.from({length: MAX_TASKS}, (_, i) => ({
    id: 'task_' + i,
    requestId: String(i),
    agentId: 'a',
    title: '任务 ' + i,
    description: '',
    progress: i % 4 ? 100 : 30,
    priority: 'normal',
    status: i % 4 ? (i % 4 === 1 ? 'failed' : 'done') : 'active',
    created: 1000 + i
  }));
  const state = {
    version: 1,
    schemaVersion: 2,
    revision: 3,
    agents: [{id: 'a', name: '甲', model: 'Claude', role: '写手', status: 'resting'}],
    tasks,
    activities: [],
    visuals: [{id: 'v1', taskId: 'task_1', title: '成果', kind: 'document', agentId: 'a', createdAt: 1}]
  };
  await fs.writeFile(path.join(dir, 'state.json'), JSON.stringify(state));
  const result = await protectOfficeData(dir, {
    backupRoot: path.join(root, 'Backups'),
    now: () => new Date(2026, 11, 13, 8, 0, 0)
  });
  assert.equal(result.status, 'backed_up');
  assert.equal(path.basename(result.backupDir), '20261213-080000-pre-schema-3');
  assert.equal(result.archivedTasks, 150);
  assert.equal(result.reconcile.code, 0, JSON.stringify(result));
  const backup = JSON.parse(await fs.readFile(path.join(result.backupDir, 'state.json'), 'utf8'));
  assert.equal(backup.schemaVersion, 2);
  assert.equal(backup.tasks.length, MAX_TASKS);
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(saved.schemaVersion, SCHEMA_VERSION);
  assert.equal(saved.tasks.length, 50);
  assert.ok(saved.tasks.every(task => task.status === 'active'));

  const report = await reconcileOfficeDirs(result.backupDir, dir);
  assert.equal(report.hasLoss, false);
  assert.equal(report.categories.tasks.counts.before, MAX_TASKS);
  assert.equal(report.categories.tasks.counts.after, MAX_TASKS);
  assert.equal(report.categories.tasks.counts.archived, 150);
  assert.equal(report.categories.tasks.counts.changed, 0);

  const memory = openOfficeMemory({dir});
  t.after(() => memory.close());
  assert.equal(memory.taskArchive.get('task_1').links.visuals[0].id, 'v1');
  // Second start: already current, no second backup, nothing archived again.
  memory.close();
  assert.equal((await protectOfficeData(dir, {backupRoot: path.join(root, 'Backups')})).status, 'current');
});

test('reconcile still reports an archived task that really disappeared as lost', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'task-loss-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const before = path.join(root, 'before'),
    after = path.join(root, 'after');
  await fs.mkdir(before);
  await fs.mkdir(after);
  const card = {id: 'task_x', agentId: 'a', title: 'X', status: 'done', progress: 100, priority: 'normal'};
  await fs.writeFile(
    path.join(before, 'state.json'),
    JSON.stringify({version: 1, schemaVersion: 2, agents: [], tasks: [card]})
  );
  await fs.writeFile(
    path.join(after, 'state.json'),
    JSON.stringify({version: 1, schemaVersion: 3, agents: [], tasks: []})
  );
  const lost = await reconcileOfficeDirs(before, after);
  assert.deepEqual(lost.categories.tasks.missingInAfter, ['task:task_x']);
  const memory = openOfficeMemory({dir: after});
  memory.taskArchive.put([{id: 'task_x', record: normalizeTaskRecord(card), card, outputs: '', links: {}}]);
  memory.close();
  const kept = await reconcileOfficeDirs(before, after);
  assert.equal(kept.hasLoss, false);
  assert.equal(kept.categories.tasks.counts.archivedNow, 1);
});

test('replaying a full request id after archival preserves the original result and rejects collisions', async t => {
  const {call, memory, state, env, dir} = await office(t);
  await call('office_register_agent', {agent_id: 'a', name: '甲'});
  const prefix = 'a'.repeat(59),
    request_id = prefix + 'x';
  const create = extra => order(call, 'a', 1, {request_id, priority: 'urgent', ...extra});
  const first = await create();
  await finish(call, 'a', first.id, 'first result');
  await assert.rejects(create({request_id: prefix + 'y'}), /Task ID already exists/);
  for (let i = 2; i <= MAX_TASKS + 1; i++) await order(call, 'a', i);
  const original = memory.taskArchive.get(first.id);
  assert.equal(original.priority, 'urgent');
  assert.equal(original.card.result, 'first result');
  const rev = (await state()).revision;
  memory.close();
  const reopened = openOfficeMemory({dir});
  t.after(() => reopened.close());
  env.TASK_ARCHIVE = reopened.taskArchive;
  const results = await Promise.all(Array.from({length: 8}, () => create()));
  for (const task of results) assert.deepEqual(task, original.card);
  assert.equal((await state()).revision, rev, 'replays do not touch the live state');
  assert.deepEqual(reopened.taskArchive.get(first.id), original);
  await assert.rejects(create({title: 'changed'}), /request_id already belongs/);
  await assert.rejects(create({source: 'coding'}), /request_id already belongs/);
  await assert.rejects(create({request_id: prefix + 'y'}), /Task ID already exists/);
  assert.equal(
    (await state()).tasks.some(v => v.id === first.id),
    false
  );
  const {tasks} = await call('office_list_tasks', {agent_id: 'a', task_id: first.id});
  assert.deepEqual(tasks, [original.card]);
  assert.equal(reopened.taskArchive.count(), 1);
});

test('5,003 rows: deep offset and cursor pagination merge live cards and tied archive dates without omissions', async t => {
  const {memory} = await office(t);
  const cards = Array.from({length: 5003}, (_, i) => ({
    id: 'task_' + String(i).padStart(5, '0'),
    requestId: 'r' + i,
    title: '归档查询',
    created: 1720000000000 - Math.floor(i / 5),
    agentId: 'a',
    status: 'done',
    priority: 'normal',
    progress: 100
  }));
  const live = cards.filter((_, i) => [0, 129, 4998, 5002].includes(i));
  memory.taskArchive.put(cards.filter(t => !live.includes(t)).map(card => archiveEntryFor({}, card)));
  const search = createTaskSearch({readState: async () => ({tasks: live}), archive: memory.taskArchive});
  const page = p => search.search(parseTaskFilters(new URLSearchParams(p)));
  const ids = items => items.map(t => t.id);
  const first = await page({offset: 4998, limit: 2});
  assert.equal(first.total, 5003);
  assert.deepEqual(ids(first.items), ids(cards.slice(4998, 5000)));
  const last = await page({offset: 5000, limit: 10});
  assert.deepEqual(ids(last.items), ids(cards.slice(5000)));
  assert.equal(last.nextCursor, null);
  live.push({...cards[0], id: 'task_new', created: Date.now()});
  const cursor = await page({cursor: first.nextCursor, limit: 10});
  assert.deepEqual(ids(cursor.items), ids(last.items));
  assert.equal(cursor.nextCursor, null);
  assert.equal(cursor.total, 5004);
  for (const params of ['cursor=invalid', 'from=2026-02-29', 'from=2026-10-03&to=2026-10-01'])
    assert.throws(() => parseTaskFilters(new URLSearchParams(params)));
});

test('concurrent terminal writes archive only the result committed by the successful state writer', async t => {
  const {call, memory, state, dir} = await office(t);
  await call('office_register_agent', {agent_id: 'writer', name: '写手'});
  const first = await order(call, 'writer', 1);
  const board = await state();
  board.tasks = [
    first,
    ...Array.from({length: MAX_TASKS - 1}, (_, i) => ({...first, id: 'row_' + i, requestId: 'row_' + i}))
  ];
  await fs.writeFile(path.join(dir, 'state.json'), JSON.stringify(board));
  await call('office_claim_task', {agent_id: 'writer', task_id: first.id});
  const update = result => call('office_update_task', {agent_id: 'writer', task_id: first.id, status: 'done', result});
  const results = await Promise.allSettled([update('one'), update('two'), update('three')]);
  const committed = results.filter(r => r.status === 'fulfilled');
  assert.equal(committed.length, 1);
  assert.equal(memory.taskArchive.get(first.id).card.result, committed[0].value.task.result);
  assert.equal(memory.taskArchive.count(), 1);
  assert.equal((await state()).tasks.length, MAX_TASKS - 1);
});
