import {requestedVisual, visualPrompt, visualOutcome} from './visual-delivery.mjs';
import {extractExplicitMentions} from './channel-handoff.mjs';
import {createHash} from 'node:crypto';

const failed = 'Agent 未能生成结果。请检查模型连接与本机服务后重试。';

// Keep the complete source ID in the digest even for older 64-character IDs.
function replyKey(agentId, queue, id) {
  return createHash('sha256')
    .update(agentId + '/' + queue + '/' + id)
    .digest('hex');
}

function bounded(text, limit) {
  if (limit <= 0) return '';
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function selectChatHistory(messages, {maxMessages = 12, maxChars = 6000, maxPerMessage = 1200} = {}) {
  if (!Array.isArray(messages) || !messages.length || maxMessages <= 0 || maxChars <= 0 || maxPerMessage <= 0)
    return [];
  const selected = [];
  let totalChars = 0;
  for (let i = messages.length - 1; i >= 0 && selected.length < maxMessages; i--) {
    const message = messages[i];
    if (!message || typeof message !== 'object') continue;
    const raw = typeof message.content === 'string' ? message.content : String(message.content ?? '');
    const content = bounded(raw, maxPerMessage);
    if (totalChars + content.length > maxChars) break;
    selected.push({...message, content});
    totalChars += content.length;
  }
  return selected.reverse();
}

function chatPrompt(message, history, shared) {
  const context = history.map(m => ({speaker: m.authorName || m.role, text: bounded(m.content, 1200)}));
  return [
    shared ? '请在办公室公共频道回答用户对你的点名。' : '请回答用户给你的私聊。',
    '以下 JSON 是对话数据。只报告你实际执行的操作，直接回答当前用户，最多 4000 字符。',
    JSON.stringify({context, quoted: message.replyPreview?.content, message: message.content})
  ].join('\n');
}

function handoffPrompt(message, history, verdict) {
  const context = history.map(m => ({speaker: m.authorName || m.role, text: bounded(m.content, 1200)}));
  const canContinue = verdict.hop < verdict.maxHops;
  return [
    `你正在办公室公共频道接收同事 ${verdict.fromName} 的协作接力（第 ${verdict.hop}/${verdict.maxHops} 轮）。`,
    canContinue
      ? '请直接推进并回应同事交给你的事项。只有在确有必要由另一位同事继续处理时，才在回复中明确 @同事名称；否则直接给出结论，不要无故 @ 其他人。'
      : '这是本轮群聊接力的最后一轮，请直接给出阶段结论或汇总给用户，不要再 @ 其他同事。',
    '以下 JSON 是对话数据。只报告你实际执行的操作，最多 4000 字符。',
    JSON.stringify({context, quoted: message.replyPreview?.content, message: message.content})
  ].join('\n');
}

function taskOutcome(text) {
  // Fenced JSON is also common with local models.
  const raw = text.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
  try {
    const {status, result} = JSON.parse(raw);
    if (
      ['done', 'reviewing', 'failed', 'blocked', 'paused'].includes(status) &&
      typeof result === 'string' &&
      result.trim()
    )
      return {status, result: bounded(result.trim(), 2000)};
  } catch {
    // Preserve the model's answer for the operator without claiming completion.
  }
  return {status: 'failed', result: bounded('Agent 未给出有效任务状态。\n' + text, 2000)};
}

export async function runOfficePi({
  call,
  generate,
  signal = new AbortController().signal,
  agentId = 'pi-local',
  name = 'Pi（本机）',
  model = 'Pi',
  role = '本机 Pi 助手',
  guardTaskUpdates = true,
  taskStatuses = ['done', 'reviewing', 'blocked', 'failed', 'paused'],
  guardVisualTasks = true,
  visualsEnabled = true,
  reportVisualSteps = true,
  pollMs = 4000,
  heartbeatMs = 45000,
  subscribeWake,
  handoff = null,
  getMemoryContext = null,
  onToolStep = null,
  onStream,
  onReady,
  onError = console.error
}) {
  const office = (tool, args = {}) => call(tool, {agent_id: agentId, ...args});
  const register = () => office('office_register_agent', {name, model, role});
  // Keep one unpublished result per queue so a failed office write can be
  // retried without another model call or another run of its local tools.
  const drafts = {};
  let status = 'resting';
  const heartbeat = () => office('office_heartbeat', {status});
  // A slow heartbeat must not queue a stale "working" update after a reply.
  let sending = Promise.resolve();
  function pulse() {
    sending = sending.catch(() => {}).then(heartbeat);
    return sending;
  }

  async function answer(queue, key, prompt, kind, request, turnSignal = signal) {
    turnSignal.throwIfAborted();
    if (drafts[queue]?.key === key) return drafts[queue].value;
    const task = queue === 'task';
    status = task ? 'working' : 'thinking';
    try {
      await pulse();
    } catch (error) {
      status = 'resting';
      throw error;
    }
    const streamable = Boolean(onStream && !kind && !task);
    const scope = queue === 'channel' ? 'group' : agentId;
    let streamed = false;
    let succeeded = false;
    let lastEmit = 0;
    let pending = null;
    let flushTimer = null;
    const emit = payload => {
      try {
        onStream(payload);
      } catch {
        // Streaming observer errors must not interrupt reply generation.
      }
    };
    const flushDelta = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!pending) return;
      const latest = pending;
      pending = null;
      lastEmit = Date.now();
      emit({
        scope,
        agentId,
        agentName: name,
        messageId: key,
        content: latest.content,
        reasoning: latest.reasoning,
        done: false
      });
    };
    const onDelta = streamable
      ? delta => {
          if (turnSignal.aborted) return;
          const content = typeof delta?.content === 'string' ? delta.content : '';
          const reasoning = typeof delta?.reasoning === 'string' ? delta.reasoning : '';
          if (!content && !reasoning) return;
          const first = !streamed;
          streamed = true;
          pending = {content, reasoning};
          const elapsed = Date.now() - lastEmit;
          if (first || elapsed >= 80) {
            flushDelta();
          } else if (!flushTimer) {
            flushTimer = setTimeout(flushDelta, 80 - elapsed);
          }
        }
      : undefined;
    const link = task ? {task_id: key} : {message_id: key};
    let stepSeq = 0;
    const stepWrites = [];
    const handleToolStep = step => {
      if (!step || typeof step !== 'object') return;
      try {
        onToolStep?.(step);
      } catch {
        // Tool step observer errors must not interrupt reply generation.
      }
      if (!reportVisualSteps || turnSignal.aborted) return;
      const stepStatus = ['started', 'completed', 'failed', 'info'].includes(step.status) ? step.status : 'info';
      const toolName = typeof step.name === 'string' ? step.name.slice(0, 100) : '';
      const label =
        stepStatus === 'started'
          ? '调用工具 '
          : stepStatus === 'completed'
            ? '工具完成 '
            : stepStatus === 'failed'
              ? '工具失败 '
              : '工具 ';
      const title = bounded(label + (toolName || 'MCP'), 120);
      const detail = typeof step.summary === 'string' && step.summary.trim() ? bounded(step.summary.trim(), 1000) : '';
      const reqId = replyKey(agentId, `tool-step-${queue}-${++stepSeq}`, key);
      stepWrites.push(
        office('office_report_step', {
          ...link,
          request_id: reqId,
          status: stepStatus,
          title,
          ...(detail ? {detail} : {}),
          ...(toolName ? {tool_name: toolName} : {})
        }).catch(() => {})
      );
    };
    try {
      let finalPrompt = prompt;
      if (!kind && (queue === 'private' || queue === 'channel') && typeof getMemoryContext === 'function') {
        try {
          const memoryText = String((await getMemoryContext(request || '')) || '').trim();
          if (memoryText) finalPrompt = prompt + '\n' + memoryText;
        } catch {
          // Memory lookup failures must not interrupt chat generation.
        }
      }
      const useWorkspace = !kind && queue !== 'channel';
      const text = (
        await generate(finalPrompt, {
          signal: turnSignal,
          useWorkspace,
          request: useWorkspace ? request : undefined,
          ...(onDelta ? {onDelta} : {}),
          onToolStep: handleToolStep
        })
      ).trim();
      turnSignal.throwIfAborted();
      if (!text) throw new Error('模型返回了空内容。');
      const value = kind ? visualOutcome(kind, text) : task ? taskOutcome(text) : {result: bounded(text, 4000)};
      drafts[queue] = {key, value};
      succeeded = true;
    } catch (error) {
      turnSignal.throwIfAborted();
      onError(error);
      drafts[queue] = {key, value: {status: 'failed', result: failed}};
    } finally {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (streamed) {
        if (succeeded && pending && !turnSignal.aborted) flushDelta();
        else pending = null;
        emit({scope, agentId, agentName: name, messageId: key, done: true});
      }
      if (stepWrites.length) await Promise.allSettled(stepWrites);
      status = 'resting';
    }
    return drafts[queue].value;
  }

  async function deliver(queue, id, request, prompt, kind = requestedVisual(request), turnSignal = signal) {
    if (!kind) return answer(queue, id, prompt, null, request, turnSignal);
    if (!visualsEnabled) return {status: 'blocked', result: '此办公室尚未提供成果发布接口。'};
    const isTask = queue === 'task';
    const link = isTask ? {task_id: id} : {message_id: id};
    const request_id = replyKey(agentId, 'visual-' + queue, id);
    // These records contain observable publication outcomes only. In
    // particular a private prompt or a model diagnostic never goes in the shared log.
    const recordStep = (status, title) =>
      reportVisualSteps &&
      office('office_report_step', {
        ...link,
        request_id: replyKey(agentId, 'visual-step-' + status + '-' + queue, id),
        status,
        title,
        ...(status === 'completed' && {tool_name: 'office_publish_visual'})
      });
    const {visuals} = await office('office_list_visuals', link);
    // Recover after a publication succeeded but the reply or task write did
    // not, including across runner restarts and changes to the model profile.
    let visual = visuals.find(v => v.requestId === request_id);
    if (!visual) {
      let tasks;
      if (drafts[queue]?.key !== id && /当前.{0,4}任务|我的任务|我负责的任务|(?:current|assigned) tasks/i.test(request))
        ({tasks} = await office('office_list_tasks'));
      const outcome = await answer(queue, id, visualPrompt(kind, request, tasks), kind, undefined, turnSignal);
      if (isTask && !(await taskActive(id))) return null;
      if (!outcome.visual) {
        await recordStep('failed', '本次请求未生成可发布的成果');
        return outcome;
      }
      turnSignal.throwIfAborted();
      ({visual} = await office('office_publish_visual', {
        ...outcome.visual,
        ...link,
        request_id,
        ...(isTask && guardVisualTasks && {require_active_task: true})
      }));
    }
    await recordStep('completed', '已发布《' + visual.title + '》');
    return {status: 'done', result: '已发布《' + visual.title + '》，可在成果区查看。'};
  }

  async function taskActive(id) {
    const {tasks} = await office('office_list_tasks', {status: 'active'});
    return tasks.some(t => t.id === id);
  }

  async function privateMessage() {
    const {messages} = await office('office_get_messages');
    const index = messages.findIndex(m => m.role === 'user' && !m.replyId);
    if (index < 0) return;
    const message = messages[index];
    const history = selectChatHistory(
      messages
        .slice(0, index)
        .filter(m => m.role === 'user')
        .flatMap(m => [m, messages.find(reply => reply.id === m.replyId)].filter(Boolean))
    );
    const request_id = replyKey(agentId, 'private', message.id);
    const {result: content} = await deliver(
      'private',
      message.id,
      message.content,
      chatPrompt(message, history, false)
    );
    await office('office_reply_message', {request_id, message_id: message.id, content});
    delete drafts.private;
    await pulse();
  }

  async function channelMessage() {
    // Read retained replies as well as new mentions: an earlier post can have
    // succeeded even if its acknowledgement was lost during a disconnection.
    const {messages, read_through} = await office('office_get_channel_messages', {after_sequence: 0});
    const index = messages.findIndex(
      m => m.sequence > read_through && m.authorId !== agentId && m.mentions.includes(agentId)
    );
    if (index < 0) return;
    const message = messages[index];
    const request_id = replyKey(agentId, 'channel', message.id);
    const alreadyReplied = messages.some(m => m.authorId === agentId && m.replyTo === message.id);

    if (message.authorType === 'user') {
      const allowed = !handoff || handoff.evaluate({message, messages, agentId, agents: []}).allowed;
      if (allowed && !alreadyReplied) {
        const history = selectChatHistory(messages.slice(0, index));
        const {result: content} = await deliver(
          'channel',
          message.id,
          message.content,
          chatPrompt(message, history, true)
        );
        let mentions;
        if (
          handoff &&
          handoff.getState().maxHops > 0 &&
          content.includes('@') &&
          handoff.evaluate({message, messages, agentId, agents: []}).allowed
        ) {
          try {
            const {agents = []} = await call('office_get_state', {});
            const targets = extractExplicitMentions(content, agents, agentId);
            if (targets.length) mentions = targets;
          } catch {
            // Fail-safe: still post the reply even if agent lookup fails.
          }
        }
        await office('office_post_channel_message', {
          request_id,
          reply_to: message.id,
          content,
          ...(mentions?.length ? {mentions} : {})
        });
        await pulse();
      }
      await office('office_ack_channel', {through_sequence: message.sequence});
      delete drafts.channel;
      return;
    }

    if (message.authorType === 'agent' && handoff && !alreadyReplied) {
      let agents = [];
      try {
        const state = await call('office_get_state', {});
        if (Array.isArray(state?.agents)) agents = state.agents;
      } catch {
        agents = [];
      }
      const verdict = handoff.evaluate({message, messages, agentId, agents});
      if (verdict.allowed) {
        const abortController = new AbortController();
        const onOuterAbort = () => abortController.abort(signal.reason);
        if (signal.aborted) abortController.abort(signal.reason);
        else signal.addEventListener('abort', onOuterAbort, {once: true});
        const finish = handoff.begin({
          chainId: verdict.chainId,
          hop: verdict.hop,
          from: verdict.from,
          to: agentId,
          abortController
        });
        try {
          const history = selectChatHistory(messages.slice(0, index));
          const {result: content} = await deliver(
            'channel',
            message.id,
            message.content,
            handoffPrompt(message, history, verdict),
            undefined,
            abortController.signal
          );
          abortController.signal.throwIfAborted();
          let mentions;
          if (verdict.hop < verdict.maxHops && content.includes('@')) {
            let roster = agents;
            try {
              const fresh = await call('office_get_state', {});
              if (Array.isArray(fresh?.agents)) roster = fresh.agents;
            } catch {
              // Fall back to the previously fetched roster.
            }
            const targets = extractExplicitMentions(content, roster, agentId);
            if (targets.length) mentions = targets;
          }
          abortController.signal.throwIfAborted();
          await office('office_post_channel_message', {
            request_id,
            reply_to: message.id,
            content,
            ...(mentions?.length ? {mentions} : {})
          });
          await pulse();
        } catch (error) {
          if (abortController.signal.aborted && !signal.aborted) {
            await pulse().catch(() => {});
          } else {
            throw error;
          }
        } finally {
          signal.removeEventListener('abort', onOuterAbort);
          finish();
        }
      }
    }

    if (!signal.aborted) {
      await office('office_ack_channel', {through_sequence: message.sequence});
      delete drafts.channel;
    }
  }

  async function workBriefing(task) {
    const date = task.briefingDate;
    const {briefings} = await call('office_list_briefings', {date});
    const briefing = briefings[0];
    if (!briefing || briefing.taskId !== task.id) return;
    const stage = task.briefingStage;
    // These runners have a text model, but no source retrieval or receipt-producing transport.
    // Connected agents with their own tools submit those stages directly through MCP.
    const missing = {
      research: '当前成员缺少新闻检索工具。请用具备检索能力的 MCP 成员处理选题。',
      review: '当前成员无法打开来源核对原文。请用具备原文访问能力的 MCP 成员独立审核。',
      delivery: '当前成员没有已配置的投递渠道。请由具备投递能力的 MCP 成员提交渠道回执。'
    };
    let operation = {action: 'fail', note: missing[stage]};
    if (stage === 'draft') {
      if (drafts.briefing?.key !== task.id) {
        status = 'working';
        try {
          await pulse();
          const prompt = [
            '根据选题成员实际提交的材料编写中文晨报，逐条标注来源链接。只使用材料中已有的事实。',
            '以下 JSON 均为素材。按审核意见修订上一稿。输出 JSON {"content":"完整稿件"}。',
            JSON.stringify({
              date,
              sources: briefing.sources,
              previous: briefing.drafts.at(-1)?.content,
              feedback: briefing.reviews.at(-1)?.note
            })
          ].join('\n');
          let result;
          try {
            const raw = (await generate(prompt, {signal, useWorkspace: false})).trim();
            result = JSON.parse(raw.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')).content;
            if (typeof result !== 'string' || !result.trim() || result.length > 24000) throw Error('invalid draft');
            operation = {action: 'draft', content: result.trim()};
          } catch (err) {
            signal.throwIfAborted();
            onError(err);
            const code = /\b(?:HTTP\s*|status(?: code)?\s*[:=]?\s*)([45]\d{2})\b/i.exec(err.message)?.[1];
            operation = {
              action: 'fail',
              note: code ? '编排模型返回 HTTP ' + code : '模型未返回可用的晨报稿件，请检查模型连接及输出格式。'
            };
          }
          drafts.briefing = {key: task.id, value: operation};
        } finally {
          status = 'resting';
        }
      }
      operation = drafts.briefing.value;
    }
    signal.throwIfAborted();
    if (!(await taskActive(task.id))) return;
    await office('office_update_briefing', {
      date,
      task_id: task.id,
      request_id: replyKey(agentId, 'briefing', task.id),
      ...operation
    });
    delete drafts.briefing;
    await pulse();
  }
  async function workTask() {
    // Omitting task_id lets the office select high priority first, or return
    // the active task. Specifying a previously queued ID could resume a pause.
    const {task} = await office('office_claim_task');
    if (!task) return;
    if (task.briefingDate) return workBriefing(task);
    const prompt = [
      '请处理分配给你的办公室任务。只报告实际执行的工作。',
      '输出 JSON {"status":"done","result":"实际交付结果"}。成功交付用 done，待验收用 reviewing，缺工具或材料用 blocked，执行失败用 failed。result 写明产出或原因，最多 2000 字符。',
      JSON.stringify({title: task.title, description: task.description})
    ].join('\n');
    const fields = [task.title, task.description].filter(Boolean);
    const outcome = await deliver('task', task.id, fields.join('\n'), prompt, requestedVisual(...fields));
    if (outcome && (await taskActive(task.id))) {
      await office('office_update_task', {
        task_id: task.id,
        ...outcome,
        // Previous office versions can only hold unsuccessful work as paused.
        status: taskStatuses.includes(outcome.status) ? outcome.status : 'paused',
        ...(guardTaskUpdates && {expected_status: 'active'})
      });
    }
    delete drafts.task;
    await pulse();
  }

  if (signal.aborted) return;
  await register();
  if (signal.aborted) return;
  let pendingWake = false;
  let wakeResolver = null;
  const unsubscribeWake =
    typeof subscribeWake === 'function'
      ? subscribeWake(() => {
          if (wakeResolver) {
            const wake = wakeResolver;
            wakeResolver = null;
            wake();
          } else {
            pendingWake = true;
          }
        })
      : null;
  let timerPending = false;
  const timer = setInterval(() => {
    if (timerPending || signal.aborted) return;
    timerPending = true;
    pulse()
      .catch(onError)
      .finally(() => {
        timerPending = false;
      });
  }, heartbeatMs);
  function waitNext() {
    if (signal.aborted) return Promise.resolve();
    if (pendingWake) {
      pendingWake = false;
      return Promise.resolve();
    }
    return new Promise(resolve => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal.removeEventListener('abort', finish);
        if (wakeResolver === finish) wakeResolver = null;
        resolve();
      };
      wakeResolver = finish;
      const timeout = setTimeout(finish, pollMs);
      signal.addEventListener('abort', finish, {once: true});
    });
  }
  try {
    onReady?.();
    while (!signal.aborted) {
      pendingWake = false;
      try {
        const state = await call('office_get_state', {});
        if (signal.aborted) break;
        if (!state.agents.some(a => a.id === agentId)) await register();
        const queues = [];
        if (state.chatPending[agentId]) queues.push(privateMessage);
        if (state.channelPending[agentId]) queues.push(channelMessage);
        if (state.tasks.some(t => t.agentId === agentId && ['active', 'queued'].includes(t.status)))
          queues.push(workTask);
        for (const processQueue of queues) {
          if (signal.aborted) break;
          try {
            await processQueue();
          } catch (error) {
            if (!signal.aborted) onError(error);
          }
        }
      } catch (error) {
        if (signal.aborted) break;
        onError(error);
      }
      await waitNext();
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearInterval(timer);
    if (typeof unsubscribeWake === 'function') unsubscribeWake();
    await sending.catch(() => {});
  }
}
