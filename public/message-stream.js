// Local SSE client, live streaming reply store, and XSS-safe incremental DOM sync.

const nodeParts = new WeakMap();

export function createStreamStore({staleMs = 180000, now = Date.now} = {}) {
  const drafts = new Map();
  let order = 0;

  const keyOf = evt => `${evt.scope}:${evt.agentId}:${evt.messageId}`;

  function applyDelta(evt) {
    if (
      !evt ||
      typeof evt.scope !== 'string' ||
      !evt.scope ||
      typeof evt.agentId !== 'string' ||
      !evt.agentId ||
      typeof evt.messageId !== 'string' ||
      !evt.messageId
    )
      return null;
    const key = keyOf(evt);
    const existing = drafts.get(key);
    const at = Number.isFinite(evt.at) ? evt.at : now();
    const draft = {
      key,
      scope: evt.scope,
      agentId: evt.agentId,
      agentName:
        typeof evt.agentName === 'string' && evt.agentName ? evt.agentName : existing?.agentName || evt.agentId,
      messageId: evt.messageId,
      content: typeof evt.content === 'string' ? evt.content : existing?.content || '',
      reasoning: typeof evt.reasoning === 'string' ? evt.reasoning : existing?.reasoning || '',
      done: false,
      firstSeen: existing ? existing.firstSeen : at,
      order: existing ? existing.order : ++order,
      updatedAt: at
    };
    drafts.set(key, draft);
    return draft;
  }

  function markDone(evt) {
    if (!evt || !evt.scope || !evt.agentId || !evt.messageId) return null;
    const existing = drafts.get(keyOf(evt));
    if (!existing) return null;
    existing.done = true;
    existing.updatedAt = Number.isFinite(evt.at) ? evt.at : now();
    return existing;
  }

  function isCommitted(draft, messages) {
    if (!Array.isArray(messages) || !messages.length) return false;
    if (draft.scope === 'group') {
      return messages.some(
        m =>
          m &&
          m.replyTo === draft.messageId &&
          (m.authorId || m.agentId) === draft.agentId &&
          (m.authorType || m.role) !== 'user'
      );
    }
    return messages.some(m => {
      if (!m) return false;
      if (m.id === draft.messageId && Boolean(m.replyId)) return true;
      return (
        (m.role === 'agent' || m.authorType === 'agent') &&
        m.replyTo === draft.messageId &&
        (!m.agentId || m.agentId === draft.agentId) &&
        (!m.authorId || m.authorId === draft.agentId)
      );
    });
  }

  function pruneCommitted(scope, messages = []) {
    const removed = [];
    const cutoff = now();
    for (const [key, draft] of drafts) {
      const stale = Number.isFinite(staleMs) && cutoff - draft.updatedAt > staleMs;
      const committed = draft.scope === scope && isCommitted(draft, messages);
      if (stale || committed) {
        drafts.delete(key);
        removed.push(key);
      }
    }
    return removed;
  }

  function listForScope(scope) {
    const out = [];
    for (const draft of drafts.values()) if (draft.scope === scope) out.push(draft);
    return out.sort((a, b) => a.firstSeen - b.firstSeen || a.order - b.order);
  }

  function hasActive(scope, agentId) {
    for (const draft of drafts.values()) {
      if (draft.scope === scope && (agentId === undefined || draft.agentId === agentId)) return true;
    }
    return false;
  }

  function clear() {
    drafts.clear();
  }

  return {applyDelta, markDone, pruneCommitted, listForScope, hasActive, clear};
}

export function connectLocalEvents({
  url = '/api/local/events',
  EventSourceImpl = globalThis.EventSource,
  onReady,
  onOfficeChanged,
  onDelta,
  onDone,
  onStatus
} = {}) {
  if (typeof EventSourceImpl !== 'function') {
    onStatus?.('disconnected');
    return {close() {}};
  }
  const source = new EventSourceImpl(url);
  let closed = false;
  let status = null;
  const setStatus = next => {
    if (status === next) return;
    status = next;
    onStatus?.(next);
  };
  const parse = event => {
    try {
      return typeof event?.data === 'string' ? JSON.parse(event.data) : null;
    } catch {
      return null;
    }
  };
  const onOpen = () => {
    if (!closed) setStatus('connected');
  };
  const onError = () => {
    if (!closed) setStatus('disconnected');
  };
  const handleReady = event => {
    if (closed) return;
    setStatus('connected');
    const data = parse(event);
    if (data !== null) onReady?.(data);
  };
  const handleChanged = event => {
    if (closed) return;
    const data = parse(event);
    if (data !== null) onOfficeChanged?.(data);
  };
  const handleDelta = event => {
    if (closed) return;
    const data = parse(event);
    if (data !== null) onDelta?.(data);
  };
  const handleDone = event => {
    if (closed) return;
    const data = parse(event);
    if (data !== null) onDone?.(data);
  };

  source.addEventListener('open', onOpen);
  source.addEventListener('error', onError);
  source.addEventListener('ready', handleReady);
  source.addEventListener('office.changed', handleChanged);
  source.addEventListener('chat.delta', handleDelta);
  source.addEventListener('chat.done', handleDone);

  return {
    close() {
      if (closed) return;
      closed = true;
      source.removeEventListener('open', onOpen);
      source.removeEventListener('error', onError);
      source.removeEventListener('ready', handleReady);
      source.removeEventListener('office.changed', handleChanged);
      source.removeEventListener('chat.delta', handleDelta);
      source.removeEventListener('chat.done', handleDone);
      source.close();
      setStatus('disconnected');
    }
  };
}

function makeAvatar(doc, draft, avatarFor) {
  const info = typeof avatarFor === 'function' ? avatarFor(draft) : null;
  if (info && typeof info === 'object' && info.nodeType === 1) return info;
  const span = doc.createElement('span');
  span.className = 'avatar';
  span.setAttribute('aria-hidden', 'true');
  if (info && typeof info === 'object') {
    if (info.bg) span.style?.setProperty?.('--avatar-bg', info.bg);
    if (info.ink) span.style?.setProperty?.('--avatar-ink', info.ink);
    span.textContent = typeof info.mark === 'string' ? info.mark : '';
  } else {
    span.textContent = (draft.agentName || draft.agentId || 'A').slice(0, 1);
  }
  return span;
}

function badgeText(draft) {
  if (draft.done) return '即将完成';
  if (!draft.content && draft.reasoning) return '思考中';
  return '正在输出';
}

function patchStreamingElement(doc, article, refs, draft, {openThinking, onToggleThinking, onStop}) {
  const name = draft.agentName || draft.agentId || 'Agent';
  if (refs.nameEl.textContent !== name) {
    refs.nameEl.textContent = name;
    refs.personBtn.setAttribute('aria-label', `与 ${name} 私聊`);
  }
  const badge = badgeText(draft);
  if (refs.badgeEl.textContent !== badge) refs.badgeEl.textContent = badge;
  const done = Boolean(draft.done);
  article.setAttribute('aria-busy', done ? 'false' : 'true');
  article.classList.toggle('is-done', done);
  article.classList.toggle('group-message', draft.scope === 'group');

  const canStop = typeof onStop === 'function' && !done;
  if (canStop) {
    if (!refs.stopBtn) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'stream-stop-btn';
      btn.textContent = '停止';
      btn.setAttribute('aria-label', '停止生成');
      btn.addEventListener('click', () => refs.onStop?.(refs.draft));
      refs.metaEl.append(btn);
      refs.stopBtn = btn;
    }
    refs.onStop = onStop;
    refs.draft = draft;
    refs.stopBtn.hidden = false;
  } else if (refs.stopBtn) {
    refs.stopBtn.hidden = true;
    refs.onStop = null;
  }

  const reasoning = typeof draft.reasoning === 'string' ? draft.reasoning : '';
  if (reasoning) {
    if (!refs.thinkingEl) {
      const details = doc.createElement('details');
      details.className = 'thinking-block';
      let lastOpen = Boolean(openThinking?.has(draft.key));
      if (lastOpen) details.open = true;
      const summary = doc.createElement('summary');
      summary.textContent = '思考过程';
      const body = doc.createElement('div');
      body.className = 'thinking-body';
      details.append(summary, body);
      details.addEventListener('toggle', () => {
        const isOpen = Boolean(details.open);
        if (isOpen === lastOpen) return;
        lastOpen = isOpen;
        if (openThinking) {
          if (isOpen) openThinking.add(draft.key);
          else openThinking.delete(draft.key);
        }
        onToggleThinking?.(draft.key, isOpen);
      });
      refs.bodyEl.insertBefore(details, refs.contentEl);
      refs.thinkingEl = details;
      refs.thinkingBodyEl = body;
      refs.syncOpen = next => {
        lastOpen = next;
        if (Boolean(details.open) !== next) details.open = next;
      };
    } else if (openThinking) {
      refs.syncOpen(openThinking.has(draft.key));
    }
    if (refs.thinkingBodyEl.textContent !== reasoning) refs.thinkingBodyEl.textContent = reasoning;
  } else if (refs.thinkingEl) {
    refs.thinkingEl.remove();
    refs.thinkingEl = null;
    refs.thinkingBodyEl = null;
    refs.syncOpen = null;
  }

  const content = typeof draft.content === 'string' ? draft.content : '';
  if (refs.textEl.textContent !== content) refs.textEl.textContent = content;
  refs.cursorEl.hidden = done;
}

function createStreamingElement(doc, draft, options) {
  const article = doc.createElement('article');
  article.className = `message agent streaming${draft.scope === 'group' ? ' group-message' : ''}`;
  article.dataset.streamKey = draft.key;
  article.dataset.streamAgent = draft.agentId;
  article.dataset.streamMessage = draft.messageId;

  const meta = doc.createElement('div');
  meta.className = 'message-meta';

  const personBtn = doc.createElement('button');
  personBtn.type = 'button';
  personBtn.className = 'message-person';
  personBtn.dataset.private = draft.agentId;

  const avatarEl = makeAvatar(doc, draft, options.avatarFor);
  const nameEl = doc.createElement('strong');
  personBtn.append(avatarEl, nameEl);

  const badgeEl = doc.createElement('span');
  badgeEl.className = 'stream-badge';

  meta.append(personBtn, badgeEl);

  const bodyEl = doc.createElement('div');
  bodyEl.className = 'message-body';

  const contentEl = doc.createElement('div');
  contentEl.className = 'stream-content';
  const textEl = doc.createElement('span');
  textEl.className = 'stream-text';
  const cursorEl = doc.createElement('span');
  cursorEl.className = 'stream-cursor';
  cursorEl.setAttribute('aria-hidden', 'true');
  contentEl.append(textEl, cursorEl);

  bodyEl.append(contentEl);
  article.append(meta, bodyEl);

  const refs = {
    metaEl: meta,
    personBtn,
    nameEl,
    badgeEl,
    stopBtn: null,
    onStop: null,
    draft: null,
    bodyEl,
    thinkingEl: null,
    thinkingBodyEl: null,
    syncOpen: null,
    contentEl,
    textEl,
    cursorEl
  };
  nodeParts.set(article, refs);
  patchStreamingElement(doc, article, refs, draft, options);
  return article;
}

export function syncStreamingMessages(container, drafts = [], options = {}) {
  if (!container) return;
  const doc = container.ownerDocument || globalThis.document;
  const list = Array.isArray(drafts) ? drafts : [];
  const existing = new Map();
  let typingNode = null;
  for (const child of [...container.children]) {
    if (child.classList?.contains('typing-row')) typingNode ??= child;
    else if (child.classList?.contains('streaming') && child.dataset?.streamKey) {
      existing.set(child.dataset.streamKey, child);
    }
  }
  const activeKeys = new Set(list.map(d => d.key));
  for (const [key, node] of existing) {
    if (!activeKeys.has(key)) {
      node.remove();
      existing.delete(key);
    }
  }
  let anchor = typingNode;
  for (let i = list.length - 1; i >= 0; i--) {
    const draft = list[i];
    let node = existing.get(draft.key);
    if (node) {
      const refs = nodeParts.get(node);
      if (refs) patchStreamingElement(doc, node, refs, draft, options);
      else {
        const fresh = createStreamingElement(doc, draft, options);
        node.replaceWith?.(fresh);
        node = fresh;
      }
    } else {
      node = createStreamingElement(doc, draft, options);
    }
    if (node.parentNode !== container || node.nextElementSibling !== anchor) {
      container.insertBefore(node, anchor);
    }
    anchor = node;
  }
}
