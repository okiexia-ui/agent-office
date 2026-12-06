// Controlled group-chat agent-to-agent @ handoff policy, loop guard and local HTTP control API.

const MAX_STOPPED_CHAINS = 200;
const MAX_BODY_BYTES = 4096;

const regexEscape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const json = (data, status = 200, headers = {}) =>
  Response.json(data, {
    status,
    headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers}
  });

export function extractExplicitMentions(content, agents, excludeId = null) {
  if (typeof content !== 'string' || !content.includes('@') || !Array.isArray(agents) || !agents.length) return [];
  const seen = new Set();
  const matched = [];
  for (const agent of agents) {
    if (!agent || typeof agent.id !== 'string' || !agent.id) continue;
    if (excludeId && agent.id === excludeId) continue;
    if (agent.managedDisabled || agent.enabled === false) continue;
    if (seen.has(agent.id)) continue;
    const tokens = new Set();
    if (typeof agent.name === 'string' && agent.name.length > 0) tokens.add(agent.name);
    tokens.add(agent.id);
    for (const token of tokens) {
      const pattern = new RegExp(`(^|[^A-Za-z0-9_@.+-])@${regexEscape(token)}(?=$|[^A-Za-z0-9_-])`, 'iu');
      if (pattern.test(content)) {
        seen.add(agent.id);
        matched.push(agent.id);
        break;
      }
    }
  }
  return matched;
}

async function readJsonBody(request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    const err = new Error('请求体超过大小限制。');
    err.status = 413;
    throw err;
  }
  if (!request.body) return {};
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        const err = new Error('请求体超过大小限制。');
        err.status = 413;
        throw err;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    const err = new Error('请求 JSON 格式无效。');
    err.status = 400;
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('请求体必须是 JSON 对象。');
    err.status = 400;
    throw err;
  }
  return parsed;
}

export function createChannelHandoff({
  defaultMaxHops = 3,
  maxHopsCap = 5,
  maxVisitsPerAgent = 2,
  activeTtlMs = 120000,
  onChange = null
} = {}) {
  const cap = Number.isInteger(maxHopsCap) && maxHopsCap >= 0 ? maxHopsCap : 5;
  let maxHops = Number.isInteger(defaultMaxHops) ? Math.min(cap, Math.max(0, defaultMaxHops)) : Math.min(cap, 3);
  const visitLimit = Number.isInteger(maxVisitsPerAgent) && maxVisitsPerAgent > 0 ? maxVisitsPerAgent : 2;
  const ttlMs = Number.isFinite(activeTtlMs) && activeTtlMs > 0 ? activeTtlMs : 120000;

  const stoppedChains = new Set();
  const active = new Map();
  const recentChains = new Map();

  function notifyChange() {
    if (typeof onChange !== 'function') return;
    try {
      onChange();
    } catch {
      // Observer errors must not break handoff state updates.
    }
  }

  function markStopped(chainId) {
    if (typeof chainId !== 'string' || !chainId) return;
    if (stoppedChains.has(chainId)) {
      stoppedChains.delete(chainId);
    } else if (stoppedChains.size >= MAX_STOPPED_CHAINS) {
      const oldest = stoppedChains.values().next().value;
      if (oldest !== undefined) stoppedChains.delete(oldest);
    }
    stoppedChains.add(chainId);
    recentChains.delete(chainId);
  }

  function rememberRecentChain(chainId, now = Date.now()) {
    if (typeof chainId !== 'string' || !chainId) return;
    recentChains.set(chainId, now);
    if (recentChains.size > MAX_STOPPED_CHAINS) {
      const oldest = recentChains.keys().next().value;
      if (oldest !== undefined) recentChains.delete(oldest);
    }
  }

  function pruneActive(now = Date.now()) {
    for (const [key, entry] of active) {
      if (now - entry.startedAt > ttlMs) active.delete(key);
    }
    for (const [chainId, seenAt] of recentChains) {
      if (now - seenAt > ttlMs) recentChains.delete(chainId);
    }
  }

  function resolveChain(message, messages = []) {
    const list = Array.isArray(messages) ? messages : [];
    const byId = new Map();
    for (const item of list) {
      if (item && typeof item.id === 'string') byId.set(item.id, item);
    }
    if (message && typeof message.id === 'string' && !byId.has(message.id)) {
      byId.set(message.id, message);
    }

    const cache = new Map();
    function trace(node) {
      if (!node || typeof node.id !== 'string') return {root: null, hop: 0};
      if (cache.has(node.id)) return cache.get(node.id);
      const path = [];
      const visited = new Set();
      let cursor = node;
      while (cursor && typeof cursor.id === 'string' && !visited.has(cursor.id)) {
        visited.add(cursor.id);
        path.push(cursor);
        if (cursor.authorType === 'user') break;
        if (!cursor.replyTo) break;
        const parent = byId.get(cursor.replyTo);
        if (!parent) break;
        cursor = parent;
      }
      const root = path.at(-1) || node;
      let hop = 0;
      for (const item of path) {
        if (item.authorType === 'agent') hop++;
      }
      const result = {root, hop};
      cache.set(node.id, result);
      return result;
    }

    const traced = trace(message);
    const chainId = traced.root?.id || message?.id || null;
    const rootAuthorType = traced.root?.authorType || null;
    const visitsByAgent = new Map();
    if (chainId) {
      for (const item of byId.values()) {
        if (item.authorType !== 'agent' || typeof item.authorId !== 'string' || !item.authorId) continue;
        if (trace(item).root?.id === chainId) {
          visitsByAgent.set(item.authorId, (visitsByAgent.get(item.authorId) || 0) + 1);
        }
      }
    }
    return {chainId, rootAuthorType, hop: traced.hop, visitsByAgent};
  }

  function evaluate({message, messages = [], agentId, agents = []} = {}) {
    if (!message || typeof message !== 'object') return {allowed: false, reason: 'invalid'};
    if (message.authorType === 'user') {
      if (stoppedChains.has(message.id)) return {allowed: false, reason: 'stopped', chainId: message.id};
      return {allowed: true, isHandoff: false, chainId: message.id, hop: 0, maxHops};
    }
    if (message.authorType !== 'agent') return {allowed: false, reason: 'invalid'};
    if (maxHops <= 0) return {allowed: false, reason: 'disabled'};
    if (!agentId || agentId === message.authorId) return {allowed: false, reason: 'self'};

    const {chainId, rootAuthorType, hop, visitsByAgent} = resolveChain(message, messages);
    if (rootAuthorType !== 'user' || !chainId) return {allowed: false, reason: 'no_user_root', chainId};
    if (stoppedChains.has(chainId)) return {allowed: false, reason: 'stopped', chainId};
    if (hop <= 0 || hop > maxHops) return {allowed: false, reason: 'max_hops', chainId, hop, maxHops};

    const explicitTargets = extractExplicitMentions(message.content, agents, message.authorId);
    if (!explicitTargets.includes(agentId)) return {allowed: false, reason: 'no_explicit_mention', chainId};

    if ((visitsByAgent.get(agentId) || 0) >= visitLimit) {
      return {allowed: false, reason: 'max_visits', chainId};
    }

    return {
      allowed: true,
      isHandoff: true,
      chainId,
      hop,
      maxHops,
      from: message.authorId,
      fromName: message.authorName || message.authorId
    };
  }

  function begin({chainId, hop, from, to, abortController} = {}) {
    const key = `${chainId}:${to}`;
    const abort = () => {
      try {
        abortController?.abort(new Error('Handoff stopped'));
      } catch {
        // Ignore abort errors from already-settled controllers.
      }
    };
    if (stoppedChains.has(chainId) || maxHops <= 0) {
      abort();
      return () => {};
    }
    const now = Date.now();
    const entry = {
      chainId,
      hop,
      maxHops,
      from,
      to,
      startedAt: now,
      abort
    };
    active.set(key, entry);
    rememberRecentChain(chainId, now);
    notifyChange();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (active.get(key) === entry) {
        active.delete(key);
        notifyChange();
      }
    };
  }

  function stop(chainId = null) {
    pruneActive();
    if (chainId) {
      markStopped(chainId);
      for (const [key, entry] of [...active]) {
        if (entry.chainId !== chainId) continue;
        active.delete(key);
        entry.abort();
      }
    } else {
      for (const [key, entry] of [...active]) {
        markStopped(entry.chainId);
        active.delete(key);
        entry.abort();
      }
      for (const recentId of [...recentChains.keys()]) {
        markStopped(recentId);
      }
    }
    notifyChange();
    return getState();
  }

  function setMaxHops(value) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > cap) {
      const err = new Error(`maxHops 必须是 0 到 ${cap} 之间的整数。`);
      err.status = 400;
      throw err;
    }
    maxHops = value;
    if (maxHops === 0) return stop(null);
    notifyChange();
    return getState();
  }

  function getState() {
    pruneActive();
    const entries = [...active.values()];
    const primary = entries.at(-1) || null;
    return {
      maxHops,
      maxHopsCap: cap,
      active: primary
        ? {
            chainId: primary.chainId,
            hop: primary.hop,
            maxHops: primary.maxHops,
            from: primary.from,
            to: primary.to
          }
        : null,
      links: entries.map(entry => ({
        from: entry.from,
        to: entry.to,
        kind: 'handoff',
        label: `群聊接力 · 第 ${entry.hop}/${entry.maxHops} 轮`
      }))
    };
  }

  async function fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/local/handoff') return json({error: 'Not found.'}, 404);
    if (
      request.headers.get('sec-fetch-site') === 'cross-site' ||
      (request.headers.has('origin') && request.headers.get('origin') !== url.origin)
    )
      return json({error: 'Cross-origin requests are not allowed.'}, 403);

    if (request.method === 'GET') return json(getState(), 200);
    if (request.method !== 'POST') return json({error: 'Method not allowed.'}, 405, {Allow: 'GET, POST'});

    try {
      const body = await readJsonBody(request, MAX_BODY_BYTES);
      if (body.action === 'stop') {
        if (
          body.chainId !== undefined &&
          body.chainId !== null &&
          (typeof body.chainId !== 'string' || !body.chainId.trim())
        )
          return json({error: 'chainId 必须是非空字符串。'}, 400);
        return json(stop(body.chainId?.trim() || null), 200);
      }
      if (body.maxHops !== undefined) {
        return json(setMaxHops(body.maxHops), 200);
      }
      return json({error: '请提供 action: "stop" 或有效的 maxHops。'}, 400);
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 400;
      return json({error: error?.message || '无效的接力请求。'}, status);
    }
  }

  return {
    resolveChain,
    evaluate,
    begin,
    stop,
    setMaxHops,
    getState,
    fetch
  };
}
