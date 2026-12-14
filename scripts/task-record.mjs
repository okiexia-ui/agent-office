// The one task record shared by the four rounds (plan: 「四轮共用的任务记录」). Private chat,
// the board, the Coordinator and the coding panel all describe a task with these fields, keyed
// by the existing board task id (`task_<request id>`). Other modules read and write the fields
// by these names and never redefine them; normalizeTaskRecord is the single place that turns a
// stored board card, archived row or Coordinator node into the shape below.
//
// Pure module without Node imports: the Worker (worker/index.js) bundles it, too.
//
// Fields (all present on every normalized record):
//   id              string   Board task id. The lookup key everywhere (chat, board, coding, archive).
//   title           string   Short title shown on cards (≤ 80 characters on the board).
//   goal            string   What the task must achieve. Board cards keep it in `description`.
//   preconditions   string[] Conditions that must hold before work starts, in plain words.
//   deps            string[] Task ids that must be done first (Coordinator `depends_on`).
//   owner           string|null  Agent id responsible for the task (board `agentId`).
//   acceptance      string[] Acceptance criteria checked before the task counts as done.
//   budget          {tokens: number|null, seconds: number|null}|null  Spending limits, null = none.
//   attempts        number   Attempts started so far (integer ≥ 0).
//   artifactVersion number   Version of the latest delivered output (0 = nothing delivered yet).
//   status          string   One of TASK_RECORD_STATUSES.
//   source          string   One of TASK_SOURCES: where the order came from.
// Links and bookkeeping (kept so archived tasks still replay and open their outputs):
//   requestId, parentId, childIds, priority, progress, result, createdAt, updatedAt, finishedAt.

export const TASK_SOURCES = Object.freeze(['private_chat', 'board', 'coordinator', 'coding']);
export const TASK_RECORD_STATUSES = Object.freeze([
  'queued',
  'active',
  'paused',
  'reviewing',
  'blocked',
  'done',
  'failed',
  'cancelled'
]);
// Only these may leave the board for the archive; everything else stays claimable.
export const FINISHED_TASK_STATUSES = Object.freeze(['done', 'failed', 'cancelled']);

const STATUS_ALIASES = {
  canceled: 'cancelled',
  running: 'active',
  working: 'active',
  in_progress: 'active',
  pending: 'queued',
  ready: 'queued',
  waiting: 'queued',
  completed: 'done',
  passed: 'done',
  delivered: 'done',
  error: 'failed'
};
const SOURCE_ALIASES = {chat: 'private_chat', private: 'private_chat', goal: 'coordinator', project: 'coding'};

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);
const when = value => {
  if (Number.isFinite(value) && value > 0) return Math.floor(value < 1e11 ? value * 1000 : value);
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};
function strings(value, max = 400, limit = 32) {
  const list = Array.isArray(value) ? value : typeof value === 'string' && value.trim() ? [value] : [];
  return [...new Set(list.map(v => text(v, max)).filter(Boolean))].slice(0, limit);
}
function positive(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function isFinishedTask(task) {
  return FINISHED_TASK_STATUSES.includes(taskRecordStatus(task?.status));
}

export function taskRecordStatus(status) {
  const value = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (TASK_RECORD_STATUSES.includes(value)) return value;
  return STATUS_ALIASES[value] || 'queued';
}

// Explicit `source` wins. Older cards carry it only in their request id: private-chat intake
// uses hf_msg_*, Coordinator dispatch coord_*; a card with a coding session is a coding turn.
export function taskSourceOf(task) {
  const raw = typeof task?.source === 'string' ? task.source.trim().toLowerCase() : '';
  const source = SOURCE_ALIASES[raw] || raw;
  if (TASK_SOURCES.includes(source)) return source;
  const requestId = typeof task?.requestId === 'string' ? task.requestId : '';
  if (requestId.startsWith('hf_msg_')) return 'private_chat';
  if (requestId.startsWith('coord_') || requestId.startsWith('hf_sub_') || task?.goalId) return 'coordinator';
  if (task?.sessionId || task?.projectSession) return 'coding';
  return 'board';
}

function budgetOf(task) {
  const raw = task?.budget && typeof task.budget === 'object' ? task.budget : {};
  const tokens = positive(raw.tokens ?? task?.token_budget ?? task?.tokenBudget);
  const seconds = positive(raw.seconds ?? task?.time_budget_seconds ?? task?.timeBudgetSeconds);
  return tokens === null && seconds === null ? null : {tokens, seconds};
}

/**
 * Normalize any stored task shape (board card, archived row, Coordinator node) into the shared
 * record. Never throws on odd input; unknown fields are dropped. `id` falls back to the request id.
 */
export function normalizeTaskRecord(task = {}) {
  const t = task && typeof task === 'object' ? task : {};
  const id = text(t.id, 128) || (text(t.requestId, 59) && 'task_' + text(t.requestId, 59));
  const status = taskRecordStatus(t.status);
  const createdAt = when(t.createdAt ?? t.created);
  const finishedAt = FINISHED_TASK_STATUSES.includes(status)
    ? when(t.finishedAt ?? t.completedAt ?? t.failedAt ?? t.cancelledAt)
    : null;
  return {
    id,
    title: text(t.title, 200),
    goal: text(t.goal ?? t.description, 4000),
    preconditions: strings(t.preconditions),
    deps: strings(t.deps ?? t.depends_on, 128),
    owner: text(t.owner ?? t.agentId ?? t.agent, 64) || null,
    acceptance: strings(t.acceptance ?? t.acceptance_criteria),
    budget: budgetOf(t),
    attempts: count(t.attempts ?? (Array.isArray(t.records) ? t.records.length : undefined)),
    artifactVersion: count(t.artifactVersion),
    status,
    source: taskSourceOf(t),
    requestId: text(t.requestId, 128) || null,
    parentId: text(t.parentId, 128) || null,
    childIds: strings(t.childIds, 128, 200),
    priority: ['high', 'urgent'].includes(t.priority) ? t.priority : 'normal',
    progress: status === 'done' ? 100 : Number.isFinite(t.progress) ? Math.max(0, Math.min(100, t.progress)) : 0,
    result: text(t.result, 2000),
    createdAt,
    updatedAt: when(t.updatedAt) ?? finishedAt ?? when(t.startedAt) ?? createdAt,
    finishedAt
  };
}
