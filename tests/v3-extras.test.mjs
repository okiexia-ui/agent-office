import {test} from 'node:test';
import assert from 'node:assert/strict';
import {TEAM_PRESETS, buildPresetRequests, CASE_REPLAY_STEPS} from '../public/v3-extras.js';
import {checkedAppearance} from '../public/appearance.js';
import {DESKS} from '../public/layout.js';

const FRONT_SEATS = new Set(DESKS.slice(0, 8).map(d => d.id));
const ALL_SEATS = new Set(DESKS.map(d => d.id));

test('TEAM_PRESETS exposes 3 curated presets with distinct appearances and valid fields', () => {
  assert.deepEqual(
    TEAM_PRESETS.map(p => p.id),
    ['duo-verify', 'content-trio', 'eng-trio']
  );
  assert.equal(TEAM_PRESETS[0].members.length, 2);
  assert.equal(TEAM_PRESETS[1].members.length, 3);
  assert.equal(TEAM_PRESETS[2].members.length, 3);

  for (const preset of TEAM_PRESETS) {
    assert.ok(preset.name.length > 0);
    assert.ok(preset.summary.length > 0);
    assert.ok(
      preset.members.some(m => m.isReviewer),
      `${preset.id} has a reviewer role`
    );
    const looks = new Set();
    const names = new Set();
    for (const member of preset.members) {
      assert.ok(member.name.length > 0 && member.name.length <= 24);
      assert.ok(member.role.length > 0 && member.role.length <= 80);
      assert.ok(member.instructions.length > 0);
      assert.ok(!names.has(member.name), `distinct member names in ${preset.id}`);
      names.add(member.name);
      // Every preset appearance must pass appearance validation and be visually distinct within the team.
      const normalized = checkedAppearance(member.appearance);
      const signature = JSON.stringify(normalized);
      assert.ok(!looks.has(signature), `distinct 3D looks in ${preset.id}`);
      looks.add(signature);
    }
  }
});

test('buildPresetRequests assigns distinct front-row seats, avoids occupied seats, and routes reviewer connection', () => {
  const duo = buildPresetRequests('duo-verify', {
    primaryConnectionId: 'conn-primary',
    reviewerConnectionId: 'conn-reviewer',
    usedSeats: ['desk-01', 'desk-03']
  });
  assert.equal(duo.length, 2);
  assert.equal(duo[0].connectionId, 'conn-primary');
  assert.equal(duo[1].connectionId, 'conn-reviewer');
  assert.equal(duo[0].seatId, 'desk-02');
  assert.equal(duo[1].seatId, 'desk-04');
  assert.notDeepEqual(duo[0].appearance, duo[1].appearance);
  for (const req of duo) {
    assert.ok(FRONT_SEATS.has(req.seatId));
    assert.notEqual(req.seatId, 'desk-01');
    assert.notEqual(req.seatId, 'desk-03');
  }

  // Fallback to primaryConnectionId when reviewerConnectionId is omitted.
  const trioSingle = buildPresetRequests('eng-trio', {
    primaryConnectionId: 'conn-only'
  });
  assert.equal(trioSingle.length, 3);
  assert.deepEqual(
    trioSingle.map(r => r.connectionId),
    ['conn-only', 'conn-only', 'conn-only']
  );
  assert.deepEqual(
    trioSingle.map(r => r.seatId),
    ['desk-01', 'desk-02', 'desk-03']
  );

  // When front-row desk-01..desk-08 are mostly occupied, spill cleanly into remaining valid desks.
  const overflow = buildPresetRequests('content-trio', {
    primaryConnectionId: 'conn-a',
    reviewerConnectionId: 'conn-b',
    usedSeats: ['desk-01', 'desk-02', 'desk-03', 'desk-04', 'desk-05', 'desk-06', 'desk-07']
  });
  assert.equal(overflow[0].seatId, 'desk-08');
  assert.equal(overflow[1].seatId, 'desk-09');
  assert.equal(overflow[2].seatId, 'desk-10');
  assert.equal(overflow[2].connectionId, 'conn-b');
  assert.equal(new Set(overflow.map(r => r.seatId)).size, 3);
  for (const req of overflow) assert.ok(ALL_SEATS.has(req.seatId));

  assert.throws(() => buildPresetRequests('unknown-preset', {primaryConnectionId: 'conn-a'}));
  assert.throws(() => buildPresetRequests('duo-verify', {primaryConnectionId: ''}));
});

test('CASE_REPLAY_STEPS covers the complete 6-step 30s read-only collaboration flow', () => {
  assert.equal(CASE_REPLAY_STEPS.length, 6);
  CASE_REPLAY_STEPS.forEach((entry, index) => {
    assert.equal(entry.step, index + 1);
    assert.match(entry.timeRange, /^\d{2}:\d{2} – \d{2}:\d{2}$/);
    assert.ok(entry.title.length > 0);
    assert.ok(entry.phase.length > 0);
    assert.ok(entry.summary.length > 0);
    assert.ok(entry.thinking.length > 0);
    assert.ok(entry.handoff.from && entry.handoff.to && entry.handoff.label);
    assert.ok(Array.isArray(entry.previewLines) && entry.previewLines.length >= 3);
    assert.ok(entry.stamp.length > 0);
  });
  assert.match(CASE_REPLAY_STEPS[3].title, /npm test/);
  assert.match(CASE_REPLAY_STEPS[4].title, /异构模型/);
  assert.match(CASE_REPLAY_STEPS[5].title, /Diff/);
});
