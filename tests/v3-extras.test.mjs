import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  TEAM_PRESETS,
  buildPresetRequests,
  CASE_REPLAY_STEPS,
  mountMemoryDrawer,
  openMcpSettingsModal,
  openToolsMemoryModal,
  saveMessageMemory
} from '../public/v3-extras.js';
import {checkedAppearance} from '../public/appearance.js';
import {DESKS} from '../public/layout.js';

const FRONT_SEATS = new Set(DESKS.slice(0, 8).map(d => d.id));
const ALL_SEATS = new Set(DESKS.map(d => d.id));

test('TEAM_PRESETS exposes 3 curated presets with distinct appearances and valid fields', () => {
  assert.deepEqual(
    TEAM_PRESETS.map(p => p.id),
    ['duo-verify', 'content-trio', 'eng-trio']
  );
  assert.equal(TEAM_PRESETS[0].members.length, 2);
  assert.equal(TEAM_PRESETS[1].members.length, 3);
  assert.equal(TEAM_PRESETS[2].members.length, 3);

  for (const preset of TEAM_PRESETS) {
    assert.ok(preset.name.length > 0);
    assert.ok(preset.summary.length > 0);
    assert.ok(
      preset.members.some(m => m.isReviewer),
      `${preset.id} has a reviewer role`
    );
    const looks = new Set();
    const names = new Set();
    for (const member of preset.members) {
      assert.ok(member.name.length > 0 && member.name.length <= 24);
      assert.ok(member.role.length > 0 && member.role.length <= 80);
      assert.ok(member.instructions.length > 0);
      assert.ok(!names.has(member.name), `distinct member names in ${preset.id}`);
      names.add(member.name);
      // Every preset appearance must pass appearance validation and be visually distinct within the team.
      const normalized = checkedAppearance(member.appearance);
      const signature = JSON.stringify(normalized);
      assert.ok(!looks.has(signature), `distinct 3D looks in ${preset.id}`);
      looks.add(signature);
    }
  }
});

test('buildPresetRequests assigns distinct front-row seats, avoids occupied seats, and routes reviewer connection', () => {
  const duo = buildPresetRequests('duo-verify', {
    primaryConnectionId: 'conn-primary',
    reviewerConnectionId: 'conn-reviewer',
    usedSeats: ['desk-01', 'desk-03']
  });
  assert.equal(duo.length, 2);
  assert.equal(duo[0].connectionId, 'conn-primary');
  assert.equal(duo[1].connectionId, 'conn-reviewer');
  assert.equal(duo[0].seatId, 'desk-02');
  assert.equal(duo[1].seatId, 'desk-04');
  assert.notDeepEqual(duo[0].appearance, duo[1].appearance);
  for (const req of duo) {
    assert.ok(FRONT_SEATS.has(req.seatId));
    assert.notEqual(req.seatId, 'desk-01');
    assert.notEqual(req.seatId, 'desk-03');
  }

  // Fallback to primaryConnectionId when reviewerConnectionId is omitted.
  const trioSingle = buildPresetRequests('eng-trio', {
    primaryConnectionId: 'conn-only'
  });
  assert.equal(trioSingle.length, 3);
  assert.deepEqual(
    trioSingle.map(r => r.connectionId),
    ['conn-only', 'conn-only', 'conn-only']
  );
  assert.deepEqual(
    trioSingle.map(r => r.seatId),
    ['desk-01', 'desk-02', 'desk-03']
  );

  // When front-row desk-01..desk-08 are mostly occupied, spill cleanly into remaining valid desks.
  const overflow = buildPresetRequests('content-trio', {
    primaryConnectionId: 'conn-a',
    reviewerConnectionId: 'conn-b',
    usedSeats: ['desk-01', 'desk-02', 'desk-03', 'desk-04', 'desk-05', 'desk-06', 'desk-07']
  });
  assert.equal(overflow[0].seatId, 'desk-08');
  assert.equal(overflow[1].seatId, 'desk-09');
  assert.equal(overflow[2].seatId, 'desk-10');
  assert.equal(overflow[2].connectionId, 'conn-b');
  assert.equal(new Set(overflow.map(r => r.seatId)).size, 3);
  for (const req of overflow) assert.ok(ALL_SEATS.has(req.seatId));

  assert.throws(() => buildPresetRequests('unknown-preset', {primaryConnectionId: 'conn-a'}));
  assert.throws(() => buildPresetRequests('duo-verify', {primaryConnectionId: ''}));
});

test('CASE_REPLAY_STEPS covers the complete 6-step 30s read-only collaboration flow', () => {
  assert.equal(CASE_REPLAY_STEPS.length, 6);
  CASE_REPLAY_STEPS.forEach((entry, index) => {
    assert.equal(entry.step, index + 1);
    assert.match(entry.timeRange, /^\d{2}:\d{2} – \d{2}:\d{2}$/);
    assert.ok(entry.title.length > 0);
    assert.ok(entry.phase.length > 0);
    assert.ok(entry.summary.length > 0);
    assert.ok(entry.thinking.length > 0);
    assert.ok(entry.handoff.from && entry.handoff.to && entry.handoff.label);
    assert.ok(Array.isArray(entry.previewLines) && entry.previewLines.length >= 3);
    assert.ok(entry.stamp.length > 0);
  });
  assert.match(CASE_REPLAY_STEPS[3].title, /npm test/);
  assert.match(CASE_REPLAY_STEPS[4].title, /异构模型/);
  assert.match(CASE_REPLAY_STEPS[5].title, /Diff/);
});

function createFakeDOM() {
  class FakeClassList {
    constructor() {
      this.set = new Set();
    }
    syncFrom(str) {
      this.set = new Set(
        String(str || '')
          .split(/\s+/)
          .filter(Boolean)
      );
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

  class FakeTextNode {
    constructor(text) {
      this.nodeType = 3;
      this.textContent = String(text ?? '');
      this.parentNode = null;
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
      this.id = '';
      this.type = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.focused = false;
      this._text = '';
      this.classList = new FakeClassList();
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
      throw new Error('XSS violation: innerHTML must never be assigned in v3-extras');
    }
    setAttribute(k, v) {
      if (k === 'id') this.id = String(v);
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    append(...nodes) {
      for (const node of nodes) {
        if (!node) continue;
        node.parentNode = this;
        this.children.push(node);
        if (this.tagName === 'SELECT' && node.tagName === 'OPTION' && this.value === '') {
          this.value = node.value;
        }
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      this._text = '';
      this.append(...nodes);
    }
    focus() {
      this.focused = true;
    }
    showModal() {
      this.open = true;
      this.ownerDocument.openDialogs.add(this);
    }
    close() {
      this.open = false;
      this.ownerDocument.openDialogs.delete(this);
      this.onclose?.();
    }
    find(predicate) {
      for (const child of this.children) {
        if (child.nodeType !== 1) continue;
        if (predicate(child)) return child;
        const found = child.find(predicate);
        if (found) return found;
      }
      return null;
    }
    findAll(predicate, out = []) {
      for (const child of this.children) {
        if (child.nodeType !== 1) continue;
        if (predicate(child)) out.push(child);
        child.findAll(predicate, out);
      }
      return out;
    }
  }

  const listeners = new Map();
  const doc = {
    openDialogs: new Set(),
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    createTextNode(text) {
      return new FakeTextNode(text);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchKeydown(key) {
      const event = {
        key,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        }
      };
      for (const fn of [...(listeners.get('keydown') || [])]) fn(event);
      return event;
    },
    querySelector(sel) {
      if (sel === 'dialog[open]') return [...doc.openDialogs][0] || null;
      return null;
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    }
  };
  return doc;
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test('mountMemoryDrawer renders non-modal SQLite memory & archive CRUD, stays XSS-safe, and closes via button or Escape', async () => {
  const doc = createFakeDOM();
  const container = doc.createElement('aside');
  container.hidden = true;

  const memories = [
    {
      id: 'mem-1',
      title: '<img src=x onerror=alert(1)>发布预算',
      content: '首屏 JS < 30 KB gzip',
      tags: ['架构', '性能'],
      source: 'manual',
      pinned: true,
      createdAt: 1700000000000
    }
  ];
  const archive = [
    {
      id: 'arch-1',
      kind: 'channel',
      authorName: '架构师',
      title: '评审纪要',
      content: '确认拆分为非模态抽屉',
      createdAt: 1700000001000
    }
  ];
  const calls = [];
  const notices = [];
  const api = async (path, body) => {
    calls.push({path, body});
    if (path.startsWith('/api/local/memory/archive')) {
      const q = new URL('http://local' + path).searchParams.get('q') || '';
      return {items: q ? archive.filter(i => i.content.includes(q)) : archive};
    }
    if (path.startsWith('/api/local/memory') && !body) {
      const q = new URL('http://local' + path).searchParams.get('q') || '';
      return {
        memories: q ? memories.filter(m => m.title.includes(q) || m.content.includes(q)) : [...memories],
        archiveCount: archive.length
      };
    }
    if (path === '/api/local/memory' && body) {
      const created = {id: 'mem-' + (memories.length + 1), ...body, createdAt: 1700000002000};
      memories.unshift(created);
      return {memory: created};
    }
    throw new Error('Unexpected API path: ' + path);
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (path, opts = {}) => {
    calls.push({path, method: opts.method});
    if (opts.method === 'DELETE' && path.startsWith('/api/local/memory/')) {
      const id = decodeURIComponent(path.split('/').pop());
      const idx = memories.findIndex(m => m.id === id);
      if (idx >= 0) memories.splice(idx, 1);
      return {ok: true, json: async () => ({ok: true})};
    }
    return {ok: false, json: async () => ({error: 'unexpected'})};
  };

  try {
    let closedCount = 0;
    const ctrl = mountMemoryDrawer({
      container,
      api,
      notify: msg => notices.push(msg),
      onClose: () => {
        closedCount += 1;
      }
    });
    await flush();

    assert.equal(container.hidden, false);
    assert.equal(doc.listenerCount('keydown'), 1);
    assert.equal(
      container.find(n => n.id === 'v3-mcp-form'),
      null,
      'drawer never mounts MCP settings'
    );
    const cards = container.findAll(n => n.classList.contains('memory-card'));
    assert.equal(cards.length, 1);
    assert.equal(cards[0].find(n => n.tagName === 'STRONG').textContent, '<img src=x onerror=alert(1)>发布预算');

    // Create a new team memory via form
    container.find(n => n.id === 'v3-memory-title').value = '设计基线';
    container.find(n => n.id === 'v3-memory-content').value = '遵循 Apple HIG 对比度规范';
    container.find(n => n.id === 'v3-memory-tags').value = 'HIG, UI';
    await container.find(n => n.id === 'v3-memory-form').onsubmit({preventDefault() {}});
    assert.equal(memories.length, 2);
    assert.equal(notices.at(-1), '已存入团队记忆');
    assert.equal(container.findAll(n => n.classList.contains('memory-card')).length, 2);

    // Search memories
    const searchInput = container.find(n => n.id === 'v3-memory-search');
    searchInput.value = 'HIG';
    await container
      .find(n => n.tagName === 'FORM' && n.find(c => c.id === 'v3-memory-search'))
      .onsubmit({preventDefault() {}});
    await flush();
    assert.equal(container.findAll(n => n.classList.contains('memory-card')).length, 1);

    // Switch to Archive tab and search SQLite archive
    const archiveTabBtn = container.find(n => n.id === 'v3-drawer-tab-archive');
    archiveTabBtn.onclick();
    assert.equal(container.find(n => n.id === 'v3-drawer-panel-archive').hidden, false);
    assert.equal(container.find(n => n.id === 'v3-drawer-panel-memory').hidden, true);
    container.find(n => n.id === 'v3-archive-search').value = '非模态';
    await container.find(n => n.id === 'v3-archive-form').onsubmit({preventDefault() {}});
    await flush();
    assert.equal(container.findAll(n => n.classList.contains('v3-archive-row')).length, 1);

    // Delete a memory card
    container.find(n => n.id === 'v3-drawer-tab-memory').onclick();
    searchInput.value = '';
    await ctrl.refresh();
    const delBtn = container.find(n => n.classList.contains('v3-danger'));
    await delBtn.onclick();
    assert.equal(memories.length, 1);
    assert.equal(notices.at(-1), '已删除该条团队记忆');

    // Escape is ignored while a modal dialog is open on top
    const modal = doc.createElement('dialog');
    modal.showModal();
    doc.dispatchKeydown('Escape');
    assert.equal(container.hidden, false);
    assert.equal(closedCount, 0);
    modal.close();

    // Escape closes the non-modal drawer cleanly and removes keydown listener
    doc.dispatchKeydown('Escape');
    assert.equal(container.hidden, true);
    assert.equal(closedCount, 1);
    assert.equal(doc.listenerCount('keydown'), 0);

    // Remount and close via × button
    mountMemoryDrawer({
      container,
      api,
      notify: msg => notices.push(msg),
      onClose: () => {
        closedCount += 1;
      }
    });
    await flush();
    assert.equal(container.hidden, false);
    container.find(n => n.classList.contains('v3-close')).onclick();
    assert.equal(container.hidden, true);
    assert.equal(closedCount, 2);
    assert.equal(doc.listenerCount('keydown'), 0);

    // saveMessageMemory helper saves and triggers callback
    let savedHook = 0;
    const ok = await saveMessageMemory({
      api,
      message: {role: 'agent', authorName: 'Pi', content: '结论：已通过验证'},
      scope: 'group',
      notify: msg => notices.push(msg),
      onSaved: () => {
        savedHook += 1;
      }
    });
    assert.equal(ok, true);
    assert.equal(savedHook, 1);
    assert.equal(memories[0].source, 'channel');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('openMcpSettingsModal renders focused MCP server sheet without memory tabs and supports HTTP/stdio CRUD + discover', async () => {
  const doc = createFakeDOM();
  const dialog = doc.createElement('dialog');

  const servers = [
    {
      id: 'srv-1',
      name: '文档检索',
      transport: 'http',
      url: 'http://127.0.0.1:8787/mcp',
      status: 'connected',
      hasHeaders: true,
      tools: [{name: 'search_docs', description: 'Search docs'}]
    }
  ];
  const notices = [];
  const api = async (path, body) => {
    if (path === '/api/local/mcp-servers' && !body) return {servers: [...servers]};
    if (path === '/api/local/mcp-servers' && body) {
      const created = {id: 'srv-' + (servers.length + 1), status: 'idle', tools: [], ...body};
      servers.push(created);
      return {server: created};
    }
    if (path.endsWith('/discover') && body) {
      const id = decodeURIComponent(path.split('/')[4]);
      const target = servers.find(s => s.id === id);
      target.status = 'connected';
      target.tools = [{name: 'read_file', description: 'Read file'}];
      return {tools: target.tools};
    }
    throw new Error('Unexpected API path: ' + path);
  };

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (path, opts = {}) => {
    if (opts.method === 'DELETE' && path.startsWith('/api/local/mcp-servers/')) {
      const id = decodeURIComponent(path.split('/').pop());
      const idx = servers.findIndex(s => s.id === id);
      if (idx >= 0) servers.splice(idx, 1);
      return {ok: true, json: async () => ({ok: true})};
    }
    return {ok: false, json: async () => ({error: 'unexpected'})};
  };

  try {
    await openMcpSettingsModal({dialog, api, notify: msg => notices.push(msg)});
    await flush();

    assert.equal(dialog.open, true);
    assert.equal(
      dialog.find(n => n.id === 'v3-memory-form'),
      null,
      'no memory form in focused MCP settings sheet'
    );
    assert.equal(
      dialog.find(n => n.id === 'v3-tab-memory'),
      null,
      'no mixed memory tab in MCP settings sheet'
    );
    assert.equal(dialog.findAll(n => n.classList.contains('mcp-server-card')).length, 1);

    // Switch transport to stdio and add a stdio server
    const transport = dialog.find(n => n.id === 'v3-mcp-transport');
    transport.value = 'stdio';
    transport.onchange();
    assert.equal(dialog.find(n => n.id === 'v3-mcp-url').disabled, true);
    assert.equal(dialog.find(n => n.id === 'v3-mcp-command').disabled, false);

    dialog.find(n => n.id === 'v3-mcp-name').value = '本地文件工具';
    dialog.find(n => n.id === 'v3-mcp-command').value = 'node';
    dialog.find(n => n.id === 'v3-mcp-args').value = 'server.mjs --readonly';
    await dialog.find(n => n.id === 'v3-mcp-form').onsubmit({preventDefault() {}});
    assert.equal(servers.length, 2);
    assert.deepEqual(servers[1].args, ['server.mjs', '--readonly']);

    // Discover tools on newly added server
    const discoverBtns = dialog.findAll(n => n.textContent === '发现工具');
    await discoverBtns[1].onclick();
    assert.equal(notices.at(-1), '已发现 1 个外部工具');

    // Delete first server
    const delBtns = dialog.findAll(n => n.classList.contains('v3-danger'));
    await delBtns[0].onclick();
    assert.equal(servers.length, 1);
    assert.equal(notices.at(-1), '已删除外部 MCP 服务');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('openToolsMemoryModal remains backward compatible for combined and disabled capability configs', async () => {
  const doc = createFakeDOM();
  const dialog = doc.createElement('dialog');
  const api = async path => {
    if (path.startsWith('/api/local/memory/archive')) return {items: []};
    if (path.startsWith('/api/local/memory')) return {memories: [], archiveCount: 0};
    if (path === '/api/local/mcp-servers') return {servers: []};
    throw new Error('Unexpected path: ' + path);
  };

  await openToolsMemoryModal({dialog, api, config: {memory: true, mcpClient: true}, initialTab: 'mcp'});
  await flush();
  assert.equal(dialog.open, true);
  assert.ok(dialog.find(n => n.id === 'v3-tab-memory'));
  assert.ok(dialog.find(n => n.id === 'v3-tab-mcp'));
  assert.equal(dialog.find(n => n.id === 'v3-panel-mcp').hidden, false);
  assert.equal(dialog.find(n => n.id === 'v3-panel-memory').hidden, true);

  dialog.find(n => n.id === 'v3-tab-memory').onclick();
  assert.equal(dialog.find(n => n.id === 'v3-panel-memory').hidden, false);
  assert.equal(dialog.find(n => n.id === 'v3-panel-mcp').hidden, true);

  // When neither capability is enabled, renders graceful notice without throwing
  await openToolsMemoryModal({dialog, api, config: {}});
  assert.match(dialog.textContent, /未开启/);
});
