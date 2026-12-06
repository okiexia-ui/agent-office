import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {createChannelHandoff, extractExplicitMentions} from '../scripts/channel-handoff.mjs';
import {createLocalEventBus} from '../scripts/local-events.mjs';
import {createOfficeRequestHandler} from '../scripts/dev.mjs';
import {localBackend} from '../scripts/office-upstream.mjs';
import {createWorker} from '../worker/index.js';

const AGENTS = [
  {id: 'alpha', name: '架构师'},
  {id: 'beta', name: 'Beta'},
  {id: 'gamma', name: 'Gamma'},
  {id: 'delta', name: 'Delta'},
  {id: 'epsilon', name: 'Epsilon'},
  {id: 'agent-1', name: 'Pi（本机）'},
  {id: 'off-1', name: '停用成员', managedDisabled: true},
  {id: 'off-2', name: 'Disabled', enabled: false}
];

function mockRequest(url, {method = 'GET', headers = {}, body} = {}) {
  const normalized = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const req = Readable.from(body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]);
  req.url = url;
  req.method = method;
  req.headers = {host: '127.0.0.1:3080', ...normalized};
  return req;
}

function mockResponse() {
  const res = new EventEmitter();
  const chunks = [];
  res.statusCode = 0;
  res.headers = {};
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    res.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    res.headersSent = true;
  };
  res.flushHeaders = () => {};
  res.write = chunk => {
    chunks.push(Buffer.from(chunk));
    return true;
  };
  res.end = chunk => {
    if (chunk !== undefined) chunks.push(Buffer.from(chunk));
    res.writableEnded = true;
    res.emit('close');
  };
  res.text = () => Buffer.concat(chunks).toString('utf8');
  res.json = () => JSON.parse(res.text());
  return res;
}

test('extractExplicitMentions matches Unicode names and IDs with boundaries, excludes self and disabled agents', () => {
  assert.deepEqual(extractExplicitMentions('请@架构师帮忙，也看下 @BETA 和 @beta', AGENTS), ['alpha', 'beta']);
  assert.deepEqual(extractExplicitMentions('@Pi（本机）请确认，再交给 @agent-1', AGENTS), ['agent-1']);
  assert.deepEqual(extractExplicitMentions('邮箱 user@beta.com 或 @agent-10 不应命中', AGENTS), []);
  assert.deepEqual(extractExplicitMentions('@架构师 @停用成员 @Disabled @Gamma', AGENTS, 'alpha'), ['gamma']);
  assert.deepEqual(extractExplicitMentions('没有点名任何人', AGENTS), []);
});

test('channel handoff enforces maxHops=0 disabled and maxHops=3 chain user -> A -> B -> C -> D cap', () => {
  const u = {id: 'u1', authorType: 'user', authorId: null, authorName: '你', content: '@架构师 开始', replyTo: null};
  const mA = {
    id: 'mA',
    authorType: 'agent',
    authorId: 'alpha',
    authorName: '架构师',
    content: '@Beta 请细化方案',
    mentions: ['beta'],
    replyTo: 'u1'
  };
  const mB = {
    id: 'mB',
    authorType: 'agent',
    authorId: 'beta',
    authorName: 'Beta',
    content: '@Gamma 请评审',
    mentions: ['alpha', 'gamma'],
    replyTo: 'mA'
  };
  const mC = {
    id: 'mC',
    authorType: 'agent',
    authorId: 'gamma',
    authorName: 'Gamma',
    content: '@Delta 请验收',
    mentions: ['beta', 'delta'],
    replyTo: 'mB'
  };
  const mD = {
    id: 'mD',
    authorType: 'agent',
    authorId: 'delta',
    authorName: 'Delta',
    content: '@Epsilon 超出上限',
    mentions: ['gamma', 'epsilon'],
    replyTo: 'mC'
  };
  const messages = [u, mA, mB, mC, mD];

  const disabled = createChannelHandoff({defaultMaxHops: 0});
  assert.deepEqual(disabled.evaluate({message: u, messages, agentId: 'alpha', agents: AGENTS}), {
    allowed: true,
    isHandoff: false,
    chainId: 'u1',
    hop: 0,
    maxHops: 0
  });
  assert.deepEqual(disabled.evaluate({message: mA, messages, agentId: 'beta', agents: AGENTS}), {
    allowed: false,
    reason: 'disabled'
  });

  const handoff = createChannelHandoff({defaultMaxHops: 3});
  assert.deepEqual(handoff.evaluate({message: mA, messages: [u, mA], agentId: 'beta', agents: AGENTS}), {
    allowed: true,
    isHandoff: true,
    chainId: 'u1',
    hop: 1,
    maxHops: 3,
    from: 'alpha',
    fromName: '架构师'
  });
  assert.deepEqual(handoff.evaluate({message: mB, messages: [u, mA, mB], agentId: 'gamma', agents: AGENTS}), {
    allowed: true,
    isHandoff: true,
    chainId: 'u1',
    hop: 2,
    maxHops: 3,
    from: 'beta',
    fromName: 'Beta'
  });
  assert.deepEqual(handoff.evaluate({message: mC, messages: [u, mA, mB, mC], agentId: 'delta', agents: AGENTS}), {
    allowed: true,
    isHandoff: true,
    chainId: 'u1',
    hop: 3,
    maxHops: 3,
    from: 'gamma',
    fromName: 'Gamma'
  });
  const blocked = handoff.evaluate({message: mD, messages, agentId: 'epsilon', agents: AGENTS});
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'max_hops');

  // Unprompted agent messages and malformed reply cycles without a user root are rejected safely.
  const orphan = {
    id: 'o1',
    authorType: 'agent',
    authorId: 'alpha',
    content: '@Beta hello',
    mentions: ['beta'],
    replyTo: null
  };
  assert.equal(
    handoff.evaluate({message: orphan, messages: [orphan], agentId: 'beta', agents: AGENTS}).reason,
    'no_user_root'
  );
  const c1 = {id: 'c1', authorType: 'agent', authorId: 'alpha', content: '@Beta loop', replyTo: 'c2'};
  const c2 = {id: 'c2', authorType: 'agent', authorId: 'beta', content: '@架构师 loop', replyTo: 'c1'};
  assert.equal(
    handoff.evaluate({message: c1, messages: [c1, c2], agentId: 'beta', agents: AGENTS}).reason,
    'no_user_root'
  );
});

test('implicit replyTo mention without explicit @ in content never triggers handoff', () => {
  const handoff = createChannelHandoff({defaultMaxHops: 3});
  const u = {id: 'u1', authorType: 'user', authorId: null, content: '@架构师 请处理', replyTo: null};
  const mA = {
    id: 'mA',
    authorType: 'agent',
    authorId: 'alpha',
    authorName: '架构师',
    content: '@Beta 请协助复核',
    mentions: ['beta'],
    replyTo: 'u1'
  };
  // worker/index.js automatically adds parent.authorId ('alpha') to mentions when replyTo is set.
  const mB = {
    id: 'mB',
    authorType: 'agent',
    authorId: 'beta',
    authorName: 'Beta',
    content: '已复核完成，无问题。',
    mentions: ['alpha'],
    replyTo: 'mA'
  };
  const verdict = handoff.evaluate({message: mB, messages: [u, mA, mB], agentId: 'alpha', agents: AGENTS});
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.reason, 'no_explicit_mention');
});

test('loop guard blocks A -> B -> A -> B once an agent reaches maxVisitsPerAgent=2', () => {
  const handoff = createChannelHandoff({defaultMaxHops: 5, maxVisitsPerAgent: 2});
  const u = {id: 'u1', authorType: 'user', authorId: null, content: '@架构师 启动', replyTo: null};
  const a1 = {id: 'a1', authorType: 'agent', authorId: 'alpha', content: '@Beta 第1次', replyTo: 'u1'};
  const b1 = {id: 'b1', authorType: 'agent', authorId: 'beta', content: '@架构师 第2次', replyTo: 'a1'};
  const a2 = {id: 'a2', authorType: 'agent', authorId: 'alpha', content: '@Beta 第3次', replyTo: 'b1'};
  const b2 = {id: 'b2', authorType: 'agent', authorId: 'beta', content: '@架构师 第4次', replyTo: 'a2'};

  assert.equal(handoff.evaluate({message: a1, messages: [u, a1], agentId: 'beta', agents: AGENTS}).allowed, true);
  assert.equal(handoff.evaluate({message: b1, messages: [u, a1, b1], agentId: 'alpha', agents: AGENTS}).allowed, true);
  assert.equal(
    handoff.evaluate({message: a2, messages: [u, a1, b1, a2], agentId: 'beta', agents: AGENTS}).allowed,
    true
  );
  const blocked = handoff.evaluate({message: b2, messages: [u, a1, b1, a2, b2], agentId: 'alpha', agents: AGENTS});
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'max_visits');

  // A new user reply to b2 starts a fresh chain with fresh visit counts.
  const u2 = {id: 'u2', authorType: 'user', authorId: null, content: '@架构师 继续下一轮', replyTo: 'b2'};
  const a3 = {id: 'a3', authorType: 'agent', authorId: 'alpha', content: '@Beta 新一轮', replyTo: 'u2'};
  const fresh = handoff.evaluate({message: a3, messages: [u, a1, b1, a2, b2, u2, a3], agentId: 'beta', agents: AGENTS});
  assert.equal(fresh.allowed, true);
  assert.equal(fresh.chainId, 'u2');
  assert.equal(fresh.hop, 1);
});

test('begin, active links, TTL pruning, stop and setMaxHops maintain state and abort in-flight hops', async () => {
  let changes = 0;
  const handoff = createChannelHandoff({defaultMaxHops: 3, maxHopsCap: 5, activeTtlMs: 35, onChange: () => changes++});
  const ac = new AbortController();
  const finish = handoff.begin({chainId: 'u1', hop: 1, from: 'alpha', to: 'beta', abortController: ac});
  assert.equal(changes, 1);
  assert.deepEqual(handoff.getState(), {
    maxHops: 3,
    maxHopsCap: 5,
    active: {chainId: 'u1', hop: 1, maxHops: 3, from: 'alpha', to: 'beta'},
    links: [{from: 'alpha', to: 'beta', kind: 'handoff', label: '群聊接力 · 第 1/3 轮'}]
  });

  handoff.stop('u1');
  assert.equal(ac.signal.aborted, true);
  assert.equal(handoff.getState().active, null);
  assert.deepEqual(handoff.getState().links, []);
  finish();

  const u1 = {id: 'u1', authorType: 'user', authorId: null, content: '@架构师 hi', replyTo: null};
  const mA = {id: 'mA', authorType: 'agent', authorId: 'alpha', content: '@Beta next', replyTo: 'u1'};
  assert.equal(handoff.evaluate({message: mA, messages: [u1, mA], agentId: 'beta', agents: AGENTS}).reason, 'stopped');

  // Active TTL pruning removes leaked entries automatically.
  const ac2 = new AbortController();
  handoff.begin({chainId: 'u2', hop: 1, from: 'alpha', to: 'beta', abortController: ac2});
  assert.ok(handoff.getState().active);
  await delay(50);
  assert.equal(handoff.getState().active, null);
  assert.deepEqual(handoff.getState().links, []);

  // setMaxHops validates 0..cap and stops active hops when set to 0.
  const ac3 = new AbortController();
  handoff.begin({chainId: 'u3', hop: 1, from: 'alpha', to: 'beta', abortController: ac3});
  handoff.setMaxHops(0);
  assert.equal(ac3.signal.aborted, true);
  assert.equal(handoff.getState().maxHops, 0);
  for (const invalid of [-1, 6, 1.5, '2', null, NaN]) {
    assert.throws(() => handoff.setMaxHops(invalid), {status: 400});
  }
});

test('HTTP /api/local/handoff enforces same-origin 403, method 405, payload limits and routes cleanly in dev.mjs', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'office-handoff-http-'));
  t.after(() => rm(dir, {recursive: true, force: true}));

  const handoff = createChannelHandoff({defaultMaxHops: 3, maxHopsCap: 5});

  // Direct fetch security & method checks.
  const crossSite = await handoff.fetch(
    new Request('http://127.0.0.1:3080/api/local/handoff', {headers: {'sec-fetch-site': 'cross-site'}})
  );
  assert.equal(crossSite.status, 403);
  const badOrigin = await handoff.fetch(
    new Request('http://127.0.0.1:3080/api/local/handoff', {
      method: 'POST',
      headers: {Origin: 'http://evil.test', 'Content-Type': 'application/json'},
      body: JSON.stringify({action: 'stop'})
    })
  );
  assert.equal(badOrigin.status, 403);
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    const res = await handoff.fetch(new Request('http://127.0.0.1:3080/api/local/handoff', {method}));
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, POST');
  }
  const tooLarge = await handoff.fetch(
    new Request('http://127.0.0.1:3080/api/local/handoff', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({action: 'stop', chainId: 'x'.repeat(5000)})
    })
  );
  assert.equal(tooLarge.status, 413);
  const badBody = await handoff.fetch(
    new Request('http://127.0.0.1:3080/api/local/handoff', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({maxHops: 99})
    })
  );
  assert.equal(badBody.status, 400);

  // dev.mjs + localBackend + localEventBus integration.
  const bus = createLocalEventBus({heartbeatMs: 0});
  t.after(() => bus.close());
  const published = [];
  bus.subscribe(evt => published.push(evt));

  const control = request => {
    if (request.headers.get('x-agent-office-control') !== '1')
      return Response.json({error: 'missing control header'}, {status: 403});
    return Response.json({ok: true});
  };
  const callHandler = async (handler, url, opts) => {
    const res = mockResponse();
    await handler(mockRequest(url, opts), res);
    return res;
  };

  // Without handoff configured, /api/local/handoff returns 404 (not intercepted by control) and /api/local-mode omits flag.
  const plainBackend = await localBackend(createWorker(), path.join(dir, 'plain'), {});
  const plainHandler = createOfficeRequestHandler({backend: plainBackend, control, getPort: () => 3080});
  assert.equal((await callHandler(plainHandler, '/api/local/handoff')).statusCode, 404);
  assert.equal('handoff' in (await callHandler(plainHandler, '/api/local-mode')).json(), false);

  // Remote mode never exposes handoff in /api/local-mode.
  const remoteBackend = await localBackend(
    createWorker(),
    undefined,
    {OFFICE_REMOTE_ORIGIN: 'https://shared.example', AGENT_OFFICE_TOKEN: 'fixture-key'},
    undefined,
    undefined,
    undefined,
    undefined,
    bus,
    handoff
  );
  const remoteMode = await (await remoteBackend.fetch(new Request('http://127.0.0.1:3080/api/local-mode'))).json();
  assert.equal('handoff' in remoteMode, false);

  // Local mode with handoff enabled.
  const liveBackend = await localBackend(
    createWorker(),
    path.join(dir, 'live'),
    {},
    undefined,
    undefined,
    undefined,
    undefined,
    bus,
    handoff
  );
  const handler = createOfficeRequestHandler({
    backend: liveBackend,
    events: bus,
    handoff,
    control,
    getPort: () => 3080
  });
  assert.equal((await callHandler(handler, '/api/local-mode')).json().handoff, true);

  const initial = await callHandler(handler, '/api/local/handoff');
  assert.equal(initial.statusCode, 200);
  assert.equal(initial.headers['cache-control'], 'no-store');
  assert.equal(initial.headers['x-content-type-options'], 'nosniff');
  assert.equal(initial.json().maxHops, 3);

  const updated = await callHandler(handler, '/api/local/handoff', {
    method: 'POST',
    headers: {'content-type': 'application/json', origin: 'http://127.0.0.1:3080'},
    body: {maxHops: 2}
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.json().maxHops, 2);
  assert.ok(published.some(e => e.type === 'office.changed' && e.data.path === '/api/local/handoff'));

  const ac = new AbortController();
  handoff.begin({chainId: 'u-live', hop: 1, from: 'alpha', to: 'beta', abortController: ac});
  const stopped = await callHandler(handler, '/api/local/handoff', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: {action: 'stop'}
  });
  assert.equal(stopped.statusCode, 200);
  assert.equal(ac.signal.aborted, true);
  assert.equal(stopped.json().active, null);
});
