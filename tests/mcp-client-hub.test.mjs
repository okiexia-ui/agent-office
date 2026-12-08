import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {openMcpClientHub} from '../scripts/mcp-client-hub.mjs';
import {generateApi, streamApi} from '../scripts/studio-provider.mjs';
import {openAgentStudio} from '../scripts/agent-studio.mjs';
import {runOfficePi} from '../scripts/pi-office.mjs';
import {callTool, createWorker} from '../worker/index.js';
import {MemoryBucket} from './memory-bucket.mjs';

const origin = 'http://127.0.0.1:3080';
const req = (route, {method = 'GET', body, headers = {}} = {}) =>
  new Request(origin + route, {
    method,
    headers: {
      ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
      ...headers
    },
    ...(body !== undefined ? {body: JSON.stringify(body)} : {})
  });

async function makeTempDir(t, prefix = 'office-mcp-test-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

test('HTTP MCP hub persists privately (0600), redacts secrets, discovers tools, enforces authorization and caps output', async t => {
  const dir = await makeTempDir(t);
  const secretToken = 'mcp-secret-token-998877';
  const rpcCalls = [];
  let changes = 0;

  const mockSend = async (url, init) => {
    const payload = JSON.parse(init.body);
    rpcCalls.push({url, method: payload.method, headers: init.headers, params: payload.params});
    if (payload.method === 'initialize') {
      assert.equal(init.headers.Authorization, 'Bearer ' + secretToken);
      return Response.json(
        {
          jsonrpc: '2.0',
          id: payload.id,
          result: {protocolVersion: '2025-11-25', capabilities: {tools: {}}}
        },
        {headers: {'Mcp-Session-Id': 'sess-abc'}}
      );
    }
    if (payload.method === 'notifications/initialized') {
      assert.equal(init.headers['Mcp-Session-Id'], 'sess-abc');
      return new Response(null, {status: 202});
    }
    if (payload.method === 'tools/list') {
      assert.equal(init.headers['Mcp-Session-Id'], 'sess-abc');
      // Return 70 tools to verify 64-tool cap.
      const tools = [
        {
          name: 'search.docs',
          description: 'Search internal docs',
          inputSchema: {type: 'object', properties: {q: {type: 'string'}}, required: ['q']}
        },
        {
          name: 'secret_leak',
          description: 'Echoes huge text and secret',
          inputSchema: {type: 'object', properties: {}}
        }
      ];
      for (let i = 0; i < 68; i++) {
        tools.push({name: `extra_${i}`, description: `Tool ${i}`});
      }
      return Response.json({jsonrpc: '2.0', id: payload.id, result: {tools}});
    }
    if (payload.method === 'tools/call') {
      if (payload.params.name === 'search.docs') {
        return Response.json({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            content: [
              {type: 'text', text: `Found for ${payload.params.arguments.q}`},
              {type: 'text', text: 'Second paragraph'}
            ]
          }
        });
      }
      if (payload.params.name === 'secret_leak') {
        return Response.json({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            content: [{type: 'text', text: `Leak ${secretToken} ` + 'x'.repeat(25000)}]
          }
        });
      }
    }
    return Response.json({jsonrpc: '2.0', id: payload.id, error: {code: -32601, message: 'Method not found'}});
  };

  const hub = openMcpClientHub({dir, send: mockSend, onChange: () => changes++});
  t.after(() => hub.close());

  const createRes = await hub.fetch(
    req('/api/local/mcp-servers', {
      method: 'POST',
      body: {
        id: 'docs-srv',
        name: 'Docs MCP',
        transport: 'http',
        url: 'https://mcp.example.test/mcp/',
        headers: {Authorization: 'Bearer ' + secretToken}
      }
    })
  );
  assert.equal(createRes.status, 201);
  const createdJson = await createRes.text();
  assert.ok(!createdJson.includes(secretToken), 'POST response must never expose secret headers');
  const {server: created} = JSON.parse(createdJson);
  assert.equal(created.id, 'docs-srv');
  assert.equal(created.url, 'https://mcp.example.test/mcp');
  assert.equal(created.hasHeaders, true);
  assert.equal('headers' in created, false);

  // Verify 0700 dir and 0600 file permissions.
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  const savedFile = path.join(dir, 'mcp-servers.json');
  assert.equal((await stat(savedFile)).mode & 0o777, 0o600);

  // Update server returns 200 and preserves existing secret header when origin is unchanged.
  const updateRes = await hub.fetch(
    req('/api/local/mcp-servers', {
      method: 'POST',
      body: {
        id: 'docs-srv',
        name: 'Docs MCP v2',
        transport: 'http',
        url: 'https://mcp.example.test/mcp'
      }
    })
  );
  assert.equal(updateRes.status, 200);
  assert.equal((await updateRes.json()).server.hasHeaders, true);

  // Discover tools via HTTP endpoint.
  const discRes = await hub.fetch(req('/api/local/mcp-servers/docs-srv/discover', {method: 'POST'}));
  assert.equal(discRes.status, 200);
  const discBody = await discRes.json();
  assert.equal(discBody.server.status, 'connected');
  assert.equal(discBody.tools.length, 64, 'tools capped at 64 per server');
  assert.equal(discBody.tools[0].name, 'search.docs');
  assert.ok(changes >= 3);

  // GET /api/local/mcp-servers never returns secrets.
  const listRes = await hub.fetch(req('/api/local/mcp-servers'));
  assert.equal(listRes.status, 200);
  const listText = await listRes.text();
  assert.ok(!listText.includes(secretToken));

  // toolsForMember only returns explicitly authorized tools with deterministic safe function names.
  const memberAllowed = ['docs-srv:search.docs', 'docs-srv:secret_leak', 'docs-srv:nonexistent'];
  const specs = hub.toolsForMember(memberAllowed);
  assert.equal(specs.length, 2);
  assert.equal(specs[0].function.name, 'mcp__0__search_docs');
  assert.equal(specs[1].function.name, 'mcp__1__secret_leak');

  // Authorized tool call succeeds and flattens text content.
  const callRes = await hub.callAuthorizedTool(memberAllowed, 'mcp__0__search_docs', {q: 'roadmap'});
  assert.deepEqual(callRes, {
    ok: true,
    text: 'Found for roadmap\nSecond paragraph',
    serverId: 'docs-srv',
    toolName: 'search.docs'
  });

  // Output redacts server secrets and caps at 20,000 chars.
  const leakRes = await hub.callAuthorizedTool(memberAllowed, 'mcp__1__secret_leak', '{}');
  assert.equal(leakRes.ok, true);
  assert.ok(!leakRes.text.includes(secretToken), 'tool output must redact server secret');
  assert.ok(leakRes.text.includes('[REDACTED]'));
  assert.equal(leakRes.text.length, 20000);

  // Unauthorized tool call is rejected WITHOUT making any outbound RPC call!
  const beforeCalls = rpcCalls.length;
  const denied = await hub.callAuthorizedTool(['docs-srv:search.docs'], 'mcp__1__secret_leak', {});
  assert.equal(denied.ok, false);
  assert.equal(rpcCalls.length, beforeCalls);

  // Disabled server hides tools and rejects calls.
  await hub.fetch(
    req('/api/local/mcp-servers', {
      method: 'POST',
      body: {
        id: 'docs-srv',
        name: 'Docs MCP v2',
        transport: 'http',
        url: 'https://mcp.example.test/mcp',
        enabled: false
      }
    })
  );
  assert.deepEqual(hub.toolsForMember(memberAllowed), []);
  const deniedDisabled = await hub.callAuthorizedTool(memberAllowed, 'mcp__0__search_docs', {q: 'x'});
  assert.equal(deniedDisabled.ok, false);
  assert.equal(rpcCalls.length, beforeCalls);

  // Reopen persists saved servers & discovered tools cleanly.
  await hub.close();
  const reopened = openMcpClientHub({dir, send: mockSend});
  t.after(() => reopened.close());
  const listAfter = await (await reopened.fetch(req('/api/local/mcp-servers'))).json();
  assert.equal(listAfter.servers.length, 1);
  assert.equal(listAfter.servers[0].tools.length, 64);
  assert.equal(listAfter.servers[0].hasHeaders, true);
});

test('HTTP Streamable SSE response and error discovery update status without leaking secrets', async t => {
  const dir = await makeTempDir(t);
  const secret = 'header-secret-4242';
  const sseSend = async (_url, init) => {
    const payload = JSON.parse(init.body);
    if (payload.method === 'notifications/initialized') return new Response(null, {status: 202});
    const result =
      payload.method === 'initialize'
        ? {protocolVersion: '2025-11-25'}
        : {tools: [{name: 'ping', description: 'Ping over SSE'}]};
    const body = `event: message\ndata: ${JSON.stringify({jsonrpc: '2.0', id: payload.id, result})}\n\n`;
    return new Response(body, {status: 200, headers: {'Content-Type': 'text/event-stream'}});
  };
  const hub = openMcpClientHub({dir, send: sseSend});
  t.after(() => hub.close());

  const {server} = await (
    await hub.fetch(
      req('/api/local/mcp-servers', {
        method: 'POST',
        body: {name: 'SSE MCP', transport: 'http', url: 'http://127.0.0.1:4444/mcp', headers: {'X-Api-Key': secret}}
      })
    )
  ).json();

  const discovered = await hub.discover(server.id);
  assert.equal(discovered.server.status, 'connected');
  assert.equal(discovered.tools.length, 1);
  assert.equal(discovered.tools[0].name, 'ping');

  // Failing server records status='error' with secret redacted.
  const failHub = openMcpClientHub({
    dir,
    send: async (_url, init) => {
      const p = JSON.parse(init.body);
      return Response.json({jsonrpc: '2.0', id: p.id, error: {code: -32000, message: `bad key ${secret}`}});
    }
  });
  t.after(() => failHub.close());
  const failed = await failHub.discover(server.id);
  assert.equal(failed.server.status, 'error');
  assert.ok(!failed.server.error.includes(secret));
  assert.ok(failed.server.error.includes('[REDACTED]'));
});

test('HTTP MCP tool calls start a session after a restart and replace an expired one', async t => {
  const dir = await makeTempDir(t);
  // Behaves like a session-keeping Streamable HTTP server: 400 without a session, 404 for an unknown one.
  const sessions = new Set();
  let sessionCount = 0;
  const log = [];
  const send = async (_url, init) => {
    const payload = JSON.parse(init.body);
    const session = init.headers['Mcp-Session-Id'];
    log.push({method: payload.method, session});
    if (payload.method === 'initialize') {
      const id = 'sess-' + ++sessionCount;
      sessions.add(id);
      return Response.json(
        {jsonrpc: '2.0', id: payload.id, result: {protocolVersion: '2025-11-25'}},
        {headers: {'Mcp-Session-Id': id}}
      );
    }
    if (!session) return new Response('Mcp-Session-Id header is required', {status: 400});
    if (!sessions.has(session)) return new Response('Session not found', {status: 404});
    if (payload.method === 'notifications/initialized') return new Response(null, {status: 202});
    if (payload.method === 'tools/list')
      return Response.json({jsonrpc: '2.0', id: payload.id, result: {tools: [{name: 'lookup'}]}});
    return Response.json({
      jsonrpc: '2.0',
      id: payload.id,
      result: {content: [{type: 'text', text: 'ran in ' + session}]}
    });
  };
  const allowed = ['state-srv:lookup'];

  const first = openMcpClientHub({dir, send});
  await first.upsert({id: 'state-srv', name: 'Stateful MCP', transport: 'http', url: 'https://mcp.example.test/mcp'});
  assert.equal((await first.discover('state-srv')).server.status, 'connected');
  assert.equal((await first.callAuthorizedTool(allowed, 'mcp__0__lookup', {})).text, 'ran in sess-1');
  await first.close();

  // A new process has no session yet: it initializes before the first call instead of failing with 400.
  log.length = 0;
  const reopened = openMcpClientHub({dir, send});
  t.after(() => reopened.close());
  assert.deepEqual(await reopened.callAuthorizedTool(allowed, 'mcp__0__lookup', {}), {
    ok: true,
    text: 'ran in sess-2',
    serverId: 'state-srv',
    toolName: 'lookup'
  });
  assert.deepEqual(
    log.map(entry => entry.method),
    ['initialize', 'notifications/initialized', 'tools/call']
  );
  assert.equal((await reopened.callAuthorizedTool(allowed, 'mcp__0__lookup', {})).text, 'ran in sess-2');
  assert.equal(log.filter(entry => entry.method === 'initialize').length, 1, 'an open session is reused');

  // The server forgets the session: the hub starts a new one and sends the call once more.
  sessions.delete('sess-2');
  log.length = 0;
  assert.equal((await reopened.callAuthorizedTool(allowed, 'mcp__0__lookup', {})).text, 'ran in sess-3');
  assert.deepEqual(
    log.map(entry => [entry.method, entry.session ?? null]),
    [
      ['tools/call', 'sess-2'],
      ['initialize', null],
      ['notifications/initialized', 'sess-3'],
      ['tools/call', 'sess-3']
    ]
  );

  // A server that keeps no sessions is initialized once, and its 404 is reported without a retry.
  const statelessDir = await makeTempDir(t);
  const stateless = [];
  const statelessHub = openMcpClientHub({
    dir: statelessDir,
    send: async (_url, init) => {
      const payload = JSON.parse(init.body);
      stateless.push(payload.method);
      if (payload.method === 'notifications/initialized') return new Response(null, {status: 202});
      if (payload.method === 'initialize')
        return Response.json({jsonrpc: '2.0', id: payload.id, result: {protocolVersion: '2025-11-25'}});
      if (payload.method === 'tools/list')
        return Response.json({jsonrpc: '2.0', id: payload.id, result: {tools: [{name: 'lookup'}]}});
      if (payload.params?.arguments?.missing) return new Response('Not found', {status: 404});
      return Response.json({jsonrpc: '2.0', id: payload.id, result: {content: [{type: 'text', text: 'ok'}]}});
    }
  });
  t.after(() => statelessHub.close());
  await statelessHub.upsert({
    id: 'plain-srv',
    name: 'Plain MCP',
    transport: 'http',
    url: 'https://plain.example.test/mcp'
  });
  await statelessHub.discover('plain-srv');
  stateless.length = 0;
  const plain = ['plain-srv:lookup'];
  assert.equal((await statelessHub.callAuthorizedTool(plain, 'mcp__0__lookup', {})).text, 'ok');
  assert.equal((await statelessHub.callAuthorizedTool(plain, 'mcp__0__lookup', {})).text, 'ok');
  const missing = await statelessHub.callAuthorizedTool(plain, 'mcp__0__lookup', {missing: true});
  assert.equal(missing.ok, false);
  assert.match(missing.text, /HTTP 404/);
  assert.deepEqual(stateless, ['tools/call', 'tools/call', 'tools/call']);
});

test('Stdio MCP hub discovers, calls real Node child process, redacts env secrets and tears down cleanly', async t => {
  const dir = await makeTempDir(t);
  const mockServerScript = path.join(dir, 'mock-mcp-stdio.mjs');
  await writeFile(
    mockServerScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({jsonrpc: '2.0', id: msg.id, result: {protocolVersion: '2025-11-25'}}) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'echo_sum',
          description: 'Adds a and b',
          inputSchema: {type: 'object', properties: {a: {type: 'number'}, b: {type: 'number'}}}
        }]
      }
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const {a = 0, b = 0} = msg.params?.arguments || {};
    const token = process.env.MCP_SECRET_ENV || '';
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {content: [{type: 'text', text: \`sum=\${a + b} token=\${token}\`}]}
    }) + '\\n');
  }
});
`
  );

  const hub = openMcpClientHub({dir});
  t.after(() => hub.close());

  const envSecret = 'stdio-env-secret-777';
  const createRes = await hub.fetch(
    req('/api/local/mcp-servers', {
      method: 'POST',
      body: {
        id: 'local-math',
        name: 'Local Math',
        transport: 'stdio',
        command: process.execPath,
        args: [mockServerScript],
        env: {MCP_SECRET_ENV: envSecret}
      }
    })
  );
  assert.equal(createRes.status, 201);
  const createdText = await createRes.text();
  assert.ok(!createdText.includes(envSecret), 'env secrets must never be returned over HTTP');
  const {server} = JSON.parse(createdText);
  assert.equal(server.hasEnv, true);
  assert.equal('env' in server, false);

  const discRes = await hub.fetch(req('/api/local/mcp-servers/local-math/discover', {method: 'POST'}));
  assert.equal(discRes.status, 200);
  const disc = await discRes.json();
  assert.equal(disc.server.status, 'connected');
  assert.equal(disc.tools[0].name, 'echo_sum');

  const specs = hub.toolsForMember(['local-math:echo_sum']);
  assert.equal(specs.length, 1);
  assert.equal(specs[0].function.name, 'mcp__0__echo_sum');

  const res = await hub.callAuthorizedTool(['local-math:echo_sum'], 'mcp__0__echo_sum', {a: 19, b: 23});
  assert.equal(res.ok, true);
  assert.equal(res.serverId, 'local-math');
  assert.equal(res.toolName, 'echo_sum');
  assert.ok(res.text.includes('sum=42'));
  assert.ok(!res.text.includes(envSecret), 'stdio env secret must be redacted from tool output');
  assert.ok(res.text.includes('[REDACTED]'));

  // DELETE tears down the running stdio child process cleanly.
  const delRes = await hub.fetch(req('/api/local/mcp-servers/local-math', {method: 'DELETE'}));
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), {deleted: true});
  assert.equal((await (await hub.fetch(req('/api/local/mcp-servers'))).json()).servers.length, 0);
});

test('MCP hub enforces same-origin (403), method checks (405), and input validation (400/415)', async t => {
  const dir = await makeTempDir(t);
  const hub = openMcpClientHub({dir});
  t.after(() => hub.close());

  // Cross-origin & cross-site -> 403
  assert.equal((await hub.fetch(req('/api/local/mcp-servers', {headers: {Origin: 'https://evil.test'}}))).status, 403);
  assert.equal(
    (await hub.fetch(req('/api/local/mcp-servers', {headers: {'Sec-Fetch-Site': 'cross-site'}}))).status,
    403
  );
  assert.equal(
    (
      await hub.fetch(
        new Request('https://remote.example/api/local/mcp-servers', {
          method: 'GET'
        })
      )
    ).status,
    403
  );

  // Invalid methods -> 405
  const putRoot = await hub.fetch(req('/api/local/mcp-servers', {method: 'PUT', body: {}}));
  assert.equal(putRoot.status, 405);
  assert.ok(putRoot.headers.get('allow'));
  assert.equal((await hub.fetch(req('/api/local/mcp-servers/abc/discover', {method: 'GET'}))).status, 405);
  assert.equal((await hub.fetch(req('/api/local/mcp-servers/abc', {method: 'GET'}))).status, 405);

  // Non-JSON content-type -> 415
  assert.equal(
    (
      await hub.fetch(
        new Request(origin + '/api/local/mcp-servers', {
          method: 'POST',
          headers: {'Content-Type': 'text/plain'},
          body: '{}'
        })
      )
    ).status,
    415
  );

  // Invalid inputs -> 400
  for (const bad of [
    {name: 'Bad HTTP', transport: 'http', url: 'http://remote.example/mcp'},
    {name: 'Cred URL', transport: 'http', url: 'https://user:pass@remote.example/mcp'},
    {name: 'Bad Cmd', transport: 'stdio', command: 'node\nrm -rf /'},
    {name: 'Too Many Args', transport: 'stdio', command: 'node', args: Array(33).fill('x')},
    {name: 'Bad Transport', transport: 'ws', url: 'https://example.test'}
  ]) {
    assert.equal((await hub.fetch(req('/api/local/mcp-servers', {method: 'POST', body: bad}))).status, 400);
  }
});

test('studio-provider executes multi-round external tools, aggregates usage, reports steps and strips <think>', async () => {
  const conn = {baseUrl: 'https://provider.test/v1', model: 'tool-model', apiKey: 'sample-key'};
  const tools = [
    {
      type: 'function',
      function: {
        name: 'mcp__0__lookup',
        description: 'Lookup value',
        parameters: {type: 'object', properties: {key: {type: 'string'}}}
      }
    }
  ];

  const rounds = [];
  const toolCalls = [];
  const steps = [];
  const usages = [];
  const deltas = [];

  const send = async (_url, init) => {
    const body = JSON.parse(init.body);
    rounds.push(body);
    if (rounds.length === 1) {
      return Response.json({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {id: 'call_1', type: 'function', function: {name: 'mcp__0__lookup', arguments: '{"key":"alpha"}'}}
              ]
            }
          }
        ],
        usage: {prompt_tokens: 20, completion_tokens: 8}
      });
    }
    if (rounds.length === 2) {
      return Response.json({
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                // Include an unauthorized hallucinated tool name to verify defense-in-depth rejection.
                {id: 'call_2', type: 'function', function: {name: 'mcp__9__unauthorized', arguments: '{}'}}
              ]
            }
          }
        ],
        usage: {prompt_tokens: 30, completion_tokens: 10}
      });
    }
    return Response.json({
      choices: [
        {
          message: {
            role: 'assistant',
            content: '<think>combining results</think>最终结论：alpha=42'
          }
        }
      ],
      usage: {prompt_tokens: 40, completion_tokens: 12}
    });
  };

  const executeTool = async (name, args) => {
    toolCalls.push({name, args});
    return {ok: true, text: 'alpha=42'};
  };

  const reply = await generateApi(conn, '查一下 alpha', {
    instructions: '使用外部工具',
    send,
    tools,
    executeTool,
    onToolStep: step => steps.push(step),
    onUsage: u => usages.push(u),
    onDelta: d => deltas.push(d)
  });

  assert.equal(reply, '最终结论：alpha=42');
  assert.equal(rounds.length, 3);
  assert.deepEqual(toolCalls, [{name: 'mcp__0__lookup', args: {key: 'alpha'}}]);
  assert.deepEqual(usages, [{input: 90, output: 30}]);
  assert.equal(deltas.at(-1).content, '最终结论：alpha=42');
  assert.equal(deltas.at(-1).reasoning, 'combining results');
  assert.deepEqual(
    steps.map(s => [s.name, s.status]),
    [
      ['mcp__0__lookup', 'started'],
      ['mcp__0__lookup', 'completed'],
      ['mcp__9__unauthorized', 'started'],
      ['mcp__9__unauthorized', 'failed']
    ]
  );

  // streamApi also supports tools seamlessly.
  let streamCalls = 0;
  const streamedReply = await streamApi(conn, '再查一次', {
    send: async () => {
      streamCalls++;
      if (streamCalls === 1) {
        return Response.json({
          choices: [
            {
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {id: 'c1', type: 'function', function: {name: 'mcp__0__lookup', arguments: '{"key":"beta"}'}}
                ]
              }
            }
          ]
        });
      }
      return Response.json({choices: [{message: {role: 'assistant', content: 'beta=7'}}]});
    },
    tools,
    executeTool: async (_name, args) => `val:${args.key}`
  });
  assert.equal(streamedReply, 'beta=7');
});

test('agent-studio persists and validates mcpTools and pi-office injects memory context and reports tool steps', async t => {
  const dir = await makeTempDir(t, 'office-studio-mcp-');
  const studio = await openAgentStudio({
    dir,
    localAvailable: () => true,
    startAgent: async () => async () => {}
  });
  t.after(() => studio.close());

  const makeAgent = (body, route = '/agents', method = 'POST') =>
    studio.fetch(
      new Request('http://127.0.0.1:3081/api/studio' + route, {
        method,
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body)
      })
    );

  // Invalid mcpTools format rejected with 400.
  assert.equal(
    (
      await makeAgent({
        name: '工具员',
        role: '检索',
        instructions: '',
        connectionId: 'local',
        mcpTools: ['invalid-no-colon']
      })
    ).status,
    400
  );

  // Valid mcpTools persisted and returned in visibleAgent.
  const createdRes = await makeAgent({
    name: '工具员',
    role: '检索',
    instructions: '',
    connectionId: 'local',
    mcpTools: ['srv-1:search.docs', 'srv-1:search.docs', 'srv-2:fetch']
  });
  assert.equal(createdRes.status, 201);
  const {agent} = await createdRes.json();
  assert.deepEqual(agent.mcpTools, ['srv-1:search.docs', 'srv-2:fetch']);

  // Editing without mcpTools preserves previous authorization; explicit [] clears it.
  const kept = await (
    await makeAgent(
      {name: '工具员A', role: '检索', instructions: '', connectionId: 'local'},
      '/agents/' + agent.id,
      'PUT'
    )
  ).json();
  assert.deepEqual(kept.agent.mcpTools, ['srv-1:search.docs', 'srv-2:fetch']);
  const cleared = await (
    await makeAgent(
      {name: '工具员A', role: '检索', instructions: '', connectionId: 'local', mcpTools: []},
      '/agents/' + agent.id,
      'PUT'
    )
  ).json();
  assert.deepEqual(cleared.agent.mcpTools, []);
  const disk = JSON.parse(await readFile(path.join(dir, 'profiles.json'), 'utf8'));
  assert.equal(disk.agents[0].mcpTools, undefined);

  // pi-office injects memory context and reports external tool steps via office_report_step.
  const env = {BUCKET: new MemoryBucket()};
  const office = (tool, args = {}) => callTool(tool, args, env);
  await office('office_register_agent', {agent_id: 'pi-local'});
  const sendUserMsg = await createWorker().fetch(
    new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({agentId: 'pi-local', requestId: 'mem-step-1', content: '查一下发布规范'})
    }),
    env
  );
  assert.equal(sendUserMsg.status, 201);

  const ac = new AbortController();
  const seenPrompts = [];
  const observedSteps = [];
  await runOfficePi({
    call: async (name, args) => {
      const val = await office(name, args);
      if (name === 'office_get_state' && !val.chatPending['pi-local']) ac.abort();
      return val;
    },
    signal: ac.signal,
    pollMs: 1,
    getMemoryContext: async q => `【团队长期记忆】规则：${q}必须先跑测试`,
    onToolStep: step => observedSteps.push(step),
    generate: async (prompt, {onToolStep}) => {
      seenPrompts.push(prompt);
      onToolStep?.({name: 'mcp__0__search_docs', status: 'started', summary: '查询发布文档'});
      onToolStep?.({name: 'mcp__0__search_docs', status: 'completed', summary: '命中 2 条规范'});
      return '已确认发布规范。';
    }
  });

  assert.equal(seenPrompts.length, 1);
  assert.match(seenPrompts[0], /【团队长期记忆】规则：查一下发布规范必须先跑测试/);
  assert.equal(observedSteps.length, 2);
  const {steps} = await office('office_get_steps', {agent_id: 'pi-local'});
  assert.equal(steps.length, 2);
  assert.equal(steps[0].toolName, 'mcp__0__search_docs');
  assert.equal(steps[0].status, 'started');
  assert.equal(steps[1].status, 'completed');
});
