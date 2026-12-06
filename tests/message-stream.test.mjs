import {test} from 'node:test';
import assert from 'node:assert/strict';
import {connectLocalEvents, createStreamStore, syncStreamingMessages} from '../public/message-stream.js';

class MockEventSource {
  constructor(url) {
    this.url = url;
    this.closed = false;
    this.listeners = new Map();
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  emit(type, data) {
    const event = data === undefined ? {type} : {type, data: typeof data === 'string' ? data : JSON.stringify(data)};
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
  }
  close() {
    this.closed = true;
  }
}

function createFakeDOM() {
  class FakeClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    syncFrom(str) {
      this.set = new Set(
        String(str || '')
          .split(/\s+/)
          .filter(Boolean)
      );
    }
    add(...names) {
      for (const n of names) if (n) this.set.add(n);
    }
    remove(...names) {
      for (const n of names) this.set.delete(n);
    }
    toggle(name, force) {
      const on = force === undefined ? !this.set.has(name) : Boolean(force);
      if (on) this.set.add(name);
      else this.set.delete(name);
      return on;
    }
    contains(name) {
      return this.set.has(name);
    }
    toString() {
      return [...this.set].join(' ');
    }
  }

  class FakeElement {
    constructor(tagName, ownerDocument) {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.ownerDocument = ownerDocument;
      this.children = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.dataset = {};
      this.hidden = false;
      this.open = false;
      this._text = '';
      this._listeners = new Map();
      this.classList = new FakeClassList(this);
      this.style = {
        props: new Map(),
        setProperty(k, v) {
          this.props.set(k, v);
        }
      };
    }
    get className() {
      return this.classList.toString();
    }
    set className(val) {
      this.classList.syncFrom(val);
    }
    get textContent() {
      if (this.children.length) return this.children.map(c => c.textContent).join('');
      return this._text;
    }
    set textContent(val) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this._text = String(val ?? '');
    }
    set innerHTML(_val) {
      throw new Error('XSS violation: innerHTML must never be assigned in streaming renderer');
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.children.indexOf(this);
      return i >= 0 ? (this.parentNode.children[i + 1] ?? null) : null;
    }
    append(...nodes) {
      for (const node of nodes) this.insertBefore(node, null);
    }
    insertBefore(node, ref) {
      if (node.parentNode) node.remove();
      node.parentNode = this;
      if (ref === null || ref === undefined) {
        this.children.push(node);
        return node;
      }
      const idx = this.children.indexOf(ref);
      if (idx === -1) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }
    dispatchEvent(type) {
      for (const fn of [...(this._listeners.get(type) || [])]) fn({type, target: this});
    }
    find(predicate) {
      for (const child of this.children) {
        if (predicate(child)) return child;
        const found = child.find(predicate);
        if (found) return found;
      }
      return null;
    }
  }

  const doc = {
    createElement(tag) {
      return new FakeElement(tag, doc);
    }
  };
  return doc;
}

test('createStreamStore accumulates deltas, isolates scopes, tracks active agents, and handles markDone', () => {
  let clock = 1000;
  const store = createStreamStore({staleMs: 5000, now: () => clock});

  assert.equal(store.applyDelta(null), null);
  assert.equal(store.applyDelta({scope: 'pi', agentId: '', messageId: 'm1'}), null);

  const first = store.applyDelta({
    scope: 'pi',
    agentId: 'pi',
    agentName: 'Pi',
    messageId: 'm1',
    content: '你',
    reasoning: '分析问题',
    at: 1000
  });
  assert.equal(first.key, 'pi:pi:m1');
  assert.equal(first.done, false);
  assert.equal(store.hasActive('pi', 'pi'), true);
  assert.equal(store.hasActive('group', 'pi'), false);

  clock = 1200;
  store.applyDelta({
    scope: 'pi',
    agentId: 'pi',
    agentName: 'Pi',
    messageId: 'm1',
    content: '你好，世界',
    reasoning: '分析问题\n组织答案',
    at: 1200
  });
  store.applyDelta({
    scope: 'group',
    agentId: 'editor',
    agentName: '产品编辑',
    messageId: 'g1',
    content: '收到',
    reasoning: '',
    at: 1100
  });
  store.applyDelta({
    scope: 'group',
    agentId: 'pi',
    agentName: 'Pi',
    messageId: 'g1',
    content: '我也看看',
    reasoning: '',
    at: 1300
  });

  const piDrafts = store.listForScope('pi');
  assert.equal(piDrafts.length, 1);
  assert.equal(piDrafts[0].content, '你好，世界');
  assert.equal(piDrafts[0].reasoning, '分析问题\n组织答案');
  assert.equal(piDrafts[0].firstSeen, 1000);
  assert.equal(piDrafts[0].updatedAt, 1200);

  const groupDrafts = store.listForScope('group');
  assert.deepEqual(
    groupDrafts.map(d => d.agentId),
    ['editor', 'pi']
  );

  assert.equal(store.markDone({scope: 'pi', agentId: 'pi', messageId: 'missing'}), null);
  const doneDraft = store.markDone({scope: 'pi', agentId: 'pi', messageId: 'm1', at: 1500});
  assert.equal(doneDraft.done, true);
  assert.equal(doneDraft.updatedAt, 1500);
  assert.equal(store.hasActive('pi', 'pi'), true);

  store.clear();
  assert.deepEqual(store.listForScope('pi'), []);
  assert.deepEqual(store.listForScope('group'), []);
  assert.equal(store.hasActive('pi', 'pi'), false);
});

test('createStreamStore prunes committed private replies, group replies, and stale drafts', () => {
  let clock = 10000;
  const store = createStreamStore({staleMs: 5000, now: () => clock});

  // Private chat draft 1 (will commit via user message replyId)
  store.applyDelta({scope: 'pi', agentId: 'pi', agentName: 'Pi', messageId: 'u1', content: '答案1', at: 10000});
  // Private chat draft 2 (will commit via agent message replyTo)
  store.applyDelta({scope: 'pi', agentId: 'pi', agentName: 'Pi', messageId: 'u2', content: '答案2', at: 10100});
  // Group chat: two agents replying to the same message g1
  store.applyDelta({scope: 'group', agentId: 'pi', agentName: 'Pi', messageId: 'g1', content: '群聊1', at: 10200});
  store.applyDelta({
    scope: 'group',
    agentId: 'editor',
    agentName: '编辑',
    messageId: 'g1',
    content: '群聊2',
    at: 10300
  });

  // Uncommitted user messages should NOT prune drafts
  assert.deepEqual(store.pruneCommitted('pi', [{id: 'u1', role: 'user', agentId: 'pi', replyId: null}]), []);
  assert.equal(store.listForScope('pi').length, 2);

  // User message with replyId prunes u1 only
  const pruned1 = store.pruneCommitted('pi', [{id: 'u1', role: 'user', agentId: 'pi', replyId: 'r1'}]);
  assert.deepEqual(pruned1, ['pi:pi:u1']);
  assert.deepEqual(
    store.listForScope('pi').map(d => d.messageId),
    ['u2']
  );

  // Agent message with replyTo prunes u2
  const pruned2 = store.pruneCommitted('pi', [{id: 'r2', role: 'agent', agentId: 'pi', replyTo: 'u2'}]);
  assert.deepEqual(pruned2, ['pi:pi:u2']);
  assert.equal(store.hasActive('pi', 'pi'), false);

  // Group reply by pi prunes only pi's draft, preserving editor's draft
  const prunedGroup = store.pruneCommitted('group', [
    {id: 'gm2', authorType: 'agent', authorId: 'pi', replyTo: 'g1', content: '群聊1'}
  ]);
  assert.deepEqual(prunedGroup, ['group:pi:g1']);
  assert.equal(store.hasActive('group', 'pi'), false);
  assert.equal(store.hasActive('group', 'editor'), true);

  // Stale cleanup prunes drafts older than staleMs even without matching committed reply
  clock = 15301;
  const prunedStale = store.pruneCommitted('group', []);
  assert.deepEqual(prunedStale, ['group:editor:g1']);
  assert.equal(store.listForScope('group').length, 0);
});

test('connectLocalEvents dispatches SSE events, tracks status transitions, and cleans up on close', () => {
  const created = [];
  class TrackedEventSource extends MockEventSource {
    constructor(url) {
      super(url);
      created.push(this);
    }
  }

  const statuses = [];
  const received = {ready: [], changed: [], delta: [], done: []};
  const client = connectLocalEvents({
    url: '/api/local/events',
    EventSourceImpl: TrackedEventSource,
    onStatus: s => statuses.push(s),
    onReady: d => received.ready.push(d),
    onOfficeChanged: d => received.changed.push(d),
    onDelta: d => received.delta.push(d),
    onDone: d => received.done.push(d)
  });

  assert.equal(created.length, 1);
  const es = created[0];
  assert.equal(es.url, '/api/local/events');

  es.emit('open');
  es.emit('ready', {latestId: 7});
  assert.deepEqual(statuses, ['connected']);
  assert.deepEqual(received.ready, [{latestId: 7}]);

  es.emit('office.changed', {path: '/api/chat', at: 100});
  es.emit('chat.delta', {scope: 'pi', agentId: 'pi', agentName: 'Pi', messageId: 'm1', content: 'hi', reasoning: ''});
  es.emit('chat.done', {scope: 'pi', agentId: 'pi', messageId: 'm1', at: 200});
  // Malformed JSON frame is ignored without throwing
  es.emit('chat.delta', '{bad-json');

  assert.equal(received.changed.length, 1);
  assert.equal(received.delta.length, 1);
  assert.equal(received.delta[0].content, 'hi');
  assert.equal(received.done.length, 1);

  es.emit('error');
  es.emit('open');
  assert.deepEqual(statuses, ['connected', 'disconnected', 'connected']);

  client.close();
  client.close(); // idempotent
  assert.equal(es.closed, true);
  assert.deepEqual(statuses, ['connected', 'disconnected', 'connected', 'disconnected']);
  for (const set of es.listeners.values()) assert.equal(set.size, 0);

  // Events after close are ignored
  es.emit('chat.delta', {scope: 'pi', agentId: 'pi', messageId: 'm2', content: 'late'});
  assert.equal(received.delta.length, 1);

  // Missing EventSource reports disconnected safely
  const fallbackStatuses = [];
  const noop = connectLocalEvents({EventSourceImpl: null, onStatus: s => fallbackStatuses.push(s)});
  assert.deepEqual(fallbackStatuses, ['disconnected']);
  noop.close();
});

test('syncStreamingMessages patches safely without innerHTML, preserves thinking toggle, and keeps committed nodes intact', () => {
  const doc = createFakeDOM();
  const container = doc.createElement('div');

  const committed = doc.createElement('article');
  committed.className = 'message user';
  const typing = doc.createElement('div');
  typing.className = 'typing-row';
  container.append(committed, typing);

  const openThinking = new Set();
  const toggles = [];
  const xssName = '<img src=x onerror=alert(1)>';
  const xssReasoning = '<script>alert("think")</script>先核对';
  const xssContent = '<svg onload=alert(2)>你好';

  syncStreamingMessages(
    container,
    [
      {
        key: 'pi:pi:m1',
        scope: 'pi',
        agentId: 'pi',
        agentName: xssName,
        messageId: 'm1',
        content: '',
        reasoning: xssReasoning,
        done: false
      }
    ],
    {
      openThinking,
      onToggleThinking: (key, open) => toggles.push([key, open]),
      avatarFor: () => ({bg: '#e4eeeb', ink: '#4d8078', mark: 'π'})
    }
  );

  // Inserted between committed message and typing-row; committed node is untouched
  assert.equal(container.children.length, 3);
  assert.equal(container.children[0], committed);
  assert.equal(container.children[2], typing);

  const bubble = container.children[1];
  assert.equal(bubble.classList.contains('streaming'), true);
  assert.equal(bubble.getAttribute('aria-busy'), 'true');
  assert.equal(bubble.find(el => el.tagName === 'STRONG').textContent, xssName);
  assert.equal(bubble.find(el => el.classList.contains('stream-badge')).textContent, '思考中');

  const details = bubble.find(el => el.classList.contains('thinking-block'));
  assert.ok(details);
  assert.equal(details.open, false);
  assert.equal(details.find(el => el.tagName === 'SUMMARY').textContent, '思考过程');
  assert.equal(details.find(el => el.classList.contains('thinking-body')).textContent, xssReasoning);

  // User opens the thinking block
  details.open = true;
  details.dispatchEvent('toggle');
  assert.equal(openThinking.has('pi:pi:m1'), true);
  assert.deepEqual(toggles, [['pi:pi:m1', true]]);

  // Incoming delta patches the exact same bubble and details node while preserving open state
  syncStreamingMessages(
    container,
    [
      {
        key: 'pi:pi:m1',
        scope: 'pi',
        agentId: 'pi',
        agentName: xssName,
        messageId: 'm1',
        content: xssContent,
        reasoning: xssReasoning + '\n再回答',
        done: false
      }
    ],
    {openThinking}
  );
  assert.equal(container.children[1], bubble);
  assert.equal(
    bubble.find(el => el.classList.contains('thinking-block')),
    details
  );
  assert.equal(details.open, true);
  assert.equal(bubble.find(el => el.classList.contains('stream-badge')).textContent, '正在输出');
  assert.equal(bubble.find(el => el.classList.contains('stream-content')).textContent, xssContent);
  assert.equal(bubble.find(el => el.classList.contains('stream-cursor')).hidden, false);

  // Marking done hides cursor and clears aria-busy
  syncStreamingMessages(
    container,
    [
      {
        key: 'pi:pi:m1',
        scope: 'pi',
        agentId: 'pi',
        agentName: xssName,
        messageId: 'm1',
        content: xssContent,
        reasoning: xssReasoning + '\n再回答',
        done: true
      }
    ],
    {openThinking}
  );
  assert.equal(bubble.getAttribute('aria-busy'), 'false');
  assert.equal(bubble.classList.contains('is-done'), true);
  assert.equal(bubble.find(el => el.classList.contains('stream-cursor')).hidden, true);
  assert.equal(bubble.find(el => el.classList.contains('stream-badge')).textContent, '即将完成');

  // Re-attaching into a freshly rebuilt container restores openThinking state without firing onToggleThinking
  const freshContainer = doc.createElement('div');
  syncStreamingMessages(
    freshContainer,
    [
      {
        key: 'pi:pi:m1',
        scope: 'pi',
        agentId: 'pi',
        agentName: xssName,
        messageId: 'm1',
        content: xssContent,
        reasoning: xssReasoning,
        done: false
      }
    ],
    {openThinking, onToggleThinking: (key, open) => toggles.push([key, open])}
  );
  const restoredDetails = freshContainer.children[0].find(el => el.classList.contains('thinking-block'));
  assert.equal(restoredDetails.open, true);
  restoredDetails.dispatchEvent('toggle');
  assert.equal(toggles.length, 1);

  // Removing draft deletes streaming bubble while leaving committed message and typing row intact
  syncStreamingMessages(container, [], {openThinking});
  assert.deepEqual(container.children, [committed, typing]);
});
