// Single-office read views for integrations that use Paperclip issue and agent fields.
const company = {id: 'office', name: 'Agent Office', status: 'active'};
const issueStatus = {
  queued: 'todo',
  active: 'in_progress',
  reviewing: 'in_review',
  paused: 'blocked',
  blocked: 'blocked',
  failed: 'blocked',
  done: 'done'
};
const statusFilters = new Set(['backlog', 'cancelled', ...Object.values(issueStatus)]);

export function paperclipResource(path) {
  if (path === '/api/companies') return {type: 'companies'};
  if (path === '/api/companies/office') return {type: 'company'};
  if (path === '/api/companies/office/issues') return {type: 'issues'};
  if (path === '/api/companies/office/agents') return {type: 'agents'};
  const match = /^\/api\/(issues|agents)\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (match && !(match[1] === 'agents' && match[2] === 'me')) return {type: match[1], id: match[2]};
  return null;
}

const isoDate = time => (time == null ? null : new Date(time).toISOString());

function issueView(t) {
  return {
    id: t.id,
    companyId: company.id,
    title: t.title,
    description: t.description || null,
    assigneeAgentId: t.agentId,
    status: issueStatus[t.status],
    priority: t.priority === 'high' ? 'high' : 'medium',
    createdAt: isoDate(t.created),
    startedAt: isoDate(t.startedAt),
    completedAt: t.status === 'done' ? isoDate(t.completedAt) : null,
    officeStatus: t.status,
    officeResult: t.result ?? null,
    officeProgress: t.progress,
    officeFailedAt: isoDate(t.failedAt)
  };
}

function agentView(a, state) {
  const online =
    a.lastSeen != null && (state.serverTime ?? Date.now()) - a.lastSeen <= (state.presenceTtlSeconds ?? 300) * 1000;
  const busy = online && (a.status === 'thinking' || a.status === 'working');
  return {
    id: a.id,
    companyId: company.id,
    name: a.name,
    role: 'general',
    title: a.role,
    status: a.managedDisabled ? 'paused' : busy ? 'running' : 'idle',
    lastHeartbeatAt: isoDate(a.lastSeen),
    officeStatus: a.status,
    officeCompleted: a.completed,
    officeModel: a.model,
    ...(a.appearance && {officeAppearance: a.appearance})
  };
}

function issueList(query, tasks, json) {
  const statuses = query.has('status')
    ? query
        .get('status')
        .split(',')
        .map(s => s.trim())
    : [];
  if (statuses.some(s => !statusFilters.has(s))) return json({error: 'Unknown issue status.'}, 400);
  const limit = Number(query.get('limit') ?? 500);
  const offset = Number(query.get('offset') ?? 0);
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    query.get('offset') === ''
  )
    return json({error: 'Use a positive integer limit and a non-negative integer offset.'}, 400);
  const pageSize = Math.min(1000, limit);
  const assignee = query.get('assigneeAgentId');
  const matches = tasks
    .filter(
      t =>
        (!statuses.length || statuses.includes(issueStatus[t.status])) && (assignee === null || t.agentId === assignee)
    )
    .sort(
      (a, b) => (b.priority === 'high') - (a.priority === 'high') || b.created - a.created || a.id.localeCompare(b.id)
    );
  const hasMore = offset + pageSize < matches.length;
  return json(matches.slice(offset, offset + pageSize).map(issueView), 200, {
    'X-Paperclip-Limit': String(pageSize),
    'X-Paperclip-Has-More': String(hasMore),
    ...(hasMore && {'X-Paperclip-Next-Offset': String(offset + pageSize)})
  });
}

export function paperclipRead(resource, query, state, json) {
  const allowed = resource.type === 'issues' && !resource.id ? ['assigneeAgentId', 'status', 'limit', 'offset'] : [];
  for (const key of query.keys()) {
    if (!allowed.includes(key) || query.getAll(key).length > 1)
      return json({error: 'Unsupported or repeated query parameter: ' + key}, 400);
  }
  if (resource.type === 'companies') return json([company]);
  if (resource.type === 'company') return json(company);
  if (resource.type === 'issues') {
    if (!resource.id) return issueList(query, state.tasks, json);
    const task = state.tasks.find(t => t.id === resource.id);
    return task ? json(issueView(task)) : json({error: 'Issue not found.'}, 404);
  }
  if (!resource.id) return json(state.agents.map(a => agentView(a, state)));
  const agent = state.agents.find(a => a.id === resource.id);
  return agent ? json(agentView(agent, state)) : json({error: 'Agent not found.'}, 404);
}
