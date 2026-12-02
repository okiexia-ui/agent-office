import test from 'node:test';
import assert from 'node:assert/strict';
import {coordinatorService} from '../scripts/coordinator-service.mjs';
import {localBackend} from '../scripts/office-upstream.mjs';

const id = 'fixture';
function fixture(status) {
  const goal = {
    id,
    goal: '结果',
    status,
    plan_version: 1,
    tasks: [
      {id: 'one', agent: 'a', status: 'succeeded', title: '上游', artifact: '素材', depends_on: []},
      {
        id: 'two',
        agent: 'b',
        status: status === 'running' ? 'reviewing' : 'succeeded',
        reviewer: 'a',
        title: '成稿',
        artifact: '交付 XYZ',
        depends_on: ['one'],
        attempts: 2
      }
    ]
  };
  let actions = 0;
  const engine = {
    list: async () => [goal],
    act: async () => {
      actions++;
      return goal;
    }
  };
  const service = coordinatorService({
    engine,
    members: async () => [{id: 'a', name: '作者', modelKey: 'm1', connection: {apiKey: 'private-fixture'}}]
  });
  const fetch = (path, init) => service.fetch(new Request('http://localhost/api/coordinator/' + path, init));
  return {service, fetch, actions: () => actions};
}
test('local coordinator discloses public roster, gates the download and projects reviewer activity', async () => {
  const early = fixture('running');
  assert.equal((await early.fetch('goals/' + id + '/delivery')).status, 409);
  const {members} = await (await early.fetch('goals')).json();
  assert.equal(members[0].connection, undefined);
  assert.equal((await (await early.fetch('activity')).json()).activities[0].agentId, 'a');
  for (const state of ['awaiting_acceptance', 'delivered']) {
    const res = await fixture(state).fetch('goals/' + id + '/delivery');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /attachment/);
    const file = await res.text();
    assert.match(file, /交付 XYZ/);
    assert.doesNotMatch(file, /素材/);
  }
});
test('other origins and actions against an unspecified plan version cannot approve goals', async () => {
  const svc = fixture('awaiting_approval');
  const data = {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({action: 'approve'})
  };
  assert.equal(
    (await svc.fetch('goals/' + id, {...data, headers: {...data.headers, Origin: 'https://elsewhere.example'}})).status,
    403
  );
  assert.equal((await svc.fetch('goals/' + id, data)).status, 400);
  assert.equal(svc.actions(), 0);
});
test('shared offices do not proxy or advertise local Coordinator routes', async () => {
  const backend = await localBackend(
    {},
    undefined,
    {OFFICE_REMOTE_ORIGIN: 'https://office.example', AGENT_OFFICE_TOKEN: 'fixture'},
    undefined,
    undefined,
    undefined,
    fixture('delivered').service
  );
  const mode = await (await backend.fetch(new Request('http://localhost/api/local-mode'))).json();
  assert.equal(mode.coordinator, undefined);
  assert.equal((await backend.fetch(new Request('http://localhost/api/coordinator/goals'))).status, 404);
});
