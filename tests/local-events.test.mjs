import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {createLocalEventBus} from '../scripts/local-events.mjs';
import {createOfficeRequestHandler, startOfficeServer} from '../scripts/dev.mjs';
import {localBackend, localRequest} from '../scripts/office-upstream.mjs';
import {createWorker} from '../worker/index.js';

function createSseReader(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const queue = [];

  function drain() {
    while (true) {
      const idx = buffer.indexOf('\n\n');
      if (idx < 0) break;
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (raw.startsWith(':')) {
        queue.push({comment: raw.slice(1).trim()});
        continue;
      }
      const frame = {};
      for (const line of raw.split('\n')) {
        if (line.startsWith('id: ')) frame.id = Number(line.slice(4));
        else if (line.startsWith('event: ')) frame.event = line.slice(7);
        else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6));
      }
      queue.push(frame);
    }
  }

  return {
    async next(timeoutMs = 2000) {
      drain();
      if (queue.length) return queue.shift();
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const remaining = Math.max(1, deadline - Date.now());
        const step = await Promise.race([reader.read(), delay(remaining).then(() => ({timeout: true}))]);
        if (step.timeout) throw new Error('Timed out waiting for SSE frame');
        if (step.done) return null;
        buffer += decoder.decode(step.value, {stream: true});
        drain();
        if (queue.length) return queue.shift();
      }
      throw new Error('Timed out waiting for SSE frame');
    },
    cancel: () => reader.cancel()
  };
}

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
  let onChunk = null;
  let onDone = null;
  res.statusCode = 0;
  res.headers = {};
  res.headersSent = false;
  res.flushed = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status;
    res.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    res.headersSent = true;
  };
  res.flushHeaders = () => {
    res.flushed = true;
  };
  res.write = chunk => {
    const buf = Buffer.from(chunk);
    chunks.push(buf);
    onChunk?.(buf);
    return true;
  };
  res.end = chunk => {
    if (chunk !== undefined) chunks.push(Buffer.from(chunk));
    res.writableEnded = true;
    res.emit('close');
    onDone?.();
  };
  res.disconnect = () => {
    res.destroyed = true;
    res.emit('close');
  };
  res.text = () => Buffer.concat(chunks).toString('utf8');
  res.json = () => JSON.parse(res.text());
  res.toStream = () =>
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk));
        if (res.writableEnded) {
          controller.close();
          return;
        }
        onChunk = buf => controller.enqueue(new Uint8Array(buf));
        onDone = () => {
          onChunk = null;
          onDone = null;
          controller.close();
        };
      }
    });
  return res;
}

test('createLocalEventBus: SSE framing, headers, ready event, monotonic IDs, and internal subscribe', async () => {
  const bus = createLocalEventBus({heartbeatMs: 0});
  const received = [];
  const unsubscribe = bus.subscribe(event => received.push(event));

  const res = bus.response(new Request('http://127.0.0.1:3080/api/local/events'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('connection'), 'keep-alive');
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

  const sse = createSseReader(res.body);
  assert.deepEqual(await sse.next(), {event: 'ready', data: {latestId: 0}});

  bus.publish('office.changed', {path: '/api/chat', at: 100});
  bus.publish('chat.delta', {scope: 'pi-local', content: '你好', reasoning: ''});
  assert.deepEqual(await sse.next(), {id: 1, event: 'office.changed', data: {path: '/api/chat', at: 100}});
  assert.deepEqual(await sse.next(), {
    id: 2,
    event: 'chat.delta',
    data: {scope: 'pi-local', content: '你好', reasoning: ''}
  });
  assert.deepEqual(received, [
    {id: 1, type: 'office.changed', data: {path: '/api/chat', at: 100}},
    {id: 2, type: 'chat.delta', data: {scope: 'pi-local', content: '你好', reasoning: ''}}
  ]);

  unsubscribe();
  bus.publish('chat.done', {scope: 'pi-local'});
  assert.deepEqual(await sse.next(), {id: 3, event: 'chat.done', data: {scope: 'pi-local'}});
  assert.equal(received.length, 2);

  bus.close();
  assert.equal(await sse.next(), null);
});

test('createLocalEventBus: replays buffered events via Last-Event-ID and ?since= within maxHistory', async () => {
  const bus = createLocalEventBus({maxHistory: 3, heartbeatMs: 0});
  for (let i = 1; i <= 5; i++) bus.publish('office.changed', {n: i});

  // Without Last-Event-ID or ?since=, no history is replayed before ready.
  const fresh = createSseReader(bus.response(new Request('http://127.0.0.1:3080/api/local/events')).body);
  assert.deepEqual(await fresh.next(), {event: 'ready', data: {latestId: 5}});

  // Last-Event-ID: 3 replays 4 and 5 then sends ready.
  const resumed = createSseReader(
    bus.response(new Request('http://127.0.0.1:3080/api/local/events', {headers: {'Last-Event-ID': '3'}})).body
  );
  assert.deepEqual(await resumed.next(), {id: 4, event: 'office.changed', data: {n: 4}});
  assert.deepEqual(await resumed.next(), {id: 5, event: 'office.changed', data: {n: 5}});
  assert.deepEqual(await resumed.next(), {event: 'ready', data: {latestId: 5}});

  // ?since=0 replays all buffered items (3, 4, 5 — capped by maxHistory=3).
  const all = createSseReader(bus.response(new Request('http://127.0.0.1:3080/api/local/events?since=0')).body);
  assert.deepEqual(await all.next(), {id: 3, event: 'office.changed', data: {n: 3}});
  assert.deepEqual(await all.next(), {id: 4, event: 'office.changed', data: {n: 4}});
  assert.deepEqual(await all.next(), {id: 5, event: 'office.changed', data: {n: 5}});
  assert.deepEqual(await all.next(), {event: 'ready', data: {latestId: 5}});

  bus.close();
  assert.equal(await fresh.next(), null);
  assert.equal(await resumed.next(), null);
  assert.equal(await all.next(), null);
});

test('createLocalEventBus: enforces GET method and same-origin headers', async () => {
  const bus = createLocalEventBus({heartbeatMs: 0});
  try {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = bus.response(new Request('http://127.0.0.1:3080/api/local/events', {method}));
      assert.equal(res.status, 405);
      assert.equal(res.headers.get('allow'), 'GET');
      assert.match(res.headers.get('content-type'), /application\/json/);
    }

    const crossSite = bus.response(
      new Request('http://127.0.0.1:3080/api/local/events', {headers: {'sec-fetch-site': 'cross-site'}})
    );
    assert.equal(crossSite.status, 403);
    assert.match(crossSite.headers.get('content-type'), /application\/json/);

    const badOrigin = bus.response(
      new Request('http://127.0.0.1:3080/api/local/events', {headers: {Origin: 'http://evil.test'}})
    );
    assert.equal(badOrigin.status, 403);
    assert.match(badOrigin.headers.get('content-type'), /application\/json/);

    const sameOrigin = bus.response(
      new Request('http://127.0.0.1:3080/api/local/events', {headers: {Origin: 'http://127.0.0.1:3080'}})
    );
    assert.equal(sameOrigin.status, 200);
    await sameOrigin.body.cancel();
  } finally {
    bus.close();
  }
});

test('createLocalEventBus: sends heartbeats and cleans up on signal abort and stream cancel', async () => {
  const bus = createLocalEventBus({heartbeatMs: 20});
  try {
    const ac = new AbortController();
    const res1 = bus.response(new Request('http://127.0.0.1:3080/api/local/events', {signal: ac.signal}));
    const sse1 = createSseReader(res1.body);
    assert.deepEqual(await sse1.next(), {event: 'ready', data: {latestId: 0}});
    assert.deepEqual(await sse1.next(), {comment: 'ping'});

    ac.abort();
    assert.equal(await sse1.next(), null);

    const res2 = bus.response(new Request('http://127.0.0.1:3080/api/local/events'));
    const sse2 = createSseReader(res2.body);
    assert.deepEqual(await sse2.next(), {event: 'ready', data: {latestId: 0}});
    await sse2.cancel();

    // Subsequent publishes must not throw after clients disconnected.
    assert.doesNotThrow(() => bus.publish('office.changed', {path: '/api/chat', at: 1}));
  } finally {
    bus.close();
  }
});

test('localRequest accepts optional AbortSignal and localBackend reports events flag in local mode only', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'office-events-backend-'));
  t.after(() => rm(dir, {recursive: true, force: true}));

  const twoArg = localRequest({url: '/api/state', method: 'GET', headers: {host: '127.0.0.1:3080'}}, 3080);
  assert.equal(twoArg.url, 'http://127.0.0.1:3080/api/state');

  const ac = new AbortController();
  const withSignal = localRequest(
    {url: '/api/local/events', method: 'GET', headers: {host: '127.0.0.1:3080'}},
    3080,
    ac.signal
  );
  let aborted = false;
  withSignal.signal.addEventListener('abort', () => {
    aborted = true;
  });
  ac.abort();
  assert.equal(withSignal.signal.aborted, true);
  assert.equal(aborted, true);

  const bus = createLocalEventBus({heartbeatMs: 0});
  t.after(() => bus.close());

  const withEvents = await localBackend(createWorker(), dir, {}, undefined, undefined, undefined, undefined, bus);
  const modeWithEvents = await (await withEvents.fetch(new Request('http://127.0.0.1:3080/api/local-mode'))).json();
  assert.equal(modeWithEvents.mode, 'local');
  assert.equal(modeWithEvents.events, true);

  const withoutEvents = await localBackend(createWorker(), dir, {});
  const modeWithout = await (await withoutEvents.fetch(new Request('http://127.0.0.1:3080/api/local-mode'))).json();
  assert.equal('events' in modeWithout, false);

  const remote = await localBackend(
    createWorker(),
    undefined,
    {OFFICE_REMOTE_ORIGIN: 'https://shared.example', AGENT_OFFICE_TOKEN: 'fixture-key'},
    undefined,
    undefined,
    undefined,
    undefined,
    bus
  );
  const modeRemote = await (await remote.fetch(new Request('http://127.0.0.1:3080/api/local-mode'))).json();
  assert.equal(modeRemote.mode, 'remote');
  assert.equal('events' in modeRemote, false);
});

test('dev.mjs request handler: routes /api/local/events around control, streams SSE chunks, emits office.changed on mutations, and cleans up on disconnect/close', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'office-events-handler-'));
  t.after(() => rm(dir, {recursive: true, force: true}));

  const control = request => {
    if (request.headers.get('x-agent-office-control') !== '1')
      return Response.json({error: 'missing control header'}, {status: 403});
    return Response.json({ok: true});
  };

  // Without events configured, /api/local/events returns 404 (never intercepted by control).
  const plainBackend = await localBackend(createWorker(), path.join(dir, 'plain'), {});
  const plainHandler = createOfficeRequestHandler({backend: plainBackend, control, getPort: () => 3080});
  const callHandler = async (handler, url, opts) => {
    const res = mockResponse();
    await handler(mockRequest(url, opts), res);
    return res;
  };
  assert.equal((await callHandler(plainHandler, '/api/local/events')).statusCode, 404);
  assert.equal((await callHandler(plainHandler, '/api/local/activity')).statusCode, 403);
  assert.equal('events' in (await callHandler(plainHandler, '/api/local-mode')).json(), false);

  // With events configured + control + studioFetch + coordinator stubs.
  const bus = createLocalEventBus({heartbeatMs: 0});
  t.after(() => bus.close());
  const backend = await localBackend(
    createWorker(),
    path.join(dir, 'live'),
    {},
    () => Response.json({ok: true}),
    undefined,
    undefined,
    {fetch: () => Response.json({ok: true}, {status: 201})},
    bus
  );
  const handler = createOfficeRequestHandler({backend, events: bus, control, getPort: () => 3080});

  assert.equal((await callHandler(handler, '/api/local-mode')).json().events, true);
  assert.equal((await callHandler(handler, '/api/local/activity')).statusCode, 403);
  assert.equal(
    (await callHandler(handler, '/api/local/events', {headers: {origin: 'http://evil.test'}})).statusCode,
    403
  );
  assert.equal(
    (await callHandler(handler, '/api/local/events', {headers: {'sec-fetch-site': 'cross-site'}})).statusCode,
    403
  );

  // Open a live streaming response through dev.mjs's chunk loop.
  const streamRes = mockResponse();
  const streamDone = handler(mockRequest('/api/local/events'), streamRes);
  const sse = createSseReader(streamRes.toStream());
  assert.deepEqual(await sse.next(), {event: 'ready', data: {latestId: 0}});
  assert.equal(streamRes.statusCode, 200);
  assert.equal(streamRes.flushed, true);
  assert.match(streamRes.headers['content-type'], /text\/event-stream/);

  const jsonReq = (pathname, body, method = 'POST') =>
    callHandler(handler, pathname, {method, headers: {'content-type': 'application/json'}, body});

  // Read-only MCP calls must NOT emit office.changed.
  assert.equal((await jsonReq('/mcp', {jsonrpc: '2.0', id: 1, method: 'tools/list'})).statusCode, 200);
  assert.equal(
    (
      await jsonReq('/mcp', {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {name: 'office_get_state', arguments: {}}
      })
    ).statusCode,
    200
  );

  // Mutating MCP call emits office.changed.
  assert.equal(
    (
      await jsonReq('/mcp', {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {name: 'office_register_agent', arguments: {agent_id: 'hermes', name: 'Hermes'}}
      })
    ).statusCode,
    200
  );
  const mcpEvent = await sse.next();
  assert.equal(mcpEvent.event, 'office.changed');
  assert.equal(mcpEvent.data.path, '/mcp');
  assert.equal(typeof mcpEvent.data.at, 'number');

  // POST /api/chat emits office.changed.
  assert.equal((await jsonReq('/api/chat', {agentId: 'hermes', requestId: 'c1', content: 'hi'})).statusCode, 201);
  assert.equal((await sse.next()).data.path, '/api/chat');

  // POST /api/channel emits office.changed.
  assert.equal((await jsonReq('/api/channel', {requestId: 'g1', content: 'hello group'})).statusCode, 201);
  assert.equal((await sse.next()).data.path, '/api/channel');

  // PUT /api/state emits office.changed.
  const state = (await callHandler(handler, '/api/state')).json();
  assert.equal((await jsonReq('/api/state', state, 'PUT')).statusCode, 200);
  assert.equal((await sse.next()).data.path, '/api/state');

  // Failed POST /api/briefings does NOT emit; valid POST /api/briefings emits office.changed.
  assert.equal((await jsonReq('/api/briefings', {})).statusCode, 400);
  assert.equal(
    (
      await jsonReq('/mcp', {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {name: 'office_register_agent', arguments: {agent_id: 'editor', name: 'Editor'}}
      })
    ).statusCode,
    200
  );
  assert.equal((await sse.next()).data.path, '/mcp');
  assert.equal(
    (
      await jsonReq('/api/briefings', {
        action: 'create',
        date: '2026-12-05',
        agent_id: 'hermes',
        request_id: 'b1',
        deadline: Date.now() + 60000,
        roles: {researcher: 'hermes', writer: 'hermes', reviewer: 'editor', dispatcher: 'hermes'}
      })
    ).statusCode,
    200
  );
  assert.equal((await sse.next()).data.path, '/api/briefings');

  // POST /api/studio/* and /api/coordinator/* emit office.changed.
  assert.equal((await jsonReq('/api/studio/agents', {name: 'Test'})).statusCode, 200);
  assert.equal((await sse.next()).data.path, '/api/studio/agents');
  assert.equal((await jsonReq('/api/coordinator/goals', {goal: 'Ship'})).statusCode, 201);
  assert.equal((await sse.next()).data.path, '/api/coordinator/goals');

  // Client disconnect aborts stream cleanly without affecting other clients.
  const streamRes2 = mockResponse();
  const streamDone2 = handler(mockRequest('/api/local/events'), streamRes2);
  const sse2 = createSseReader(streamRes2.toStream());
  assert.equal((await sse2.next()).event, 'ready');
  streamRes2.disconnect();
  await streamDone2;
  assert.equal(streamRes2.listenerCount('close'), 0);

  bus.publish('chat.delta', {
    scope: 'hermes',
    agentId: 'hermes',
    agentName: 'Hermes',
    messageId: 'm1',
    content: '正在回复',
    reasoning: '思考中',
    at: Date.now()
  });
  const deltaFrame = await sse.next();
  assert.equal(deltaFrame.event, 'chat.delta');
  assert.equal(deltaFrame.data.content, '正在回复');
  assert.equal(deltaFrame.data.reasoning, '思考中');

  // bus.close() ends the streaming response cleanly and removes close listeners.
  bus.close();
  await streamDone;
  assert.equal(streamRes.writableEnded, true);
  assert.equal(streamRes.listenerCount('close'), 0);
  assert.equal(await sse.next(), null);
});

test('startOfficeServer: live HTTP SSE streaming and clean server.close() with active client', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'office-events-http-'));
  t.after(() => rm(dir, {recursive: true, force: true}));

  const bus = createLocalEventBus({heartbeatMs: 0});
  const office = await startOfficeServer({
    env: {OFFICE_PORT: '0'},
    stateDir: dir,
    events: bus,
    control: () => Response.json({error: 'control'}, {status: 403})
  });
  t.after(() => office.close());

  let modeRes;
  try {
    modeRes = await fetch(office.url + '/api/local-mode');
  } catch (error) {
    if (error?.cause?.code === 'EPERM') {
      await office.close();
      t.skip('loopback TCP connect blocked by sandbox');
      return;
    }
    throw error;
  }

  assert.equal((await modeRes.json()).events, true);
  assert.equal((await fetch(office.url + '/api/local/events', {headers: {Origin: 'http://evil.test'}})).status, 403);
  assert.equal(
    (await fetch(office.url + '/api/local/events', {headers: {'sec-fetch-site': 'cross-site'}})).status,
    403
  );

  const streamRes = await fetch(office.url + '/api/local/events');
  assert.equal(streamRes.status, 200);
  const sse = createSseReader(streamRes.body);
  assert.deepEqual(await sse.next(), {event: 'ready', data: {latestId: 0}});

  const reg = await fetch(office.url + '/mcp', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {name: 'office_register_agent', arguments: {agent_id: 'hermes', name: 'Hermes'}}
    })
  });
  assert.equal(reg.status, 200);
  assert.equal((await sse.next()).data.path, '/mcp');

  const closeStart = Date.now();
  await office.close();
  assert.ok(Date.now() - closeStart < 1500, 'office.close() should resolve promptly with an active SSE client');
  assert.equal(await sse.next(), null);
});
