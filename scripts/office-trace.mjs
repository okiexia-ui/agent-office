import {open, readFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';

const list = value => (Array.isArray(value) ? value.filter(v => v && typeof v === 'object') : []);
const label = (value, fallback = '') =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, 160) : fallback;
function time(value) {
  if (Number.isFinite(value)) return value < 1e11 ? value * 1000 : value;
  return Date.parse(value) || 0;
}

function step(labelText, from, to, status, at) {
  return {
    label: label(labelText, '执行任务'),
    from: (Array.isArray(from) ? from : [from]).filter(Boolean).map(v => label(v)),
    to: label(to),
    status: label(status),
    at: time(at)
  };
}

function boardRows(state, legacy) {
  const rows = new Map();
  for (const t of list(state.tasks)) {
    if (!t.id) continue;
    const visual = list(state.visuals).findLast(v => v.taskId === t.id);
    rows.set(t.id, {
      id: 'task-' + t.id,
      kind: 'task',
      title:
        t.source === 'private_chat' || t.requestId?.startsWith('hf_msg_') ? '私聊派单' : label(t.title, '看板任务'),
      status: t.status,
      updatedAt: time(t.updatedAt || t.completedAt || t.failedAt || t.startedAt || t.createdAt || t.created),
      steps: [],
      ...(visual && {visualId: visual.id})
    });
  }
  for (const s of list(state.steps))
    rows.get(s.taskId)?.steps.push(step(s.title, [], s.agentName || s.agentId, s.status, s.createdAt));
  for (const m of list(state.channelMessages)) {
    const row = rows.get(m.taskId);
    for (const to of Array.isArray(m.mentions) ? m.mentions : [])
      row?.steps.push(step('群聊交接', m.authorName || m.authorId, to, 'completed', m.createdAt));
  }
  for (const event of legacy) rows.get(event.task)?.steps.push(event.step);
  for (const t of list(state.tasks)) {
    const row = rows.get(t.id);
    if (!row) continue;
    if (!row.steps.length) row.steps.push(step(row.title, [], t.agentId, t.status, row.updatedAt));
    row.steps.sort((a, b) => a.at - b.at);
    row.updatedAt = Math.max(row.updatedAt, row.steps.at(-1)?.at || 0);
  }
  return [...rows.values()];
}

// Archived board tasks (scripts/task-archive.mjs) replay from the links saved when they left the board.
function archivedRow(t) {
  const links = t.links || {};
  const title =
    t.source === 'private_chat' || t.requestId?.startsWith('hf_msg_') ? '私聊派单' : label(t.title, '看板任务');
  const steps = [
    ...list(links.steps).map(s => step(s.title, [], s.agentName || s.agentId, s.status, s.createdAt)),
    ...list(links.handoffs).flatMap(m =>
      (Array.isArray(m.to) ? m.to : []).map(to => step('群聊交接', m.from, to, 'completed', m.createdAt))
    )
  ];
  if (!steps.length) steps.push(step(title, [], t.owner, t.status, t.updatedAt));
  steps.sort((a, b) => a.at - b.at);
  const visual = list(links.visuals).at(-1);
  return {
    id: 'task-' + t.id,
    kind: 'task',
    title,
    status: t.status,
    archived: true,
    updatedAt: Math.max(time(t.updatedAt), steps.at(-1)?.at || 0),
    steps,
    ...(visual && {visualId: visual.id})
  };
}

const ARCHIVED_TRACE_ROWS = 300;
function archivedRows(archive, state, taskId) {
  if (!archive) return [];
  const live = new Set(list(state.tasks).map(t => t.id));
  const tasks = archive.search({exclude: [...live], limit: ARCHIVED_TRACE_ROWS}).items;
  if (taskId && !live.has(taskId) && !tasks.some(t => t.id === taskId)) {
    const wanted = archive.get(taskId);
    if (wanted) tasks.push(wanted);
  }
  return tasks.map(archivedRow);
}

// A completed agent-to-agent reply is durable evidence of a handoff, including threads without board cards.
function channelRows(state, active) {
  const roots = new Map(),
    messages = new Map(),
    chains = new Map();
  function chain(id) {
    if (!chains.has(id))
      chains.set(id, {
        id: 'channel-' + id,
        kind: 'handoff',
        title: '群聊接力',
        status: 'done',
        updatedAt: 0,
        steps: []
      });
    return chains.get(id);
  }
  for (const m of list(state.channelMessages)) {
    const root = roots.get(m.replyTo) || m.replyTo || m.id;
    const parent = messages.get(m.replyTo);
    roots.set(m.id, root);
    messages.set(m.id, m);
    if (m.taskId || m.authorType !== 'agent' || parent?.authorType !== 'agent' || parent.authorId === m.authorId)
      continue;
    const row = chain(root);
    row.steps.push(
      step('群聊回复', parent.authorName || parent.authorId, m.authorName || m.authorId, 'completed', m.createdAt)
    );
    row.updatedAt = time(m.createdAt);
  }
  if (active) {
    const row = chain(active.chainId);
    row.status = 'active';
    row.updatedAt = Math.max(row.updatedAt, time(messages.get(active.chainId)?.createdAt));
    row.steps.push(step('群聊接力 · 第 ' + active.hop + ' 轮', active.from, active.to, 'started', 0));
  }
  return [...chains.values()];
}

function goalRow(g) {
  const steps = [],
    attempts = new Map();
  for (const plan of [...list(g.plans), g]) {
    const tasks = list(plan.tasks);
    for (const t of tasks) {
      for (const r of list(t.records)) {
        // The engine copies retained attempts into a replanned graph. Keep the newest verdict for each attempt.
        const key = JSON.stringify([t.id, r.at, r.attempt, r.agent]);
        const from = (t.depends_on || []).map(id => tasks.find(dep => dep.id === id)?.agent).filter(Boolean);
        attempts.set(key, {t, r, from});
      }
    }
  }
  for (const {t, r, from} of attempts.values()) {
    const when = time(r.at);
    const closed = typeof r.passed === 'boolean';
    steps.push(
      step(
        (g.source === 'private_chat' ? '执行' : label(t.title, '执行')) + ' · 第 ' + r.attempt + ' 次',
        from,
        r.agent,
        r.artifact ? 'completed' : closed ? 'failed' : t.status,
        when
      )
    );
    if (r.reviewer) {
      const event = list(g.history).find(
        h => h.task_id === t.id && h.attempt === r.attempt && h.reviewer === r.reviewer && time(h.at) >= when
      );
      steps.push(step('独立验收', r.agent, r.reviewer, r.passed ? 'completed' : 'failed', event?.at || r.at));
    }
  }
  if (!steps.length) {
    for (const h of list(g.history))
      steps.push(step(g.source === 'private_chat' ? '私聊任务' : h.message, [], 'Coordinator', g.status, h.at));
  }
  return {
    id: 'goal-' + g.id,
    kind: 'goal',
    title: g.source === 'private_chat' ? '私聊任务' : label(g.goal, '协作目标'),
    status: g.status,
    updatedAt: time(g.updated_at),
    steps: steps.sort((a, b) => a.at - b.at),
    ...(['delivered', 'awaiting_acceptance'].includes(g.status) && {deliveryId: g.id})
  };
}

function projectRows(sessions) {
  const rows = [];
  for (const session of sessions) {
    for (const turn of list(session.turns)) {
      const steps = list(turn.flow).map(s => step(s.label, s.from, s.to, s.status, s.at));
      if (!steps.length)
        steps.push(step('项目任务', [], turn.agentName || session.agentId, turn.status, turn.startedAt));
      rows.push({
        id: 'coding-' + turn.id,
        kind: 'coding',
        title: label(session.title, '团队编程'),
        status: turn.status,
        updatedAt: time(turn.finishedAt || steps.at(-1)?.at || turn.startedAt),
        sessionId: session.id,
        turnId: turn.id,
        steps
      });
    }
  }
  return rows;
}

const verbs = {
  plan: '规划',
  schedule: '排期',
  draft: '撰写',
  revise: '返工',
  review: '审核',
  research: '整理材料',
  edit: '校对定稿',
  proposal: '独立方案',
  merge: '汇总',
  direct: '执行'
};

// Import only handoffs that match a task in this office. Never include CLI output or transcripts.
function legacyReader(file) {
  let previous,
    events = [];
  return async () => {
    const fd = await open(file, 'r').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!fd) return [];
    try {
      const stat = await fd.stat();
      const version = [stat.ino, stat.mtimeMs, stat.size].join(':');
      if (version !== previous) {
        const next = [];
        for await (const line of fd.readLines({encoding: 'utf8', autoClose: false})) {
          let e;
          try {
            e = JSON.parse(line);
          } catch {
            continue;
          }
          if (
            !['started', 'completed', 'failed'].includes(e?.event) ||
            !Object.hasOwn(verbs, e.job?.type) ||
            typeof e.task_id !== 'string'
          )
            continue;
          next.push({
            task: e.task_id.replace(/^(?:mac-|ao-)/, ''),
            step: step(verbs[e.job.type], e.job.from, e.job.to, e.event, e.time)
          });
        }
        previous = version;
        events = next;
      }
      return events;
    } finally {
      await fd.close();
    }
  };
}

async function jsonFile(file, empty) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return empty;
    throw error;
  }
}

// `archive` is the office.sqlite task archive; `taskId` makes sure that archived task is listed.
export function createOfficeTrace({stateDir, projects, handoff, archive = null, env = process.env}) {
  const legacyDir =
    env.OFFICE_HARNESS_DIR ||
    path.join(env.HOME || homedir(), 'Documents', 'ChatGPT', '奇怪链路可视化', 'office-harness');
  const readLegacy = legacyReader(path.join(legacyDir, 'log.jsonl'));
  return async ({taskId = ''} = {}) => {
    const notes = [];
    const source = (promise, fallback, name) =>
      promise.catch(() => {
        notes.push(name + '读取失败。');
        return fallback;
      });
    const [state, goals, legacy] = await Promise.all([
      source(jsonFile(path.join(stateDir, 'state.json'), {}), {}, '看板记录'),
      source(jsonFile(path.join(stateDir, 'coordinator', 'coordinator.json'), {}), {}, '目标记录'),
      source(readLegacy(), [], '旧版交接记录')
    ]);
    const rows = [
      ...boardRows(state, legacy),
      ...(() => {
        try {
          return archivedRows(archive, state, taskId);
        } catch {
          notes.push('归档任务读取失败。');
          return [];
        }
      })(),
      ...channelRows(state, handoff?.getState?.().active),
      ...list(goals.workflows).map(goalRow),
      ...projectRows(projects?.traceSessions?.() || [])
    ];
    return {rows: rows.sort((a, b) => b.updatedAt - a.updatedAt), notes};
  };
}
