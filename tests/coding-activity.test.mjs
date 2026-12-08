import assert from 'node:assert/strict';
import test from 'node:test';
import {codingActivity, sceneRoster} from '../public/coding-activity.js';
import {normalizeLinks} from '../public/scene-links.js';
import {validState} from '../public/data.js';

const turn = (kind, extra) => ({
  sessionId: 'one',
  title: '修复问候语',
  owner: 'claude',
  status: 'active',
  steps: [
    {
      from: kind === 'review' ? ['codex'] : ['claude'],
      to: kind === 'review' ? 'claude' : 'codex',
      kind,
      label: '第 1 轮',
      status: 'started'
    }
  ],
  ...extra
});

test('team coding shows only the current dispatch, review or rework, with real scene endpoints', () => {
  for (const [stage, kind, from, to] of [
    ['dispatch', 'handoff', 'harness', 'harness-codex'],
    ['review', 'review', 'harness-codex', 'harness'],
    ['rework', 'rework', 'harness', 'harness-codex']
  ]) {
    const {roles, links} = codingActivity([turn(stage), turn('dispatch', {status: 'done'})]);
    assert.deepEqual(normalizeLinks(links), [{from, to, kind, label: '第 1 轮'}]);
    const agents = sceneRoster([], roles);
    assert.equal(validState({version: 1, agents, tasks: [], activities: []}), true);
    assert.deepEqual(
      agents.map(a => a.id),
      ['harness', 'harness-codex']
    );
    assert.equal(roles.get(to).engine, 'harness');
  }
  const paused = codingActivity([turn('review', {authWait: 'Claude'})]);
  assert.deepEqual(paused.links, []);
  assert.equal(paused.roles.get('harness').detail, '等待 Claude 登录');
  const idle = codingActivity([turn('dispatch', {status: 'done'}), turn('review', {status: 'failed'})]);
  assert.deepEqual(idle.links, []);
  assert.deepEqual(sceneRoster([], idle.roles), []);
  const solo = codingActivity([turn('work', {owner: 'codex'})]);
  assert.deepEqual(solo.links, []);
  assert.deepEqual(
    sceneRoster([], solo.roles).map(a => a.model),
    ['Codex']
  );
});

test('the scene preserves existing MCP seats, never mutates office state and respects its capacity', () => {
  const {roles} = codingActivity([turn('dispatch')]);
  const seats = [{id: 'harness', name: '项目负责人'}];
  const shown = sceneRoster(seats, roles);
  assert.equal(shown[0], seats[0]);
  assert.equal(shown.length, 2);
  assert.equal(seats.length, 1);
  const full = Array.from({length: 16}, (_, index) => ({id: String(index)}));
  assert.deepEqual(sceneRoster(full, roles), full);
});
