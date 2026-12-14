// Moving finished board cards into the task archive (round 3: 「调度与存储」). The board keeps its
// 200-card cap; when it is full, the oldest finished cards (done, failed, cancelled) leave the board
// for the archive in office.sqlite so new orders can still be created. Unfinished cards never move.
//
// An archive entry is everything needed to find, replay and open the task later: the shared task
// record (scripts/task-record.mjs), the original card unchanged, and the links that lived beside it
// in state.json (outputs, execution steps, channel handoffs, parent and child tasks).
//
// Pure module without Node imports: the Worker (worker/index.js) bundles it, too.
import {isFinishedTask, normalizeTaskRecord} from './task-record.mjs';

const list = value => (Array.isArray(value) ? value.filter(v => v && typeof v === 'object') : []);
const clip = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

// Undelivered morning briefings still drive their current task; that card stays on the board.
function pinnedByBriefing(state) {
  return new Set(
    list(state.briefings)
      .filter(b => b.status !== 'delivered')
      .map(b => b.taskId)
  );
}

export function archivableTasks(state) {
  const pinned = pinnedByBriefing(state);
  return list(state.tasks).filter(t => typeof t.id === 'string' && isFinishedTask(t) && !pinned.has(t.id));
}

/** Links and output summary for one task, read from the state it lives in. */
export function taskLinks(state, task) {
  const visuals = list(state.visuals)
    .filter(v => v.taskId === task.id)
    .map(v => ({
      id: v.id,
      title: clip(v.title, 120),
      kind: clip(v.kind, 24),
      summary: clip(v.summary, 240),
      createdAt: v.createdAt ?? null
    }));
  const steps = list(state.steps)
    .filter(s => s.taskId === task.id)
    .map(s => ({
      id: s.id,
      title: clip(s.title, 120),
      status: clip(s.status, 24),
      agentId: s.agentId ?? null,
      agentName: clip(s.agentName, 64),
      createdAt: s.createdAt ?? null
    }));
  const handoffs = list(state.channelMessages)
    .filter(m => m.taskId === task.id)
    .map(m => ({
      id: m.id,
      from: clip(m.authorName || m.authorId, 64),
      fromId: m.authorId ?? null,
      to: Array.isArray(m.mentions) ? m.mentions.filter(v => typeof v === 'string') : [],
      content: clip(m.content, 240),
      createdAt: m.createdAt ?? null
    }));
  const record = normalizeTaskRecord(task);
  const childIds = [
    ...new Set([
      ...record.childIds,
      ...list(state.tasks)
        .filter(t => t.parentId === task.id)
        .map(t => t.id)
    ])
  ];
  return {parentId: record.parentId, childIds, visuals, steps, handoffs};
}

export function outputsSummary(task, links) {
  return [clip(task.result, 2000), ...links.visuals.map(v => [v.title, v.summary].filter(Boolean).join('：'))]
    .filter(Boolean)
    .join('\n')
    .slice(0, 4000);
}

/** The archive entry for a card; live search results use the same shape with archived = false. */
export function archiveEntryFor(state, task, archivedAt = Date.now()) {
  const links = taskLinks(state, task);
  const owner = list(state.agents).find(a => a.id === task.agentId);
  const record = {...normalizeTaskRecord(task), childIds: links.childIds};
  return {
    id: record.id,
    record,
    card: task,
    ownerName: clip(owner?.name, 64) || record.owner || '',
    outputs: outputsSummary(task, links),
    links,
    archivedAt
  };
}

const finishedAt = t => t.completedAt ?? t.failedAt ?? t.cancelledAt ?? t.created ?? 0;

/**
 * Called before each state write. When the board holds `max` or more cards, the oldest finished
 * ones are written to `archive` (synchronously, before the state is saved, so a crash can only
 * leave a card in both places, never in neither) and removed from state.tasks until one slot is
 * free. Returns the archived ids. Without an archive store nothing moves and the cap stays hard.
 */
export function archiveOverflow(state, archive, max, now = Date.now()) {
  if (!archive || !Array.isArray(state.tasks) || state.tasks.length < max) return [];
  const excess = state.tasks.length - (max - 1);
  const moving = archivableTasks(state)
    .sort((a, b) => finishedAt(a) - finishedAt(b))
    .slice(0, excess);
  if (!moving.length) return [];
  archive.put(moving.map(t => archiveEntryFor(state, t, now)));
  const gone = new Set(moving.map(t => t.id));
  state.tasks = state.tasks.filter(t => !gone.has(t.id));
  return [...gone];
}

/** Moves every finished card to the archive (the schemaVersion 2 → 3 migration). */
export function archiveAllFinished(state, archive, now = Date.now()) {
  const moving = archivableTasks(state);
  if (!moving.length) return [];
  archive.put(moving.map(t => archiveEntryFor(state, t, now)));
  const gone = new Set(moving.map(t => t.id));
  state.tasks = state.tasks.filter(t => !gone.has(t.id));
  return [...gone];
}
