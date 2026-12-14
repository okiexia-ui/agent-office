// Private-chat orders to the Harness seat become Coordinator goals inside this app process,
// replacing Harness 2.16's mac_bridge.py polling and launchd service (migration-gap.md, step 3).
// Each user message maps to one goal through an idempotent request_id; the message gets a
// single private reply card that follows approval, execution and delivery.
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

export const INTAKE_AGENT_ID = 'harness';
export const LEGACY_SERVICE = 'local.agent-office.harness';
const DEFAULT_BUDGET = 200_000;
const HELP = new Set(['帮助', '怎么用', 'help', '/help']);
const DEMO = new Set(['演示', '离线演示', 'demo']);
const HELP_TEXT =
  '直接告诉我想做什么。我会交给 Coordinator 拆成不超过 5 项的计划，分给 Claude、Codex 或 Antigravity 执行，再由另一个模型独立验收。' +
  '计划不含推送、发送、删除、部署、付款等对外操作时自动开始；否则先等你在「工作流 · Coordinator」里批准。发“演示”可离线试跑。';
const DEMO_TEXT =
  '离线演示（不调用模型、不消耗额度）：\n' +
  '1. 收到私聊后生成一个 Coordinator 目标，最多 5 项任务。\n' +
  '2. 没有对外操作的计划自动批准；含“部署”“发送”等字样或外部 MCP 节点时停下等你批准。\n' +
  '3. 每项产出由不同模型独立验收，全部通过后在这里回复结果，可在工作台下载交付物。';

export function intakeRequestId(messageId) {
  return 'hf_msg_' + createHash('sha256').update(String(messageId)).digest('hex').slice(0, 24);
}
function replyId(messageId) {
  return 'hf_reply_' + createHash('sha256').update(String(messageId)).digest('hex').slice(0, 24);
}
function clip(text, max = 3900) {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}
function finalTasks(goal) {
  const used = new Set(goal.tasks.flatMap(t => t.depends_on));
  return goal.tasks.filter(t => !used.has(t.id));
}
function resultText(goal, link) {
  const parts = finalTasks(goal).map(t => '【' + t.title + '】\n' + (t.artifact || ''));
  const suffix = link ? '\n\n完整交付：' + link : '';
  return clip('已完成，全部任务通过独立验收。\n\n' + parts.join('\n\n'), 3899 - suffix.length) + suffix;
}

const run = (file, args) => new Promise(resolve => execFile(file, args, {timeout: 5000}, error => resolve(!error)));

// Harness 2.16 still taking orders (its launchd job or the mac.lock held by mac_bridge.py)
// would answer the same private chats, so intake pauses until it is turned off.
export async function legacyHarnessRunning({
  exec = run,
  platform = process.platform,
  uid = process.getuid?.(),
  harnessDir = process.env.OFFICE_LEGACY_HARNESS_DIR
} = {}) {
  if (platform === 'darwin' && uid !== undefined)
    if (await exec('/bin/launchctl', ['print', 'gui/' + uid + '/' + LEGACY_SERVICE]))
      return '旧版 Harness 接单服务（' + LEGACY_SERVICE + '）仍在运行';
  if (harnessDir) {
    const lock = path.join(harnessDir, '.runtime', 'mac.lock');
    const present = await fs.access(lock).then(
      () => true,
      () => false
    );
    if (present && (await exec('/usr/sbin/lsof', ['-t', lock]))) return '旧版 Harness 的 mac.lock 仍被占用';
  }
  return '';
}

export function createPrivateChatIntake({
  officeCall,
  saveGoalReply,
  coordinator,
  scheduler,
  agentId = INTAKE_AGENT_ID,
  tokenBudget = DEFAULT_BUDGET,
  baseUrl = () => '',
  subscribe,
  wake = () => {},
  legacyCheck = legacyHarnessRunning,
  intervalMs = 30_000,
  onError = console.error
}) {
  let timer,
    unsubscribe,
    current,
    again = false,
    stopped = false,
    paused = '';
  const woken = new Set();
  const delivering = new Map();
  const lifetime = new AbortController();
  async function recoverDelivery(row) {
    const lease = row.lease || row.lostLease;
    // Receipts created by the retired channel path are never redelivered.
    if (row.id.startsWith('hf_done_')) return;
    const {messages = []} = await officeCall('office_get_messages', {agent_id: agentId});
    const receipt = messages.find(m => m.requestId === row.id);
    if (receipt)
      await scheduler.recoverEvidence(row.key, lease.id, {complete: true, receipt: receipt.id, output: receipt.id});
  }

  const link = suffix => {
    const base = baseUrl();
    return base ? base.replace(/\/$/, '') + suffix : '';
  };
  const goalLink = goal => link('/?coordinator=' + encodeURIComponent(goal.id));
  const deliveryLink = goal => link('/api/coordinator/goals/' + encodeURIComponent(goal.id) + '/delivery');
  function deliver(args, meta) {
    const send = () => (meta && saveGoalReply ? saveGoalReply(args, meta) : officeCall('office_reply_message', args));
    if (!scheduler) return send();
    const key = 'delivery/' + args.request_id;
    if (delivering.has(key) || scheduler.get(key)?.status === 'done') return;
    const job = (async () => {
      const row = scheduler.get(key);
      const lease = row?.lease || row?.lostLease;
      if (lease) {
        // A crash may have separated the office's committed message from this receipt.
        await recoverDelivery(row);
        if (scheduler.get(key)?.confirmation) return;
      }
      await scheduler.run(
        {
          key,
          id: args.request_id,
          source: 'private_chat',
          owner: agentId,
          title: '私聊结果投递',
          goal: '更新私聊任务状态',
          traceId: meta && 'goal-' + meta.id
        },
        async ({recordEvidence}) => {
          let result;
          try {
            result = await send();
          } catch (error) {
            throw Object.assign(error, {confirmation: true});
          }
          if (!result?.message?.id) throw Object.assign(Error('办公室未返回投递回执，待确认。'), {confirmation: true});
          recordEvidence({complete: true, receipt: result.message.id, output: result.message.id});
          return result.message.id;
        },
        {signal: lifetime.signal}
      );
    })()
      .catch(error => {
        if (!stopped) onError(error);
      })
      .finally(() => delivering.delete(key));
    delivering.set(key, job);
  }
  const reply = (message, content, goal) => {
    const legacyId = replyId(message.id);
    const meta = goal && {id: goal.id, revision: goal.revision, status: goal.status, legacyId};
    return deliver(
      {
        agent_id: agentId,
        message_id: message.id,
        request_id: meta ? legacyId + '_' + meta.revision : legacyId,
        content: clip(content)
      },
      meta
    );
  };

  async function respond(message, goal, prior) {
    if (prior?.privateGoal?.revision >= goal.revision) return;
    if (prior && !prior.privateGoal && prior.requestId !== replyId(message.id)) return;
    const link = goalLink(goal);
    if (goal.status === 'awaiting_approval')
      return reply(
        message,
        '计划已生成，等待批准。' + (goal.reason || '') + (link ? '\n请在工作台批准：' + link : ''),
        goal
      );
    if (goal.status === 'awaiting_acceptance' || goal.status === 'delivered')
      return reply(message, resultText(goal, deliveryLink(goal)), goal);
    if (goal.status === 'needs_attention')
      return reply(
        message,
        '这项工作需要你处理：' + (goal.reason || '请到工作台查看。') + (link ? '\n' + link : ''),
        goal
      );
    if (prior && goal.status === 'running' && prior.privateGoal?.status !== 'running')
      return reply(message, '计划已批准，正在执行。完成后会在此处更新结果。', goal);
  }

  async function pass() {
    let messages;
    try {
      ({messages = []} = await officeCall('office_get_messages', {agent_id: agentId}));
    } catch {
      return;
    }
    const orders = messages.filter(m => m.role === 'user' && m.agentId === agentId);
    const byId = new Map(messages.map(m => [m.id, m]));
    const ids = new Set(orders.map(m => intakeRequestId(m.id)));
    const goals = ids.size && coordinator.privateOrders ? await coordinator.privateOrders(ids) : new Map();
    for (const message of orders) {
      if (message.replyId) {
        const prior = byId.get(message.replyId);
        const goal = goals.get(intakeRequestId(message.id));
        if (prior && goal && prior.agentId === agentId && prior.replyTo === message.id)
          await respond(message, goal, prior).catch(onError);
        continue;
      }
      const text = String(message.content || '').trim();
      try {
        if (HELP.has(text)) {
          await reply(message, HELP_TEXT);
          continue;
        }
        if (DEMO.has(text)) {
          await reply(message, DEMO_TEXT);
          continue;
        }
        // create() returns the existing goal for a request_id, so redelivery never duplicates work.
        let goal;
        try {
          goal =
            goals.get(intakeRequestId(message.id)) ??
            (await coordinator.create({
              goal: text,
              token_budget: tokenBudget,
              request_id: intakeRequestId(message.id),
              source: 'private_chat'
            }));
        } catch (error) {
          if (error.status >= 400 && error.status < 500) {
            await reply(message, '暂时无法接单：' + error.message);
            continue;
          }
          throw error;
        }
        // Wake the Coordinator once per new goal; waking on every redelivery would feed its own events back.
        if (!woken.has(goal.id)) {
          woken.add(goal.id);
          if (goal.status === 'planning') wake();
        }
        await respond(message, goal);
      } catch (error) {
        if (!stopped) onError(error);
      }
    }
  }

  function poll() {
    if (stopped || paused) return Promise.resolve();
    if (current) {
      again = true;
      return current;
    }
    current = (async () => {
      do {
        again = false;
        await pass();
      } while (again && !stopped);
    })()
      .catch(error => {
        if (!stopped) onError(error);
      })
      .finally(() => {
        current = null;
      });
    return current;
  }

  return {
    async start() {
      if (timer || stopped) return;
      paused = await legacyCheck().catch(() => '');
      if (paused) {
        onError(new Error(paused + '，私聊接单已暂停。请先停用旧服务，再重新打开 Agent Office。'));
        return;
      }
      timer = setInterval(poll, intervalMs);
      timer.unref?.();
      unsubscribe = subscribe?.(poll);
      for (const row of scheduler?.interruptedDeliveries() || []) await recoverDelivery(row).catch(onError);
      await poll();
    },
    status: () => ({running: Boolean(timer) && !stopped, paused}),
    poll,
    async stop() {
      stopped = true;
      lifetime.abort();
      clearInterval(timer);
      unsubscribe?.();
      await current;
      await Promise.allSettled(delivering.values());
    }
  };
}
