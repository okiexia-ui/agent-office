// Read-only task lookup and search over the live board (state.json) and the task archive
// (office.sqlite). Served locally as GET /api/local/tasks and GET /api/local/tasks/<id>; private
// chat, the board and the coding panel all find a task by its board task id here, whether it is
// still on the board or already archived.
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {archiveEntryFor} from './task-archive.mjs';
import {TASK_RECORD_STATUSES, TASK_SOURCES} from './task-record.mjs';

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_PAGE = 200;

class SearchError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// Accepts epoch milliseconds or a local calendar date (YYYY-MM-DD); `to` dates include the whole day.
export function parseDateBound(value, end = false) {
  if (value === null || value === undefined || value === '') return null;
  if (/^\d{1,16}$/.test(value)) return Number(value);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw new SearchError('日期格式应为 YYYY-MM-DD。');
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (Number.isNaN(date.getTime())) throw new SearchError('日期格式应为 YYYY-MM-DD。');
  return end ? date.getTime() + 86_400_000 - 1 : date.getTime();
}

export function parseTaskFilters(params) {
  const pick = (name, options) => {
    const value = params.get(name) || '';
    if (value && !options.includes(value)) throw new SearchError('不支持的筛选条件：' + name);
    return value;
  };
  const member = params.get('member') || '';
  if (member && !ID_RE.test(member)) throw new SearchError('成员标识无效。');
  const number = (name, fallback, max) => {
    const raw = params.get(name);
    if (raw === null || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 0) throw new SearchError(name + ' 需要是非负整数。');
    return Math.min(n, max);
  };
  return {
    q: (params.get('q') || '').trim().slice(0, 200),
    status: pick('status', TASK_RECORD_STATUSES),
    source: pick('source', TASK_SOURCES),
    member,
    from: parseDateBound(params.get('from')),
    to: parseDateBound(params.get('to'), true),
    limit: Math.max(1, number('limit', 50, MAX_PAGE)),
    offset: number('offset', 0, 1_000_000)
  };
}

function liveView(state, task) {
  const {record, ownerName, outputs, links} = archiveEntryFor(state, task);
  return {...record, archived: false, archivedAt: null, ownerName, outputs, links};
}

function matches(view, {q, status, source, member, from, to}) {
  if (status && view.status !== status) return false;
  if (source && view.source !== source) return false;
  if (member && view.owner !== member) return false;
  if (from !== null && !(view.updatedAt >= from)) return false;
  if (to !== null && !(view.updatedAt <= to)) return false;
  if (!q) return true;
  return [view.title, view.goal, view.outputs].join('\n').toLowerCase().includes(q.toLowerCase());
}

const newestFirst = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || String(a.id).localeCompare(String(b.id));

export function createTaskSearch({stateDir, archive = null, readState} = {}) {
  const loadState = readState || (async () => JSON.parse(await readFile(path.join(stateDir, 'state.json'), 'utf8')));
  async function state() {
    try {
      const s = await loadState();
      return s && typeof s === 'object' ? s : {};
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw error;
    }
  }

  async function search(filters) {
    const s = await state();
    const tasks = Array.isArray(s.tasks) ? s.tasks.filter(t => typeof t?.id === 'string') : [];
    const live = tasks.map(t => liveView(s, t)).filter(view => matches(view, filters));
    const window = filters.offset + filters.limit;
    const archived = archive
      ? archive.search({...filters, exclude: tasks.map(t => t.id), limit: window})
      : {items: [], total: 0};
    const items = [...live, ...archived.items.map(({card, ...view}) => view)]
      .sort(newestFirst)
      .slice(filters.offset, window);
    return {
      items,
      total: live.length + archived.total,
      liveCount: tasks.length,
      archivedCount: archive ? archive.count() : 0
    };
  }

  // One task by its board task id, live first; archived tasks also return their original card.
  async function lookup(id) {
    const s = await state();
    const task = Array.isArray(s.tasks) ? s.tasks.find(t => t?.id === id) : null;
    if (task) return {...liveView(s, task), card: task};
    return archive?.get(id) || null;
  }

  async function fetch(request) {
    const headers = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin'
    };
    try {
      if (![null, 'none', 'same-origin'].includes(request.headers.get('sec-fetch-site')))
        return Response.json({error: '仅接受本机同源请求。'}, {status: 403, headers});
      if (request.method !== 'GET')
        return Response.json({error: '任务检索只接受读取请求。'}, {status: 405, headers: {...headers, Allow: 'GET'}});
      const url = new URL(request.url);
      if (url.pathname === '/api/local/tasks')
        return Response.json(await search(parseTaskFilters(url.searchParams)), {headers});
      const id = decodeURIComponent(url.pathname.slice('/api/local/tasks/'.length));
      if (!ID_RE.test(id)) return Response.json({error: '任务编号无效。'}, {status: 400, headers});
      const task = await lookup(id);
      if (!task) return Response.json({error: '找不到这项任务。'}, {status: 404, headers});
      return Response.json({task}, {headers});
    } catch (error) {
      if (error instanceof SearchError) return Response.json({error: error.message}, {status: error.status, headers});
      return Response.json({error: '任务检索暂时不可用。'}, {status: 500, headers});
    }
  }

  return {search, lookup, fetch};
}
