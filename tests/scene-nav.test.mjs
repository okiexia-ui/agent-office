import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EMPTY_DESK_LABEL,
  SPACE_LANDMARKS,
  pickSceneHit,
  resolveDeskAction,
  resolveHoverCue
} from '../public/scene-nav.js';

test('SPACE_LANDMARKS exposes frozen workflow and results corner metadata', () => {
  assert.deepEqual(SPACE_LANDMARKS['open-workflows'], {
    action: 'open-workflows',
    label: '看板墙 · 打开目标与流程'
  });
  assert.deepEqual(SPACE_LANDMARKS['open-results'], {
    action: 'open-results',
    label: '打印角 · 查看协作成果'
  });
  assert.equal(Object.isFrozen(SPACE_LANDMARKS), true);
  assert.equal(Object.isFrozen(SPACE_LANDMARKS['open-workflows']), true);
  assert.equal(Object.isFrozen(SPACE_LANDMARKS['open-results']), true);
});

test('resolveDeskAction selects seated agent or emits create-agent for empty desks', () => {
  const agents = [
    {id: 'pi-local', name: 'Pi', seatId: 'desk-01'},
    {id: 'reviewer', name: '代码审校', seatId: 'desk-04'}
  ];

  assert.deepEqual(resolveDeskAction('desk-01', agents), {
    type: 'select-agent',
    agentId: 'pi-local'
  });
  assert.deepEqual(resolveDeskAction('desk-04', agents), {
    type: 'select-agent',
    agentId: 'reviewer'
  });
  assert.deepEqual(resolveDeskAction('desk-02', agents), {
    type: 'office-space-action',
    action: 'create-agent',
    deskId: 'desk-02'
  });
  assert.deepEqual(resolveDeskAction('desk-01', []), {
    type: 'office-space-action',
    action: 'create-agent',
    deskId: 'desk-01'
  });
  assert.equal(resolveDeskAction('', agents), null);
  assert.equal(resolveDeskAction(null, agents), null);
});

test('pickSceneHit prioritizes members, desks and hotspots over background space landmarks', () => {
  const landmark = {object: {userData: {spaceAction: 'open-workflows', spaceLabel: '看板墙 · 打开目标与流程'}}};
  const printer = {object: {userData: {spaceAction: 'open-results', spaceLabel: '打印角 · 查看协作成果'}}};
  const desk = {object: {userData: {deskId: 'desk-03'}}};
  const member = {object: {userData: {agentId: 'writer'}}};
  const hotspot = {object: {userData: {hotspot: 'cat'}}};
  const floor = {object: {userData: {}}};

  assert.deepEqual(pickSceneHit([floor, landmark, desk]), {deskId: 'desk-03'});
  assert.deepEqual(pickSceneHit([landmark, member]), {agentId: 'writer'});
  assert.deepEqual(pickSceneHit([printer, hotspot]), {hotspot: 'cat'});
  assert.deepEqual(pickSceneHit([member, desk, landmark]), {agentId: 'writer'});
  assert.deepEqual(pickSceneHit([floor, landmark, printer]), landmark.object.userData);
  assert.deepEqual(pickSceneHit([floor, printer]), printer.object.userData);
  assert.equal(pickSceneHit([floor]), null);
  assert.equal(pickSceneHit([]), null);
});

test('resolveHoverCue returns expected cursor and tooltip for empty desks, landmarks and other targets', () => {
  const agents = [{id: 'writer', name: '产品编辑', seatId: 'desk-01'}];

  assert.deepEqual(resolveHoverCue({deskId: 'desk-02'}, agents), {
    cursor: 'pointer',
    title: EMPTY_DESK_LABEL,
    spaceAction: null
  });
  assert.equal(EMPTY_DESK_LABEL, '空工位 · 点击创建成员');

  assert.deepEqual(resolveHoverCue({deskId: 'desk-01'}, agents), {
    cursor: 'pointer',
    title: '',
    spaceAction: null
  });
  assert.deepEqual(resolveHoverCue({deskId: 'desk-02'}, null), {
    cursor: 'pointer',
    title: '',
    spaceAction: null
  });
  assert.deepEqual(resolveHoverCue({agentId: 'writer'}, agents), {
    cursor: 'pointer',
    title: '',
    spaceAction: null
  });
  assert.deepEqual(resolveHoverCue({hotspot: 'coffee'}, agents), {
    cursor: 'pointer',
    title: '',
    spaceAction: null
  });
  assert.deepEqual(resolveHoverCue({spaceAction: 'open-workflows'}, agents), {
    cursor: 'pointer',
    title: '看板墙 · 打开目标与流程',
    spaceAction: 'open-workflows'
  });
  assert.deepEqual(resolveHoverCue({spaceAction: 'open-results'}, agents), {
    cursor: 'pointer',
    title: '打印角 · 查看协作成果',
    spaceAction: 'open-results'
  });
  assert.deepEqual(resolveHoverCue(null, agents), {
    cursor: '',
    title: '',
    spaceAction: null
  });
});
