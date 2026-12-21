import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import lockfile from 'proper-lockfile';
import {validateCoordinatorCheck} from './coordinator-checks.mjs';
import {directoryKey, dispatchOrder, overlaps} from './office-scheduler.mjs';
import {ensureProjectWorktree, readWorktreeEvidence, recordWorktreeReview} from './project-worktrees.mjs';

const MAX_BUDGET = 10_000_000;
const MAX_PLAN_CALLS = 3;
const MAX_REPLANS = 1;
// Explicit goals may plan 1–32 nodes; orders from a private chat keep Harness 2.16's limit of 5.
export const GOAL_MAX_TASKS = 32;
export const PRIVATE_CHAT_MAX_TASKS = 5;
const SOURCES = new Set(['goal', 'private_chat']);
const TEMPLATES = new Set(['tender', 'parallel-code']);
const parallelCode = w => w.template_id === 'parallel-code';
// Actions that reach outside the office. A plan with any of them waits for a person to approve it.
const OUTWARD_WORDS =
  /推送|发送|删除|部署|付款|支付|\b(?:push(?:es|ed|ing)?|send(?:s|ing)?|sent|delet(?:e|es|ed|ing)|deploy(?:s|ed|ing|ment)?|pay(?:s|ing|ment|ments)?|paid)\b/i;
const VALID_MODES = new Set(['text', 'project', 'mcp']);
const PROJECT_CHECK_TYPES = new Set(['file_exists', 'file_contains', 'auto_project_test']);
const PLAN_FIELDS = [
  'id',
  'title',
  'agent',
  'mode',
  'depends_on',
  'acceptance_criteria',
  'max_attempts',
  'token_budget',
  'checks',
  'outward'
];

function invalid(message, status = 400) {
  throw Object.assign(new Error(message), {status, statusCode: status});
}
function pendingConfirmation(reason, usage) {
  return Object.assign(Error('待确认，请核对工作树和本次回执。' + reason), {confirmation: true, usage});
}
function operationDirectory(op, input) {
  if (
    input.worktree ||
    (op.kind === 'execute' && input.task?.mode === 'project') ||
    (op.kind === 'check' && input.task?.checks.some(c => PROJECT_CHECK_TYPES.has(c.type)))
  )
    return input.project_path;
  return null;
}
function nonempty(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    invalid(label + ' 必须是 1–' + max + ' 字符的文本。');
  return value.trim();
}
function integer(value, label, max) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) invalid(label + ' 必须是 1–' + max + ' 的整数。');
  return value;
}
function stringList(value, label, allowEmpty) {
  if (!Array.isArray(value) || value.length > 32 || (!allowEmpty && value.length === 0))
    invalid(label + ' 需要有效的数组。');
  return value.map(v => nonempty(v, label, 1000));
}
function graphTask(raw, requireOutward = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('任务必须是对象。');
  const {
    id,
    title,
    agent,
    mode = 'text',
    depends_on,
    acceptance_criteria,
    max_attempts,
    token_budget,
    checks = [],
    outward
  } = raw;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id))
    invalid('任务 ID 必须是 1–64 位字母、数字、下划线或横线。');
  if (typeof mode !== 'string' || !VALID_MODES.has(mode))
    invalid('任务 ' + id + ' 的 mode 必须是 text、project 或 mcp。');
  if (outward !== undefined && typeof outward !== 'boolean') invalid('任务 ' + id + ' 的 outward 必须是布尔值。');
  if (requireOutward && outward === undefined)
    invalid('任务 ' + id + ' 缺少 outward：请标明是否推送、发送、删除、部署或付款。');
  if (!Array.isArray(checks) || checks.length > 16) invalid('checks 需要最多 16 项程序检查。');
  for (const c of checks) validateCoordinatorCheck(c);
  const deps = stringList(depends_on, 'depends_on', true);
  if (new Set(deps).size !== deps.length) invalid('任务 ' + id + ' 存在重复依赖。');
  return {
    id,
    title: nonempty(title, 'title', 500),
    agent: nonempty(agent, 'agent', 64),
    mode,
    depends_on: deps,
    acceptance_criteria: stringList(acceptance_criteria, 'acceptance_criteria', false),
    max_attempts: integer(max_attempts, 'max_attempts', 10),
    token_budget: integer(token_budget, 'token_budget', MAX_BUDGET),
    checks: structuredClone(checks),
    outward: outward === true
  };
}
function fields(t) {
  return Object.fromEntries(
    PLAN_FIELDS.map(k => [k, k === 'mode' ? (t.mode ?? 'text') : k === 'outward' ? t.outward === true : t[k]])
  );
}
// Whether a validated plan may start without a person: only private-chat orders of at most 5
// nodes with no outward action — no node flagged outward, no outward keyword in the order or in
// a node's title or acceptance criteria, and no external MCP node.
export function approvalDecision(goal, tasks, {maxTasks = PRIVATE_CHAT_MAX_TASKS} = {}) {
  const reasons = [];
  if (tasks.length > maxTasks) reasons.push('计划有 ' + tasks.length + ' 项，超过 ' + maxTasks + ' 项');
  const flagged = tasks.filter(t => t.outward === true).map(t => t.id);
  if (flagged.length) reasons.push('节点标记为对外操作：' + flagged.join('、'));
  const words = new Set();
  for (const text of [goal, ...tasks.flatMap(t => [t.title, ...(t.acceptance_criteria || [])])]) {
    const found = String(text ?? '').match(new RegExp(OUTWARD_WORDS.source, 'gi'));
    for (const word of found || []) words.add(word.toLowerCase());
  }
  if (words.size) reasons.push('包含对外操作关键词：' + [...words].join('、'));
  const mcp = tasks.filter(t => (t.mode ?? 'text') === 'mcp').map(t => t.id);
  if (mcp.length) reasons.push('含外部 MCP 节点：' + mcp.join('、'));
  return {auto: reasons.length === 0, reasons};
}
function modelId(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}
function memberKind(m) {
  return m?.kind || 'api';
}
function memberCapabilities(m) {
  if (Array.isArray(m?.capabilities)) return m.capabilities;
  return memberKind(m) === 'external' ? ['mcp'] : ['text'];
}
function isReviewable(m) {
  return m?.reviewable !== false;
}
function canExecuteMode(m, mode) {
  const caps = memberCapabilities(m);
  if (mode === 'project') return caps.includes('project');
  if (mode === 'mcp') return memberKind(m) === 'external' || caps.includes('mcp');
  return caps.includes('text');
}
function executable(m) {
  return ['text', 'project', 'mcp'].some(mode => canExecuteMode(m, mode));
}
// Planning, scheduling and the readiness check all pick executors and reviewers through these
// functions: a member counts only with a known model, and a reviewer needs another reviewable member on another model.
function usable(members) {
  return members.filter(m => m && modelId(m.modelKey));
}
function reviewers(members, agent, executionModel) {
  return usable(members).filter(
    m => isReviewable(m) && m.id !== agent && modelId(m.modelKey) !== modelId(executionModel)
  );
}
export function coordinatorReadiness(members) {
  const people = usable(Array.isArray(members) ? members : []);
  const models = new Set(people.map(m => modelId(m.modelKey))).size;
  const ready = people.some(exec => executable(exec) && reviewers(people, exec.id, exec.modelKey).length > 0);
  return {
    ready,
    models,
    members: people.length,
    message: ready
      ? ''
      : models >= 2
        ? '需要至少一位可独立验收的成员，且与执行成员使用不同模型。现在可用的模型：' + models + ' 种。'
        : '需要至少两位已连接、使用不同模型的成员：一位执行，一位独立验收。现在可用的模型：' + models + ' 种。'
  };
}
function externalChecks(tasks) {
  return tasks.flatMap(t =>
    t.checks.flatMap(c => {
      if (c.type === 'link') return [new URL(c.url).href];
      if (c.type === 'project_test') return ['project_test/' + c.session_id + '/' + c.run_id];
      if (c.type === 'auto_project_test') return ['auto_project_test'];
      if (c.type === 'file_exists') return ['file_exists/' + path.posix.normalize(c.path)];
      if (c.type === 'file_contains') return ['file_contains/' + path.posix.normalize(c.path)];
      return [];
    })
  );
}
function available(w) {
  return w.token_budget - w.tokens_used - w.inflight.reduce((n, op) => n + op.limit, 0);
}
function currentView(w) {
  const {inflight, request_id, approved_links, plan_calls, planning_note, project_identity, trees, ...view} = w;
  const result = structuredClone(view);
  // The existing Markdown download uses the final nodes. Keep the reviewed bytes
  // intact on disk, and include each tree's actual test and review in that download.
  if (parallelCode(w)) {
    for (const task of result.tasks) {
      const tree = trees?.find(v => v.taskId === task.id);
      if (tree) task.worktree = {projectPath: tree.projectPath, baseCommit: tree.baseCommit};
      if (tree && task.status === 'succeeded') {
        task.artifact += [
          '\n\n## 验收记录',
          'npm test 退出码 ' + task.check_result.exitCode,
          '独立审核 ' + task.reviewer + ' · ' + task.feedback
        ].join('\n\n');
      }
    }
  }
  return {
    ...result,
    project_path: w.project_path ?? null,
    tokens_reserved: inflight.reduce((n, op) => n + op.limit, 0)
  };
}

function makePlan(raw, w, members) {
  const max = w.max_tasks ?? GOAL_MAX_TASKS;
  if (!Array.isArray(raw?.tasks) || raw.tasks.length < 1 || raw.tasks.length > max)
    invalid(
      w.source === 'private_chat'
        ? '私聊计划最多 ' + max + ' 项，请合并任务后重新规划。'
        : '计划须包含 1–' + max + ' 个任务。'
    );
  const old = new Map(w.tasks.map(t => [t.id, t]));
  const specs = new Map();
  for (const item of raw.tasks) {
    const task = graphTask(item, w.source === 'private_chat');
    if (
      w.template_id === 'tender' &&
      (task.mode !== 'text' ||
        task.outward ||
        task.checks.some(c => !['contains', 'json', 'json_equals'].includes(c.type)))
    )
      invalid('招标整理只生成文本清单和草稿，请移除项目任务、对外操作和外部检查。');
    if (parallelCode(w)) {
      if (raw.tasks.length !== 2 || task.mode !== 'project' || task.depends_on.length || task.outward)
        invalid('并行编程需要两个互不依赖的本地 project 任务，禁止对外操作。');
      // Make the mandatory test visible in the plan before the user approves it.
      if (!task.checks.some(c => c.type === 'auto_project_test')) {
        if (task.checks.length === 16) invalid('并行编程须保留一项自动项目测试。');
        task.checks.push({type: 'auto_project_test'});
      }
    }
    if (specs.has(task.id)) invalid('重复任务 ID ' + task.id);
    specs.set(task.id, task);
  }
  const reuse = new Map(),
    visiting = new Set();
  // The model may reference an unchanged completed dependency by ID. A removed branch remains in
  // plan history, but cannot become a new delivery. Changing any transitive input invalidates all its consumers.
  function canReuse(id) {
    if (reuse.has(id)) return reuse.get(id);
    if (visiting.has(id)) invalid('计划含有循环依赖：' + id);
    const prior = old.get(id);
    if (!specs.has(id)) {
      if (prior?.status !== 'succeeded') invalid('找不到依赖任务 ' + id);
      specs.set(id, fields(prior));
    }
    const spec = specs.get(id);
    visiting.add(id);
    let keep = prior?.status === 'succeeded' && isDeepStrictEqual(fields(prior), spec);
    for (const dependency of spec.depends_on) {
      if (!canReuse(dependency)) keep = false;
    }
    visiting.delete(id);
    reuse.set(id, keep);
    return keep;
  }
  for (const id of specs.keys()) canReuse(id);
  if (specs.size > max) invalid('计划不能超过 ' + max + ' 个任务。');
  const history = new Map(
    [...w.plans.flatMap(v => v.tasks), ...w.tasks].filter(t => t.attempts > 0).map(t => [t.id, t])
  );
  const tasks = Array.from(specs.values(), spec => {
    if (reuse.get(spec.id)) return old.get(spec.id);
    if (!w.project_path && spec.checks.some(c => PROJECT_CHECK_TYPES.has(c.type)))
      invalid('任务 ' + spec.id + ' 使用了项目文件或自动测试检查，但目标未绑定项目目录。');
    if (spec.mode === 'project' && !w.project_path) invalid('任务 ' + spec.id + ' 为项目任务，但目标未绑定项目目录。');
    const member = usable(members).find(m => m.id === spec.agent);
    if (!member) invalid('执行成员不可用：' + spec.agent);
    if (spec.mode === 'project' && !canExecuteMode(member, 'project'))
      invalid('执行成员 ' + spec.agent + ' 不支持项目任务。');
    if (spec.mode === 'mcp' && !canExecuteMode(member, 'mcp'))
      invalid('执行成员 ' + spec.agent + ' 不支持外部 MCP 任务。');
    if (spec.mode === 'text' && !canExecuteMode(member, 'text'))
      invalid('执行成员 ' + spec.agent + ' 不支持文本任务。');
    if (!reviewers(members, member.id, member.modelKey).length)
      invalid('任务 ' + spec.id + ' 找不到不同模型的审核人。');
    const previous = history.get(spec.id);
    if (
      previous &&
      (previous.attempts >= previous.max_attempts ||
        spec.max_attempts > previous.max_attempts ||
        previous.attempts >= spec.max_attempts)
    )
      invalid('任务 ' + spec.id + ' 的尝试次数已用尽或被提高，请用新的 ID 替换或拆分，同时更新依赖。');
    if (previous && (spec.token_budget > previous.token_budget || previous.tokens_used >= spec.token_budget))
      invalid('不能重置任务 ' + spec.id + ' 的经费上限，请替换任务。');
    return {
      ...spec,
      status: 'pending',
      attempts: previous?.attempts ?? 0,
      tokens_used: previous?.tokens_used ?? 0,
      artifact: null,
      feedback:
        previous?.status === 'succeeded' ? '计划或前置输入已更新，请基于本版输入重新产出。' : previous?.feedback || '',
      reviewer: null,
      execution_model: null,
      review_model: null,
      records: previous ? structuredClone(previous.records) : []
    };
  });
  if (tasks.every(t => t.status === 'succeeded')) invalid('新计划须包含可执行任务。');
  if (tasks.reduce((n, t) => n + (t.status === 'succeeded' ? 0 : t.token_budget - t.tokens_used), 0) > available(w))
    invalid('任务预算总额超过目标剩余 token。');
  if (w.approved_links !== null && externalChecks(tasks).some(resource => !w.approved_links.includes(resource)))
    invalid('修订引入了未经批准的外部检查，请复用原计划的链接或项目测试回执。');
  if (w.approved_links !== null) {
    const oldEvidence = new Map();
    function validEvidence(id) {
      if (oldEvidence.has(id)) return oldEvidence.get(id);
      const prior = old.get(id);
      const ok =
        prior?.status === 'succeeded' &&
        (!specs.has(id) || isDeepStrictEqual(fields(prior), specs.get(id))) &&
        prior.depends_on.every(validEvidence);
      oldEvidence.set(id, ok);
      return ok;
    }
    for (const original of w.approved_requirements ?? w.tasks) {
      if (validEvidence(original.id)) continue;
      const covered = tasks.some(
        task =>
          task.status !== 'succeeded' &&
          original.acceptance_criteria.every(text => task.acceptance_criteria.includes(text)) &&
          original.checks.every(check => task.checks.some(c => isDeepStrictEqual(c, check)))
      );
      if (!covered) invalid('替换任务或汇总节点必须完整保留原任务 ' + original.id + ' 批准的验收标准和程序检查。');
    }
  }
  return tasks;
}

export async function openCoordinator({
  scheduler,
  onScheduleChange,
  planningMember,
  dir,
  members,
  plan,
  execute,
  review,
  check,
  validateProjectPath,
  now = Date.now,
  signal: externalSignal
}) {
  await fs.mkdir(dir, {recursive: true, mode: 0o700});
  const file = path.join(dir, 'coordinator.json');
  const controller = new AbortController();
  const signal = externalSignal ? AbortSignal.any([externalSignal, controller.signal]) : controller.signal;
  let ticking;
  async function load() {
    let raw;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return {version: 1, workflows: []};
      throw error;
    }
    const data = JSON.parse(raw);
    if (data.version !== 1 || !Array.isArray(data.workflows)) throw Error('无法读取 Coordinator 数据版本。');
    return data;
  }
  async function mutate(fn) {
    const unlock = await lockfile.lock(file + '.writer', {
      realpath: false,
      lockfilePath: file + '.write-lock',
      retries: {retries: 100, minTimeout: 4, maxTimeout: 100, randomize: true}
    });
    try {
      const db = await load();
      const value = fn(db.workflows);
      if (value !== undefined) {
        const temp = file + '.' + randomUUID() + '.tmp';
        try {
          await fs.writeFile(temp, JSON.stringify(db), {mode: 0o600, flag: 'wx', flush: true});
          await fs.rename(temp, file);
        } finally {
          await fs.unlink(temp).catch(e => {
            if (e.code !== 'ENOENT') throw e;
          });
        }
      }
      return value;
    } finally {
      await unlock();
    }
  }
  function event(w, type, message, extra = {}) {
    w.history.push({at: now(), event: type, message, ...extra});
    w.updated_at = now();
    w.revision++;
  }
  function lookup(rows, id) {
    const w = rows.find(w => w.id === id);
    if (!w) invalid('找不到目标。', 404);
    return w;
  }
  function attention(w, reason) {
    w.status = 'needs_attention';
    w.reason = reason;
    event(w, 'needs_attention', reason);
  }
  function replan(w, reason) {
    w.reason = reason;
    if (w.replans >= MAX_REPLANS || available(w) < 1) return attention(w, reason + '；自动重规划或 token 预算已用尽。');
    w.replans++;
    w.planning_note = reason;
    w.plan_calls = 0;
    w.status = 'replanning';
    event(w, 'replanning', reason);
  }
  function planFailure(w, reason) {
    w.reason = reason;
    event(w, 'plan_rejected', reason);
    if (w.plan_calls >= MAX_PLAN_CALLS || available(w) < 1) attention(w, '规划未通过：' + reason);
  }
  function failTask(w, t, reason) {
    t.feedback = reason;
    t.records.at(-1).reason = reason;
    t.records.at(-1).passed = false;
    t.status = t.attempts >= t.max_attempts || t.tokens_used >= t.token_budget ? 'failed' : 'ready';
    event(w, 'task_rejected', reason, {task_id: t.id, attempt: t.attempts});
  }
  function reserve(w, kind, limit, t = null, member = null) {
    const op = {
      id: randomUUID(),
      kind,
      limit,
      task_id: t?.id ?? null,
      member_id: member?.id ?? null,
      modelKey: member?.modelKey ?? null
    };
    w.inflight.push(op);
    event(
      w,
      scheduler ? 'queued' : kind + '_started',
      scheduler
        ? '已加入共享执行队列。'
        : kind === 'plan'
          ? 'Coordinator 正在生成任务图。'
          : kind === 'execute'
            ? '成员开始执行任务。'
            : kind === 'check'
              ? '正在进行程序检查。'
              : '独立模型开始验收。',
      {task_id: op.task_id, member: op.member_id, limit}
    );
    return op;
  }
  function settle(w, op, usage, estimated = false) {
    const i = w.inflight.findIndex(x => x.id === op.id);
    if (i === -1) return false;
    w.inflight.splice(i, 1);
    const cost = Number.isSafeInteger(usage) && usage >= 0 ? usage : op.limit;
    w.tokens_used += cost;
    const t = w.tasks.find(t => t.id === op.task_id);
    if (t) {
      t.tokens_used += cost;
      if (t.records.length) t.records.at(-1).tokens_used = (t.records.at(-1).tokens_used || 0) + cost;
    }
    if (op.kind !== 'check')
      event(w, 'usage', '已结算本次模型调用。', {
        kind: op.kind,
        task_id: op.task_id,
        tokens: cost,
        limit: op.limit,
        estimated: estimated || !Number.isSafeInteger(usage)
      });
    if (cost > op.limit) {
      attention(w, '模型服务报告的 token 用量超过本次授权。');
    }
    return true;
  }
  function approve(w, message) {
    w.status = 'running';
    w.approved_links = externalChecks(w.tasks);
    w.approved_requirements = w.tasks.map(({id, acceptance_criteria, checks}) => ({
      id,
      acceptance_criteria,
      checks
    }));
    w.reason = '';
    event(w, 'approved', message);
  }
  const create = async ({
    goal,
    token_budget,
    request_id,
    project_path,
    template_id = null,
    source = 'goal',
    priority = 'normal'
  } = {}) => {
    goal = nonempty(goal, '目标', 8000);
    if (template_id !== null && !TEMPLATES.has(template_id)) invalid('未知的目标模板。');
    if (!SOURCES.has(source)) invalid('未知的目标来源。');
    if (!['normal', 'high', 'urgent'].includes(priority)) invalid('优先级无效。');
    integer(token_budget, 'token_budget', MAX_BUDGET);
    if (request_id !== undefined) request_id = nonempty(request_id, 'request_id', 128);
    let rawProjectPath = null;
    if (project_path !== undefined && project_path !== null) {
      if (typeof project_path !== 'string') invalid('project_path 必须是字符串路径。');
      const trimmed = project_path.trim();
      if (trimmed) rawProjectPath = trimmed;
    }
    let validated = null;
    if (rawProjectPath !== null) {
      if (template_id === 'tender') invalid('招标整理只接受文本，不绑定项目目录。');
      if (typeof validateProjectPath !== 'function') invalid('当前办公室未启用项目目录绑定。', 409);
      validated = await validateProjectPath(rawProjectPath);
      if (!validated || typeof validated.projectPath !== 'string' || !validated.projectPath.trim())
        invalid('无法校验项目目录。', 400);
    }
    const normalizedProjectPath = validated?.projectPath ?? null;
    const projectIdentity = validated?.identity ?? null;
    if (template_id === 'parallel-code' && (!normalizedProjectPath || !projectIdentity))
      invalid('并行编程需要绑定已授权的 Git 项目目录。');
    const readiness = coordinatorReadiness(await members());
    return mutate(rows => {
      const prior = request_id && rows.find(w => w.request_id === request_id);
      if (prior) {
        if (
          prior.goal !== goal ||
          (prior.template_id ?? null) !== template_id ||
          (prior.source ?? 'goal') !== source ||
          prior.token_budget !== token_budget ||
          (prior.project_path ?? null) !== normalizedProjectPath
        )
          invalid('request_id 已用于另一目标。', 409);
        return currentView(prior);
      }
      // A goal that could never be planned is refused before anything is written.
      if (!readiness.ready) invalid(readiness.message, 409);
      const at = now();
      const w = {
        id: randomUUID(),
        request_id,
        template_id,
        priority,
        source,
        max_tasks:
          template_id === 'parallel-code' ? 2 : source === 'private_chat' ? PRIVATE_CHAT_MAX_TASKS : GOAL_MAX_TASKS,
        goal,
        project_path: normalizedProjectPath,
        project_identity: projectIdentity,
        token_budget,
        tokens_used: 0,
        status: 'planning',
        revision: 0,
        plan_version: 0,
        plan_calls: 0,
        replans: 0,
        approved_links: null,
        inflight: [],
        tasks: [],
        plans: [],
        history: [],
        reason: '',
        created_at: at,
        updated_at: at
      };
      rows.push(w);
      event(w, 'created', '已提交目标。');
      return currentView(w);
    });
  };
  const act = async (id, {action, note, revision, plan_version} = {}) => {
    let problem;
    if (action === 'accept') {
      const state = lookup((await load()).workflows, id);
      if (parallelCode(state) && state.status === 'awaiting_acceptance') {
        revision ??= state.revision;
        problem = await deliveryProblem(state);
      }
    }
    return mutate(rows => {
      const w = lookup(rows, id);
      if (w.inflight.length) invalid('仍有模型调用正在结算，请刷新后再操作。', 409);
      if (
        (revision !== undefined && w.revision !== revision) ||
        (plan_version !== undefined && plan_version !== w.plan_version)
      )
        invalid('目标版本有变化，请刷新后操作。', 409);
      if (action === 'approve' && w.status === 'awaiting_approval') {
        approve(w, '用户批准了第 ' + w.plan_version + ' 版计划。');
      } else if (action === 'accept' && w.status === 'awaiting_acceptance') {
        if (problem) {
          attention(w, problem);
          return currentView(w);
        }
        w.status = 'delivered';
        event(w, 'delivered', '用户验收通过，已交付。');
      } else if (
        action === 'reject' &&
        ['awaiting_approval', 'awaiting_acceptance', 'needs_attention'].includes(w.status)
      ) {
        const reason = nonempty(note, '退回原因', 2000);
        if (available(w) < 1) invalid('此目标的 token 已用尽。', 409);
        // A human-requested change may revise completed outputs; their full prior versions stay in plans.
        if (w.plan_version) w.plans.push({version: w.plan_version, at: now(), tasks: structuredClone(w.tasks), reason});
        w.tasks = [];
        w.approved_links = null;
        w.approved_requirements = null;
        w.planning_note = reason;
        w.plan_calls = 0;
        w.status = 'planning';
        w.reason = reason;
        event(w, 'returned', reason);
      } else invalid('当前状态不能执行该操作。', 409);
      return currentView(w);
    });
  };

  async function prepareTrees(w) {
    const parent = path.dirname(w.project_path);
    async function validateFolder(folder) {
      try {
        return await validateProjectPath(folder);
      } catch (error) {
        if (folder !== parent) throw error;
        throw Error(
          '独立工作树要建在项目同级目录。请授权上一级文件夹 ' +
            parent +
            '，或改选已授权工作区中的 Git 子目录。' +
            error.message
        );
      }
    }
    const trees = [];
    for (const task of w.tasks) {
      const tree = await ensureProjectWorktree({
        dir,
        goalId: w.id,
        taskId: task.id,
        projectPath: w.project_path,
        identity: w.project_identity,
        validateFolder,
        signal
      });
      if (
        tree.goalId !== w.id ||
        tree.taskId !== task.id ||
        !tree.baseCommit ||
        !tree.identity ||
        !tree.projectPath ||
        overlaps(tree.projectPath, w.project_path) ||
        trees.some(
          t =>
            t.identity === tree.identity ||
            overlaps(t.projectPath, tree.projectPath) ||
            t.baseCommit !== tree.baseCommit
        )
      )
        throw Error('请核对两个独立工作树的目录、任务和 Git 基线。');
      trees.push(tree);
    }
    return trees;
  }

  async function receipt(worktree, task) {
    const folder = await validateProjectPath(worktree.projectPath);
    if (folder.projectPath !== worktree.projectPath || folder.identity !== worktree.identity)
      throw Error('任务 ' + task.id + ' 的工作树已被替换。');
    const proof = await readWorktreeEvidence({dir, worktree, attempt: task.attempts});
    if (
      proof?.current !== true ||
      !proof.artifact?.trim() ||
      proof.goalId !== worktree.goalId ||
      proof.taskId !== task.id ||
      proof.attempt !== task.attempts ||
      proof.projectPath !== worktree.projectPath ||
      proof.identity !== worktree.identity ||
      proof.baseCommit !== worktree.baseCommit ||
      !Array.isArray(proof.files) ||
      (task.artifact && proof.artifact !== task.artifact) ||
      (task.execution_model && modelId(proof.modelKey) !== task.execution_model)
    )
      throw Error('任务 ' + task.id + ' 的文件或执行回执缺失、已更改或不匹配。');
    return proof;
  }

  // The scheduler and coordinator commit separately. A completed write (or test)
  // may already have a durable receipt even if neither received its response.
  async function recordedResult(op, result) {
    const {worktree, task} = op.input;
    const proof = await receipt(worktree, task);
    if (op.kind === 'execute') {
      if (
        result &&
        (result.value !== proof.artifact || result.modelKey !== proof.modelKey || result.usage !== proof.usage)
      )
        throw Error('执行结果与回执不一致。');
      if (!proof.modelKey || !Number.isSafeInteger(proof.usage) || proof.usage < 0)
        throw Error('执行回执缺少模型或用量。');
      return {value: proof.artifact, modelKey: proof.modelKey, usage: proof.usage};
    }
    const {checks, review} = proof;
    if (typeof checks?.passed !== 'boolean' || (checks.passed && checks.exitCode !== 0))
      throw Error('缺少有效的本次自动测试回执。');
    if (op.kind === 'check') {
      if (
        result &&
        (result.passed !== checks.passed ||
          result.reason !== checks.reason ||
          (result.exitCode !== undefined && result.exitCode !== checks.exitCode))
      )
        throw Error('程序检查结果与回执不一致。');
      return checks;
    }
    if (
      !checks.passed ||
      review?.reviewer !== op.member_id ||
      typeof review.passed !== 'boolean' ||
      (result && (result.value.passed !== review.passed || result.value.reason.trim() !== review.reason))
    )
      throw Error('缺少有效的本次独立审核回执。');
    return result || {value: review, modelKey: op.modelKey};
  }

  async function runOperation(op, input, signal) {
    const fn = {plan, execute, check, review}[op.kind];
    const args = {...input, operationId: op.id, signal};
    if (!input.worktree) return fn(args);
    const {worktree, task} = input;
    try {
      if (op.kind !== 'execute') {
        const proof = await receipt(worktree, task);
        if (op.kind === 'review' && (!proof.checks?.passed || proof.checks.exitCode !== 0))
          throw Error('未找到通过的测试回执。');
      }
      let result;
      try {
        result = await fn({...args, dir});
      } catch (error) {
        signal.throwIfAborted();
        // Never dispatch a second write to find out if the first one landed.
        if (op.kind === 'review') throw error;
        try {
          return await recordedResult(op);
        } catch (missing) {
          throw pendingConfirmation(error.message + ' ' + missing.message, error.usage);
        }
      }
      if (op.kind === 'review') {
        const model = modelId(result.modelKey || op.modelKey);
        if (
          !model ||
          model === modelId(task.execution_model) ||
          op.member_id === task.agent ||
          typeof result.value?.passed !== 'boolean'
        )
          throw Error('未取得独立审核结论。');
        await recordWorktreeReview({
          dir,
          worktree,
          attempt: task.attempts,
          reviewer: op.member_id,
          passed: result.value.passed,
          reason: nonempty(result.value.reason, '验收理由', 4000)
        });
      }
      return await recordedResult(op, result);
    } catch (error) {
      if (error.confirmation) throw error;
      throw pendingConfirmation(error.message, error.usage);
    }
  }

  async function resumeOperation(op) {
    const job = scheduler?.get(op.id);
    const lease = job?.lease || job?.lostLease;
    try {
      if (
        scheduler &&
        (!job ||
          job.directory !== op.input.project_path ||
          (job.status !== 'done' && (!lease || lease.id !== op.leaseId)))
      )
        throw Error('中断的任务缺少匹配的执行租约。');
      const output = await recordedResult(op, job?.output);
      if (lease) await scheduler.recoverEvidence(op.id, lease.id, {complete: true, receipt: op.id, output});
      if (scheduler && scheduler.get(op.id)?.status !== 'done') throw Error('无法核对中断任务的执行结果。');
      return output;
    } catch (error) {
      const problem = pendingConfirmation(error.message);
      if (job?.status === 'active' && job === scheduler.get(op.id) && lease.id === op.leaseId)
        scheduler.finish(job, 'blocked', {confirmation: true, lostLease: lease, reason: problem.message});
      throw problem;
    }
  }

  async function deliveryProblem(w) {
    try {
      const files = [];
      for (const task of w.tasks) {
        const tree = w.trees.find(t => t.taskId === task.id);
        const {checks, review, files: paths} = await receipt(tree, task);
        if (
          checks?.passed !== true ||
          checks.exitCode !== 0 ||
          checks.reason !== task.check_result.reason ||
          review?.passed !== true ||
          review.reviewer !== task.reviewer ||
          review.reason !== task.feedback
        )
          throw Error('任务 ' + task.id + ' 的测试或审核回执不匹配。');
        for (const file of paths) files.push({file, task, key: directoryKey(file) + path.sep});
      }
      // Sort once so that same-file and file/directory conflicts are adjacent.
      files.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      for (let i = 1; i < files.length; i++) {
        const previous = files[i - 1];
        if (previous.task !== files[i].task && files[i].key.startsWith(previous.key))
          return '两个工作树的改动冲突，请裁决文件 ' + previous.file + ' 的修改并退回调整。未自动合并。';
      }
    } catch (error) {
      return pendingConfirmation(error.message).message;
    }
  }

  async function nextBatch(state, roster) {
    let trees, problem;
    if (parallelCode(state) && state.status === 'running') {
      // Keep Git and filesystem scans outside the coordinator's JSON write lock.
      try {
        if (!state.trees) trees = await prepareTrees(state);
        if (state.tasks.every(t => t.status === 'succeeded')) problem = await deliveryProblem(state);
      } catch (error) {
        if (signal.aborted) return;
        problem = pendingConfirmation(error.message).message;
      }
    }
    return mutate(rows => {
      const w = lookup(rows, state.id);
      if (parallelCode(w) && w.revision !== state.revision) return [];
      if (problem) {
        attention(w, problem);
        return [];
      }
      if (trees) w.trees = trees;
      if (w.status === 'planning' || w.status === 'replanning') {
        if (w.inflight.length) return;
        if (!coordinatorReadiness(roster).ready) {
          attention(w, '请配置使用不同模型的执行成员和独立验收成员。');
          return [];
        }
        const remaining = available(w),
          limit = Math.min(16000, Math.floor(remaining / 3));
        if (limit < 1) {
          attention(w, '剩余 token 不足以规划并执行任务。');
          return [];
        }
        w.plan_calls++;
        const op = reserve(w, 'plan', limit);
        const batch = [
          {
            op,
            input: {
              goalId: w.id,
              goal: w.goal,
              template_id: w.template_id,
              project_path: w.project_path ?? null,
              project_identity: w.project_identity ?? null,
              members: roster,
              previous: w.tasks.length ? w.tasks : w.plans.at(-1)?.tasks || [],
              feedback: [...new Set([w.planning_note, w.reason].filter(Boolean))].join('\n'),
              budget: available(w),
              max_tasks: w.max_tasks ?? GOAL_MAX_TASKS,
              limit
            }
          }
        ];
        if (scheduler) op.input = batch[0].input;
        return batch;
      }
      if (w.status !== 'running') return;
      const failed = w.tasks.find(t => t.status === 'failed');
      if (failed) {
        if (w.inflight.length) return;
        replan(w, failed.title + '：' + failed.feedback);
        return [];
      }
      if (w.tasks.every(t => t.status === 'succeeded')) {
        w.status = 'awaiting_acceptance';
        w.reason = '';
        event(w, 'awaiting_acceptance', '所有任务均已通过验收，等待用户最终确认。');
        return [];
      }
      const succeeded = new Set(w.tasks.filter(t => t.status === 'succeeded').map(t => t.id));
      for (const t of w.tasks)
        if (t.status === 'pending' && t.depends_on.every(d => succeeded.has(d))) {
          t.status = 'ready';
          event(w, 'ready', '所有前置任务均已成功。', {task_id: t.id});
        }
      const batch = [],
        busy = new Set(w.inflight.map(op => op.member_id));
      let projectBusy = w.inflight.some(op => {
        const inflightTask = w.tasks.find(x => x.id === op.task_id);
        if (!inflightTask) return false;
        if (op.kind === 'execute' && (inflightTask.mode ?? 'text') === 'project') return true;
        if (op.kind === 'check' && inflightTask.checks?.some(c => PROJECT_CHECK_TYPES.has(c.type))) return true;
        return false;
      });
      // Review work already produced before starting additional work. Only isolated
      // writers can share a member, e.g. when the other model can only review.
      // All other templates still share one project directory per goal.
      for (const t of w.tasks.filter(t => t.status === 'reviewing').concat(w.tasks.filter(t => t.status === 'ready'))) {
        if (w.inflight.some(op => op.task_id === t.id)) continue;
        const checking = t.status === 'reviewing' && !t.check_result;
        if (checking) {
          const projectCheck = t.checks?.some(c => PROJECT_CHECK_TYPES.has(c.type));
          if (projectCheck && projectBusy && !parallelCode(w)) continue;
          if (projectCheck) projectBusy = true;
          const op = reserve(w, 'check', 0, t);
          batch.push({
            op,
            input: {
              goalId: w.id,
              task: structuredClone(t),
              artifact: t.artifact,
              projectPath: w.project_path ?? null,
              project_path: w.project_path ?? null,
              project_identity: w.project_identity ?? null
            }
          });
          continue;
        }
        const evaluating = t.status === 'reviewing',
          kind = evaluating ? 'review' : 'execute';
        const mode = t.mode ?? 'text';
        if (!evaluating && mode === 'project' && projectBusy && !parallelCode(w)) continue;
        const candidates = evaluating
          ? reviewers(roster, t.agent, t.execution_model)
          : usable(roster).filter(m => m.id === t.agent && canExecuteMode(m, mode));
        if (!candidates.length) {
          t.status = 'failed';
          t.feedback = evaluating ? '没有可用的不同模型进行独立审核。' : '执行成员当前不可用。';
          event(w, 'task_failed', t.feedback, {task_id: t.id});
          continue;
        }
        const member = parallelCode(w) && !evaluating ? candidates[0] : candidates.find(m => !busy.has(m.id));
        if (!member) continue;
        const remaining = t.token_budget - t.tokens_used,
          limit = Math.min(available(w), evaluating ? remaining : Math.floor((remaining * 2) / 3));
        if (limit < 1) {
          t.status = 'failed';
          t.feedback = '剩余 token 不足以完成此任务和验收。';
          event(w, 'task_failed', t.feedback, {task_id: t.id});
          continue;
        }
        busy.add(member.id);
        if (!evaluating && mode === 'project') projectBusy = true;
        if (evaluating) {
          t.reviewer = member.id;
        } else {
          t.status = scheduler ? 'ready' : 'running';
          t.attempts++;
          t.artifact = null;
          t.check_result = null;
          t.reviewer = null;
          t.review_model = null;
          t.execution_model = null;
          t.records.push({attempt: t.attempts, at: now(), agent: member.id});
        }
        const op = reserve(w, kind, limit, t, member);
        const deps = w.tasks
          .filter(v => t.depends_on.includes(v.id))
          .map(({id, title, artifact}) => ({id, title, artifact}));
        batch.push({
          op,
          input: {
            goalId: w.id,
            goal: w.goal,
            project_path: w.project_path ?? null,
            project_identity: w.project_identity ?? null,
            task: structuredClone(t),
            member,
            dependencies: deps,
            feedback: t.feedback,
            artifact: t.artifact,
            checks: t.check_result,
            limit
          }
        });
      }
      if (!batch.length && !w.inflight.length && !w.tasks.some(t => t.status === 'failed'))
        attention(w, '当前计划无法调度，请检查依赖与成员。');
      for (const {op, input} of batch) {
        input.template_id = w.template_id;
        if (w.template_id === 'tender') input.revision_note = w.history.findLast(e => e.event === 'returned')?.message;
        if (parallelCode(w)) {
          const worktree = w.trees.find(t => t.taskId === op.task_id);
          Object.assign(input, {
            worktree,
            project_path: worktree.projectPath,
            projectPath: worktree.projectPath,
            project_identity: worktree.identity
          });
        }
        if (scheduler || parallelCode(w)) op.input = input;
      }
      return batch;
    });
  }

  async function complete(id, op, result, error, roster) {
    await mutate(rows => {
      const w = lookup(rows, id);
      const usage = op.kind === 'check' ? 0 : error ? error.usage : result?.usage;
      if (!settle(w, op, usage, error?.usageEstimated)) return;
      const t = w.tasks.find(t => t.id === op.task_id);
      if (error?.confirmation) {
        const message = op.input?.worktree ? error.message + ' 工作树 ' + op.input.worktree.projectPath : error.message;
        if (t) {
          t.status = 'blocked';
          t.feedback = message;
          if (op.input?.worktree) t.records.at(-1).reason = message;
        }
        if (w.status !== 'needs_attention') attention(w, message);
        return true;
      }
      // Other calls already reserved in this wave may still return valid outputs after a provider overrun.
      if (Number.isSafeInteger(usage) && usage > op.limit) {
        if (t) {
          t.status = 'failed';
          t.feedback = w.reason;
          Object.assign(t.records.at(-1), {passed: false, reason: w.reason});
        }
        return true;
      }
      let reason;
      try {
        if (error) throw error;
        if (op.kind === 'plan') {
          const tasks = makePlan(result?.value, w, roster);
          const automatic = w.status === 'replanning';
          if (w.tasks.length)
            w.plans.push({version: w.plan_version, at: now(), tasks: structuredClone(w.tasks), reason: w.reason});
          w.tasks = tasks;
          delete w.trees;
          w.plan_version++;
          w.reason = '';
          event(w, 'plan_validated', '第 ' + w.plan_version + ' 版任务图已通过程序校验。');
          if (w.source === 'private_chat') {
            // Private-chat orders start on their own only when the decision allows it, including after a replan.
            const decision = approvalDecision(w.goal, tasks, {maxTasks: w.max_tasks});
            if (decision.auto) approve(w, '私聊计划不超过 ' + w.max_tasks + ' 项且无对外操作，已自动批准。');
            else {
              w.status = 'awaiting_approval';
              w.reason = '需要人工批准：' + decision.reasons.join('；') + '。';
              event(w, 'awaiting_approval', w.reason);
            }
          } else w.status = automatic ? 'running' : 'awaiting_approval';
        } else if (op.kind === 'execute') {
          const content = nonempty(result?.value, '交付内容', 100000);
          // Git diffs include significant trailing newlines. Checks compare the exact receipt.
          t.artifact = parallelCode(w) ? result.value : content;
          t.execution_model = modelId(result.modelKey || op.modelKey);
          t.status = 'reviewing';
          const r = t.records.at(-1);
          r.artifact = t.artifact;
          r.execution_model = t.execution_model;
          event(w, 'artifact_submitted', '已提交本次产出。', {task_id: t.id, attempt: t.attempts});
        } else if (op.kind === 'check') {
          if (typeof result?.passed !== 'boolean') throw Error('程序检查未提供判断。');
          const verdict = {
            passed: result.passed,
            reason: nonempty(result.reason, '程序检查结果', 4000),
            ...(parallelCode(w) && {exitCode: result.exitCode})
          };
          t.check_result = verdict;
          t.records.at(-1).checks = verdict;
          if (parallelCode(w) && !Number.isInteger(verdict.exitCode)) {
            t.status = 'blocked';
            t.feedback = verdict.reason;
            attention(w, '未取得自动测试退出码，请先核对工作树和测试环境。' + verdict.reason);
            return true;
          }
          if (!verdict.passed) throw Error(verdict.reason);
          event(w, 'checks_passed', verdict.reason, {task_id: t.id, attempt: t.attempts});
        } else {
          const model = modelId(result?.modelKey || op.modelKey);
          t.review_model = model;
          const r = t.records.at(-1);
          r.reviewer = op.member_id;
          r.review_model = model;
          if (!model || model === modelId(t.execution_model) || op.member_id === t.agent)
            throw Error('执行与审核使用了相同模型或成员。');
          const verdict = result?.value;
          if (typeof verdict?.passed !== 'boolean') throw Error('验收模型未提供通过判断。');
          const explanation = nonempty(verdict.reason, '验收理由', 4000);
          if (!verdict.passed) throw Error(explanation);
          t.status = 'succeeded';
          t.feedback = explanation;
          r.passed = true;
          r.reason = explanation;
          event(w, 'task_succeeded', explanation, {task_id: t.id, attempt: t.attempts, reviewer: op.member_id});
        }
      } catch (e) {
        reason = String(e?.message || '调用失败。').slice(0, 3000);
      }
      if (reason) {
        if (op.kind === 'plan') planFailure(w, reason);
        else failTask(w, t, reason);
      }
      return true;
    });
  }
  async function recover() {
    for (const w of (await load()).workflows) {
      for (const op of w.inflight.filter(op => op.input?.worktree)) {
        let result, error;
        try {
          result = await resumeOperation(op);
        } catch (e) {
          error = e;
        }
        await complete(w.id, op, result, error);
      }
    }
    await mutate(rows => {
      let recovered = false;
      for (const w of rows)
        for (const op of [...w.inflight]) {
          recovered = true;
          settle(w, op, undefined);
          const why = '服务重启时未收到上一轮结果。';
          event(w, 'interrupted', why, {task_id: op.task_id, reserved_tokens: op.limit});
          if (w.status === 'needs_attention') continue;
          if (op.kind === 'plan') planFailure(w, why);
          else if (op.kind === 'execute') {
            const task = w.tasks.find(t => t.id === op.task_id);
            const attempt = task.records.at(-1);
            if (attempt?.artifact && attempt.attempt === task.attempts && attempt.execution_model) {
              Object.assign(task, {
                artifact: attempt.artifact,
                execution_model: attempt.execution_model,
                status: 'reviewing'
              });
            } else {
              task.status = 'blocked';
              attention(w, why + '请核对已有文件和回执，本次执行待确认。');
            }
          }
          // Non-mutating checks and independent reviews can resume against the same persisted artifact.
        }
      return recovered || undefined;
    });
  }
  async function dispatch() {
    let unlock;
    try {
      unlock = await lockfile.lock(file + '.dispatcher', {
        realpath: false,
        lockfilePath: file + '.tick-lock',
        stale: 30000,
        update: 10000
      });
    } catch (error) {
      if (error.code === 'ELOCKED') return;
      throw error;
    }
    try {
      await recover();
      for (const {id} of (await load()).workflows) {
        while (!signal.aborted) {
          const state = (await load()).workflows.find(w => w.id === id);
          if (!['planning', 'replanning', 'running'].includes(state.status)) break;
          const roster = await members();
          const batch = await nextBatch(state, roster);
          if (!batch) break;
          const jobs = await Promise.allSettled(
            batch.map(async ({op, input}) => {
              let result, error;
              try {
                result = await runOperation(op, input, signal);
              } catch (e) {
                error = e;
              }
              if (!signal.aborted || !input.worktree) await complete(id, op, result, error, roster);
            })
          );
          const failure = jobs.find(r => r.status === 'rejected');
          if (failure) throw failure.reason;
        }
      }
    } finally {
      await unlock();
    }
  }
  // Each goal can add ready nodes while another goal is queued or waiting for a provider.
  // Persist the reservation and its exact input together. On restart the same operation
  // rejoins its lease, including a result saved just before the domain commit.
  const executing = new Map();
  let scanPromise,
    scanAgain = false;
  function scheduledTick() {
    if (signal.aborted) return Promise.resolve();
    scanAgain = true;
    if (scanPromise) return scanPromise;
    scanPromise = (async () => {
      do {
        scanAgain = false;
        for (const w of (await load()).workflows.sort(dispatchOrder)) {
          if (!['planning', 'replanning', 'running'].includes(w.status) && !(parallelCode(w) && w.inflight.length))
            continue;
          const roster = await members();
          const reserved = w.inflight.filter(op => !executing.has(op.id)).map(op => ({op, input: op.input}));
          if (reserved.some(job => !job.input)) {
            // Pre-lease versions did not record whether this process had already written.
            await mutate(rows => {
              const current = lookup(rows, w.id);
              for (const {op} of reserved.filter(job => !job.input)) {
                settle(current, op, undefined);
                const node = current.tasks.find(t => t.id === op.task_id);
                if (node) node.status = 'blocked';
              }
              attention(current, '上次运行中断，请核对已有成果和回执。待确认。');
              return true;
            });
            continue;
          }
          const batch = await nextBatch(w, roster);
          if (batch && !batch.length && !w.inflight.length) scanAgain = true;
          for (const {op, input} of [...reserved, ...(batch || [])]) {
            if (executing.has(op.id) || signal.aborted) continue;
            const work = (async () => {
              let result, error;
              const delegated = op.kind === 'execute' && input.task?.mode === 'mcp';
              const invoke = async ({signal, leaseId}) => {
                if (!delegated) {
                  await mutate(rows => {
                    const goal = lookup(rows, w.id);
                    const active = goal.inflight.find(entry => entry.id === op.id);
                    if (!active) throw Error('任务已结束。');
                    if (active.startedAt) return;
                    if (input.worktree && goal.status !== 'running') throw pendingConfirmation('目标已暂停。', 0);
                    active.startedAt = now();
                    active.leaseId = leaseId;
                    if (op.kind === 'execute') {
                      const node = goal.tasks.find(t => t.id === op.task_id);
                      node.status = 'running';
                      node.records.at(-1).at = active.startedAt;
                    }
                    event(goal, op.kind + '_started', '已领取执行位。', {
                      task_id: op.task_id,
                      member: op.member_id,
                      limit: op.limit
                    });
                    return true;
                  });
                  onScheduleChange?.();
                }
                signal.throwIfAborted();
                return runOperation(op, input, signal);
              };
              try {
                if (input.worktree && op.startedAt != null) {
                  result = await resumeOperation(op);
                } else if (delegated) {
                  scheduler.boardAssignment('task_' + op.id, {
                    owner: input.member.id,
                    source: w.source === 'private_chat' ? 'private_chat' : 'coordinator',
                    title: input.task.title,
                    goal: w.goal,
                    priority: w.priority || 'normal'
                  });
                  // The external member claims the actual board card. Its waiting parent uses no slot.
                  const card = scheduler.get('board/task_' + op.id);
                  if (card?.confirmation) throw Object.assign(Error(card.reason), {confirmation: true});
                  result =
                    card?.status === 'done' && card.output
                      ? {value: card.output, modelKey: op.modelKey, usage: 1}
                      : await invoke({signal});
                } else {
                  const member = op.kind === 'plan' ? planningMember?.(roster) : input.member;
                  result = await scheduler.run(
                    {
                      ...input.task,
                      id: input.task?.id || w.id,
                      key: op.id,
                      traceId: 'goal-' + w.id,
                      owner: member?.id || input.task?.agent,
                      title: input.task?.title || w.goal,
                      goal: w.goal,
                      priority: w.priority,
                      source: w.source === 'private_chat' ? 'private_chat' : 'coordinator',
                      createdAt: w.created_at,
                      dependencies: [],
                      directory: operationDirectory(op, input),
                      provider: member?.kind === 'cli' ? member.id : member?.modelKey,
                      heavy:
                        (input.task?.mode === 'project' && op.kind === 'execute') ||
                        (op.kind === 'check' && input.task.checks.some(c => c.type === 'auto_project_test'))
                    },
                    invoke,
                    {signal}
                  );
                }
              } catch (e) {
                if (signal.aborted) return;
                const card = delegated && scheduler.get('board/task_' + op.id);
                error = card?.confirmation ? Object.assign(Error(card.reason), {confirmation: true}) : e;
              }
              if (!signal.aborted) await complete(w.id, op, result, error, roster);
            })().finally(() => {
              executing.delete(op.id);
              if (!signal.aborted) {
                onScheduleChange?.();
                scheduledTick().catch(console.error);
              }
            });
            executing.set(op.id, work);
            work.catch(console.error);
          }
        }
      } while (scanAgain && !signal.aborted);
    })().finally(() => {
      scanPromise = null;
    });
    return scanPromise;
  }
  return {
    // Resolve a private message across restarts without exposing request ids on the HTTP API.
    privateOrders: async ids =>
      new Map(
        (await load()).workflows
          .filter(w => w.source === 'private_chat' && ids.has(w.request_id))
          .map(w => [w.request_id, currentView(w)])
      ),
    list: async () =>
      (await load()).workflows.map(w => {
        const view = currentView(w);
        if (scheduler)
          for (const op of w.inflight) {
            const node = view.tasks.find(t => t.id === op.task_id);
            if (!node) continue;
            const key = node.mode === 'mcp' && op.kind === 'execute' ? 'board/task_' + op.id : op.id;
            node.dispatchStatus = scheduler.get(key)?.status || 'queued';
            if (op.kind === 'execute') node.status = node.dispatchStatus === 'active' ? 'running' : 'ready';
          }
        return view;
      }),
    create,
    act,
    tick() {
      if (scheduler) return scheduledTick();
      if (signal.aborted) return Promise.resolve();
      return (ticking ??= dispatch().finally(() => {
        ticking = undefined;
      }));
    },
    async close() {
      controller.abort();
      await ticking;
      await scanPromise;
      await Promise.allSettled(executing.values());
    }
  };
}
