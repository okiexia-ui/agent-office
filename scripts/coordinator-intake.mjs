// Private-chat orders to the Harness seat become Coordinator goals inside this app process,
// replacing Harness 2.16's mac_bridge.py polling and launchd service (migration-gap.md, step 3).
// Each user message maps to one goal through an idempotent request_id; the message gets a
// single reply once there is something to say: waiting for approval, delivered or failed.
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
  return clip('已完成，全部任务通过独立验收。\n\n' + parts.join('\n\n') + (link ? '\n\n完整交付：' + link : ''));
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
  const announced = new Set(),
    woken = new Set();
  const delivering = new Map();
  const lifetime = new AbortController();
  async function recoverDelivery(row) {
    const lease = row.lease || row.lostLease;
    const channel = row.id.startsWith('hf_done_');
    const {messages = []} = await officeCall(channel ? 'office_get_channel_messages' : 'office_get_messages', {
      agent_id: agentId,
      ...(channel && {after_sequence: 0})
    });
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
  function deliver(tool, args, authoritativeGoal) {
    if (!scheduler) return officeCall(tool, args);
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
          goal: authoritativeGoal || args.content.slice(0, 80)
        },
        async ({recordEvidence}) => {
          let result;
          try {
            result = await officeCall(tool, args);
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
  const reply = (message, content) =>
    deliver('office_reply_message', {
      agent_id: agentId,
      message_id: message.id,
      request_id: replyId(message.id),
      content: clip(content)
    });

  async function respond(message, goal) {
    const link = goalLink(goal);
    if (goal.status === 'awaiting_approval')
      return reply(
        message,
        '计划已生成，等待批准。' + (goal.reason ? goal.reason : '') + (link ? '\n请在工作台批准：' + link : '')
      );
    if (goal.status === 'awaiting_acceptance' || goal.status === 'delivered')
      return reply(message, resultText(goal, deliveryLink(goal)));
    if (goal.status === 'needs_attention')
      return reply(message, '这项工作需要你处理：' + (goal.reason || '请到工作台查看。') + (link ? '\n' + link : ''));
  }

  // A goal that first waited for approval already used its one reply; its result goes to the channel.
  async function announce(goal) {
    if (announced.has(goal.id)) return;
    if (!['awaiting_acceptance', 'delivered'].includes(goal.status)) return;
    if (!goal.history?.some(h => h.event === 'awaiting_approval')) return;
    await deliver('office_post_channel_message', {
      agent_id: agentId,
      request_id: 'hf_done_' + goal.id.replace(/-/g, '').slice(0, 32),
      content: resultText(goal, deliveryLink(goal))
    });
    if (!scheduler || scheduler.get('delivery/hf_done_' + goal.id.replace(/-/g, '').slice(0, 32))?.status === 'done')
      announced.add(goal.id);
  }

  async function pass() {
    let pending;
    try {
      ({messages: pending = []} = await officeCall('office_get_messages', {agent_id: agentId, pending_only: true}));
    } catch {
      return; // No Harness seat in this office: nothing to take.
    }
    for (const message of pending) {
      if (message.role !== 'user' || message.agentId !== agentId || message.replyId) continue;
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
          goal = await coordinator.create({
            goal: text,
            token_budget: tokenBudget,
            request_id: intakeRequestId(message.id),
            source: 'private_chat'
          });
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
    for (const goal of (await coordinator.list()).filter(g => g.source === 'private_chat'))
      await announce(goal).catch(error => {
        if (!stopped) onError(error);
      });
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
