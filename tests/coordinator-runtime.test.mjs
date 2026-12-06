import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCoordinatorRuntime, validateCoordinatorCheck} from '../scripts/coordinator-runtime.mjs';
import {checkCoordinatorArtifact, checkCoordinatorLink} from '../scripts/coordinator-checks.mjs';
import {coordinatorReadiness} from '../scripts/coordinator-engine.mjs';

const local = {
  baseUrl: 'http://127.0.0.1:6099/v1',
  model: 'office-runtime-random',
  modelName: 'Office-9B-Q4_K_M',
  apiKey: 'local-fixture',
  contextWindow: 8192
};
const cloud = {baseUrl: 'https://api.example.org/v1', model: 'provider/gpt-unit-latest', apiKey: 'api-fixture'};
const roster = [
  {id: 'pi', name: 'Pi', connectionId: 'local', enabled: true, status: 'running'},
  {
    id: 'writer',
    name: 'Writer',
    connectionId: 'api',
    connection: cloud,
    status: 'running',
    instructions: 'Keep it short.'
  },
  {id: 'another-writer', name: 'Other', connectionId: 'copy', connection: {...cloud, model: 'gpt-unit-2026-12-02'}},
  {id: 'stopped', name: 'Stopped', enabled: false, connection: cloud},
  {id: 'disconnected', name: 'Offline', status: 'offline', connection: cloud},
  {id: 'external', name: 'No runtime'}
];
function fixture(answers, profiles = async () => roster) {
  const requests = [],
    ledger = [];
  const runtime = createCoordinatorRuntime({
    localModel: () => ({coordinatorConnection: local}),
    profiles,
    recordUsage: (id, usage) => ledger.push({id, ...usage}),
    send: async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({url, body, redirect: init.redirect, auth: init.headers.Authorization});
      const answer = answers.shift();
      assert.ok(answer, 'unexpected generation call');
      return Response.json({
        model: body.model,
        usage: {prompt_tokens: 90, completion_tokens: 10, total_tokens: 100},
        choices: [{message: {content: typeof answer === 'string' ? answer : answer.text}}],
        ...(typeof answer === 'object' ? answer.override : {})
      });
    }
  });
  return {runtime, requests, ledger};
}

test('Coordinator uses enabled models, bounded requests, actual usage, and an independently identified reviewer', async () => {
  const {runtime, requests, ledger} = fixture([
    '<think>private</think>\n```json\n{"tasks":[]}\n```',
    'hello after revision',
    '{"passed":true,"reason":"Yes, hello is present."}'
  ]);
  const members = await runtime.members();
  assert.deepEqual(
    members.map(m => m.id),
    ['pi', 'writer', 'another-writer']
  );
  assert.equal(members[1].modelKey, members[2].modelKey);
  assert.ok(!JSON.stringify(members).includes('api-fixture'));
  const planned = await runtime.plan({goal: 'g', budget: 10000, members, feedback: 'fix a cycle', limit: 5000});
  assert.deepEqual(planned.value, {tasks: []});
  assert.equal(planned.usage, 100);
  assert.equal(requests[0].url, cloud.baseUrl + '/chat/completions');
  assert.match(requests[0].body.messages[1].content, /fix a cycle/);
  const task = {
    title: 'write',
    acceptance_criteria: ['include hello'],
    records: [{artifact: 'old work'}, {attempt: 2}]
  };
  const work = await runtime.execute({
    goal: 'g',
    task,
    member: members[1],
    dependencies: [{id: 'a', artifact: 'background'}],
    feedback: 'specific feedback',
    limit: 2500
  });
  assert.equal(work.value, 'hello after revision');
  assert.equal(work.modelKey, 'gpt-unit');
  const prompt = requests[1].body.messages[1].content;
  assert.match(prompt, /background/);
  assert.match(prompt, /specific feedback/);
  assert.match(prompt, /old work/);
  assert.ok(
    requests[1].body.max_completion_tokens + Buffer.byteLength(JSON.stringify(requests[1].body.messages)) < 2500
  );
  task.execution_model = work.modelKey;
  await assert.rejects(
    runtime.review({goal: 'g', task, member: members[2], artifact: work.value, limit: 2500}),
    e => e.usage === 0 && /不同模型/.test(e.message)
  );
  const reviewed = await runtime.review({
    goal: 'g',
    task,
    member: members[0],
    artifact: work.value,
    checks: {passed: true},
    limit: 2500
  });
  assert.equal(reviewed.value.passed, true);
  assert.equal(reviewed.modelKey, 'office-9b');
  assert.ok(requests[2].body.max_tokens > 0);
  assert.equal(requests[2].redirect, 'manual');
  assert.deepEqual(
    ledger.map(x => x.id),
    ['writer', 'writer', 'pi']
  );
});

test('invalid, stale and unmetered completions cannot silently yield approval', async () => {
  const {runtime, requests} = fixture([
    {text: '{"passed":true,"reason":"ok"}', override: {model: 'gateway/gpt-unit-2026-11-01'}},
    'readable but not JSON',
    {text: '{"tasks":[]}', override: {usage: null}},
    {text: '{"tasks":[]}', override: {model: null}}
  ]);
  const members = await runtime.members();
  const task = {title: 'job', acceptance_criteria: ['ok'], execution_model: 'gpt-unit'};
  await assert.rejects(
    runtime.review({goal: 'g', task, member: members[0], artifact: 'a', limit: 2000}),
    e => e.usage === 100 && /同一模型/.test(e.message)
  );
  await assert.rejects(
    runtime.plan({goal: 'g', members, budget: 1e4, limit: 3500}),
    e => e.usage === 100 && /无效 JSON/.test(e.message)
  );
  await assert.rejects(
    runtime.plan({goal: 'g', members, budget: 1e4, limit: 3500}),
    e => e.usage === 3500 && e.usageEstimated
  );
  await assert.rejects(
    runtime.plan({goal: 'g', members, budget: 1e4, limit: 3500}),
    e => e.usage === 100 && /模型 ID/.test(e.message)
  );
  await assert.rejects(
    runtime.execute({task, member: members[1], goal: 'large'.repeat(500), limit: 250}),
    e => e.usage === 0 && /限额/.test(e.message)
  );
  await assert.rejects(
    runtime.execute({task, member: {...members[1], modelKey: 'obsolete-key'}, limit: 2000}),
    e => e.usage === 0
  );
  assert.equal(requests.length, 4);
});

test('program checks verify the delivered bytes, structured tests, and actual link observations', async () => {
  const value = {rows: [{passed: false}], url: 'https://example.org/report', 'a/b': {'x~': ['OK']}};
  const artifact = JSON.stringify(value),
    contacted = [];
  const task = {
    checks: [
      {type: 'json'},
      {type: 'contains', value: 'rows'},
      {type: 'json_equals', pointer: '/a~1b/x~0/0', value: 'OK'},
      {type: 'json_equals', pointer: '/rows', value: [{passed: false}]},
      {type: 'link', url: value.url}
    ]
  };
  const checked = await checkCoordinatorArtifact({task, artifact}, async url => contacted.push(url));
  assert.ok(checked.passed);
  assert.deepEqual(contacted, [value.url]);
  const mismatch = await checkCoordinatorArtifact({
    task: {checks: [{type: 'json_equals', pointer: '/rows/0/passed', value: true}]},
    artifact
  });
  assert.equal(mismatch.passed, false);
  assert.match(mismatch.reason, /\/rows\/0\/passed/);
  const invalid = await checkCoordinatorArtifact({task, artifact: 'tests passed'});
  assert.equal(invalid.passed, false);
  assert.match(invalid.reason, /JSON/);
  assert.equal(
    (
      await checkCoordinatorArtifact({task, artifact}, async () => {
        throw Error('HTTP 403');
      })
    ).passed,
    false
  );
  assert.equal(
    (
      await checkCoordinatorArtifact(
        {task: {checks: [{type: 'link', url: value.url}]}, artifact: 'no link'},
        async () => assert.fail('must not contact an unrelated link')
      )
    ).passed,
    false
  );
});

test('the plan cannot supply commands, private literal URLs or non-JSON tests', () => {
  for (const c of [
    {type: 'shell', command: 'arbitrary'},
    {type: 'contains', value: 'x', runner: 'custom'},
    {type: 'json_equals', pointer: '/bad~escape', value: true},
    ...[
      'http://example.org',
      'https://localhost/x',
      'https://127.1',
      'https://10.5.2.2/x',
      'https://169.254.169.254/x',
      'https://[::1]/',
      'https://public.example:8443/x',
      'https://x.internal/x',
      'https://user@public.example/x'
    ].map(url => ({type: 'link', url}))
  ])
    assert.throws(() => validateCoordinatorCheck(c));
});

test('links fall back to a pinned one-byte GET when HEAD is refused, close the body and revalidate redirects', async () => {
  const makeNetwork = (codes, location) => {
    const calls = [];
    let closed = 0,
      resolutions = 0;
    const io = {
      async resolveHost(host) {
        resolutions++;
        return [{address: host === 'intranet.example' ? '10.0.0.1' : '93.184.215.14', family: 4}];
      },
      connect(url, options, resolve) {
        calls.push({method: options.method, headers: options.headers, host: url.hostname});
        options.lookup(url.hostname, {all: false}, (err, address) => {
          assert.ifError(err);
          assert.equal(address, '93.184.215.14');
        });
        return {
          on() {},
          end() {
            resolve({statusCode: codes.shift(), headers: {location}, destroy: () => closed++});
          }
        };
      }
    };
    return {io, calls, closed: () => closed, resolutions: () => resolutions};
  };
  for (const code of [403, 405, 501]) {
    const net = makeNetwork([code, 206]);
    await checkCoordinatorLink('https://public.example/report', undefined, net.io);
    assert.deepEqual(
      net.calls.map(c => c.method),
      ['HEAD', 'GET']
    );
    assert.deepEqual(net.calls[1].headers, {Range: 'bytes=0-0'});
    assert.equal(net.closed(), 2);
    assert.equal(net.resolutions(), 1);
  }
  const redirect = makeNetwork([405, 302], 'https://intranet.example/private');
  await assert.rejects(checkCoordinatorLink('https://public.example/report', undefined, redirect.io), /公网 IPv4/);
  assert.equal(redirect.calls.length, 2);
  assert.equal(redirect.resolutions(), 2);
  const missing = makeNetwork([404]);
  await assert.rejects(checkCoordinatorLink('https://public.example/report', undefined, missing.io), /404/);
  assert.equal(missing.calls.length, 1);
});

test('readiness sees only enabled, connected members and counts each underlying model once', async () => {
  const empty = createCoordinatorRuntime({localModel: () => null, profiles: async () => [roster[0]]});
  assert.deepEqual(coordinatorReadiness(await empty.members()), {
    ready: false,
    models: 0,
    members: 0,
    message: '需要至少两位已连接、使用不同模型的成员：一位执行，一位独立验收。现在可用的模型：0 种。'
  });
  const cloudOnly = fixture([], async () => roster.slice(1));
  const sameModel = coordinatorReadiness(await cloudOnly.runtime.members());
  assert.deepEqual([sameModel.ready, sameModel.models, sameModel.members], [false, 1, 2]);
  // A different model on a disabled or offline member does not count.
  const other = {...cloud, model: 'other-unit'};
  const inactive = fixture([], async () => [
    roster[1],
    {id: 'disabled', name: 'Off', enabled: false, connection: other},
    {id: 'offline', name: 'Away', status: 'offline', connection: other}
  ]);
  const waiting = coordinatorReadiness(await inactive.runtime.members());
  assert.deepEqual([waiting.ready, waiting.models], [false, 1]);
  const ready = coordinatorReadiness(await fixture([]).runtime.members());
  assert.deepEqual([ready.ready, ready.models, ready.members], [true, 2, 3]);
});

test('runtime exposes member kind/capabilities/reviewable and dispatches text, project, mcp, and auto_project_test', async () => {
  const projectCalls = [];
  const mcpCalls = [];
  const testRuns = [];
  const requests = [];
  const ledger = [];
  const now = Date.now();
  const runtime = createCoordinatorRuntime({
    localModel: () => ({coordinatorConnection: local}),
    profiles: async () => roster,
    externalMembers: async () => [
      {id: 'hermes', name: 'Hermes', role: '研究员', lastSeen: now},
      {id: 'writer', name: 'Duplicate Studio', lastSeen: now},
      {id: 'disabled-ext', name: 'Disabled', managedDisabled: true, lastSeen: now},
      {id: 'offline-ext', name: 'Offline', lastSeen: now - 600000}
    ],
    recordUsage: (id, usage) => ledger.push({id, ...usage}),
    executeProject: async args => {
      projectCalls.push(args);
      return {value: 'project diff artifact', usage: 42, modelKey: args.key};
    },
    executeMcp: async args => {
      mcpCalls.push(args);
      return {value: 'mcp result artifact', usage: 1, modelKey: args.member.modelKey};
    },
    runProjectTest: async projectPath => {
      testRuns.push(projectPath);
      return {passed: true, exitCode: 0, status: 'passed', output: 'ok', reason: 'npm test 通过（退出码 0）。'};
    },
    send: async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      const reply = requests.length === 1 ? '{"tasks":[]}' : 'plain text deliverable';
      return Response.json({
        model: body.model,
        usage: {prompt_tokens: 80, completion_tokens: 20, total_tokens: 100},
        choices: [{message: {content: reply}}]
      });
    }
  });

  const members = await runtime.members();
  assert.deepEqual(
    members.map(m => ({id: m.id, kind: m.kind, capabilities: m.capabilities, reviewable: m.reviewable})),
    [
      {id: 'pi', kind: 'pi', capabilities: ['text', 'project'], reviewable: true},
      {id: 'writer', kind: 'api', capabilities: ['text', 'project'], reviewable: true},
      {id: 'another-writer', kind: 'api', capabilities: ['text', 'project'], reviewable: true},
      {id: 'hermes', kind: 'external', capabilities: ['mcp'], reviewable: false}
    ]
  );
  assert.equal(members[3].modelKey, 'external:hermes');
  assert.equal(members[3].local, false);

  // Plan includes project_path and external member in payload, and system prompt describes project/mcp modes
  await runtime.plan({
    goal: 'deliver feature',
    budget: 12000,
    members,
    project_path: '/tmp/workspace/app',
    limit: 5000
  });
  const planSystem = requests[0].messages[0].content;
  const planPayload = JSON.parse(requests[0].messages[1].content);
  assert.match(planSystem, /"mode":"project"/);
  assert.match(planSystem, /"mode":"mcp"/);
  assert.match(planSystem, /auto_project_test/);
  assert.equal(planPayload.project_path, '/tmp/workspace/app');
  assert.ok(planPayload.members.some(m => m.id === 'hermes' && m.kind === 'external'));

  // Text mode uses standard /chat/completions path
  const textRes = await runtime.execute({
    goal: 'g',
    task: {title: 'draft', mode: 'text', acceptance_criteria: ['write']},
    member: members[1],
    limit: 3000
  });
  assert.equal(textRes.value, 'plain text deliverable');
  assert.equal(requests.length, 2);

  // Project mode resolves live connection/profile entry and delegates to executeProject
  const projRes = await runtime.execute({
    goal: 'g',
    task: {id: 'p1', title: 'edit code', mode: 'project', acceptance_criteria: ['fix bug']},
    member: members[1],
    project_path: '/tmp/workspace/app',
    project_identity: '1:2',
    limit: 3000
  });
  assert.equal(projRes.value, 'project diff artifact');
  assert.equal(projectCalls.length, 1);
  assert.equal(projectCalls[0].connection.baseUrl, cloud.baseUrl);
  assert.equal(projectCalls[0].profile.id, 'writer');
  assert.equal(typeof projectCalls[0].recordUsage, 'function');

  // Stale modelKey rejected before calling executeProject
  await assert.rejects(
    runtime.execute({
      goal: 'g',
      task: {id: 'p2', title: 'stale', mode: 'project', acceptance_criteria: ['fix']},
      member: {...members[1], modelKey: 'outdated-model'},
      limit: 3000
    }),
    err => err.usage === 0 && /变更或不可用/.test(err.message)
  );

  // MCP mode delegates to executeMcp for live external member and rejects offline external member
  const mcpRes = await runtime.execute({
    goal: 'g',
    task: {id: 'm1', title: 'external research', mode: 'mcp', acceptance_criteria: ['summarize']},
    member: members[3],
    limit: 3000
  });
  assert.equal(mcpRes.value, 'mcp result artifact');
  assert.equal(mcpRes.modelKey, 'external:hermes');
  assert.equal(mcpCalls.length, 1);
  assert.equal(mcpCalls[0].member.id, 'hermes');

  await assert.rejects(
    runtime.execute({
      goal: 'g',
      task: {id: 'm2', title: 'missing ext', mode: 'mcp', acceptance_criteria: ['summarize']},
      member: {id: 'offline-ext', modelKey: 'external:offline-ext', kind: 'external'},
      limit: 3000
    }),
    err => err.usage === 0 && /离线或不可用/.test(err.message)
  );

  // runtime.check forwards projectPath and runProjectTest for auto_project_test
  const checked = await runtime.check({
    task: {checks: [{type: 'auto_project_test'}]},
    artifact: 'diff summary',
    projectPath: '/tmp/workspace/app'
  });
  assert.equal(checked.passed, true);
  assert.deepEqual(testRuns, ['/tmp/workspace/app']);
});
