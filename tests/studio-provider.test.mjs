import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearStreamOptionsCache,
  createThinkParser,
  generateApi,
  listApiModels,
  ModelServiceError,
  streamApi,
  stripThinking,
  validateBaseUrl
} from '../scripts/studio-provider.mjs';
import {providerFor, providerGroups, providers} from '../public/model-providers.js';

const connection = {baseUrl: 'https://provider.test/v1/', model: 'custom-model', apiKey: 'sample-test-credential'};
const ok = () => Response.json({choices: [{message: {content: ' 收到。 ', reasoning_content: 'internal'}}]});

test('accepts compatible provider bases or full endpoints and rejects credential-bearing or insecure remote URLs', () => {
  assert.equal(validateBaseUrl('https://api.deepseek.com/'), 'https://api.deepseek.com');
  assert.equal(validateBaseUrl(' https://api.openai.com/v1/chat/completions/ '), 'https://api.openai.com/v1');
  assert.equal(validateBaseUrl('http://[::1]:8098/v1'), 'http://[::1]:8098/v1');
  assert.equal(validateBaseUrl('https://chat/completions'), 'https://chat/completions');
  for (const url of [
    'http://example.test',
    'ftp://127.0.0.1',
    'http://127.0.0.1.test',
    'https://x:y@foo.test',
    'https://example.test/?key=abc',
    'https://example.test/#foo',
    'https://exa\nmple.test'
  ])
    assert.throws(() => validateBaseUrl(url), /HTTPS/);
});

test('sends the selected model, instructions, user prompt and key to one provider and extracts only assistant text', async () => {
  const answer = await generateApi(connection, 'draft', {
    instructions: 'be concise',
    send: async (url, request) => {
      assert.equal(url, 'https://provider.test/v1/chat/completions');
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'manual');
      assert.deepEqual(request.headers, {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer sample-test-credential'
      });
      assert.deepEqual(JSON.parse(request.body), {
        model: 'custom-model',
        messages: [
          {role: 'system', content: 'be concise'},
          {role: 'user', content: 'draft'}
        ],
        stream: false
      });
      return ok();
    }
  });
  assert.equal(answer, '收到。');
  await generateApi({...connection, apiKey: ''}, 'local chat', {
    send: async (url, request) => {
      assert.ok(!('Authorization' in request.headers));
      return ok();
    }
  });
});

test('hides upstream diagnostics and keys, rejects redirects, oversized replies and malformed completions', async () => {
  for (const status of [307, 401, 402, 403, 429, 500]) {
    let calls = 0;
    await assert.rejects(
      generateApi(connection, 'hi', {
        send: async () => {
          calls++;
          return new Response(connection.apiKey, {status, headers: {location: 'https://other.test'}});
        }
      }),
      err => err.message.includes(String(status)) && !err.message.includes(connection.apiKey)
    );
    assert.equal(calls, 1);
  }
  for (const response of [
    new Response(connection.apiKey),
    Response.json({choices: [{message: {content: null, reasoning_content: connection.apiKey}}]}),
    new Response(new Uint8Array(1024 * 1024 + 1)),
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error(connection.apiKey));
        }
      })
    )
  ]) {
    await assert.rejects(
      generateApi(connection, 'hi', {send: async () => response}),
      e => !e.message.includes(connection.apiKey)
    );
  }
  await assert.rejects(
    generateApi(connection, 'hi', {signal: AbortSignal.abort(), send: () => assert.fail('already aborted')}),
    {name: 'AbortError'}
  );
});

test('model discovery authenticates a single GET, limits the catalog and exposes only usable unique IDs', async () => {
  const models = await listApiModels(connection, {
    send: async (url, req) => {
      assert.equal(url, 'https://provider.test/v1/models');
      assert.equal(req.method, 'GET');
      assert.equal(req.body, undefined);
      assert.equal(req.redirect, 'manual');
      assert.equal(req.headers.Authorization, 'Bearer ' + connection.apiKey);
      const data = [
        {id: 42},
        {id: 'b'},
        {id: 'b'},
        {id: 'long'.repeat(100)},
        {id: '\n'},
        {id: connection.apiKey},
        {id: ' c '}
      ];
      for (let i = 0; i < 1100; i++) data.push({id: 'm' + i});
      return Response.json({data});
    }
  });
  assert.deepEqual(models.slice(0, 3), ['b', 'c', 'm0']);
  assert.equal(models.length, 1000);
  for (const bad of [
    Response.json({error: connection.apiKey}),
    new Response(new Uint8Array(4 * 1024 * 1024 + 1)),
    new Response(connection.apiKey, {status: 307, headers: {location: 'https://other.test'}})
  ])
    await assert.rejects(
      listApiModels(connection, {send: async () => bad}),
      e => !e.message.includes(connection.apiKey)
    );
});

test('model discovery keeps chat models from mixed gateway catalogs and accepts large ones', async () => {
  const gateway = [
    {id: 'glm-chat', type: 'chat', api: {'chat-completions': {}}},
    {id: 'gpt-responses', type: 'chat', api: {responses: {}}},
    {id: 'claude-messages', type: 'chat', api: {messages: {}}},
    {id: 'both', api: {responses: {}, 'chat-completions': {}}},
    {id: 'embedder', type: 'embedding', api: {embeddings: {}}},
    {id: 'painter', type: 'Image'},
    {id: 'plain', object: 'model', owned_by: 'library'}
  ];
  // OpenRouter-sized catalogs (descriptions and pricing for every model) stay readable.
  const padding = 'x'.repeat(2 * 1024 * 1024);
  const models = await listApiModels(connection, {
    send: async () => Response.json({data: [...gateway, {id: 'padded', description: padding}]})
  });
  assert.deepEqual(models, ['glm-chat', 'both', 'plain', 'padded']);
  const refused = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(
    listApiModels({baseUrl: 'http://127.0.0.1:11434/v1'}, {send: refused}),
    /连不上本机 127\.0\.0\.1:11434 上的模型服务/
  );
  await assert.rejects(listApiModels(connection, {send: refused}), /请检查 API 地址和网络/);
  for (const status of [404, 405])
    await assert.rejects(
      listApiModels(connection, {send: async () => new Response('', {status})}),
      e => e.message.includes('没有提供模型列表') && e.message.includes('手动填写模型 ID')
    );
});

test('every studio preset is a stored-form compatible address with its own docs', () => {
  const ids = new Set();
  const addresses = new Set();
  const groups = new Set(providerGroups.map(([group]) => group));
  for (const preset of providers) {
    assert.ok(!ids.has(preset.id), 'duplicate preset ' + preset.id);
    ids.add(preset.id);
    assert.ok(groups.has(preset.group), preset.id + ' has a known group');
    assert.ok(preset.label);
    if (preset.id === 'custom') continue;
    assert.ok(preset.name, preset.id + ' names the connection');
    // The office stores normalized addresses, so a saved connection maps back to its preset.
    for (const address of [preset.baseUrl, ...(preset.aliases || [])]) {
      assert.equal(validateBaseUrl(address), address);
      assert.ok(!addresses.has(address), 'shared address ' + address);
      addresses.add(address);
      assert.equal(providerFor(address), preset);
    }
    assert.match(preset.docs, /^https:\/\//);
    const local = ['127.0.0.1', 'localhost'].includes(new URL(preset.baseUrl).hostname);
    assert.equal(Boolean(preset.keyless), local, preset.id + ': only loopback services skip the key');
    assert.equal(preset.group === 'local', local);
  }
  for (const id of ['openai', 'opencode', 'moonshot', 'moonshot-global', 'qwen', 'zhipu', 'ollama'])
    assert.ok(ids.has(id), id);
  assert.equal(providerFor('https://opencode.ai/zen/v1').id, 'opencode');
  assert.equal(providerFor('https://models.example/v1').id, 'custom');
});

test('generation reports the tokens the service counted, in either naming', async () => {
  const seen = [];
  const reply = usage => async () => Response.json({choices: [{message: {content: '好的'}}], ...(usage && {usage})});
  await generateApi(connection, 'hi', {
    send: reply({prompt_tokens: 11, completion_tokens: 4}),
    onUsage: u => seen.push(u)
  });
  await generateApi(connection, 'hi', {send: reply({input_tokens: 7, output_tokens: 2}), onUsage: u => seen.push(u)});
  await generateApi(connection, 'hi', {send: reply(null), onUsage: u => seen.push(u)});
  await generateApi(connection, 'hi', {send: reply({prompt_tokens: 'many'}), onUsage: u => seen.push(u)});
  assert.deepEqual(seen, [
    {input: 11, output: 4},
    {input: 7, output: 2}
  ]);
});

function sseResponse(chunks, {status = 200, headers = {}} = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    }
  });
  return new Response(body, {status, headers: {'Content-Type': 'text/event-stream; charset=utf-8', ...headers}});
}

function sseFrame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

test('createThinkParser and stripThinking handle case-insensitivity, multiple blocks, partial tags and unclosed blocks', () => {
  const parser = createThinkParser();
  const pieces = ['Hi <Th', 'inK>step 1</tHi', 'nk> mid <THINK>step 2', '</think> end <th'];
  let content = '';
  let reasoning = '';
  for (const piece of pieces) {
    const out = parser.push(piece);
    content += out.contentDelta;
    reasoning += out.reasoningDelta;
  }
  const tail = parser.flush();
  content += tail.contentDelta;
  reasoning += tail.reasoningDelta;
  assert.equal(content, 'Hi  mid  end <th');
  assert.equal(reasoning, 'step 1step 2');
  assert.equal(tail.unclosed, false);

  // Character-by-character streaming with false tag starts and Turkish dotted I (length-changing lowercase).
  const charParser = createThinkParser();
  const sample = 'İ 1 < 2 <thinking>keep</thinking> <think>inner </thing> ok</think> done';
  let c2 = '';
  let r2 = '';
  for (const ch of sample) {
    const out = charParser.push(ch);
    c2 += out.contentDelta;
    r2 += out.reasoningDelta;
  }
  const end2 = charParser.flush();
  assert.equal(c2 + end2.contentDelta, 'İ 1 < 2 <thinking>keep</thinking>  done');
  assert.equal(r2 + end2.reasoningDelta, 'inner </thing> ok');
  assert.equal(end2.unclosed, false);

  // Unclosed <think> ending on a partial closing tag fragment.
  const unclosedParser = createThinkParser();
  const u1 = unclosedParser.push('<think>secret</thi');
  const u2 = unclosedParser.flush();
  assert.equal(u1.contentDelta + u2.contentDelta, '');
  assert.equal(u1.reasoningDelta + u2.reasoningDelta, 'secret</thi');
  assert.equal(u2.unclosed, true);

  // stripThinking convenience helper.
  assert.deepEqual(stripThinking('<THINK>plan</think>\n\nFinal answer '), {
    content: 'Final answer',
    reasoning: 'plan',
    unclosed: false
  });
  assert.deepEqual(stripThinking('<think>only thinking'), {
    content: '',
    reasoning: 'only thinking',
    unclosed: true
  });
  assert.deepEqual(stripThinking(''), {content: '', reasoning: '', unclosed: false});
});

test('streamApi streams SSE deltas, reports usage, handles CRLF, partial lines and split UTF-8 bytes', async () => {
  clearStreamOptionsCache();
  const fullStream = [
    ': OPENROUTER PROCESSING\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"，世界！"}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":15,"completion_tokens":6}}\n\n',
    'data: [DONE]\n\n'
  ].join('');
  // Slice the UTF-8 byte stream into small 5-byte chunks so multi-byte Chinese characters and SSE lines split mid-sequence.
  const rawBytes = new TextEncoder().encode(fullStream);
  const byteChunks = [];
  for (let i = 0; i < rawBytes.length; i += 5) byteChunks.push(rawBytes.slice(i, i + 5));

  const deltas = [];
  const usages = [];
  const answer = await streamApi(connection, 'hello', {
    instructions: 'be brief',
    send: async (url, req) => {
      assert.equal(url, 'https://provider.test/v1/chat/completions');
      assert.equal(req.method, 'POST');
      assert.equal(req.redirect, 'manual');
      assert.equal(req.headers.Authorization, 'Bearer sample-test-credential');
      assert.equal(req.headers['Content-Type'], 'application/json');
      assert.deepEqual(JSON.parse(req.body), {
        model: 'custom-model',
        messages: [
          {role: 'system', content: 'be brief'},
          {role: 'user', content: 'hello'}
        ],
        stream: true,
        stream_options: {include_usage: true}
      });
      return sseResponse(byteChunks);
    },
    onDelta: d => deltas.push(d),
    onUsage: u => usages.push(u)
  });

  assert.equal(answer, '你好，世界！');
  assert.deepEqual(usages, [{input: 15, output: 6}]);
  assert.deepEqual(deltas, [
    {content: '你好', reasoning: '', contentDelta: '你好', reasoningDelta: ''},
    {content: '你好，世界！', reasoning: '', contentDelta: '，世界！', reasoningDelta: ''}
  ]);
});

test('streamApi extracts reasoning_content, reasoning and split <think> tags across SSE chunks', async () => {
  clearStreamOptionsCache();
  const deltas = [];
  const answer = await streamApi(connection, 'solve', {
    send: async () =>
      sseResponse([
        sseFrame({choices: [{delta: {reasoning_content: 'first '}}]}),
        sseFrame({choices: [{delta: {reasoning: 'second '}}]}),
        sseFrame({choices: [{delta: {content: '<th'}}]}),
        sseFrame({choices: [{delta: {content: 'ink>third</thi'}}]}),
        sseFrame({choices: [{delta: {content: 'nk>\n\nAnswer'}}]}),
        sseFrame({choices: [{delta: {content: ' ready'}}]}),
        'data: [DONE]\n\n'
      ]),
    onDelta: d => deltas.push(d)
  });

  assert.equal(answer, 'Answer ready');
  assert.equal(deltas.at(-1).reasoning, 'first second third');
  assert.equal(deltas.at(-1).content, '\n\nAnswer ready');
  assert.equal(deltas.map(d => d.reasoningDelta).join(''), 'first second third');
  assert.equal(deltas.map(d => d.contentDelta).join(''), '\n\nAnswer ready');
});

test('streamApi throws ModelServiceError on unclosed <think> without visible content or empty output', async () => {
  clearStreamOptionsCache();
  await assert.rejects(
    streamApi(connection, 'think forever', {
      send: async () =>
        sseResponse([
          sseFrame({choices: [{delta: {content: '<think>still thinking...'}}]}),
          sseFrame({choices: [{delta: {content: '</thi'}}]}),
          'data: [DONE]\n\n'
        ])
    }),
    err => err instanceof ModelServiceError && !err.message.includes(connection.apiKey)
  );

  await assert.rejects(
    streamApi(connection, 'empty', {
      send: async () =>
        sseResponse([sseFrame({choices: [{delta: {content: '<think>done</think>   '}}]}), 'data: [DONE]\n\n'])
    }),
    err => err instanceof ModelServiceError
  );
});

test('streamApi retries without stream_options on HTTP 400/422 and caches incompatible origins', async () => {
  clearStreamOptionsCache();
  for (const [status, origin] of [
    [400, 'https://strict-400.test/v1'],
    [422, 'https://strict-422.test/v1']
  ]) {
    const conn = {baseUrl: origin, model: 'm', apiKey: 'k'};
    const bodies = [];
    const send = async (_url, req) => {
      const parsed = JSON.parse(req.body);
      bodies.push(parsed);
      if (parsed.stream_options) return new Response('unsupported stream_options', {status});
      return sseResponse([sseFrame({choices: [{delta: {content: 'ok'}}]}), 'data: [DONE]\n\n']);
    };

    assert.equal(await streamApi(conn, 'first', {send}), 'ok');
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[0].stream_options, {include_usage: true});
    assert.equal('stream_options' in bodies[1], false);

    // Second call to the same origin skips stream_options immediately (cached).
    assert.equal(await streamApi(conn, 'second', {send}), 'ok');
    assert.equal(bodies.length, 3);
    assert.equal('stream_options' in bodies[2], false);
  }

  // If retry also returns 400, do not poison the origin cache.
  clearStreamOptionsCache();
  const badConn = {baseUrl: 'https://bad-model.test/v1', model: 'typo', apiKey: 'k'};
  let attempts = 0;
  await assert.rejects(
    streamApi(badConn, 'hi', {
      send: async () => {
        attempts++;
        return new Response(connection.apiKey, {status: 400});
      }
    }),
    err => err instanceof ModelServiceError && err.status === 400 && !err.message.includes(connection.apiKey)
  );
  assert.equal(attempts, 2);

  let sawStreamOptions = false;
  await streamApi({...badConn, model: 'fixed'}, 'hi', {
    send: async (_url, req) => {
      sawStreamOptions = Boolean(JSON.parse(req.body).stream_options);
      return sseResponse([sseFrame({choices: [{delta: {content: 'ok'}}]}), 'data: [DONE]\n\n']);
    }
  });
  assert.equal(sawStreamOptions, true);
  clearStreamOptionsCache();
});

test('streamApi falls back cleanly when gateway returns application/json instead of SSE', async () => {
  clearStreamOptionsCache();
  const deltas = [];
  const usages = [];
  const answer = await streamApi(connection, 'hi', {
    send: async () =>
      Response.json({
        choices: [{message: {content: ' <think>plan</think>\n\n收到。 ', reasoning_content: 'pre'}}],
        usage: {prompt_tokens: 9, completion_tokens: 3}
      }),
    onDelta: d => deltas.push(d),
    onUsage: u => usages.push(u)
  });

  assert.equal(answer, '收到。');
  assert.deepEqual(usages, [{input: 9, output: 3}]);
  assert.deepEqual(deltas, [
    {content: '收到。', reasoning: 'pre\nplan', contentDelta: '收到。', reasoningDelta: 'pre\nplan'}
  ]);

  await assert.rejects(
    streamApi(connection, 'hi', {
      send: async () => Response.json({choices: [{message: {content: '<think>unclosed'}}]})
    }),
    err => err instanceof ModelServiceError
  );
});

test('streamApi enforces the 4 MiB decoded byte cap and respects AbortSignal before and during streaming', async () => {
  clearStreamOptionsCache();
  const huge = new Uint8Array(4 * 1024 * 1024 + 16).fill(97);
  await assert.rejects(
    streamApi(connection, 'big', {
      send: async () => sseResponse([huge])
    }),
    err => err instanceof ModelServiceError && err.message.includes('4 MiB')
  );

  // Already aborted before send.
  await assert.rejects(
    streamApi(connection, 'hi', {
      signal: AbortSignal.abort(),
      send: () => assert.fail('should not call send when already aborted')
    }),
    {name: 'AbortError'}
  );

  // Aborted mid-stream while waiting on the next chunk.
  const ac = new AbortController();
  const seen = [];
  let releaseSecond;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(sseFrame({choices: [{delta: {content: 'partial'}}]})));
    },
    pull() {
      return new Promise(resolve => {
        releaseSecond = resolve;
      });
    }
  });
  await assert.rejects(
    streamApi(connection, 'mid-abort', {
      signal: ac.signal,
      send: async () => new Response(body, {headers: {'Content-Type': 'text/event-stream'}}),
      onDelta: d => {
        seen.push(d.content);
        ac.abort();
      }
    }),
    {name: 'AbortError'}
  );
  releaseSecond?.();
  assert.deepEqual(seen, ['partial']);
});

test('generateApi delegates to streamApi when onDelta is provided and preserves non-streaming otherwise', async () => {
  clearStreamOptionsCache();
  const deltas = [];
  const usages = [];
  let sentBody;
  const streamed = await generateApi(connection, 'stream me', {
    instructions: 'be helpful',
    send: async (_url, req) => {
      sentBody = JSON.parse(req.body);
      return sseResponse([
        sseFrame({choices: [{delta: {content: '<think>ok</think>Hello'}}]}),
        sseFrame({choices: [{delta: {content: ' world'}}], usage: {input_tokens: 5, output_tokens: 2}}),
        'data: [DONE]\n\n'
      ]);
    },
    onDelta: d => deltas.push(d),
    onUsage: u => usages.push(u)
  });

  assert.equal(sentBody.stream, true);
  assert.deepEqual(sentBody.stream_options, {include_usage: true});
  assert.equal(streamed, 'Hello world');
  assert.deepEqual(usages, [{input: 5, output: 2}]);
  assert.equal(deltas.at(-1).reasoning, 'ok');
  assert.equal(deltas.at(-1).content, 'Hello world');
});

test('streamApi handles EOF without [DONE] or trailing newline and hides upstream errors and keys', async () => {
  clearStreamOptionsCache();
  const answer = await streamApi(connection, 'eof', {
    send: async () => sseResponse(['data: {"choices":[{"delta":{"content":"tail without newline"}}]}'])
  });
  assert.equal(answer, 'tail without newline');

  for (const status of [307, 401, 403, 429, 500]) {
    await assert.rejects(
      streamApi(connection, 'err', {
        send: async () => new Response(connection.apiKey, {status, headers: {location: 'https://other.test'}})
      }),
      err =>
        err instanceof ModelServiceError &&
        err.message.includes(String(status)) &&
        !err.message.includes(connection.apiKey)
    );
  }

  await assert.rejects(
    streamApi(connection, 'stream-err', {
      send: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error(connection.apiKey));
            }
          }),
          {headers: {'Content-Type': 'text/event-stream'}}
        )
    }),
    err => err instanceof ModelServiceError && !err.message.includes(connection.apiKey)
  );

  await assert.rejects(
    streamApi({baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama'}, 'hi', {
      send: async () => {
        throw new TypeError('fetch failed');
      }
    }),
    /连不上本机 127\.0\.0\.1:11434 上的模型服务/
  );
});
