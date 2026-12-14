import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {callTool, createWorker} from '../worker/index.js';
import {MemoryBucket} from './memory-bucket.mjs';
import {openOfficeScheduler} from '../scripts/office-scheduler.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {PRIVATE_CHAT_MAX_TASKS, approvalDecision, openCoordinator} from '../scripts/coordinator-engine.mjs';
import {createPrivateChatIntake, intakeRequestId, legacyHarnessRunning} from '../scripts/coordinator-intake.mjs';

const members = async () => [
  {id: 'writer', modelKey: 'model-a', capabilities: ['text']},
  {id: 'courier', modelKey: 'model-c', kind: 'external', capabilities: ['mcp']},
  {id: 'reader', modelKey: 'model-b'}
];
const node = (id, extra = {}) => ({
  id,
  title: '整理第 ' + id + ' 部分资料',
  agent: 'writer',
  depends_on: [],
  acceptance_criteria: ['内容完整、可核实'],
  max_attempts: 2,
  token_budget: 600,
  checks: [],
  outward: false,
  ...extra
});
const nodes = n => Array.from({length: n}, (_, i) => node('n' + (i + 1)));

async function engineWith(t, plan) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-intake-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const engine = await openCoordinator({
    dir,
    members,
    plan: async input => ({value: {tasks: await plan(input)}, usage: 10}),
    execute: async ({task}) => ({value: 'result ' + task.id, usage: 7}),
    check: async () => ({passed: true, reason: '程序检查通过'}),
    review: async () => ({value: {passed: true, reason: '符合标准'}, usage: 5})
  });
  t.after(() => engine.close());
  return engine;
}

test('approval decision: 5 vs 6 items, outward flag, keyword scan and MCP nodes', () => {
  assert.equal(PRIVATE_CHAT_MAX_TASKS, 5);
  assert.deepEqual(approvalDecision('整理周报', nodes(5)), {auto: true, reasons: []});
  assert.match(approvalDecision('整理周报', nodes(6)).reasons.join(), /6 项，超过 5 项/);

  const flagged = [...nodes(2), node('n3', {outward: true})];
  assert.match(approvalDecision('整理周报', flagged).reasons.join(), /对外操作：n3/);

  for (const [goal, tasks] of [
    ['写完后部署到测试环境', nodes(3)],
    ['整理周报', [node('n1', {title: '把周报发送给团队'})]],
    ['整理周报', [node('n1', {acceptance_criteria: ['Changes are pushed to main']})]],
    ['Prepare the report', [node('n1', {title: 'Deploy the site'})]],
    ['整理周报', [node('n1', {title: '完成付款核对'})]],
    ['clean up', [node('n1', {acceptance_criteria: ['old files deleted']})]]
  ])
    assert.equal(approvalDecision(goal, tasks).auto, false, goal + ' / ' + tasks[0].title);
  // Words that merely contain an English keyword do not count.
  assert.equal(approvalDecision('Check the payload and the sender field', nodes(1)).auto, true);

  const mcp = approvalDecision('整理周报', [node('n1', {agent: 'courier', mode: 'mcp'})]);
  assert.match(mcp.reasons.join(), /外部 MCP 节点：n1/);
});

test('a private-chat plan of 5 safe items runs without approval; an explicit goal still waits', async t => {
  const engine = await engineWith(t, async () => nodes(5));
  const chat = await engine.create({
    goal: '整理五份资料',
    token_budget: 50000,
    request_id: 'chat',
    source: 'private_chat'
  });
  assert.equal(chat.max_tasks, 5);
  const goal = await engine.create({goal: '整理五份资料', token_budget: 50000, request_id: 'goal'});
  assert.equal(goal.max_tasks, 32);
  await engine.tick();
  const [privateGoal, explicitGoal] = await engine.list();
  assert.equal(privateGoal.status, 'awaiting_acceptance');
  assert.ok(privateGoal.history.some(h => h.event === 'approved' && /自动批准/.test(h.message)));
  assert.equal(explicitGoal.status, 'awaiting_approval');
  // The same request_id cannot be reused across sources.
  await assert.rejects(
    engine.create({goal: '整理五份资料', token_budget: 50000, request_id: 'goal', source: 'private_chat'}),
    e => e.status === 409
  );
});

test('a private-chat plan of 6 items is rejected and the planner is told to merge', async t => {
  const seen = [];
  const engine = await engineWith(t, async ({feedback, max_tasks}) => {
    seen.push({feedback, max_tasks});
    return seen.length === 1 ? nodes(6) : nodes(4);
  });
  await engine.create({goal: '整理六份资料', token_budget: 50000, request_id: 'six', source: 'private_chat'});
  await engine.tick();
  const [w] = await engine.list();
  assert.equal(seen[0].max_tasks, 5);
  assert.match(seen[1].feedback, /私聊计划最多 5 项/);
  assert.ok(w.history.some(h => h.event === 'plan_rejected'));
  assert.equal(w.tasks.length, 4);
  assert.equal(w.status, 'awaiting_acceptance');
});

test('outward flag, keyword hit and MCP node each stop a private-chat plan for manual approval', async t => {
  for (const [label, tasks, goal = '整理资料'] of [
    ['outward', [node('n1'), node('n2', {outward: true})]],
    ['keyword', [node('n1', {title: '部署到预览环境'})]],
    ['goal keyword', nodes(2), '整理资料并 push 到仓库'],
    ['mcp', [node('n1', {agent: 'courier', mode: 'mcp'})]]
  ]) {
    const engine = await engineWith(t, async () => tasks);
    await engine.create({goal, token_budget: 50000, request_id: 'r', source: 'private_chat'});
    await engine.tick();
    const [w] = await engine.list();
    assert.equal(w.status, 'awaiting_approval', label);
    assert.match(w.reason, /^需要人工批准：/, label);
    // After a person approves, the goal proceeds as usual.
    await engine.act(w.id, {action: 'approve', revision: w.revision, plan_version: w.plan_version});
    assert.equal((await engine.list())[0].status, 'running', label);
  }
});

test('private-chat plans must state outward for every node', async t => {
  const {outward, ...missing} = node('n1');
  let calls = 0;
  const engine = await engineWith(t, async () => (++calls === 1 ? [missing] : [node('n1')]));
  await engine.create({goal: '整理资料', token_budget: 50000, request_id: 'r', source: 'private_chat'});
  await engine.tick();
  const [w] = await engine.list();
  assert.match(w.history.find(h => h.event === 'plan_rejected').message, /缺少 outward/);
  assert.equal(w.status, 'awaiting_acceptance');
});

function fakeOffice(messages) {
  const calls = [];
  return {
    calls,
    async officeCall(name, args) {
      calls.push([name, args]);
      if (name === 'office_get_messages') return {messages: messages.map(m => ({...m}))};
      if (name === 'office_reply_message') {
        const parent = messages.find(m => m.id === args.message_id);
        parent.replyId = 'reply-' + parent.id;
        let message = messages.find(m => m.id === parent.replyId);
        if (!message) {
          message = {id: parent.replyId, role: 'agent', agentId: parent.agentId, replyTo: parent.id};
          messages.push(message);
        }
        Object.assign(message, {requestId: args.request_id, content: args.content, privateGoal: args.meta});
        return {message};
      }
      if (name === 'office_post_channel_message') return {message: {id: 'c1'}};
      throw new Error('unexpected ' + name);
    }
  };
}

test('intake turns each private message into one goal and replies once it waits for approval', async t => {
  const messages = [
    {id: 'm-help', agentId: 'harness', role: 'user', content: '帮助', replyId: null},
    {id: 'm-demo', agentId: 'harness', role: 'user', content: '演示', replyId: null},
    {id: 'm-deploy', agentId: 'harness', role: 'user', content: '写一页说明并部署', replyId: null},
    {id: 'm-safe', agentId: 'harness', role: 'user', content: '整理三份资料', replyId: null}
  ];
  const office = fakeOffice(messages);
  const engine = await engineWith(t, async ({goal}) => (goal.includes('部署') ? nodes(1) : nodes(3)));
  let wakes = 0;
  const intake = createPrivateChatIntake({
    officeCall: office.officeCall,
    coordinator: engine,
    saveGoalReply: (args, meta) => office.officeCall('office_reply_message', {...args, meta}),
    baseUrl: () => 'http://127.0.0.1:3080',
    wake: () => wakes++,
    legacyCheck: async () => ''
  });
  await intake.start();
  t.after(() => intake.stop());
  const replies = () => office.calls.filter(([name]) => name === 'office_reply_message').map(([, a]) => a);

  // Help and demo answer offline; two goals exist, each keyed by its message ID.
  assert.deepEqual(
    replies().map(r => r.message_id),
    ['m-help', 'm-demo']
  );
  const goals = await engine.list();
  assert.deepEqual(goals.map(g => g.goal).sort(), ['整理三份资料', '写一页说明并部署'].sort());
  assert.match(intakeRequestId('m-safe'), /^hf_msg_[0-9a-f]{24}$/);
  assert.ok(goals.every(g => g.source === 'private_chat' && g.max_tasks === 5));
  const wokenFirst = wakes;
  assert.equal(wokenFirst, 2);

  // A repeated delivery of the same messages creates nothing new.
  await intake.poll();
  assert.equal((await engine.list()).length, 2);
  assert.equal(wakes, wokenFirst);

  await engine.tick();
  await intake.poll();
  const byMessage = Object.fromEntries(replies().map(r => [r.message_id, r.content]));
  assert.match(byMessage['m-deploy'], /等待批准。需要人工批准：包含对外操作关键词：部署/);
  assert.match(byMessage['m-deploy'], /http:\/\/127\.0\.0\.1:3080\/\?coordinator=/);
  assert.match(byMessage['m-safe'], /^已完成，全部任务通过独立验收。/);
  assert.match(byMessage['m-safe'], /result n1/);
  assert.match(byMessage['m-safe'], /\/api\/coordinator\/goals\/[\w-]+\/delivery/);
  assert.equal(replies().length, 4);

  // After approval the same private card advances to the result, without posting to the channel.
  const waiting = (await engine.list()).find(g => g.status === 'awaiting_approval');
  await engine.act(waiting.id, {action: 'approve', revision: waiting.revision, plan_version: waiting.plan_version});
  await engine.tick();
  await intake.poll();
  await intake.poll();
  const posts = office.calls.filter(([name]) => name === 'office_post_channel_message');
  assert.equal(posts.length, 0);
  assert.equal(replies().length, 5);
  const cards = messages.filter(m => m.replyTo === 'm-deploy');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].privateGoal.id, waiting.id);
  assert.match(cards[0].content, /result n1/);
});

test('intake reports a goal it cannot create and stays quiet without a Harness seat', async t => {
  const messages = [{id: 'm1', agentId: 'harness', role: 'user', content: '整理资料', replyId: null}];
  const office = fakeOffice(messages);
  const refused = Object.assign(new Error('需要至少两位已连接、使用不同模型的成员'), {status: 409});
  const intake = createPrivateChatIntake({
    officeCall: office.officeCall,
    coordinator: {list: async () => [], create: async () => Promise.reject(refused)},
    legacyCheck: async () => ''
  });
  await intake.start();
  t.after(() => intake.stop());
  assert.match(office.calls.at(-1)[1].content, /^暂时无法接单：需要至少两位/);

  const empty = createPrivateChatIntake({
    officeCall: async () => {
      throw new Error('Agent not found.');
    },
    coordinator: {list: async () => assert.fail('no list without a seat')},
    legacyCheck: async () => ''
  });
  await empty.start();
  await empty.stop();
});

test('intake pauses while Harness 2.16 still takes orders', async t => {
  const errors = [];
  const office = fakeOffice([{id: 'm1', agentId: 'harness', role: 'user', content: '整理资料', replyId: null}]);
  const intake = createPrivateChatIntake({
    officeCall: office.officeCall,
    coordinator: {list: async () => [], create: async () => assert.fail('paused')},
    legacyCheck: () =>
      legacyHarnessRunning({
        platform: 'darwin',
        uid: 501,
        exec: async (file, args) => file === '/bin/launchctl' && args[1] === 'gui/501/local.agent-office.harness'
      }),
    onError: error => errors.push(error.message)
  });
  await intake.start();
  t.after(() => intake.stop());
  assert.deepEqual(office.calls, []);
  assert.match(intake.status().paused, /local\.agent-office\.harness/);
  assert.match(errors[0], /私聊接单已暂停/);

  // The mac.lock held by mac_bridge.py also counts.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-harness-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  await fs.mkdir(path.join(dir, '.runtime'));
  await fs.writeFile(path.join(dir, '.runtime', 'mac.lock'), '');
  const lsof = async file => file === '/usr/sbin/lsof';
  assert.match(await legacyHarnessRunning({platform: 'darwin', uid: 501, harnessDir: dir, exec: lsof}), /mac\.lock/);
  assert.equal(
    await legacyHarnessRunning({platform: 'darwin', uid: 501, harnessDir: dir, exec: async () => false}),
    ''
  );
});

test('manual approval across restarts advances one private card and never sends results to the channel', async t => {
  const env = {BUCKET: new MemoryBucket(), OFFICE_LOCAL: true};
  const officeCall = (name, args) => callTool(name, args, env);
  const agent_id = 'harness';
  await officeCall('office_register_agent', {agent_id, name: 'Harness'});
  const worker = createWorker();
  const submit = () =>
    worker.fetch(
      new Request('https://office.test/api/chat', {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({agentId: agent_id, requestId: 'private-approval', content: '整理后部署到测试环境'})
      }),
      env
    );
  const result = await submit();
  assert.equal(result.status, 201);
  const parent = (await result.json()).message;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-private-delivery-'));
  const errors = [],
    updates = [];
  const engine = await engineWith(t, async () => nodes(1));
  let intake, scheduler;
  async function restart() {
    await intake?.stop();
    scheduler?.close();
    scheduler = openOfficeScheduler({dir, onError: e => errors.push(e.message)});
    intake = createPrivateChatIntake({
      coordinator: engine,
      scheduler,
      officeCall,
      agentId: agent_id,
      legacyCheck: async () => '',
      saveGoalReply: (args, privateGoal) => {
        updates.push({args, privateGoal});
        return callTool('office_reply_message', args, env, {privateGoal});
      },
      onError: e => errors.push(e.message),
      baseUrl: () => 'http://127.0.0.1:3080'
    });
    await intake.start();
  }
  t.after(async () => {
    await intake?.stop();
    scheduler?.close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  async function current(status) {
    for (let i = 0; i < 150; i++) {
      const {messages} = await officeCall('office_get_messages', {agent_id});
      const card = messages.find(m => m.replyTo === parent.id);
      if (card?.privateGoal?.status === status && scheduler.get('delivery/' + card.requestId)?.status === 'done') {
        assert.equal(messages.length, 2);
        assert.equal(messages[0].replyId, card.id);
        return card;
      }
      assert.deepEqual(errors, []);
      await delay(10);
    }
    assert.fail('No private receipt for ' + status);
  }
  await restart();
  await engine.tick();
  await intake.poll();
  const waiting = await current('awaiting_approval');
  assert.match(waiting.content, /等待批准/);
  const [goal] = await engine.list();
  await restart();
  await engine.act(goal.id, {action: 'approve', revision: goal.revision, plan_version: goal.plan_version});
  await intake.poll();
  assert.equal((await current('running')).id, waiting.id);
  await engine.tick();
  await restart();
  const final = await current('awaiting_acceptance');
  assert.equal(final.id, waiting.id);
  assert.match(final.content, /result n1/);
  assert.ok(final.content.includes('/goals/' + goal.id + '/delivery'));
  assert.equal((await (await submit()).json()).message.id, parent.id);
  await Promise.all([intake.poll(), intake.poll()]);
  const {args, privateGoal} = updates[0];
  const stale = await callTool('office_reply_message', args, env, {privateGoal});
  assert.equal(stale.message.content, final.content);
  await assert.rejects(
    officeCall('office_reply_message', {...args, request_id: 'public-overwrite', privateGoal}),
    /Unknown argument/
  );
  await assert.rejects(
    officeCall('office_reply_message', {...args, request_id: 'public-overwrite'}),
    /already has a reply/
  );
  assert.equal(updates.length, 3);
  assert.equal((await engine.list()).length, 1);
  assert.deepEqual((await officeCall('office_get_channel_messages', {agent_id})).messages, []);
  assert.deepEqual(errors, []);
});
