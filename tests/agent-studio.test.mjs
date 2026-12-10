import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, readFile, rm, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {openAgentStudio} from '../scripts/agent-studio.mjs';
import {generateApi} from '../scripts/studio-provider.mjs';

const base = 'http://127.0.0.1:3081/api/studio';
const connection = {
  name: '模型服务',
  baseUrl: 'https://api.example.test/v1/',
  model: 'text-model',
  apiKey: 'test-private-bearer'
};
const agent = {name: '图书编辑', role: '编辑', instructions: '保持简洁', connectionId: 'local'};
const send = (studio, method, route = '', body, headers = {}) =>
  studio.fetch(
    new Request(base + route, {
      method,
      headers: {'Content-Type': 'application/json', ...headers},
      ...(body === undefined ? {} : {body: JSON.stringify(body)})
    })
  );
const noopRunner = async () => async () => {};
async function fixture(t, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'office-studio-test-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const studio = await openAgentStudio({dir, startAgent: noopRunner, localAvailable: () => true, ...options});
  t.after(() => studio.close());
  return {dir, studio};
}

test('Harness is a transient coding role only when both CLIs are available', async t => {
  const {studio, dir} = await fixture(t, {localAvailable: () => false, harnessAvailable: true});
  const catalog = await (await send(studio, 'GET')).json();
  const team = studio.unmanagedProjectMember('harness', []);
  assert.equal(team.kind, 'coding');
  assert.equal(team.enabled, true);
  assert.equal(team.available, false); // No default model or MCP runner.
  assert.deepEqual(catalog.codingMembers, [team]);
  assert.deepEqual(catalog.agents, []);
  assert.deepEqual(studio.coordinatorProfiles(), []);
  assert.equal(studio.unmanagedProjectMember('other', []), null);
  await studio.close();
  const reopened = await openAgentStudio({dir, localAvailable: () => false});
  t.after(() => reopened.close());
  assert.deepEqual((await (await send(reopened, 'GET')).json()).codingMembers, []);
  assert.equal(reopened.unmanagedProjectMember('harness', []), null);
});

test('an existing Harness MCP member takes precedence even when disabled', async t => {
  const {studio} = await fixture(t, {harnessAvailable: true});
  const external = {id: 'harness', name: '团队负责人'};
  for (const managedDisabled of [false, true]) {
    assert.deepEqual(studio.unmanagedProjectMember('harness', [{...external, managedDisabled}]), {
      ...external,
      kind: 'external',
      enabled: !managedDisabled,
      available: !managedDisabled
    });
  }
});

test('connection credentials persist privately, are redacted, and need reentry when origin changes', async t => {
  let tested;
  const {studio, dir} = await fixture(t, {
    testConnection: async c => {
      tested = c;
    }
  });
  const made = await send(studio, 'POST', '/connections', connection);
  assert.equal(made.status, 201);
  const view = (await made.json()).connection;
  assert.deepEqual(view, {
    id: view.id,
    name: connection.name,
    baseUrl: 'https://api.example.test/v1',
    model: connection.model,
    hasKey: true
  });
  const route = '/connections/' + view.id;
  assert.equal((await send(studio, 'PUT', route, {...connection, model: 'second', apiKey: ''})).status, 200);
  assert.equal(
    (await send(studio, 'PUT', route, {...connection, baseUrl: 'https://other.example.test', apiKey: ''})).status,
    400
  );
  assert.equal((await send(studio, 'POST', route + '/test', {})).status, 200);
  assert.equal(tested.apiKey, connection.apiKey);
  assert.equal(tested.model, 'second');
  assert.equal(tested.baseUrl, view.baseUrl);
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(path.join(dir, 'profiles.json'))).mode & 0o777, 0o600);
  assert.equal(
    JSON.parse(await readFile(path.join(dir, 'profiles.json'), 'utf8')).connections[0].apiKey,
    connection.apiKey
  );
  assert.ok(!(await (await send(studio, 'GET')).text()).includes(connection.apiKey));
});

test('concurrent agents keep independent profiles, and only the affected connection restarts its agents', async t => {
  const events = [];
  const startAgent = async (a, c) => {
    events.push(['start', a.id, a.name, c?.model]);
    return async () => events.push(['stop', a.id]);
  };
  const {studio, dir} = await fixture(t, {startAgent});
  const c = (await (await send(studio, 'POST', '/connections', connection)).json()).connection;
  const [local, remote] = await Promise.all(
    [agent, {...agent, name: '校对', connectionId: c.id}].map(
      async a => (await (await send(studio, 'POST', '/agents', a)).json()).agent
    )
  );
  assert.notEqual(local.id, remote.id);
  assert.equal((await (await send(studio, 'GET')).json()).agents.length, 2);
  await send(studio, 'PUT', '/connections/' + c.id, {...connection, model: 'edited'});
  assert.deepEqual(events.slice(2), [
    ['stop', remote.id],
    ['start', remote.id, '校对', 'edited']
  ]);
  assert.equal(
    (await (await send(studio, 'PUT', '/agents/' + local.id, {...agent, name: '主编'})).json()).agent.id,
    local.id
  );
  await studio.close();
  events.length = 0;
  const reopened = await openAgentStudio({dir, startAgent, localAvailable: () => true});
  t.after(() => reopened.close());
  await reopened.restore();
  await reopened.restore();
  assert.deepEqual(new Set(events.map(e => e[1])), new Set([local.id, remote.id]));
  assert.equal(events.length, 2);
  assert.ok(events.some(e => e[2] === '主编'));
  assert.ok(events.some(e => e[3] === 'edited'));
});

test('unavailable local runner can be repaired and unexpected exits update its status', async t => {
  let available = false,
    stopNotice;
  const {studio} = await fixture(t, {
    localAvailable: () => available,
    startAgent: async (a, c, stopped) => {
      assert.equal(c, null);
      stopNotice = stopped;
      return async () => {};
    }
  });
  const made = (await (await send(studio, 'POST', '/agents', agent)).json()).agent;
  assert.equal(made.status, 'error');
  available = true;
  await studio.restore();
  assert.equal((await (await send(studio, 'GET')).json()).agents[0].status, 'running');
  stopNotice();
  assert.equal((await (await send(studio, 'GET')).json()).agents[0].status, 'error');
  const edited = (await (await send(studio, 'PUT', '/agents/' + made.id, {...agent, instructions: '仅做校对'})).json())
    .agent;
  assert.equal(edited.status, 'running');
  assert.equal(edited.instructions, '仅做校对');
});

test('validation rejects cross-origin writes, non-JSON and oversized bodies; provider errors redact secrets', async t => {
  const {studio} = await fixture(t, {
    testConnection: async c => {
      throw new Error(c.apiKey);
    }
  });
  assert.equal((await send(studio, 'GET', '', undefined, {'Sec-Fetch-Site': 'cross-site'})).status, 403);
  assert.equal((await send(studio, 'POST', '/agents', agent, {Origin: 'null'})).status, 403);
  assert.equal((await send(studio, 'POST', '/agents', agent, {'Content-Type': 'text/plain'})).status, 415);
  assert.equal((await send(studio, 'POST', '/agents', {...agent, instructions: 'a'.repeat(40000)})).status, 413);
  assert.equal((await send(studio, 'POST', '/agents', {...agent, connectionId: 'missing'})).status, 404);
  assert.equal(
    (await send(studio, 'POST', '/connections', {...connection, baseUrl: 'http://remote.test/api'})).status,
    400
  );
  const c = (await (await send(studio, 'POST', '/connections', connection)).json()).connection;
  const failure = await send(studio, 'POST', '/connections/' + c.id + '/test', {});
  assert.equal(failure.status, 502);
  assert.ok(!(await failure.text()).includes(connection.apiKey));
});

test('office profile capacity is enforced across simultaneous creates while editing stays available', async t => {
  const {studio} = await fixture(t);
  const replies = await Promise.all(
    Array.from({length: 33}, (_, i) => send(studio, 'POST', '/agents', {...agent, name: '编辑 ' + i}))
  );
  assert.equal(replies.filter(r => r.status === 201).length, 32);
  assert.equal(replies.filter(r => r.status === 409).length, 1);
  assert.match((await replies.find(r => r.status === 409).json()).error, /最多容纳 32 位成员/);
  const saved = await (await send(studio, 'GET')).json();
  assert.equal(saved.agents.length, 32);
  assert.equal((await send(studio, 'PUT', '/agents/' + saved.agents[0].id, {...agent, name: '更新'})).status, 200);
});

test('test connection surfaces actionable sanitized HTTP status', async t => {
  const {studio} = await fixture(t, {
    testConnection: c =>
      generateApi(c, 'test', {send: async () => new Response('upstream echoed ' + c.apiKey, {status: 401})})
  });
  const c = (await (await send(studio, 'POST', '/connections', connection)).json()).connection;
  const failure = await send(studio, 'POST', '/connections/' + c.id + '/test', {});
  assert.equal(failure.status, 502);
  const {error} = await failure.json();
  assert.match(error, /401/);
  assert.match(error, /API Key/);
  assert.ok(!error.includes(connection.apiKey));
});

test('turning off a member stops the runner before updating office presence, persists across edits and restarts', async t => {
  const events = [];
  const options = {
    localAvailable: () => true,
    startAgent: async a => {
      events.push('start ' + a.id);
      return async () => events.push('stop ' + a.id);
    },
    markOffline: async id => events.push('offline ' + id)
  };
  const {dir, studio} = await fixture(t, options);
  const c = (await (await send(studio, 'POST', '/connections', connection)).json()).connection;
  const doc = {...agent, connectionId: c.id};
  const made = (await (await send(studio, 'POST', '/agents', doc)).json()).agent;
  const route = '/agents/' + made.id;
  const enabled = route + '/enabled';
  assert.equal(made.enabled, true);
  assert.equal((await send(studio, 'POST', enabled, {enabled: 'false'})).status, 400);
  const paused = (await (await send(studio, 'POST', enabled, {enabled: false})).json()).agent;
  assert.equal(paused.status, 'disabled');
  assert.equal(paused.enabled, false);
  assert.deepEqual(events, ['start ' + made.id, 'stop ' + made.id, 'offline ' + made.id]);
  await send(studio, 'POST', enabled, {enabled: false});
  await send(studio, 'PUT', route, {...doc, instructions: '保持事实准确', enabled: true});
  await send(studio, 'PUT', '/connections/' + c.id, {...connection, model: 'changed'});
  await studio.close();
  events.length = 0;
  const reopened = await openAgentStudio({dir, ...options});
  t.after(() => reopened.close());
  await reopened.restore();
  await reopened.restore();
  assert.deepEqual(events, ['offline ' + made.id]);
  const restored = (await (await send(reopened, 'GET')).json()).agents[0];
  assert.deepEqual([restored.status, restored.enabled, restored.instructions], ['disabled', false, '保持事实准确']);
  await Promise.all([1, 2].map(() => send(reopened, 'POST', enabled, {enabled: true})));
  assert.deepEqual(events, ['offline ' + made.id, 'start ' + made.id]);
  assert.equal((await (await send(reopened, 'GET')).json()).agents[0].status, 'running');
});

test('a failed presence update keeps the member disabled and retry repairs it without starting a runner', async t => {
  let fail = true,
    starts = 0;
  const {studio} = await fixture(t, {
    startAgent: async () => {
      starts++;
      return async () => {};
    },
    markOffline: async () => {
      if (fail) throw Error('disk');
    }
  });
  const made = (await (await send(studio, 'POST', '/agents', agent)).json()).agent;
  const enabled = '/agents/' + made.id + '/enabled';
  const failed = (await (await send(studio, 'POST', enabled, {enabled: false})).json()).agent;
  assert.equal(failed.status, 'error');
  assert.equal(failed.enabled, false);
  fail = false;
  const retry = (await (await send(studio, 'POST', enabled, {enabled: false})).json()).agent;
  assert.equal(retry.status, 'disabled');
  assert.equal(starts, 1);
});

test('migration makes legacy agents explicitly enabled on disk and restores them once', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'office-studio-migrate-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const file = path.join(dir, 'profiles.json');
  await writeFile(file, JSON.stringify({version: 1, agents: [{...agent, id: 'old'}], connections: []}));
  let starts = 0;
  const studio = await openAgentStudio({
    dir,
    localAvailable: () => true,
    startAgent: async a => {
      starts++;
      assert.equal(a.enabled, true);
      return async () => {};
    }
  });
  t.after(() => studio.close());
  await studio.restore();
  await studio.restore();
  assert.equal(starts, 1);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).agents[0].enabled, true);
});

test('unused connection can be removed, referenced connections are protected, and clearing a key persists', async t => {
  const {studio, dir} = await fixture(t);
  const c = (await (await send(studio, 'POST', '/connections', connection)).json()).connection;
  const route = '/connections/' + c.id;
  assert.equal((await send(studio, 'PUT', route, {...connection, clearKey: true})).status, 400);
  assert.equal((await send(studio, 'PUT', route, {...connection, apiKey: '', clearKey: 'true'})).status, 400);
  const cleared = (
    await (
      await send(studio, 'PUT', route, {...connection, apiKey: '', clearKey: true, baseUrl: 'http://localhost:8093/v1'})
    ).json()
  ).connection;
  assert.equal(cleared.hasKey, false);
  assert.ok(!(await readFile(path.join(dir, 'profiles.json'), 'utf8')).includes(connection.apiKey));
  const profile = (await (await send(studio, 'POST', '/agents', {...agent, connectionId: c.id})).json()).agent;
  assert.equal((await send(studio, 'DELETE', route)).status, 409);
  await send(studio, 'POST', '/agents/' + profile.id + '/enabled', {enabled: false});
  assert.equal((await send(studio, 'DELETE', route)).status, 409);
  await send(studio, 'PUT', '/agents/' + profile.id, agent);
  assert.equal((await send(studio, 'DELETE', route)).status, 200);
  assert.equal((await (await send(studio, 'GET')).json()).connections.length, 0);
  assert.equal((await send(studio, 'POST', route + '/test', {})).status, 404);
  assert.equal((await send(studio, 'DELETE', route)).status, 404);
});

test('model discovery keeps saved and draft credentials separate, and leaves a manual selection intact', async t => {
  const reads = [];
  const {studio} = await fixture(t, {
    listModels: async c => {
      reads.push([c.baseUrl, c.apiKey]);
      return ['a', 'b'];
    }
  });
  const c = (await (await send(studio, 'POST', '/connections', connection)).json()).connection;
  const models = '/connections/' + c.id + '/models';
  assert.deepEqual(
    await (await send(studio, 'POST', models, {baseUrl: 'https://other.test', apiKey: 'ignore'})).json(),
    {models: ['a', 'b']}
  );
  assert.equal((await send(studio, 'GET', models)).status, 405);
  assert.equal((await send(studio, 'POST', '/connections/models', {baseUrl: 'https://other.test/v1'})).status, 200);
  assert.equal((await send(studio, 'POST', '/connections/models', {baseUrl: 'http://other.test'})).status, 400);
  assert.deepEqual(reads, [
    [c.baseUrl, connection.apiKey],
    ['https://other.test/v1', '']
  ]);
  assert.deepEqual((await (await send(studio, 'GET')).json()).connections, [c]);
});

test('API members keep a running token count that survives a restart, apart from the key file', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'office-studio-usage-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const open = () => openAgentStudio({dir, startAgent: noopRunner, localAvailable: () => true});
  let studio = await open();
  const made = await (await send(studio, 'POST', '/connections', connection)).json();
  const {agent: member} = await (
    await send(studio, 'POST', '/agents', {...agent, connectionId: made.connection.id})
  ).json();
  assert.equal(member.usage, undefined);
  studio.recordUsage(member.id, {input: 120, output: 30});
  studio.recordUsage(member.id, {input: 80, output: 10});
  const listed = (await (await send(studio, 'GET')).json()).agents.find(a => a.id === member.id);
  assert.deepEqual({...listed.usage, since: 0}, {input: 200, output: 40, calls: 2, since: 0});
  await studio.close();
  // The count is written on close (and shortly after each request), never into profiles.json.
  assert.doesNotMatch(await readFile(path.join(dir, 'profiles.json'), 'utf8'), /"usage"/);
  assert.equal((await stat(path.join(dir, 'usage.json'))).mode & 0o777, 0o600);
  studio = await open();
  t.after(() => studio.close());
  const reopened = (await (await send(studio, 'GET')).json()).agents.find(a => a.id === member.id);
  assert.equal(reopened.usage.calls, 2);
  assert.equal(reopened.usage.input, 200);
});

test('the built-in Pi reports what its local model is doing', async t => {
  const {studio} = await fixture(t, {
    localAvailable: () => false,
    localStatus: () => ({state: 'failed', error: 'llama-server 已退出（1）。'})
  });
  const {builtin} = await (await send(studio, 'GET')).json();
  assert.deepEqual(builtin.local, {state: 'failed', error: 'llama-server 已退出（1）。'});
  assert.equal(builtin.status, 'offline');
});

test('a studio member keeps its look in the profile, shows it at its desk and rejects unknown choices', async t => {
  const looks = [];
  let desks = new Set();
  // Like the office: a member without a desk cannot show a look yet.
  const styleMember = async (id, appearance) => {
    if (!desks.has(id)) throw Object.assign(new Error('找不到这位成员，请让它先连接办公室。'), {status: 404});
    looks.push([id, appearance]);
    return {id, ...(appearance && {appearance})};
  };
  const startAgent = async a => {
    desks.add(a.id);
    return async () => {};
  };
  const {studio, dir} = await fixture(t, {startAgent, styleMember});
  const {agent: made} = await (await send(studio, 'POST', '/agents', agent)).json();
  const route = '/members/' + made.id + '/appearance';
  for (const [body, message] of [
    [{appearance: {hat: 'cap'}}, '外观设置包含未知项目。'],
    [{appearance: {headwear: 'helmet'}}, '请为「头饰」选择列表中的选项。'],
    [{appearance: ['cap']}, '外观设置格式不正确。'],
    [{appearance: {headwear: 'cap'}, color: '#123456'}, '外观设置包含未知项目。'],
    [{}, '请提交外观设置。']
  ]) {
    const res = await send(studio, 'PUT', route, body);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, message);
  }
  assert.equal((await send(studio, 'POST', route, {appearance: null})).status, 405);
  assert.equal(looks.length, 1, 'only the start showed the (default) look');

  const look = {headwear: 'cap', eyewear: 'round', neckwear: 'none', face: 'cocoa'};
  const expected = {headwear: 'cap', eyewear: 'round', face: 'cocoa'};
  const saved = await send(studio, 'PUT', route, {appearance: look});
  assert.equal(saved.status, 200);
  assert.deepEqual((await saved.json()).member, {id: made.id, appearance: expected});
  assert.deepEqual(looks.at(-1), [made.id, expected]);
  // Saving the rest of the profile keeps the look, and the runner restart shows it again.
  assert.equal((await send(studio, 'PUT', '/agents/' + made.id, {...agent, role: '校对'})).status, 200);
  assert.deepEqual(looks.at(-1), [made.id, expected]);
  const stored = JSON.parse(await readFile(path.join(dir, 'profiles.json'), 'utf8')).agents[0];
  assert.deepEqual(stored.appearance, expected);
  assert.equal(stored.role, '校对');

  // After a restart the profile restores the look, also on a desk the office no longer had.
  await studio.close();
  desks = new Set();
  looks.length = 0;
  const reopened = await openAgentStudio({dir, startAgent, styleMember, localAvailable: () => true});
  t.after(() => reopened.close());
  await reopened.restore();
  assert.deepEqual((await (await send(reopened, 'GET')).json()).agents[0].appearance, expected);
  assert.deepEqual(looks, [[made.id, expected]]);

  // A member that has not started yet keeps the look for later; the default look clears it.
  desks = new Set();
  assert.equal((await send(reopened, 'PUT', route, {appearance: {face: 'peach'}})).status, 200);
  assert.deepEqual((await (await send(reopened, 'GET')).json()).agents[0].appearance, {face: 'peach'});
  desks.add(made.id);
  assert.equal((await send(reopened, 'PUT', route, {appearance: {headwear: 'antenna', face: 'cream'}})).status, 200);
  assert.deepEqual(looks.at(-1), [made.id, null]);
  assert.equal((await (await send(reopened, 'GET')).json()).agents[0].appearance, undefined);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'profiles.json'), 'utf8')).agents[0].appearance, undefined);
});

test('other members save their look on the office record, and an office without it says so', async t => {
  const calls = [];
  const {studio} = await fixture(t, {
    styleMember: async (id, appearance) => {
      if (id === 'nobody') throw Object.assign(new Error('找不到这位成员，请让它先连接办公室。'), {status: 404});
      calls.push([id, appearance]);
      return {id, ...(appearance && {appearance})};
    }
  });
  const res = await send(studio, 'PUT', '/members/pi-local/appearance', {appearance: {headwear: 'crown'}});
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [['pi-local', {headwear: 'crown'}]]);
  assert.equal((await send(studio, 'PUT', '/members/nobody/appearance', {appearance: null})).status, 404);
  const {studio: plain} = await fixture(t);
  const missing = await send(plain, 'PUT', '/members/pi-local/appearance', {appearance: null});
  assert.equal(missing.status, 503);
});
