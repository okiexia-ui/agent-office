import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {validState} from '../public/data.js';
import {addTask} from '../public/task-board.js';
import {openAgentStudio} from '../scripts/agent-studio.mjs';
import {localBucket} from '../scripts/local-bucket.mjs';
import {callTool, createWorker, setManagedAgentEnabled, setOfficeMemberProfile} from '../worker/index.js';
import {MemoryBucket} from './memory-bucket.mjs';

const request = (url, method = 'GET', body) =>
  new Request('http://localhost' + url, {
    method,
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body)
  });

test('concurrent registrations take only the last slot, and 32 members can still hold 200 tasks', async () => {
  const env = {BUCKET: new MemoryBucket()};
  const worker = createWorker();
  const seed = await callTool('office_get_state', {}, env);
  seed.agents = Array.from({length: 31}, (_, n) => ({...seed.agents[0], id: 'm' + n, seatId: null}));
  const save = value => worker.fetch(request('/api/state', 'PUT', value), env);
  assert.equal((await save(seed)).status, 200);
  const attempts = await Promise.allSettled(
    ['first', 'second'].map(agent_id => callTool('office_register_agent', {agent_id}, env))
  );
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(attempts.find(result => result.status === 'rejected').reason.message, /最多容纳 32 位成员/);
  const state = await callTool('office_get_state', {}, env);
  const agentId = state.agents.at(-1).id;
  const task = addTask(state, {title: '任务', agentId}).tasks[0];
  state.tasks = Array.from({length: 200}, (_, n) => ({...task, id: 't' + n}));
  assert.ok(validState(state));
  assert.equal((await save(state)).status, 200);
  await assert.rejects(
    callTool('office_create_task', {request_id: 'extra', agent_id: agentId, title: '任务 201'}, env),
    /200/
  );
  assert.throws(() => addTask(state, {title: '任务 201', agentId}), /200/);
  const overflow = await callTool('office_get_state', {}, env);
  overflow.tasks.push({...task, id: 'extra'});
  assert.equal(validState(overflow), false);
  assert.equal((await save(overflow)).status, 400);
});

test('32 mixed members share one roster, keep their tasks on restart and reject a 33rd member', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'office-roster-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  let env, worker, studio;
  const reopen = async () => {
    await studio?.close();
    env = {BUCKET: await localBucket(dir), PI_OFFICE: true, OFFICE_LOCAL: true};
    worker = createWorker();
    studio = await openAgentStudio({
      dir: path.join(dir, 'studio'),
      localAvailable: () => false,
      registerMember: (id, profile) =>
        setManagedAgentEnabled(env, id, true, {name: profile.name, role: profile.role, model: 'Pi'})
    });
    await studio.restore();
  };
  await reopen();
  t.after(() => studio.close());
  const state = () => worker.fetch(request('/api/state'), env).then(r => r.json());
  const save = value => worker.fetch(request('/api/state', 'PUT', value), env);
  const createProfile = name =>
    studio.fetch(request('/api/studio/agents', 'POST', {name, role: '编辑', connectionId: 'local'}));
  const register = id => callTool('office_register_agent', {agent_id: id}, env);
  const assignments = [];
  for (let n = 1; n <= 32; n++) {
    let id = 'member-' + n;
    if (n === 17) {
      const before = await state();
      // The legacy browser sends the entire roster.
      before.agents.push({...before.agents[0], id, name: id, seatId: null});
      assert.equal((await save(before)).status, 200);
    } else if (n === 20) {
      id = 'pi-local';
      await setOfficeMemberProfile(env, id, {name: '本机 Pi', role: '助手'});
    } else if (n === 32) {
      const res = await createProfile('编辑');
      assert.equal(res.status, 201);
      id = (await res.json()).agent.id;
    } else await register(id);
    if ([16, 17, 20, 32].includes(n)) {
      const office = await state();
      assert.equal(office.agents.length, n);
      assert.ok(validState(office));
      assert.equal(office.agents.find(a => a.id === id).seatId, n === 16 ? 'desk-16' : null);
      const title = '任务 ' + n;
      assert.equal((await save(addTask(office, {agentId: id, title}))).status, 200);
      assignments.push([title, id]);
    }
  }
  const before = await state();
  const extra = {...before, agents: [...before.agents, {...before.agents[0], id: 'member-33', seatId: null}]};
  assert.equal(validState(extra), false);
  for (const res of [await save(extra), await createProfile('第 33 位')]) {
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /最多容纳 32 位成员/);
  }
  await assert.rejects(register('member-33'), /最多容纳 32 位成员/);
  assert.equal((await state()).revision, before.revision);
  await register('member-16'); // Reconnection does not consume another slot.
  await reopen();
  const reloaded = await state();
  assert.ok(validState(reloaded));
  assert.deepEqual(
    reloaded.agents.map(a => [a.id, a.seatId]),
    before.agents.map(a => [a.id, a.seatId])
  );
  assert.deepEqual(reloaded.tasks.map(t => [t.title, t.agentId]).sort(), assignments.sort());
  const catalog = await (await studio.fetch(request('/api/studio'))).json();
  assert.equal(catalog.agents.length, 1, 'the rejected profile is absent after restart');
  const mentions = reloaded.agents.map(a => a.id);
  const channel = await worker.fetch(
    request('/api/channel', 'POST', {content: '全员', requestId: 'all', mentions}),
    env
  );
  assert.equal(channel.status, 201);
  assert.equal((await channel.json()).message.mentions.length, 32);
});
