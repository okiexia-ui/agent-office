import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  addTask,
  changeTask,
  memberTaskSummary,
  memberWork,
  openTask,
  taskCards,
  taskFilters,
  withCodingTasks
} from '../public/task-board.js';

const esc = value => String(value).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const avatar = a => `<i>${esc(a.name)}</i>`;
const office = () => ({
  revision: 3,
  agents: [
    {id: 'pi-local', name: 'Pi（本机）', status: 'resting'},
    {id: 'writer', name: '产品编辑', status: 'resting'},
    {id: 'off', name: '停用成员', status: 'resting', managedDisabled: true}
  ],
  tasks: [],
  activities: []
});

test('a task joins the selected member’s queue and leaves the original state untouched', () => {
  const state = office();
  const next = addTask(state, {title: '整理发布说明', description: '三条', agentId: 'writer', priority: 'high'});
  assert.equal(state.tasks.length, 0, 'changes are made on a copy');
  assert.equal(next.revision, 3, 'the revision is kept for the save');
  const [task] = next.tasks;
  assert.deepEqual(
    {title: task.title, agentId: task.agentId, status: task.status, progress: task.progress, priority: task.priority},
    {title: '整理发布说明', agentId: 'writer', status: 'queued', progress: 0, priority: 'high'}
  );
  assert.match(next.activities[0].text, /收到新任务/);
  assert.equal(openTask(next, 'writer'), task);
  assert.equal(addTask(next, {title: '再来一项', agentId: 'writer'}).tasks[1].status, 'queued');
  assert.throws(() => addTask(next, {title: 'x', agentId: 'off'}), /已停用/);
  assert.throws(() => addTask(next, {title: 'x', agentId: 'nobody'}), /请选择/);
});

test('desk, board and worker claim order agree while one member runs work and awaits review', () => {
  const state = office();
  const tasks = [
    ['普通', 'queued', 'normal', 1],
    ['稍晚的优先单', 'queued', 'high', 10],
    ['<优先>', 'queued', 'high', 5],
    ['同时间第二单', 'queued', 'high', 5],
    ['审稿', 'reviewing', 'normal', 2],
    ['复核', 'reviewing', 'normal', 3],
    ['执行', 'active', 'normal', 4],
    ['稍后继续', 'paused', 'normal', 4]
  ];
  state.tasks = tasks.map(([title, status, priority, created]) => ({
    id: title,
    title,
    status,
    priority,
    created,
    agentId: 'writer'
  }));
  state.agents[1].status = 'working';
  const next = addTask(state, {title: '继续派单', agentId: 'writer'});
  const work = memberWork(next, 'writer');
  assert.equal(work.active.title, '执行');
  assert.deepEqual(
    work.queued.map(t => t.title),
    ['<优先>', '同时间第二单', '稍晚的优先单', '普通', '继续派单']
  );
  assert.deepEqual(
    work.reviews.map(t => t.title),
    ['审稿', '复核']
  );
  const summary = memberTaskSummary(work, esc);
  assert.match(summary, /&#60;优先&#62;/);
  assert.doesNotMatch(summary, /<优先>/);
  const board = taskCards(next, {filter: 'queued', esc, avatar});
  assert.ok(board.indexOf('&#60;优先&#62;') < board.indexOf('稍晚的优先单'));
  assert.ok(board.indexOf('稍晚的优先单') < board.indexOf('普通'));
  assert.equal(changeTask(next, '稍后继续', 'resume'), null);
  assert.doesNotMatch(taskCards(next, {filter: 'reviewing', esc, avatar}), /退回执行/);
  assert.equal(changeTask(next, '审稿', 'complete').agents[1].status, 'working');
  assert.equal(changeTask(next, '普通', 'pause').agents[1].status, 'working');
});

test('pause, resume and complete follow the office page, and finished tasks stay finished', () => {
  let state = addTask(office(), {title: '整理', agentId: 'writer'});
  const id = state.tasks[0].id;
  state = changeTask(state, id, 'resume');
  assert.equal(state.tasks[0].status, 'active');
  assert.equal(state.agents[1].status, 'working');
  state = changeTask(state, id, 'pause');
  assert.equal(state.tasks[0].status, 'paused');
  assert.equal(state.agents[1].status, 'resting');
  state = changeTask(state, id, 'complete');
  assert.deepEqual([state.tasks[0].status, state.tasks[0].progress, state.agents[1].completed], ['done', 100, 1]);
  assert.equal(openTask(state, 'writer'), undefined);
  assert.equal(changeTask(state, id, 'resume'), null, 'a finished task does not reopen');
  assert.equal(changeTask(state, 'missing', 'pause'), null);
  assert.equal(changeTask(addTask(office(), {title: 'x', agentId: 'writer'}), id, 'explode'), null);
});

test('failed tasks free the assignee and only a review offers sign-off', () => {
  const state = office();
  const task = {
    id: 'attempt',
    title: '晨报',
    agentId: 'writer',
    status: 'failed',
    failedAt: Date.now(),
    result: 'HTTP 403'
  };
  state.tasks.push(task);
  const failed = taskCards(state, {filter: 'failed', avatar, esc});
  assert.match(failed, /已失败/);
  assert.match(failed, /失败于/);
  assert.match(failed, /HTTP 403/);
  assert.doesNotMatch(failed, /data-task-action/);
  assert.equal(changeTask(state, task.id, 'complete'), null);
  assert.equal(addTask(state, {title: '修复订阅', agentId: 'writer'}).tasks.length, 2);
  task.status = 'blocked';
  assert.equal(openTask(state, 'writer'), task);
  assert.match(taskFilters(state, 'blocked'), /aria-pressed="true">已阻塞 <b>1/);
  assert.match(taskCards(state, {avatar, esc}), /解除阻塞/);
  task.status = 'reviewing';
  assert.match(taskCards(state, {avatar, esc}), /验收通过/);
  assert.equal(changeTask(state, task.id, 'complete').agents[1].completed, 1);
});

test('briefing tasks always route to the edition and preserve its managed status and failure reason', () => {
  const state = office();
  const task = {id: 'brief', title: '审核晨报', agentId: 'writer', briefingDate: '2026-12-02'};
  state.tasks = [task];
  for (const status of ['queued', 'active', 'paused', 'reviewing', 'failed', 'done']) {
    Object.assign(task, {status, result: status === 'failed' ? 'HTTP 403 <订阅>' : ''});
    const html = taskCards(state, {avatar, esc});
    assert.match(html, /href="\.\/\?briefing=2026-12-02"/);
    assert.doesNotMatch(html, /data-task-action/);
    if (status === 'failed') assert.match(html, /失败原因.*HTTP 403 &#60;订阅&#62;/);
    for (const action of ['pause', 'complete', 'resume']) assert.equal(changeTask(state, task.id, action), null);
  }
});

test('cards are ordered by stage, filtered, escaped, and offer only the actions that apply', () => {
  let state = office();
  state = addTask(state, {title: '<b>排队</b>', agentId: 'pi-local'});
  state = addTask(state, {title: '执行', agentId: 'writer'});
  state = changeTask(state, state.tasks[1].id, 'resume');
  state.tasks.push({id: 'old', title: '旧任务', agentId: 'off', status: 'paused', progress: 40, created: 1});
  const all = taskCards(state, {avatar, esc});
  assert.ok(all.indexOf('执行') < all.indexOf('&#60;b&#62;排队'), 'active before queued');
  assert.doesNotMatch(all, /<b>排队<\/b>/);
  assert.match(all, /aria-valuenow="40"/);
  assert.match(all, /成员已停用/);
  const paused = taskCards(state, {filter: 'paused', avatar, esc});
  assert.match(paused, /旧任务/);
  assert.doesNotMatch(paused, /执行/);
  assert.match(taskCards(state, {filter: 'done', avatar, esc}), /这个阶段没有任务/);
  assert.match(taskFilters(state, 'active'), /data-task-filter="active" aria-pressed="true">执行中 <b>1<\/b>/);
});

test('coding turns are read-only board entries and never enter the office queue', () => {
  const state = office();
  const task = {
    id: 'coding-a',
    sessionId: 'a',
    title: '<demo>',
    owner: 'claude',
    updatedAt: Date.now() / 1000,
    status: 'active',
    authWait: 'Claude',
    steps: [{label: '审核'}]
  };
  const board = withCodingTasks(state, [
    task,
    {...task, id: 'coding-b', sessionId: 'b', authWait: null, status: 'done'}
  ]);
  assert.equal(state.tasks.length, 0);
  assert.match(taskFilters(board, 'all'), /已阻塞 <b>1/);
  const blocked = taskCards(board, {filter: 'blocked', avatar, esc});
  assert.match(blocked, /等待 Claude 登录/);
  assert.match(blocked, /data-coding-session="a"/);
  assert.doesNotMatch(blocked, /<demo>|data-task-action|data-coding-session="b"/);
  assert.match(taskCards(board, {filter: 'done', avatar, esc}), /data-coding-session="b"/);
});
