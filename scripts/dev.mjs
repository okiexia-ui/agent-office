// Serve local UI assets with a disk-backed office or the configured shared remote office.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createOfficeTrace} from './office-trace.mjs';
import {createOfficeQuota} from './office-quota.mjs';
import {createTaskSearch} from './task-search.mjs';
import {openOfficeScheduler} from './office-scheduler.mjs';
import {readForm} from './agent-studio.mjs';
import {createWorker} from '../worker/index.js';
import {localBackend, localRequest} from './office-upstream.mjs';

const root = path.resolve(import.meta.dirname, '..');
const publicDir = path.join(root, 'public');
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png'
};
function isMutatingPath(pathname) {
  return (
    pathname === '/api/chat' ||
    pathname === '/api/channel' ||
    pathname === '/api/state' ||
    pathname === '/api/briefings' ||
    pathname === '/mcp' ||
    pathname === '/api/studio' ||
    pathname.startsWith('/api/studio/') ||
    pathname.startsWith('/api/coordinator/') ||
    pathname === '/api/local/handoff' ||
    pathname === '/api/local/mcp-servers' ||
    pathname.startsWith('/api/local/mcp-servers/') ||
    pathname === '/api/local/memory' ||
    pathname.startsWith('/api/local/memory/')
  );
}

function archiveResponse(memory, pathname, body) {
  if (!memory || !body?.length) return;
  if (pathname !== '/api/chat' && pathname !== '/api/channel' && pathname !== '/mcp') return;
  try {
    const data = JSON.parse(body.toString('utf8'));
    if (pathname === '/api/chat' && data?.message?.id) {
      const m = data.message;
      memory.recordArchive({
        id: 'chat:' + m.id,
        kind: 'chat',
        scope: m.agentId || 'chat',
        authorName: m.role === 'user' ? '你' : m.agentId || '',
        title: '',
        content: m.content || '',
        createdAt: m.createdAt || Date.now()
      });
      return;
    }
    if (pathname === '/api/channel' && data?.message?.id) {
      const m = data.message;
      memory.recordArchive({
        id: 'channel:' + m.id,
        kind: 'channel',
        scope: 'group',
        authorName: m.authorName || '你',
        title: '',
        content: m.content || '',
        createdAt: m.createdAt || Date.now()
      });
      return;
    }
    if (pathname === '/mcp') {
      const sc = data?.result && !data.result.isError ? data.result.structuredContent : null;
      if (!sc || typeof sc !== 'object') return;
      if (sc.message?.id) {
        const m = sc.message;
        const isChannel = Boolean(m.authorType);
        memory.recordArchive({
          id: (isChannel ? 'channel:' : 'chat:') + m.id,
          kind: isChannel ? 'channel' : 'chat',
          scope: isChannel ? 'group' : m.agentId || 'chat',
          authorName: m.authorName || m.agentId || '',
          title: '',
          content: m.content || '',
          createdAt: m.createdAt || Date.now()
        });
      }
      if (sc.visual?.id) {
        const v = sc.visual;
        memory.recordArchive({
          id: 'visual:' + v.id,
          kind: 'visual',
          scope: v.agentId || 'group',
          authorName: v.agentName || v.agentId || '',
          title: v.title || '',
          content: v.summary || v.content || v.title || '',
          createdAt: v.createdAt || Date.now()
        });
      }
      if (sc.step?.id) {
        const st = sc.step;
        memory.recordArchive({
          id: 'step:' + st.id,
          kind: 'step',
          scope: st.agentId || 'group',
          authorName: st.agentName || st.agentId || '',
          title: st.title || '',
          content: [st.toolName, st.status, st.detail].filter(Boolean).join(' · ') || st.title || '',
          createdAt: st.createdAt || Date.now()
        });
      }
    }
  } catch {
    // Passive archiving is strictly best-effort and never interrupts local responses.
  }
}

export function createOfficeRequestHandler({
  backend,
  projects,
  events,
  handoff,
  mcpHub,
  memory,
  control,
  scheduler,
  trace,
  quota,
  tasks,
  getPort
}) {
  return async (req, res) => {
    const isEvents = req.url === '/api/local/events' || req.url?.startsWith('/api/local/events?');
    const ac = isEvents ? new AbortController() : null;
    const onClose = ac
      ? () => {
          if (!res.writableEnded) ac.abort();
        }
      : null;
    if (onClose) res.on('close', onClose);
    try {
      const request = localRequest(req, getPort(), ac?.signal);
      if (!request) {
        res.writeHead(403);
        res.end('Local preview only.');
        return;
      }
      const url = new URL(request.url);
      if (!url.pathname.startsWith('/api/') && url.pathname !== '/mcp') {
        // The local edition has one office page; old task-management links open its 任务 view.
        if (projects && url.pathname === '/office.html') {
          const query = new URLSearchParams(url.search);
          if (query.has('manage')) {
            query.delete('manage');
            query.set('tasks', '1');
          }
          const search = query.toString();
          res.writeHead(302, {Location: '/' + (search ? '?' + search : ''), 'Cache-Control': 'no-store'});
          res.end();
          return;
        }
        const file = path.resolve(
          publicDir,
          '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
        );
        if (!file.startsWith(publicDir + path.sep) || !['GET', 'HEAD'].includes(req.method)) {
          res.writeHead(404);
          res.end();
          return;
        }
        const body = await fs.readFile(file).catch(() => null);
        res.writeHead(body ? 200 : 404, {
          'Content-Type': types[path.extname(file)] || 'application/octet-stream',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "frame-ancestors 'self'",
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      const beforeWrites = backend.writeCount?.() ?? -1;
      let response;
      if (url.pathname === '/api/local/scheduler') {
        const headers = {'Cache-Control': 'no-store'};
        if (!scheduler || backend.remoteOrigin)
          response = Response.json({error: '此办公室没有本机调度器。'}, {status: 404, headers});
        else if (![null, 'none', 'same-origin'].includes(request.headers.get('sec-fetch-site')))
          response = Response.json({error: '仅接受本机同源请求。'}, {status: 403, headers});
        else if (request.method === 'GET') response = Response.json(scheduler.summary(), {headers});
        else if (
          request.method === 'POST' &&
          request.headers.get('content-type')?.split(';')[0] === 'application/json'
        ) {
          try {
            response = Response.json(scheduler.configure(await readForm(request, 1024)), {headers});
          } catch (error) {
            response = Response.json({error: error.message}, {status: error.status || 400, headers});
          }
        } else response = Response.json({error: '请使用 GET 读取或 POST 保存执行位设置。'}, {status: 405, headers});
      } else if (url.pathname === '/api/local/trace' || url.pathname === '/api/local/quota') {
        const headers = {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'same-origin'
        };
        if (backend.remoteOrigin)
          response = Response.json({error: '仅在本机办公室提供链路与额度。'}, {status: 404, headers});
        else if (![null, 'none', 'same-origin'].includes(request.headers.get('sec-fetch-site')))
          response = Response.json({error: '仅接受本机同源请求。'}, {status: 403, headers});
        else if (request.method !== 'GET')
          response = Response.json(
            {error: '此视图只接受读取请求。'},
            {status: 405, headers: {...headers, Allow: 'GET'}}
          );
        else
          response = Response.json(
            await (url.pathname.endsWith('/trace') ? trace({taskId: url.searchParams.get('task') || ''}) : quota()),
            {headers}
          );
      } else if (url.pathname === '/api/local/tasks' || url.pathname.startsWith('/api/local/tasks/')) {
        response =
          tasks && !backend.remoteOrigin
            ? await tasks.fetch(request)
            : Response.json(
                {error: '仅在本机办公室提供任务检索。'},
                {status: 404, headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}}
              );
      } else if (url.pathname === '/api/local/events') {
        response =
          events && !backend.remoteOrigin
            ? events.response(request)
            : Response.json(
                {error: 'Local event stream is not enabled.'},
                {status: 404, headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}}
              );
      } else if (url.pathname === '/api/local/handoff') {
        response =
          handoff && !backend.remoteOrigin
            ? await handoff.fetch(request)
            : Response.json(
                {error: 'Local channel handoff is not enabled.'},
                {status: 404, headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}}
              );
      } else if (url.pathname === '/api/local/mcp-servers' || url.pathname.startsWith('/api/local/mcp-servers/')) {
        response =
          mcpHub && !backend.remoteOrigin
            ? await mcpHub.fetch(request)
            : Response.json(
                {error: 'Local MCP client hub is not enabled.'},
                {status: 404, headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}}
              );
      } else if (url.pathname === '/api/local/memory' || url.pathname.startsWith('/api/local/memory/')) {
        response =
          memory && !backend.remoteOrigin
            ? await memory.fetch(request)
            : Response.json(
                {error: 'Local team memory is not enabled.'},
                {status: 404, headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}}
              );
      } else if (control && url.pathname.startsWith('/api/local/')) {
        response = await control(request);
      } else {
        response = await backend.fetch(request);
      }
      if (response.headers.get('content-type')?.includes('text/event-stream') && response.body) {
        // An event stream holds its connection for its whole life. Closing that connection when
        // the stream ends keeps it from lingering as an idle keep-alive socket that would hold
        // server.close() open until the keep-alive timeout.
        res.writeHead(response.status, {...Object.fromEntries(response.headers), connection: 'close'});
        res.flushHeaders?.();
        try {
          for await (const chunk of response.body) {
            if (res.destroyed || res.writableEnded) {
              await response.body.cancel().catch(() => {});
              break;
            }
            res.write(chunk);
          }
        } catch {
          // Client disconnected or stream closed while streaming.
        } finally {
          if (!res.writableEnded && !res.destroyed) res.end();
        }
        return;
      }
      const body = Buffer.from(await response.arrayBuffer());
      const mutated =
        !backend.remoteOrigin &&
        response.ok &&
        ['POST', 'PUT', 'DELETE'].includes(request.method) &&
        isMutatingPath(url.pathname) &&
        (url.pathname !== '/mcp' || beforeWrites < 0 || backend.writeCount() > beforeWrites);
      if (memory && mutated && request.method === 'POST') {
        archiveResponse(memory, url.pathname, body);
      }
      if (events && mutated) {
        events.publish('office.changed', {path: url.pathname, at: Date.now()});
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(body);
    } catch (error) {
      console.error(error.message);
      if (!res.headersSent) {
        res.writeHead(500, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: 'Local preview could not complete the request.'}));
      } else if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } finally {
      if (onClose) res.off('close', onClose);
    }
  };
}

export async function startOfficeServer({
  env = process.env,
  stateDir = env.OFFICE_DATA_DIR || path.join(root, '.office-local'),
  studioFetch,
  memberFiles,
  projects,
  coordinator,
  events,
  handoff,
  mcpHub,
  memory,
  legacyServices,
  intakePause,
  readQuota,
  scheduler,
  quota,
  // Optional handler for /api/local/* (activity and shutdown for the desktop app).
  control
} = {}) {
  const port = Number(env.OFFICE_PORT || 3080);
  const lifetime = new AbortController();
  quota ??= createOfficeQuota({env, read: readQuota, signal: lifetime.signal});
  const ownScheduler = !scheduler && !env.OFFICE_REMOTE_ORIGIN;
  if (ownScheduler)
    scheduler = openOfficeScheduler({dir: path.join(stateDir, 'scheduler'), allowance: quota.allowance});
  const backend = await localBackend(
    createWorker({}, scheduler),
    path.resolve(stateDir),
    env,
    studioFetch,
    memberFiles,
    projects,
    coordinator,
    events,
    handoff,
    mcpHub,
    memory,
    legacyServices,
    intakePause
  );
  const server = http.createServer(
    createOfficeRequestHandler({
      backend,
      projects,
      events,
      handoff,
      mcpHub,
      memory,
      control,
      trace: createOfficeTrace({stateDir, projects, handoff, archive: memory?.taskArchive, env}),
      tasks: createTaskSearch({stateDir: path.resolve(stateDir), archive: memory?.taskArchive}),
      quota,
      scheduler,
      getPort: () => server.address().port
    })
  );
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    saveGoalReply: (args, meta) => backend.saveGoalReply(args, meta, scheduler),
    setAgentEnabled: backend.setAgentEnabled,
    setMemberProfile: backend.setMemberProfile,
    setMemberSeat: backend.setMemberSeat,
    setMemberAppearance: backend.setMemberAppearance,
    close: () => {
      if (ownScheduler) scheduler.close();
      lifetime.abort();
      events?.close();
      return new Promise(resolve => server.close(resolve));
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const {url} = await startOfficeServer();
  console.log(`Office: ${url}/\nAgent MCP: ${url}/mcp`);
}
