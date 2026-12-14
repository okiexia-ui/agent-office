import {readForm} from './agent-studio.mjs';
import {coordinatorReadiness} from './coordinator-engine.mjs';

const json = (data, status = 200) =>
  Response.json(data, {status, headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}});

function delivery(goal) {
  const dependencies = new Set(goal.tasks.flatMap(task => task.depends_on));
  const final = goal.tasks.filter(task => !dependencies.has(task.id));
  if (
    !['awaiting_acceptance', 'delivered'].includes(goal.status) ||
    !final.length ||
    !final.every(task => task.status === 'succeeded' && typeof task.artifact === 'string')
  )
    return json({error: '交付物尚未通过全部验收。'}, 409);
  const content = ['# ' + goal.goal, ...final.flatMap(task => ['## ' + task.title, task.artifact])].join('\n\n') + '\n';
  return new Response(content, {
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': 'attachment; filename="agent-office-' + goal.id + '-v' + goal.plan_version + '.md"'
    }
  });
}

export function coordinatorService({
  engine,
  members,
  cliProviders,
  workspaceRoot = null,
  onChange = null,
  onError = console.error
}) {
  let timer,
    current,
    again = false,
    stopped = false;
  function notify() {
    if (!onChange) return;
    try {
      onChange();
    } catch (error) {
      if (!stopped) onError(error);
    }
  }
  function wake() {
    if (!timer || stopped) return;
    if (current) {
      again = true;
      return;
    }
    current = (async () => {
      do {
        again = false;
        await engine.tick();
        if (!stopped) notify();
      } while (again && !stopped);
    })()
      .catch(error => {
        if (!stopped) onError(error);
      })
      .finally(() => {
        current = null;
      });
  }
  return {
    start() {
      if (timer || stopped) return;
      timer = setInterval(wake, 60_000);
      timer.unref();
      wake();
    },
    wake,
    async activeCount() {
      return (await engine.list()).filter(g => ['planning', 'running', 'replanning'].includes(g.status)).length;
    },
    async close() {
      stopped = true;
      clearInterval(timer);
      await engine.close?.();
      await current;
    },
    async fetch(request) {
      const url = new URL(request.url);
      if (
        request.headers.get('sec-fetch-site') === 'cross-site' ||
        (request.headers.has('origin') && request.headers.get('origin') !== url.origin)
      )
        return json({error: '仅接受本机同源请求。'}, 403);
      try {
        if (url.pathname === '/api/coordinator/activity' && request.method === 'GET') {
          const activities = [];
          const links = [];
          const seenLinks = new Set();
          function addLink(link) {
            if (!link.from || !link.to || link.from === link.to) return;
            const key = `${link.from}->${link.to}:${link.kind}:${link.taskId}`;
            if (seenLinks.has(key)) return;
            seenLinks.add(key);
            links.push(link);
          }
          for (const g of await engine.list()) {
            if (g.status !== 'running') continue;
            const tasksById = new Map((g.tasks || []).map(t => [t.id, t]));
            for (const t of g.tasks || []) {
              if (!['running', 'reviewing'].includes(t.status) || (t.dispatchStatus && t.dispatchStatus !== 'active'))
                continue;
              const agentId = t.status === 'running' ? t.agent : t.reviewer;
              if (agentId)
                activities.push({
                  agentId,
                  goalId: g.id,
                  title: t.title,
                  step: t.attempts,
                  detail: t.status === 'running' ? '执行目标任务' : '独立验收'
                });
              if (t.status === 'running') {
                for (const depId of t.depends_on || []) {
                  const upstream = tasksById.get(depId);
                  if (upstream?.status === 'succeeded' && upstream.agent && upstream.agent !== t.agent)
                    addLink({
                      from: upstream.agent,
                      to: t.agent,
                      kind: 'handoff',
                      label: t.title,
                      goalId: g.id,
                      taskId: t.id
                    });
                }
                if (t.attempts > 1 && Array.isArray(t.records) && t.records.length >= 2) {
                  const prevReviewer = t.records.at(-2)?.reviewer;
                  if (prevReviewer && prevReviewer !== t.agent)
                    addLink({
                      from: prevReviewer,
                      to: t.agent,
                      kind: 'rework',
                      label: '退回修改 · ' + t.title,
                      goalId: g.id,
                      taskId: t.id
                    });
                }
              } else if (t.status === 'reviewing' && t.reviewer && t.agent && t.reviewer !== t.agent) {
                addLink({
                  from: t.agent,
                  to: t.reviewer,
                  kind: 'review',
                  label: '独立验收 · ' + t.title,
                  goalId: g.id,
                  taskId: t.id
                });
              }
            }
          }
          return json({activities, links});
        }
        const route = /^\/api\/coordinator\/goals(?:\/([a-zA-Z0-9_-]{1,80})(\/delivery)?)?$/.exec(url.pathname);
        if (!route) return json({error: '目标地址不存在。'}, 404);
        const [, id, download] = route;
        if (request.method === 'GET') {
          const goals = await engine.list();
          if (!id) {
            const roster = await members();
            const root = typeof workspaceRoot === 'function' ? await workspaceRoot() : workspaceRoot;
            return json({
              goals,
              members: roster.map(m => ({
                id: m.id,
                name: m.name,
                modelKey: m.modelKey,
                role: m.role,
                kind: m.kind || 'api',
                capabilities: Array.isArray(m.capabilities)
                  ? m.capabilities
                  : m.kind === 'external'
                    ? ['mcp']
                    : ['text'],
                reviewable: m.reviewable !== false
              })),
              readiness: {
                ...coordinatorReadiness(roster),
                ...(cliProviders && {
                  missingClis: cliProviders
                    .filter(p => !roster.some(m => m.id === p.id && m.kind === 'cli'))
                    .map(p => p.name)
                })
              },
              workspaceRoot: root || null
            });
          }
          const goal = goals.find(g => g.id === id);
          if (!goal) return json({error: '目标不存在。'}, 404);
          return download ? delivery(goal) : json({goal});
        }
        if (request.method !== 'POST' || download) return json({error: '此操作不支持该请求方法。'}, 405);
        const fields = await readForm(request);
        if (
          id &&
          (!Number.isSafeInteger(fields.plan_version) || fields.plan_version < (fields.action === 'reject' ? 0 : 1))
        )
          return json({error: '请提交当前计划版本。'}, 400);
        // Only the in-process private-chat intake may create private-chat goals.
        const {source, ...form} = fields;
        const goal = id ? await engine.act(id, form) : await engine.create(form);
        notify();
        wake();
        return json({goal}, id ? 200 : 201);
      } catch (err) {
        if (err.status >= 400 && err.status <= 499) return json({error: err.message}, err.status);
        onError(err);
        return json({error: '无法操作本机目标，请检查办公室存储及运行状态。'}, 500);
      }
    }
  };
}
