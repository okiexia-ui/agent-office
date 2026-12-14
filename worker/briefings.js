import {Problem, id, str} from './validation.js';
import {MAX_TASKS} from '../public/limits.js';

const roleNames = ['researcher', 'writer', 'reviewer', 'dispatcher'];
const stages = {
  research: {
    role: 'researcher',
    status: 'researching',
    title: '选题与来源',
    instructions: '提交 sources，列出选题和对应来源链接。'
  },
  draft: {
    role: 'writer',
    status: 'drafting',
    title: '撰写稿件',
    instructions: '阅读选题和退稿意见，用 draft 提交完整稿件。'
  },
  review: {
    role: 'reviewer',
    status: 'reviewing',
    title: '独立验收',
    instructions: '核对最新稿件与来源，带 version 提交 approve 或 reject。'
  },
  delivery: {
    role: 'dispatcher',
    status: 'ready_to_deliver',
    title: '投递',
    instructions: '按 deliveryKey 幂等投递已审稿，仅在外部渠道确认成功后，用 deliver 提交 version 和 receipt。'
  }
};
const actionFields = {
  create: ['deadline', 'roles'],
  sources: ['task_id', 'sources'],
  draft: ['task_id', 'content'],
  approve: ['task_id', 'version', 'note'],
  reject: ['task_id', 'version', 'note'],
  fail: ['task_id', 'note', 'version'],
  retry: ['task_id', 'assignee'],
  deliver: ['task_id', 'version', 'receipt']
};
const dateField = {type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Edition date, YYYY-MM-DD.'};
const identifier = {type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$'};
const sourceSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'url'],
  properties: {title: {type: 'string', maxLength: 240}, url: {type: 'string', maxLength: 2048}}
};
export const BRIEFING_TOOLS = [
  {
    name: 'office_list_briefings',
    description:
      'Read morning briefing editions, sources, versioned drafts, reviews, delivery receipts and the office on-time rate. Filter by date for one edition.',
    inputSchema: {type: 'object', additionalProperties: false, required: [], properties: {date: dateField}},
    annotations: {readOnlyHint: true}
  },
  {
    name: 'office_update_briefing',
    description:
      'Advance one real office briefing task. Dispatcher creates an edition with deadline (Unix ms) and four role IDs. Researcher submits sources, writer submits draft content, reviewer approves/rejects a version, dispatcher delivers approved version with an external success receipt. Fail with note or retry the failed task as dispatcher. Use the current task_id and a stable request_id.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'date', 'agent_id', 'request_id'],
      properties: {
        action: {type: 'string', enum: Object.keys(actionFields)},
        date: dateField,
        agent_id: identifier,
        request_id: identifier,
        task_id: identifier,
        assignee: {...identifier, description: 'Optional replacement owner of the failed stage on retry.'},
        deadline: {type: 'integer', minimum: 1},
        roles: {
          type: 'object',
          required: roleNames,
          additionalProperties: false,
          properties: Object.fromEntries(roleNames.map(role => [role, identifier]))
        },
        sources: {type: 'array', minItems: 1, maxItems: 30, items: sourceSchema},
        content: {type: 'string', maxLength: 24000},
        version: {type: 'integer', minimum: 1},
        note: {type: 'string', maxLength: 2000},
        receipt: {type: 'string', maxLength: 1000}
      }
    },
    annotations: {readOnlyHint: false, idempotentHint: true}
  }
];

function editionDate(value) {
  const date = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(value + 'T00:00:00Z');
  if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value)
    throw new Problem('请使用有效的晨报日期 YYYY-MM-DD。');
  return value;
}

function checkedSources(sources) {
  if (!Array.isArray(sources) || !sources.length || sources.length > 30) throw new Problem('请提交 1–30 个选题来源。');
  return sources.map(source => {
    if (!source || typeof source !== 'object' || Object.keys(source).some(key => !['title', 'url'].includes(key)))
      throw new Problem('每个来源都需要标题和链接。');
    const title = str(source.title, 'title', 240);
    let url;
    try {
      url = new URL(str(source.url, 'url', 2048));
    } catch {
      throw new Problem('来源需要有效的 HTTP 或 HTTPS 链接。');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Problem('来源需要有效的 HTTP 或 HTTPS 链接。');
    return {title, url: url.href};
  });
}

// Keep the bounded live board usable while retaining the complete task alongside its permanent edition history.
// Called only inside the transaction that enqueues the successor (or creates the next edition).
function archiveOldestStage(state, advancingEdition) {
  const terminal = state.tasks
    .filter(task => task.briefingDate && ['done', 'failed'].includes(task.status))
    .sort((a, b) => (a.completedAt ?? a.failedAt) - (b.completedAt ?? b.failedAt));
  for (const task of terminal) {
    const edition = state.briefings.find(b => b.date === task.briefingDate);
    if (!edition || (edition.taskId === task.id && edition !== advancingEdition && edition.status !== 'delivered'))
      continue;
    const attempt = edition.attempts.find(a => a.taskId === task.id && a.status === task.status);
    if (!attempt) continue;
    attempt.archivedTask = task;
    state.tasks.splice(state.tasks.indexOf(task), 1);
    return;
  }
  throw new Problem(`任务板已满（${MAX_TASKS} 项），没有可以归档的已结束晨报环节。`, 409);
}

function queueStage(state, briefing, stage, now, activity) {
  if (state.tasks.length >= MAX_TASKS) archiveOldestStage(state, briefing);
  const config = stages[stage];
  const agentId = briefing.roles[config.role];
  const taskId = 'brief_' + briefing.date + '_' + (briefing.attempts.length + 1);
  if (state.tasks.some(t => t.id === taskId)) throw new Problem('晨报任务编号已占用。', 409);
  const title = briefing.date + ' 晨报 · ' + config.title;
  const version = ['review', 'delivery'].includes(stage) ? briefing.drafts.at(-1).version : null;
  const task = {
    id: taskId,
    agentId,
    title,
    description: 'office_list_briefings 查看本期。' + config.instructions + ' 使用 office_update_briefing 更新本任务。',
    status: 'queued',
    priority: 'high',
    progress: 0,
    created: now,
    briefingDate: briefing.date,
    briefingStage: stage,
    ...(version !== null && {briefingVersion: version})
  };
  state.tasks.push(task);
  Object.assign(briefing, {taskId, status: config.status, failure: null});
  activity(state, state.agents.find(a => a.id === agentId).name, '收到新任务「' + title + '」');
}

function closeStage(state, briefing, task, agent, status, now, result, details, activity) {
  task.status = status;
  task.result = result;
  if (status === 'done') {
    task.progress = 100;
    task.completedAt = now;
    agent.completed = (agent.completed || 0) + 1;
  } else {
    task.failedAt = now;
  }
  agent.status = state.tasks.some(t => t.agentId === agent.id && t.status === 'active') ? 'working' : 'resting';
  briefing.attempts.push({
    stage: task.briefingStage,
    taskId: task.id,
    agentId: agent.id,
    at: now,
    status,
    ...(task.briefingVersion && {version: task.briefingVersion}),
    ...details
  });
  activity(state, agent.name, (status === 'done' ? '完成了「' : '执行失败「') + task.title + '」');
}

// Also close the briefing when an existing runner reports a real failure through office_update_task.
export function failBriefingTask(state, task, agent, reason, activity) {
  const briefing = state.briefings?.find(b => b.date === task.briefingDate);
  if (!briefing || task.id !== briefing.taskId || briefing.status !== stages[task.briefingStage]?.status)
    throw new Problem('晨报环节已变更，请刷新。', 409);
  const now = Date.now();
  closeStage(state, briefing, task, agent, 'failed', now, reason, {reason}, activity);
  briefing.failure = {
    stage: task.briefingStage,
    taskId: task.id,
    agentId: agent.id,
    at: now,
    reason,
    ...(task.briefingVersion && {version: task.briefingVersion})
  };
  briefing.status = 'failed';
}

function makeEdition(state, a, actor, now, {member, activity}) {
  if (!Number.isSafeInteger(a.deadline) || a.deadline < 1 || a.deadline > 8640000000000000)
    throw new Problem('deadline 必须是有效的毫秒时间戳。');
  if (!a.roles || typeof a.roles !== 'object' || Object.keys(a.roles).some(key => !roleNames.includes(key)))
    throw new Problem('请指定晨报各环节的负责成员。');
  const roles = {};
  for (const role of roleNames) {
    const agent = member(state, id(a.roles[role], role));
    if (agent.managedDisabled) throw new Problem('晨报成员已停用。', 409);
    roles[role] = agent.id;
  }
  if (roles.writer === roles.reviewer) throw new Problem('稿件作者和验收人必须不同。');
  if (actor && roles.dispatcher !== actor.id) throw new Problem('仅调度员可以以成员身份创建晨报。', 403);
  const briefing = {
    date: a.date,
    deadline: a.deadline,
    roles,
    createdAt: now,
    createdBy: actor?.id ?? null,
    sources: [],
    drafts: [],
    reviews: [],
    attempts: [],
    retries: [],
    requests: [],
    approvedVersion: null,
    deliveryKey: null,
    deliveredAt: null,
    receipt: null
  };
  (state.briefings ||= []).push(briefing);
  queueStage(state, briefing, 'research', now, activity);
  return briefing;
}

function sameVersion(version, expected) {
  if (!Number.isInteger(version) || version < 1) throw new Problem('请指定稿件的版本号。');
  if (version !== expected) throw new Problem('稿件版本已变更，请刷新。', 409);
}

function advance(state, briefing, a, actor, now, {member, activity}) {
  if (id(a.task_id, 'task_id') !== briefing.taskId) throw new Problem('晨报任务已变更，请刷新。', 409);
  if (a.action === 'retry') {
    if (actor && actor.id !== briefing.roles.dispatcher) throw new Problem('只有调度员可以重试。', 403);
    if (briefing.status !== 'failed') throw new Problem('只能重试失败的环节。', 409);
    const stage = briefing.failure.stage;
    const role = stages[stage].role;
    const fromAgentId = briefing.roles[role];
    const assignee = member(state, a.assignee === undefined ? fromAgentId : id(a.assignee, 'assignee'));
    if (assignee.managedDisabled) throw new Problem('请启用该成员或选择其他执行者。', 409);
    if (
      (role === 'reviewer' && [briefing.roles.writer, briefing.drafts.at(-1)?.authorId].includes(assignee.id)) ||
      (role === 'writer' && assignee.id === briefing.roles.reviewer)
    )
      throw new Problem('稿件作者和验收人必须不同。', 409);
    briefing.roles[role] = assignee.id;
    briefing.retries.push({at: now, by: actor?.id ?? null, taskId: a.task_id, fromAgentId, toAgentId: assignee.id});
    queueStage(state, briefing, stage, now, activity);
    return;
  }
  const task = state.tasks.find(t => t.id === briefing.taskId);
  const stage = task?.briefingStage;
  if (
    !task ||
    briefing.status !== stages[stage]?.status ||
    !['active', 'queued', 'reviewing', 'blocked', 'paused'].includes(task.status)
  )
    throw new Problem('当前晨报环节已结束。', 409);
  if (actor.id !== task.agentId) throw new Problem('该晨报环节属于另一位成员。', 403);
  if (a.action === 'fail') {
    if (a.version !== undefined) sameVersion(a.version, task.briefingVersion);
    failBriefingTask(state, task, actor, str(a.note, 'note', 2000), activity);
    return;
  }
  if (['paused', 'blocked'].includes(task.status)) throw new Problem('请先恢复暂停或受阻的晨报任务。', 409);
  const expected = {sources: 'research', draft: 'draft', approve: 'review', reject: 'review', deliver: 'delivery'};
  if (expected[a.action] !== stage) throw new Problem('操作与当前晨报环节不匹配。', 409);
  let next,
    result,
    details = {};
  if (stage === 'research') {
    briefing.sources = checkedSources(a.sources);
    next = 'draft';
    result = '已提交选题来源。';
  } else if (stage === 'draft') {
    const version = briefing.drafts.length + 1;
    briefing.drafts.push({version, authorId: actor.id, content: str(a.content, 'content', 24000), at: now});
    details = {version};
    next = 'review';
    result = '已提交第 ' + version + ' 版稿件。';
  } else if (stage === 'review') {
    sameVersion(a.version, task.briefingVersion);
    const draft = briefing.drafts.at(-1);
    if (actor.id === draft.authorId) throw new Problem('作者不能验收自己的稿件。', 403);
    const approve = a.action === 'approve';
    const note = str(a.note ?? '', 'note', 2000, !approve);
    briefing.reviews.push({
      version: a.version,
      reviewerId: actor.id,
      decision: approve ? 'approved' : 'rejected',
      note,
      at: now
    });
    if (approve) {
      briefing.approvedVersion = draft.version;
      briefing.deliveryKey = 'brief-' + briefing.date + '-v' + draft.version + '-' + crypto.randomUUID();
    }
    next = approve ? 'delivery' : 'draft';
    result = approve ? '稿件通过验收。' : '稿件已退回修改。';
  } else {
    sameVersion(a.version, briefing.approvedVersion);
    const receipt = str(a.receipt, 'receipt', 1000);
    Object.assign(briefing, {status: 'delivered', deliveredAt: now, receipt});
    details = {receipt};
    result = '外部渠道已确认投递。';
  }
  closeStage(state, briefing, task, actor, 'done', now, result, details, activity);
  if (next) queueStage(state, briefing, next, now, activity);
}

function publicEdition({requests, ...briefing}) {
  return briefing;
}

// Object key order is not a meaningful difference between an HTTP and an MCP retry.
function sortedKeys(key, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map(k => [k, value[k]])
  );
}
async function requestDigest(args) {
  const bytes = new TextEncoder().encode(JSON.stringify(args, sortedKeys));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function callBriefingTool(name, a, ctx) {
  if (name === 'office_list_briefings') {
    if (a.date !== undefined) editionDate(a.date);
    const {state} = await ctx.snapshot(ctx.env);
    const editions = state.briefings || [];
    const now = Date.now();
    const due = editions.filter(b => b.deadline <= now);
    const onTime = due.filter(b => b.deliveredAt !== null && b.deliveredAt <= b.deadline).length;
    return {
      briefings: editions
        .filter(b => !a.date || a.date === b.date)
        .map(publicEdition)
        .sort((x, y) => y.date.localeCompare(x.date)),
      metrics: {due: due.length, onTime, rate: due.length ? onTime / due.length : null},
      revision: state.revision
    };
  }
  editionDate(a.date);
  const fields = typeof a.action === 'string' && Object.hasOwn(actionFields, a.action) && actionFields[a.action];
  if (!fields || Object.keys(a).some(k => !['action', 'date', 'agent_id', 'request_id', ...fields].includes(k)))
    throw new Problem('无效的晨报操作或参数。');
  const requestId = id(a.request_id, 'request_id');
  const operator = ctx.officeOperator && a.agent_id === undefined && ['create', 'retry'].includes(a.action);
  const actorId = operator ? null : id(a.agent_id, 'agent_id');
  const hash = await requestDigest(a);
  const {state} = await ctx.mutate(ctx.env, s => {
    const existing = s.briefings?.find(b => b.date === a.date);
    const previous = existing?.requests.find(r => r.id === requestId);
    if (previous) {
      if (previous.hash !== hash) throw new Problem('request_id 已用于另一项晨报操作。', 409);
      return ctx.NO_CHANGE;
    }
    const actor = operator ? null : ctx.member(s, actorId);
    if (actor) ctx.present(actor);
    const now = Date.now();
    let briefing = existing;
    if (a.action === 'create') {
      if (existing) throw new Problem('当天的晨报已存在。', 409);
      briefing = makeEdition(s, a, actor, now, ctx);
    } else {
      if (!existing) throw new Problem('找不到该期晨报。', 404);
      advance(s, existing, a, actor, now, ctx);
    }
    briefing.requests.push({id: requestId, hash});
  });
  return {briefing: publicEdition(state.briefings.find(b => b.date === a.date)), revision: state.revision};
}
