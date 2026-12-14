import {DESKS} from './layout.js';

// CLI members are roles in a project turn. The local MCP bridge uses these
// seats when present. Otherwise the scene can show them without registering agents.
const seats = new Map([
  ['claude', {id: 'harness', model: 'Claude', role: '规划和审核'}],
  ['codex', {id: 'harness-codex', model: 'Codex', role: '编程和测试'}],
  ['agy', {id: 'harness-agy', name: 'Antigravity', model: 'Gemini', role: '只读审核'}]
]);
export const codingEngine = engine => engine === 'harness' || engine === 'codex';

export function codingActivity(tasks) {
  const roles = new Map();
  const links = [];
  // Newest turns come first. Never replay a past handoff as live work.
  for (const task of tasks) {
    if (task.status !== 'active') continue;
    const step = task.steps?.at(-1);
    if (!step || step.status !== 'started') continue;
    const team = task.owner === 'claude';
    const waiting = task.authWait ? '等待 ' + task.authWait + ' 登录' : '';
    for (const [key, seat] of seats) {
      if (!team && key !== 'claude') continue;
      if (key === 'agy' && step.to !== key && !step.from?.includes(key)) continue;
      if (roles.has(seat.id)) continue;
      roles.set(seat.id, {
        id: task.sessionId,
        engine: team ? 'harness' : 'codex',
        title: (team ? 'Harness' : 'Codex') + ' · ' + task.title,
        step: task.steps.length,
        detail: waiting || (seats.get(step.to)?.name || seats.get(step.to)?.model || '成员') + ' · ' + step.label,
        waiting: Boolean(waiting)
      });
    }
    if (!team || waiting || !['dispatch', 'review', 'rework'].includes(step.kind)) continue;
    const kind = step.kind === 'dispatch' ? 'handoff' : step.kind;
    const to = seats.get(step.to)?.id;
    for (const key of step.from || []) {
      const from = seats.get(key)?.id;
      if (from && to && from !== to) links.push({from, to, kind, label: step.label});
    }
  }
  return {roles, links};
}

export function sceneRoster(agents, roles) {
  const roster = [...agents];
  for (const seat of seats.values()) {
    const activity = roles.get(seat.id);
    if (!activity || roster.length >= DESKS.length || roster.some(a => a.id === seat.id)) continue;
    const model = activity.engine === 'codex' ? 'Codex' : seat.model;
    roster.push({...seat, name: seat.name || model, model, status: 'resting', projectOnly: true});
  }
  return roster;
}
