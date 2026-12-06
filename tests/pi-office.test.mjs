import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {runOfficePi, selectChatHistory} from '../scripts/pi-office.mjs';
import {createChannelHandoff} from '../scripts/channel-handoff.mjs';
import {requestedVisual} from '../scripts/visual-delivery.mjs';
import {callTool, createWorker} from '../worker/index.js';
import {MemoryBucket} from './memory-bucket.mjs';

const agent_id = 'pi-local';

test('visual publishing requires a command or an explicit publication request', () => {
  assert.equal(requestedVisual('@Pi /visual chart 一月 5，二月 6'), 'chart');
  assert.equal(requestedVisual('/visual document 解释“先别发，等我确认”这句提示'), 'document');
  assert.equal(requestedVisual('请把这份报告发布到共享成果区'), 'document');
  for (const text of [
    '帮我写一份文档',
    '请解释“发布到成果区”如何操作，写成文档',
    '不要把表格发布到成果区',
    '如何将文档发布到 Visual？',
    '请解读发布到成果区的图表',
    '发布到成果区是否安全？这份文档是私密的',
    '请参考如下例句：把这份文档发布到成果区',
    '把文档发布到成果区，等我确认后再操作',
    '请把表格发布到成果区。\n先别发，等我确认。',
    '请将报告发布到成果区：仅供私聊。',
    '/visual table 本月数量 3。\n先别发，等我确认。'
  ])
    assert.equal(requestedVisual(text), null);
});

async function fixture() {
  const env = {BUCKET: new MemoryBucket()};
  const office = (tool, args = {}) => callTool(tool, args, env);
  await office('office_register_agent', {agent_id});
  const human = async (path, body) => {
    const req = new Request('http://localhost/api/' + path, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body)
    });
    const response = await createWorker().fetch(req, env);
    assert.equal(response.status, 201);
    return (await response.json()).message;
  };
  return {office, human};
}

// Cancel between polling passes once the real worker state meets the condition.
async function run({
  office,
  generate,
  finished,
  intercept,
  heartbeatMs,
  model,
  guardTaskUpdates,
  taskStatuses,
  pollMs = 1
}) {
  const controller = new AbortController();
  const errors = [];
  const call = async (name, args) => {
    const invoke = () => office(name, args);
    const value = intercept ? await intercept(name, args, invoke) : await invoke();
    if (name === 'office_get_state' && finished(value)) controller.abort();
    return value;
  };
  const deadline = setTimeout(() => controller.abort(new Error('Test timed out')), 3000);
  try {
    await runOfficePi({
      call,
      generate,
      signal: controller.signal,
      pollMs,
      heartbeatMs,
      model,
      guardTaskUpdates,
      taskStatuses,
      onError: e => errors.push(e.message)
    });
    assert.notEqual(controller.signal.reason?.message, 'Test timed out');
    return errors;
  } finally {
    clearTimeout(deadline);
  }
}

test('Pi handles only its direct messages, user mentions and assigned tasks; preserves chat context', async () => {
  const {office, human} = await fixture();
  await human('chat', {agentId: 'hermes', requestId: 'remote', content: 'only for Hermes'});
  await human('chat', {agentId: agent_id, requestId: 'one', content: 'remember lima'});
  await human('chat', {agentId: agent_id, requestId: 'two', content: 'previous word?'});
  await office('office_post_channel_message', {
    agent_id: 'hermes',
    request_id: 'mention_from_agent',
    mentions: [agent_id],
    content: 'agent chatter'
  });
  const mention = await human('channel', {requestId: 'group', content: 'public question', mentions: [agent_id]});
  const {task} = await office('office_create_task', {agent_id, request_id: 'assignment', title: 'work item'});
  await office('office_create_task', {agent_id: 'hermes', request_id: 'remote_task', title: 'unrelated task'});
  const prompts = [];
  const errors = await run({
    office,
    generate: async (prompt, {useWorkspace, request}) => {
      prompts.push(prompt);
      assert.equal(useWorkspace, !prompt.includes('public question'));
      if (useWorkspace) assert.ok(['remember lima', 'previous word?', 'work item'].includes(request));
      else assert.equal(request, undefined);
      if (prompt.includes('work item')) return JSON.stringify({status: 'done', result: 'finished the work'});
      if (prompt.includes('previous word?')) {
        assert.match(prompt, /remember lima/);
        assert.match(prompt, /recorded word/);
        return 'lima';
      }
      return prompt.includes('public question') ? 'group answer' : 'recorded word';
    },
    finished: s =>
      !s.chatPending[agent_id] && !s.channelPending[agent_id] && s.tasks.find(t => t.id === task.id).status === 'done'
  });
  assert.deepEqual(errors, []);
  assert.equal(prompts.length, 4);
  const state = await office('office_get_state');
  assert.equal(state.agents.find(a => a.id === agent_id).model, 'Pi');
  assert.equal(state.chatPending.hermes, 1);
  assert.equal(state.tasks.find(t => t.id === task.id).result, 'finished the work');
  assert.equal(state.tasks.find(t => t.agentId === 'hermes').status, 'queued');
  const channel = await office('office_get_channel_messages', {agent_id, after_sequence: 0});
  const replies = channel.messages.filter(m => m.authorId === agent_id);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].replyTo, mention.id);
});

test('Pi reuses a generated reply after a failed write and acknowledges an already committed channel reply', async () => {
  const {office, human} = await fixture();
  await human('chat', {agentId: agent_id, requestId: 'one', content: 'message'});
  await human('channel', {requestId: 'two', content: 'mention', mentions: [agent_id]});
  const generated = [],
    attempted = new Set();
  const errors = await run({
    office,
    generate: async prompt => {
      generated.push(prompt);
      return 'answer ' + generated.length;
    },
    finished: s => !s.chatPending[agent_id] && !s.channelPending[agent_id],
    intercept: async (name, args, invoke) => {
      if (!attempted.has(name)) {
        attempted.add(name);
        if (name === 'office_reply_message') throw new Error('connection interrupted');
        if (name === 'office_post_channel_message') {
          await invoke();
          throw new Error('response lost');
        }
      }
      return invoke();
    }
  });
  assert.deepEqual(errors, ['connection interrupted', 'response lost']);
  assert.equal(generated.length, 2);
  const {messages} = await office('office_get_channel_messages', {agent_id, after_sequence: 0});
  assert.equal(messages.filter(m => m.authorId === agent_id).length, 1);
});

test('an unavailable DM write does not prevent independent group replies or assigned work', async () => {
  const {office, human} = await fixture();
  await human('chat', {agentId: agent_id, requestId: 'wait', content: '私聊'});
  await human('channel', {requestId: 'group', mentions: [agent_id], content: '群聊'});
  await office('office_create_task', {agent_id, request_id: 'task', title: '校对'});
  let polls = 0,
    dmGenerations = 0;
  await run({
    office,
    generate: async prompt => {
      if (prompt.includes('给你的私聊')) dmGenerations++;
      return prompt.includes('校对') ? '{"status":"done","result":"已校对"}' : '已收到';
    },
    finished: () => ++polls === 4,
    intercept: (name, args, invoke) => {
      if (name === 'office_reply_message') throw new Error('temporary DM outage');
      return invoke();
    }
  });
  const state = await office('office_get_state');
  assert.equal(state.chatPending[agent_id], 1);
  assert.equal(dmGenerations, 1);
  assert.equal(state.channelPending[agent_id], 0);
  assert.equal(state.tasks[0].status, 'done');
});

test('a delivery request in task details publishes a linked visual and a private task stays private', async () => {
  const {office} = await fixture();
  for (const [index, title, description] of [
    [1, '本周编辑进度', '/visual table 已校对两份稿件'],
    [2, '本周总结', '请把进度文档发布到成果区。'],
    [3, '仅供私聊', '请把进度文档发布到成果区。']
  ])
    await office('office_create_task', {agent_id, request_id: 'brief' + index, title, description});
  await run({
    office,
    finished: state => state.tasks.every(task => task.status === 'done'),
    generate: async prompt => {
      if (!prompt.includes('共享成果区')) return '{"status":"done","result":"已完成"}';
      if (prompt.includes('/visual table')) return '{"title":"进度表","content":{"columns":["数量"],"rows":[[2]]}}';
      return '{"title":"编辑报告","content":"已完成本周工作。"}';
    }
  });
  const {visuals} = await office('office_list_visuals', {agent_id});
  assert.deepEqual(visuals.map(v => [v.taskId, v.kind]).sort(), [
    ['task_brief1', 'table'],
    ['task_brief2', 'document']
  ]);
});

test('Pi sends working heartbeats during generation and preserves a concurrent operator pause', async () => {
  const {office} = await fixture();
  const {task} = await office('office_create_task', {agent_id, request_id: 'pause', title: 'pause while running'});
  let beats = 0;
  await run({
    office,
    heartbeatMs: 5,
    finished: s => s.tasks[0].status === 'paused',
    generate: async () => {
      await delay(35);
      await office('office_update_task', {agent_id, task_id: task.id, status: 'paused', result: 'operator paused'});
      return '{"status":"done","result":"late result"}';
    },
    intercept: (name, args, invoke) => {
      if (name === 'office_heartbeat' && args.status === 'working') beats++;
      return invoke();
    }
  });
  assert.ok(beats >= 2);
  const {tasks} = await office('office_list_tasks', {agent_id});
  assert.equal(tasks[0].result, 'operator paused');
});

test('generation failures terminate tasks without leaking diagnostics or marking work done', async () => {
  const {office} = await fixture();
  await office('office_create_task', {agent_id, request_id: 'failure', title: 'cannot run'});
  const errors = await run({
    office,
    generate: async () => {
      throw new Error('local model details');
    },
    finished: s => s.tasks[0].status === 'failed'
  });
  assert.deepEqual(errors, ['local model details']);
  const {tasks} = await office('office_list_tasks', {agent_id});
  assert.match(tasks[0].result, /未能生成结果/);
  assert.doesNotMatch(tasks[0].result, /local model details/);
  assert.equal(tasks[0].progress, 0);
});

test('Pi reports review and missing inputs without crediting either as a success', async () => {
  const {office} = await fixture();
  await office('office_create_task', {agent_id, request_id: 'review', title: '提交核对'});
  await office('office_create_task', {agent_id, request_id: 'inputs', title: '/visual table 整理表格'});
  const errors = await run({
    office,
    generate: async prompt =>
      prompt.includes('提交核对') ? '{"status":"reviewing","result":"草稿已准备验收"}' : '{"need":"请提供原始数据"}',
    finished: state => state.tasks.some(t => t.status === 'reviewing') && state.tasks.some(t => t.status === 'blocked')
  });
  assert.deepEqual(errors, []);
  const state = await office('office_get_state');
  assert.equal(state.agents.find(a => a.id === agent_id).completed, 0);
  assert.match(state.tasks.find(t => t.status === 'blocked').result, /原始数据/);
});

test('legacy offices can use an available model label and omit conditional task updates', async () => {
  const {office} = await fixture();
  await office('office_create_task', {agent_id, request_id: 'remote', title: 'blocked work'});
  const errors = await run({
    office,
    model: 'DeepSeek',
    guardTaskUpdates: false,
    taskStatuses: ['active', 'paused', 'done'],
    finished: s => s.tasks[0].status === 'paused',
    generate: async () => '{"status":"blocked","result":"缺少输入文件"}',
    intercept: (name, args, invoke) => {
      if (name === 'office_update_task') assert.ok(!('expected_status' in args));
      return invoke();
    }
  });
  assert.deepEqual(errors, []);
  const state = await office('office_get_state');
  const agent = state.agents.find(a => a.id === agent_id);
  assert.equal(agent.name, 'Pi（本机）');
  assert.equal(agent.model, 'DeepSeek');
  assert.equal(state.tasks[0].result, '缺少输入文件');
});

test('an operator pause immediately before the completion write wins atomically', async () => {
  const {office} = await fixture();
  const {task} = await office('office_create_task', {agent_id, request_id: 'race', title: 'late pause'});
  const errors = await run({
    office,
    finished: s => s.tasks[0].status === 'paused',
    generate: async () => '{"status":"done","result":"late answer"}',
    intercept: async (name, args, invoke) => {
      if (name === 'office_update_task') {
        assert.equal(args.expected_status, 'active');
        await office(name, {agent_id, task_id: task.id, status: 'paused', result: 'user paused'});
      }
      return invoke();
    }
  });
  assert.equal(errors.length, 1);
  const {tasks} = await office('office_list_tasks', {agent_id});
  assert.equal(tasks[0].result, 'user paused');
  assert.equal(tasks[0].status, 'paused');
});

test('two managed agents reply independently to a shared mention under their registered names', async () => {
  const {office, human} = await fixture();
  const profiles = [
    {agentId: 'writer', name: 'Writer'},
    {agentId: 'reader', name: 'Reader'}
  ];
  for (const {agentId} of profiles) await office('office_register_agent', {agent_id: agentId});
  const original = await human('channel', {
    requestId: 'both',
    content: 'Report in',
    mentions: profiles.map(p => p.agentId)
  });
  let registrations = 0;
  await Promise.all(
    profiles.map(async profile => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new Error('test deadline')), 2500);
      try {
        await runOfficePi({
          ...profile,
          signal: controller.signal,
          role: 'custom role',
          pollMs: 5,
          onReady: () => registrations++,
          call: async (name, args) => {
            const result = await office(name, args);
            if (name === 'office_ack_channel') controller.abort();
            return result;
          },
          generate: async () => 'Here: ' + profile.name
        });
        assert.notEqual(controller.signal.reason?.message, 'test deadline');
      } finally {
        clearTimeout(timeout);
      }
    })
  );
  const state = await office('office_get_state');
  const {messages} = await office('office_get_channel_messages', {agent_id: 'reader', after_sequence: 0});
  assert.equal(registrations, 2);
  for (const {agentId, name} of profiles) {
    assert.equal(state.agents.find(a => a.id === agentId).name, name);
    assert.ok(messages.some(m => m.authorId === agentId && m.replyTo === original.id && m.content === 'Here: ' + name));
  }
});

test('explicit Visual requests deliver all four kinds to the addressed source; private history stays out of published prompts', async () => {
  const {office, human} = await fixture();
  const requests = [
    {
      where: 'chat',
      kind: 'document',
      title: '发布说明',
      content: '# 本周更新',
      request: '请将下方的发布说明文档发布到成果区：本周更新'
    },
    {
      where: 'channel',
      kind: 'chart',
      title: '销售图表',
      content: {labels: ['A', 'B'], values: [2, 3]},
      request: '@pi-local /visual chart A=2 B=3'
    },
    {
      where: 'task',
      kind: 'table',
      title: '任务表格',
      content: {columns: ['事项', '件数'], rows: [['审校', 2]]},
      request: '请制作表格，发布到成果区：审校 2 件'
    },
    {
      where: 'chat',
      kind: 'html',
      title: '计数器',
      content: '<button onclick="this.textContent=1">0</button>',
      request: '请做一个交互 HTML 小工具，发布到 Visual。'
    }
  ];
  await human('chat', {agentId: agent_id, requestId: 'privateHistory', content: '私密草稿甲，请写一份文档'});
  for (const [i, r] of requests.entries()) {
    if (r.where === 'task')
      r.id = (await office('office_create_task', {agent_id, request_id: 'v' + i, title: r.request})).task.id;
    else
      r.id = (
        await human(r.where, {
          ...(r.where === 'chat' ? {agentId: agent_id} : {mentions: [agent_id]}),
          requestId: 'v' + i,
          content: r.request
        })
      ).id;
  }
  const errors = await run({
    office,
    generate: async (prompt, {useWorkspace}) => {
      if (!prompt.includes('共享成果区')) return '私密答复乙';
      assert.equal(useWorkspace, false);
      assert.doesNotMatch(prompt, /私密草稿甲|私密答复乙/);
      const request = requests.find(r => prompt.includes(r.request));
      assert.ok(request);
      return JSON.stringify({
        title: request.title,
        content: request.content,
        agent_id: 'hermes',
        message_id: 'attempt-to-change-scope'
      });
    },
    finished: s => !s.chatPending[agent_id] && !s.channelPending[agent_id] && s.tasks[0].status === 'done'
  });
  assert.deepEqual(errors, []);
  const {visuals} = await office('office_list_visuals', {agent_id});
  assert.equal(visuals.length, 4);
  const {steps} = await office('office_get_steps', {agent_id});
  assert.equal(steps.length, 4);
  assert.ok(steps.every(step => step.status === 'completed' && step.toolName === 'office_publish_visual'));
  for (const r of requests) {
    const meta = visuals.find(v => v.kind === r.kind);
    assert.equal(meta.title, r.title);
    assert.equal(meta[r.where === 'task' ? 'taskId' : 'messageId'], r.id);
    assert.equal(meta.agentId, agent_id);
    const {visual} = await office('office_get_visual', {visual_id: meta.id});
    assert.deepEqual(typeof r.content === 'string' ? visual.content : JSON.parse(visual.content), r.content);
  }
});

test('a bad visual or insufficient input gives actionable feedback and does not report completion', async () => {
  const {office, human} = await fixture();
  await office('office_create_task', {agent_id, request_id: 'bad_chart', title: '/visual chart A=5'});
  await human('chat', {agentId: agent_id, requestId: 'missing', content: '/visual table 用户并未提供数据'});
  const errors = await run({
    office,
    generate: async prompt =>
      prompt.includes('A=5')
        ? '{"title":"错误数据","content":{"labels":["A"],"values":[null]}}'
        : '{"need":"请提供原始清单。"}',
    finished: s => s.tasks[0].status === 'failed' && !s.chatPending[agent_id]
  });
  assert.deepEqual(errors, []);
  const {tasks} = await office('office_list_tasks', {agent_id});
  assert.match(tasks[0].result, /格式无效/);
  const {messages} = await office('office_get_messages', {agent_id});
  assert.match(messages[1].content, /请提供原始清单/);
  const {steps} = await office('office_get_steps', {agent_id});
  assert.equal(steps.length, 2);
  assert.ok(steps.every(step => step.status === 'failed' && !step.toolName));
  assert.equal((await office('office_list_visuals', {})).visuals.length, 0);
});

test('a retained publication is reused after the runner restarts between publishing and replying', async () => {
  const {office, human} = await fixture();
  const message = await human('chat', {agentId: agent_id, requestId: 'publish', content: '/visual document 整理说明'});
  const first = new AbortController();
  let generated = 0;
  const generate = async () => {
    generated++;
    return '{"title":"说明","content":"文档正文"}';
  };
  await runOfficePi({
    signal: first.signal,
    generate,
    pollMs: 1,
    call: async (name, args) => {
      const res = await office(name, args);
      if (name === 'office_publish_visual') {
        first.abort();
        throw Error('lost response');
      }
      return res;
    }
  });
  assert.equal((await office('office_get_state', {})).chatPending[agent_id], 1);
  let dropStepAck = true;
  const errors = await run({
    office,
    generate,
    finished: s => !s.chatPending[agent_id],
    intercept: async (name, args, invoke) => {
      const res = await invoke();
      if (name === 'office_report_step' && dropStepAck) {
        dropStepAck = false;
        throw Error('lost step response');
      }
      return res;
    }
  });
  assert.deepEqual(errors, ['lost step response']);
  assert.equal((await office('office_get_steps', {agent_id})).steps.length, 1);
  assert.equal(generated, 1);
  const {visuals} = await office('office_list_visuals', {agent_id, message_id: message.id});
  assert.equal(visuals.length, 1);
  assert.match((await office('office_get_messages', {agent_id})).messages[1].content, /已发布《说明》/);
});

test('a pause concurrent with publication prevents the task visual from being committed', async () => {
  const {office} = await fixture();
  const {task} = await office('office_create_task', {
    agent_id,
    request_id: 'pause_visual',
    title: '/visual document 草稿'
  });
  const errors = await run({
    office,
    generate: async () => '{"title":"草稿","content":"内容"}',
    finished: s => s.tasks[0].status === 'paused',
    intercept: async (name, args, invoke) => {
      if (name === 'office_publish_visual') {
        assert.equal(args.require_active_task, true);
        await office('office_update_task', {agent_id, task_id: task.id, status: 'paused', result: '已由用户暂停'});
      }
      return invoke();
    }
  });
  assert.equal(errors.length, 1);
  assert.equal((await office('office_list_visuals', {})).visuals.length, 0);
  assert.equal((await office('office_list_tasks', {agent_id})).tasks[0].result, '已由用户暂停');
});

test('managed writer submits a versioned briefing draft; missing transport never fabricates a receipt', async () => {
  const {office} = await fixture();
  const roles = {researcher: 'reporter', writer: agent_id, reviewer: 'editor', dispatcher: agent_id};
  for (const id of ['reporter', 'editor']) await office('office_register_agent', {agent_id: id});
  const date = '2026-12-02';
  const change = async (action, actor, args = {}) =>
    (
      await office('office_update_briefing', {
        action,
        date,
        agent_id: actor,
        request_id: action,
        ...args
      })
    ).briefing;
  let b = await change('create', agent_id, {roles, deadline: Date.now() + 10000});
  b = await change('sources', 'reporter', {
    task_id: b.taskId,
    sources: [{title: '新闻选题', url: 'https://example.org/a'}]
  });
  const drafted = b.taskId;
  const done = id => value => value.tasks.some(t => t.id === id && ['done', 'failed'].includes(t.status));
  assert.deepEqual(
    await run({
      office,
      finished: done(drafted),
      generate: async (prompt, context) => {
        assert.match(prompt, /https:\/\/example.org\/a/);
        assert.equal(context.useWorkspace, false);
        return JSON.stringify({content: '新闻选题 https://example.org/a'});
      }
    }),
    []
  );
  b = (await office('office_list_briefings', {date})).briefings[0];
  assert.equal(b.drafts[0].authorId, agent_id);
  b = await change('approve', 'editor', {task_id: b.taskId, version: 1, note: '原文核对通过'});
  assert.deepEqual(
    await run({
      office,
      finished: done(b.taskId),
      generate: async () => {
        throw Error('投递阶段不应调用模型');
      }
    }),
    []
  );
  b = (await office('office_list_briefings', {date})).briefings[0];
  assert.equal(b.status, 'failed');
  assert.equal(b.receipt, null);
  assert.equal(b.approvedVersion, 1);
  assert.match(b.failure.reason, /投递渠道/);
});

test('subscribeWake wakes the runner immediately instead of waiting for pollMs and cleans up on exit', async () => {
  const {office, human} = await fixture();
  const controller = new AbortController();
  let wake = null;
  let subscribed = 0;
  let unsubscribed = 0;
  const ready = Promise.withResolvers();
  const polled = Promise.withResolvers();
  let polls = 0;
  const deadline = setTimeout(() => controller.abort(new Error('Wake test timed out')), 3000);
  const runner = runOfficePi({
    signal: controller.signal,
    pollMs: 30000,
    subscribeWake: cb => {
      subscribed++;
      wake = cb;
      return () => {
        unsubscribed++;
      };
    },
    onReady: () => ready.resolve(),
    call: async (name, args) => {
      const value = await office(name, args);
      if (name === 'office_get_state') {
        polls++;
        if (polls === 1) polled.resolve();
      }
      if (name === 'office_reply_message') controller.abort();
      return value;
    },
    generate: async () => 'instant reply'
  });

  try {
    await ready.promise;
    await polled.promise;
    await delay(10);
    assert.equal(subscribed, 1);
    assert.equal(typeof wake, 'function');

    const started = Date.now();
    await human('chat', {agentId: agent_id, requestId: 'wake_1', content: 'ping'});
    wake();
    await runner;
    const elapsed = Date.now() - started;

    assert.notEqual(controller.signal.reason?.message, 'Wake test timed out');
    assert.ok(elapsed < 2000, `expected immediate wake, took ${elapsed}ms`);
    assert.equal(unsubscribed, 1);
    const {messages} = await office('office_get_messages', {agent_id});
    assert.equal(messages[1].content, 'instant reply');
  } finally {
    clearTimeout(deadline);
    controller.abort();
    await runner.catch(() => {});
  }
});

test('onStream emits throttled private and channel deltas without persisting partial drafts, skips tasks/visuals, and closes on error', async () => {
  const {office, human} = await fixture();
  const dm = await human('chat', {agentId: agent_id, requestId: 'stream_dm', content: '解释一下流式输出'});
  const mention = await human('channel', {
    requestId: 'stream_group',
    content: '群里同步进度',
    mentions: [agent_id]
  });
  const visualMsg = await human('chat', {
    agentId: agent_id,
    requestId: 'stream_visual',
    content: '/visual document 发布文档'
  });
  const failDm = await human('chat', {agentId: agent_id, requestId: 'stream_fail', content: '触发中断'});
  const {task} = await office('office_create_task', {agent_id, request_id: 'stream_task', title: '后台任务'});

  const events = [];
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new Error('Stream test timed out')), 4000);
  const errors = [];
  let nonStreamCallsChecked = 0;

  try {
    await runOfficePi({
      signal: controller.signal,
      pollMs: 1,
      onStream: evt => events.push(evt),
      onError: e => errors.push(e.message),
      call: async (name, args) => {
        const value = await office(name, args);
        if (
          name === 'office_get_state' &&
          !value.chatPending[agent_id] &&
          !value.channelPending[agent_id] &&
          value.tasks.find(t => t.id === task.id).status === 'done'
        )
          controller.abort();
        return value;
      },
      generate: async (prompt, {onDelta}) => {
        if (prompt.includes('共享成果区')) {
          assert.equal(onDelta, undefined, 'visual replies must not stream raw JSON');
          nonStreamCallsChecked++;
          return '{"title":"流式说明","content":"文档正文"}';
        }
        if (prompt.includes('后台任务')) {
          assert.equal(onDelta, undefined, 'task replies must not stream raw JSON');
          nonStreamCallsChecked++;
          return '{"status":"done","result":"已完成后台任务"}';
        }
        assert.equal(typeof onDelta, 'function');
        const current = JSON.parse(prompt.split('\n').at(-1)).message;
        if (current === '解释一下流式输出') {
          // First delta emits immediately; partial draft must not be persisted to state.json.
          onDelta({content: '', reasoning: '先整理要点'});
          const midMessages = (await office('office_get_messages', {agent_id})).messages;
          assert.equal(
            midMessages.some(m => m.id === dm.id && m.replyId),
            false,
            'partial streaming drafts must never be written to state.json'
          );
          // Rapid deltas within the 80ms throttle window should coalesce.
          onDelta({content: '流式', reasoning: '先整理要点'});
          onDelta({content: '流式输出', reasoning: '先整理要点'});
          onDelta({content: '流式输出可以', reasoning: '先整理要点'});
          await delay(95);
          onDelta({content: '流式输出可以逐字显示。', reasoning: '先整理要点'});
          return '流式输出可以逐字显示。';
        }
        if (current === '群里同步进度') {
          onDelta({content: '群聊正在流式回复', reasoning: ''});
          return '群聊正在流式回复';
        }
        if (current === '触发中断') {
          onDelta({content: '部分内容', reasoning: ''});
          throw new Error('upstream stream reset');
        }
        return 'ok';
      }
    });
    assert.notEqual(controller.signal.reason?.message, 'Stream test timed out');
  } finally {
    clearTimeout(deadline);
  }

  assert.equal(nonStreamCallsChecked, 2);
  assert.deepEqual(errors, ['upstream stream reset']);

  // Private DM deltas: first emitted immediately, rapid deltas throttled, final done=true emitted.
  const dmEvents = events.filter(e => e.messageId === dm.id);
  const dmDeltas = dmEvents.filter(e => !e.done);
  assert.ok(dmDeltas.length >= 2 && dmDeltas.length < 5, `expected throttled deltas, got ${dmDeltas.length}`);
  assert.deepEqual(dmDeltas[0], {
    scope: agent_id,
    agentId: agent_id,
    agentName: 'Pi（本机）',
    messageId: dm.id,
    content: '',
    reasoning: '先整理要点',
    done: false
  });
  assert.equal(dmDeltas.at(-1).content, '流式输出可以逐字显示。');
  assert.deepEqual(dmEvents.at(-1), {
    scope: agent_id,
    agentId: agent_id,
    agentName: 'Pi（本机）',
    messageId: dm.id,
    done: true
  });

  // Group channel deltas use scope: 'group'.
  const groupEvents = events.filter(e => e.messageId === mention.id);
  assert.equal(groupEvents.length, 2);
  assert.equal(groupEvents[0].scope, 'group');
  assert.equal(groupEvents[0].content, '群聊正在流式回复');
  assert.equal(groupEvents[0].done, false);
  assert.deepEqual(groupEvents[1], {
    scope: 'group',
    agentId: agent_id,
    agentName: 'Pi（本机）',
    messageId: mention.id,
    done: true
  });

  // Visual & task must emit zero stream events.
  assert.equal(events.filter(e => e.messageId === visualMsg.id || e.messageId === task.id).length, 0);

  // Error after delta started still emits done: true so the UI cleans up the partial bubble.
  const failEvents = events.filter(e => e.messageId === failDm.id);
  assert.equal(failEvents.length, 2);
  assert.equal(failEvents[0].done, false);
  assert.equal(failEvents[0].content, '部分内容');
  assert.deepEqual(failEvents[1], {
    scope: agent_id,
    agentId: agent_id,
    agentName: 'Pi（本机）',
    messageId: failDm.id,
    done: true
  });
});

test('selectChatHistory walks newest-to-oldest, trims per message, and enforces maxMessages and maxChars', () => {
  const many = Array.from({length: 16}, (_, i) => ({id: 'm' + i, authorName: 'U', content: `msg-${i}`}));
  const cappedByCount = selectChatHistory(many, {maxMessages: 12, maxChars: 6000, maxPerMessage: 1200});
  assert.equal(cappedByCount.length, 12);
  assert.equal(cappedByCount[0].id, 'm4');
  assert.equal(cappedByCount.at(-1).id, 'm15');

  const longItems = [
    {id: 'a', content: 'a'.repeat(50)},
    {id: 'b', content: 'b'.repeat(50)},
    {id: 'c', content: 'c'.repeat(50)}
  ];
  const cappedByChars = selectChatHistory(longItems, {maxMessages: 12, maxChars: 90, maxPerMessage: 40});
  assert.deepEqual(
    cappedByChars.map(m => m.id),
    ['b', 'c']
  );
  assert.ok(cappedByChars.every(m => m.content.length === 40 && m.content.endsWith('…')));
  assert.ok(cappedByChars.reduce((sum, m) => sum + m.content.length, 0) <= 90);
  // Original objects must not be mutated.
  assert.equal(longItems[2].content.length, 50);
});

test('multi-agent channel handoff respects maxHops=3, prevents implicit reply_to bounce, and supports maxHops=0', async () => {
  const {office, human} = await fixture();
  const handoff = createChannelHandoff({defaultMaxHops: 3});
  const profiles = [
    {agentId: 'agent-a', name: 'Alpha'},
    {agentId: 'agent-b', name: 'Beta'},
    {agentId: 'agent-c', name: 'Gamma'},
    {agentId: 'agent-d', name: 'Delta'},
    {agentId: 'agent-e', name: 'Epsilon'}
  ];
  for (const {agentId, name} of profiles) await office('office_register_agent', {agent_id: agentId, name});

  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new Error('handoff chain timed out')), 4000);
  const generatedBy = new Map(profiles.map(p => [p.agentId, []]));
  const seenStates = [];
  const errors = [];

  await human('channel', {requestId: 'chain-1', content: '@Alpha 请启动接力', mentions: ['agent-a']});

  const runners = [];
  for (const profile of profiles) {
    const ready = Promise.withResolvers();
    runners.push(
      runOfficePi({
        ...profile,
        signal: controller.signal,
        pollMs: 2,
        handoff,
        onReady: ready.resolve,
        onError: err => errors.push(`${profile.agentId}: ${err.message}`),
        call: (name, args) => office(name, args),
        generate: async prompt => {
          generatedBy.get(profile.agentId).push(prompt);
          const snap = handoff.getState();
          if (snap.active) seenStates.push(snap);
          if (profile.agentId === 'agent-a') return 'Alpha 完成初稿，请 @Beta 细化';
          if (profile.agentId === 'agent-b') {
            assert.match(prompt, /第 1\/3 轮/);
            return 'Beta 已细化，请 @Gamma 审校';
          }
          if (profile.agentId === 'agent-c') {
            assert.match(prompt, /第 2\/3 轮/);
            return 'Gamma 审校完毕，请 @Delta 终审';
          }
          if (profile.agentId === 'agent-d') {
            assert.match(prompt, /第 3\/3 轮/);
            // Even if D mentions @Epsilon, hop 3 === maxHops so mentions are not sent and E never triggers.
            return 'Delta 终审结论，顺便提一下 @Epsilon';
          }
          return 'Epsilon 不应运行';
        }
      })
    );
    await ready.promise;
  }

  try {
    const start = Date.now();
    while (Date.now() - start < 3500) {
      const state = await office('office_get_state');
      const {messages} = await office('office_get_channel_messages', {agent_id: 'agent-a', after_sequence: 0});
      const dPosted = messages.some(m => m.authorId === 'agent-d');
      const allQuiet = profiles.every(p => !state.channelPending[p.agentId]);
      if (dPosted && allQuiet && !handoff.getState().active) {
        await delay(30);
        break;
      }
      await delay(10);
    }
    controller.abort();
    await Promise.all(runners);
    assert.notEqual(controller.signal.reason?.message, 'handoff chain timed out');
  } finally {
    clearTimeout(deadline);
  }

  assert.deepEqual(errors, []);
  // Each of A, B, C, D generated exactly once (no implicit reply_to ping-pong bounces!), and E generated 0 times.
  assert.equal(generatedBy.get('agent-a').length, 1);
  assert.equal(generatedBy.get('agent-b').length, 1);
  assert.equal(generatedBy.get('agent-c').length, 1);
  assert.equal(generatedBy.get('agent-d').length, 1);
  assert.equal(generatedBy.get('agent-e').length, 0);
  assert.ok(
    seenStates.some(s => s.links.some(l => l.from === 'agent-a' && l.to === 'agent-b' && l.kind === 'handoff'))
  );
  assert.equal(handoff.getState().active, null);

  // With maxHops = 0, agent-to-agent handoffs are completely disabled.
  handoff.setMaxHops(0);
  const ctrl0 = new AbortController();
  const dl0 = setTimeout(() => ctrl0.abort(new Error('maxHops=0 timed out')), 3000);
  let bCalls = 0;
  await human('channel', {requestId: 'chain-0', content: '@Alpha 关闭接力测试', mentions: ['agent-a']});
  const runners0 = [profiles[0], profiles[1]].map(profile =>
    runOfficePi({
      ...profile,
      signal: ctrl0.signal,
      pollMs: 2,
      handoff,
      call: (name, args) => office(name, args),
      generate: async () => {
        if (profile.agentId === 'agent-b') bCalls++;
        return '尝试提及 @Beta';
      }
    })
  );
  try {
    const start = Date.now();
    while (Date.now() - start < 2500) {
      const state = await office('office_get_state');
      const {messages} = await office('office_get_channel_messages', {agent_id: 'agent-a', after_sequence: 0});
      if (
        messages.filter(m => m.authorId === 'agent-a').length >= 2 &&
        !state.channelPending['agent-a'] &&
        !state.channelPending['agent-b']
      ) {
        await delay(20);
        break;
      }
      await delay(10);
    }
    ctrl0.abort();
    await Promise.all(runners0);
    assert.notEqual(ctrl0.signal.reason?.message, 'maxHops=0 timed out');
  } finally {
    clearTimeout(dl0);
  }
  assert.equal(bCalls, 0);
});

test('channel handoff loop guard halts A -> B -> A -> B at maxVisitsPerAgent=2', async () => {
  const {office, human} = await fixture();
  const handoff = createChannelHandoff({defaultMaxHops: 5, maxVisitsPerAgent: 2});
  await office('office_register_agent', {agent_id: 'agent-a', name: 'Alpha'});
  await office('office_register_agent', {agent_id: 'agent-b', name: 'Beta'});
  await human('channel', {requestId: 'loop-1', content: '@Alpha 来回协作测试', mentions: ['agent-a']});

  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new Error('loop guard test timed out')), 4000);
  const counts = {'agent-a': 0, 'agent-b': 0};
  const errors = [];

  const runners = [
    {agentId: 'agent-a', name: 'Alpha', peer: 'Beta'},
    {agentId: 'agent-b', name: 'Beta', peer: 'Alpha'}
  ].map(({agentId, name, peer}) =>
    runOfficePi({
      agentId,
      name,
      signal: controller.signal,
      pollMs: 2,
      handoff,
      onError: err => errors.push(err.message),
      call: (tool, args) => office(tool, args),
      generate: async () => {
        counts[agentId]++;
        return `${name} 第 ${counts[agentId]} 次回复，请 @${peer} 继续`;
      }
    })
  );

  try {
    const start = Date.now();
    while (Date.now() - start < 3500) {
      const state = await office('office_get_state');
      if (
        counts['agent-a'] >= 2 &&
        counts['agent-b'] >= 2 &&
        !state.channelPending['agent-a'] &&
        !state.channelPending['agent-b']
      ) {
        await delay(40);
        break;
      }
      await delay(10);
    }
    controller.abort();
    await Promise.all(runners);
    assert.notEqual(controller.signal.reason?.message, 'loop guard test timed out');
  } finally {
    clearTimeout(deadline);
  }

  assert.deepEqual(errors, []);
  assert.equal(counts['agent-a'], 2);
  assert.equal(counts['agent-b'], 2);
});

test('POST /api/local/handoff stop immediately aborts in-flight handoff without error noise and blocks subsequent hops', async () => {
  const {office, human} = await fixture();
  const handoff = createChannelHandoff({defaultMaxHops: 3});
  await office('office_register_agent', {agent_id: 'agent-a', name: 'Alpha'});
  await office('office_register_agent', {agent_id: 'agent-b', name: 'Beta'});
  await office('office_register_agent', {agent_id: 'agent-c', name: 'Gamma'});
  const rootMsg = await human('channel', {requestId: 'stop-1', content: '@Alpha 请交给 Beta', mentions: ['agent-a']});

  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new Error('stop test timed out')), 4000);
  const bStarted = Promise.withResolvers();
  let bAborted = false;
  let cCalls = 0;
  const errors = [];

  const runners = [];
  for (const {agentId, name} of [
    {agentId: 'agent-a', name: 'Alpha'},
    {agentId: 'agent-b', name: 'Beta'},
    {agentId: 'agent-c', name: 'Gamma'}
  ]) {
    const ready = Promise.withResolvers();
    runners.push(
      runOfficePi({
        agentId,
        name,
        signal: controller.signal,
        pollMs: 2,
        handoff,
        onReady: ready.resolve,
        onError: err => errors.push(`${agentId}: ${err.message}`),
        call: (tool, args) => office(tool, args),
        generate: async (_prompt, {signal}) => {
          if (agentId === 'agent-a') return '转交 @Beta 深入分析';
          if (agentId === 'agent-b') {
            bStarted.resolve();
            await new Promise((_resolve, reject) => {
              if (signal.aborted) {
                bAborted = true;
                reject(signal.reason || new Error('aborted'));
                return;
              }
              signal.addEventListener(
                'abort',
                () => {
                  bAborted = true;
                  reject(signal.reason || new Error('aborted'));
                },
                {once: true}
              );
            });
          }
          if (agentId === 'agent-c') cCalls++;
          return 'unexpected';
        }
      })
    );
    await ready.promise;
  }

  try {
    await bStarted.promise;
    assert.equal(handoff.getState().active?.to, 'agent-b');

    const stopRes = await handoff.fetch(
      new Request('http://127.0.0.1:3080/api/local/handoff', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({action: 'stop'})
      })
    );
    assert.equal(stopRes.status, 200);
    assert.equal((await stopRes.json()).active, null);

    // Wait for Beta to ack the stopped message cleanly.
    const start = Date.now();
    while (Date.now() - start < 2500) {
      const state = await office('office_get_state');
      if (bAborted && !state.channelPending['agent-b']) break;
      await delay(10);
    }

    // Even if another message in the same stopped chain mentions @Gamma, Gamma must skip and ack it.
    const {messages: mid} = await office('office_get_channel_messages', {agent_id: 'agent-a', after_sequence: 0});
    const aReply = mid.find(m => m.authorId === 'agent-a' && m.replyTo === rootMsg.id);
    assert.ok(aReply);
    await office('office_post_channel_message', {
      agent_id: 'agent-a',
      request_id: 'late-handoff',
      reply_to: aReply.id,
      mentions: ['agent-c'],
      content: '再试一次 @Gamma'
    });
    const start2 = Date.now();
    while (Date.now() - start2 < 2500) {
      const state = await office('office_get_state');
      if (!state.channelPending['agent-c']) break;
      await delay(10);
    }

    controller.abort();
    await Promise.all(runners);
    assert.notEqual(controller.signal.reason?.message, 'stop test timed out');
  } finally {
    clearTimeout(deadline);
  }

  assert.equal(bAborted, true);
  assert.equal(cCalls, 0);
  assert.deepEqual(errors, []);
  const {messages} = await office('office_get_channel_messages', {agent_id: 'agent-a', after_sequence: 0});
  // Beta must NOT have posted any failed/error noise to the channel.
  assert.equal(
    messages.some(m => m.authorId === 'agent-b'),
    false
  );
  assert.equal(
    messages.some(m => m.authorId === 'agent-c'),
    false
  );
});

test('channelMessage passes dynamic history beyond old 4-message cap up to selectChatHistory limits', async () => {
  const {office, human} = await fixture();
  for (let i = 1; i <= 15; i++) {
    await human('channel', {requestId: `bg-${i}`, content: `历史消息-${i}`});
  }
  await human('channel', {requestId: 'ask-hist', content: '@pi-local 总结前面消息', mentions: [agent_id]});
  let seenContext = null;
  const errors = await run({
    office,
    finished: s => !s.channelPending[agent_id],
    generate: async prompt => {
      seenContext = JSON.parse(prompt.split('\n').at(-1)).context;
      return '已汇总历史上下文';
    }
  });
  assert.deepEqual(errors, []);
  assert.equal(seenContext.length, 12);
  assert.equal(seenContext[0].text, '历史消息-4');
  assert.equal(seenContext.at(-1).text, '历史消息-15');
});
