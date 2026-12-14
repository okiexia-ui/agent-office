import {TASK_STAGES, taskFinished} from './data.js';
import {MAX_TASKS} from './limits.js';

export {TASK_STAGES as STAGES};
const FILTERS = [['all', '全部'], ...Object.entries(TASK_STAGES)];
export const TASK_ORDER = {active: 0, reviewing: 1, blocked: 2, queued: 3, paused: 4, failed: 5, done: 6};

function queueOrder(a, b) {
  const weight = {urgent: 2, high: 1, normal: 0};
  return weight[b.priority] - weight[a.priority] || a.created - b.created;
}

export function boardOrder(a, b) {
  return (
    TASK_ORDER[a.status] - TASK_ORDER[b.status] || (a.status === 'queued' ? queueOrder(a, b) : b.created - a.created)
  );
}

export function memberWork(state, agentId) {
  const tasks = state.tasks.filter(t => t.agentId === agentId);
  return {
    active: tasks.find(t => t.status === 'active'),
    queued: tasks.filter(t => t.status === 'queued').sort(queueOrder),
    reviews: tasks.filter(t => t.status === 'reviewing')
  };
}

export function memberTaskSummary({active, queued, reviews}, esc) {
  if (!active && !queued.length && !reviews.length) return '';
  const next = queued[0];
  const reviewTitles = reviews.map(t => `<dd>${esc(t.title)}</dd>`).join('');
  return `<dl class="member-task-summary" aria-label="成员任务"><div><dt>进行中</dt><dd>${active ? esc(active.title) : '无'}</dd></div><div><dt>下一单${queued.length > 1 ? ` · 共 ${queued.length} 项排队` : ''}</dt><dd>${next ? esc(next.title) : '无'}</dd></div><div><dt>待我验收</dt>${reviewTitles || '<dd>无</dd>'}</div></dl>`;
}

export function assigneeOptions(state) {
  return state.agents.map(a => {
    const available = !a.managedDisabled;
    const label = !available ? '已停用' : openTask(state, a.id) ? '可继续排队' : a.role;
    const option = new Option(a.name + (label ? ' · ' + label : ''), a.id);
    option.disabled = !available;
    return option;
  });
}

export function taskActions(status, busy = false, confirmation = false) {
  if (status === 'failed' || status === 'done') return [];
  const actions = [];
  if (status === 'blocked' || status === 'paused' || status === 'reviewing') {
    const labels = {blocked: '解除阻塞', paused: '继续', reviewing: '退回执行'};
    if (!busy) actions.push(['resume', confirmation ? '确认继续执行' : labels[status]]);
  } else actions.push(['pause', '暂停']);
  if (status !== 'blocked' || confirmation)
    actions.push(['complete', status === 'reviewing' ? '验收通过' : '标记完成']);
  return actions;
}

export function openTask(state, agentId) {
  const {active, queued, reviews} = memberWork(state, agentId);
  return active || queued[0] || reviews[0] || state.tasks.find(t => t.agentId === agentId && !taskFinished(t));
}

function when(t) {
  const ended = t.status === 'failed' ? t.failedAt : t.status === 'done' ? t.completedAt : null;
  const at = ended || t.created;
  if (!at) return '';
  const minutes = Math.round((Date.now() - at) / 60000);
  const ago =
    minutes < 1
      ? '刚刚'
      : minutes < 60
        ? minutes + ' 分钟前'
        : minutes < 1440
          ? Math.round(minutes / 60) + ' 小时前'
          : new Date(at).toLocaleDateString('zh-CN', {month: 'long', day: 'numeric'});
  return (ended ? (t.status === 'failed' ? '失败于 ' : '完成于 ') : t.coding ? '更新于 ' : '派发于 ') + ago;
}

export function taskFilters(state, filter) {
  const count = key => (key === 'all' ? state.tasks.length : state.tasks.filter(t => t.status === key).length);
  return FILTERS.map(
    ([key, label]) =>
      `<button type="button" data-task-filter="${key}" aria-pressed="${filter === key}">${label} <b>${count(key)}</b></button>`
  ).join('');
}

export function briefingLink(task, esc) {
  return `<a class="task-briefing-link" href="./?briefing=${encodeURIComponent(task.briefingDate)}" data-briefing-date="${esc(task.briefingDate)}">查看本期晨报</a>`;
}

export function taskResult(task, esc) {
  if (!task.result) return '';
  return `<blockquote class="task-result"><strong>${task.status === 'failed' ? '失败原因' : '结果'}</strong>${esc(task.result)}</blockquote>`;
}

// Keep local project history out of the shared office state and its mutation queue.
export function withCodingTasks(state, codingTasks) {
  if (!codingTasks.length) return state;
  const rows = codingTasks.map(task => {
    const created = task.updatedAt * 1000;
    return {
      id: task.id,
      title: task.title,
      created,
      completedAt: created,
      failedAt: created,
      status: task.authWait ? 'blocked' : task.status,
      coding: task
    };
  });
  return {...state, tasks: [...state.tasks, ...rows]};
}

function codingCard(row, esc) {
  const task = row.coding;
  const stage = task.steps.at(-1);
  const name = task.owner === 'claude' ? 'Claude + Codex' : 'Codex CLI';
  const label = task.authWait ? '等待 ' + task.authWait + ' 登录' : stage?.label;
  const status = row.status === 'paused' ? '已停止' : TASK_STAGES[row.status];
  return `<article class="task-item is-${esc(row.status)}"><div class="task-item-top">
    <span class="task-stage">${esc(status)}</span><time>${when(row)}</time></div>
    <h3>${esc(row.title)}</h3>${label ? '<p>' + esc(label) + '</p>' : ''}
    <div class="task-item-bottom"><span class="task-owner">${name}</span>
    <span class="task-actions"><button type="button" data-coding-session="${esc(task.sessionId)}">查看编程会话</button></span></div></article>`;
}

export function taskCards(state, {filter = 'all', avatar, esc}) {
  const tasks = state.tasks
    .filter(t => filter === 'all' || t.status === filter)
    .slice()
    .sort(boardOrder);
  if (!tasks.length)
    return `<div class="visual-empty"><span aria-hidden="true">☐</span><h3>${state.tasks.length ? '这个阶段没有任务' : '还没有任务'}</h3><p>把一件具体的事交给一位成员，它会领取、执行，并在这里汇报进度和结果。</p></div>`;
  const busy = new Set(state.tasks.filter(t => !t.coding && t.status === 'active').map(t => t.agentId));
  return tasks
    .map(t => {
      if (t.coding) return codingCard(t, esc);
      const a = state.agents.find(agent => agent.id === t.agentId);
      const progress = Math.round(t.progress || 0);
      const actions = t.briefingDate
        ? briefingLink(t, esc)
        : taskFinished(t)
          ? ''
          : a?.managedDisabled
            ? '<span class="task-note">成员已停用，在它的「设置」里启用后继续。</span>'
            : taskActions(t.status, busy.has(t.agentId), t.status === 'blocked' && t.result?.includes('待确认'))
                .map(
                  ([action, label]) =>
                    `<button type="button" data-task-action="${action}" data-task-id="${esc(t.id)}">${label}</button>`
                )
                .join('');
      return `<article class="task-item is-${esc(t.status)}"><div class="task-item-top"><span class="task-stage">${TASK_STAGES[t.status] || esc(t.status)}</span>${t.priority === 'urgent' ? '<span class="task-priority">紧急</span>' : t.priority === 'high' ? '<span class="task-priority">优先</span>' : ''}<time>${when(t)}</time></div><h3>${esc(t.title)}</h3>${t.description ? `<p>${esc(t.description)}</p>` : ''}${
        !taskFinished(t) && t.status !== 'queued'
          ? `<div class="task-progress" role="progressbar" aria-label="进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}"><i style="width:${progress}%"></i></div>`
          : ''
      }${taskResult(t, esc)}<div class="task-item-bottom">${
        a
          ? `<button type="button" class="task-owner" data-scene-agent="${esc(a.id)}" aria-label="打开 ${esc(a.name)} 的对话">${avatar(a)}<span>${esc(a.name)}</span></button>`
          : '<span class="task-owner">未分配</span>'
      }<span class="task-actions">${actions}</span></div></article>`;
    })
    .join('');
}

// Changes are made on a copy of the office state, which is then saved as a whole.
export function changeTask(state, id, action) {
  const next = structuredClone(state);
  const t = next.tasks.find(task => task.id === id);
  if (!t || t.briefingDate || taskFinished(t)) return null;
  const a = next.agents.find(agent => agent.id === t.agentId);
  const otherActive = next.tasks.some(
    task => task.agentId === t.agentId && task.id !== t.id && task.status === 'active'
  );
  const log = text => {
    if (!a) return;
    next.activities = [{name: a.name, text, time: Date.now()}, ...(next.activities || [])].slice(0, 20);
  };
  if (action === 'complete') {
    t.status = 'done';
    t.progress = 100;
    if (a) {
      if (!otherActive) a.status = 'resting';
      a.completed = (a.completed || 0) + 1;
    }
    log(`完成了「${t.title}」`);
  } else if (action === 'pause') {
    t.status = 'paused';
    if (a && !otherActive) a.status = 'resting';
    log('暂停任务，休息一下');
  } else if (action === 'resume') {
    if (otherActive || a?.managedDisabled) return null;
    t.status = 'active';
    if (a) a.status = 'working';
    log('回到工位继续任务');
  } else return null;
  return next;
}

export function addTask(state, {title, description = '', agentId, priority = 'normal'}) {
  const next = structuredClone(state);
  const a = next.agents.find(agent => agent.id === agentId);
  if (!a) throw Error('请选择一位已连接的成员。');
  if (a.managedDisabled) throw Error('这位成员已停用，请先在它的「设置」里启用。');
  if (next.tasks.length >= MAX_TASKS) throw Error(`办公室已达到 ${MAX_TASKS} 项任务上限。`);
  next.tasks.push({
    id: crypto.randomUUID(),
    title,
    description,
    agentId,
    priority,
    progress: 0,
    status: 'queued',
    created: Date.now()
  });
  next.activities = [
    {name: a.name, text: `收到新任务「${title}」`, time: Date.now()},
    ...(next.activities || [])
  ].slice(0, 20);
  return next;
}
