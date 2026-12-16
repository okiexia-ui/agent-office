import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DESK_SPOTS,
  REST_SPOTS,
  JUNCTIONS,
  FLOOR_Y,
  surfaceY,
  PODS,
  AISLE_X,
  LOUNGE,
  PING_PONG
} from '../public/scene-floor.js';
import {
  walkable,
  atSpot,
  planTrip,
  planTrips,
  sampleTrip,
  chooseSpots,
  remainingSteps,
  LEG,
  walkingPose
} from '../public/scene-motion.js';
import {roundedBox} from '../public/scene-geometry.js';

const desks = Array.from(DESK_SPOTS.values());
const places = [...desks, ...REST_SPOTS];
const end = trip => trip.duration + trip.delay;
const gap = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

test('rounded edges preserve the actual tabletop, cushion and trim dimensions', () => {
  for (const [w, h, d, r] of [
    [2.14, 0.085, 1.029, 0.05],
    [0.67, 0.593, 0.566, 0.237],
    [4.9, 0.024, 3.98, 0.25]
  ]) {
    const g = roundedBox(w, h, d, r, 2);
    g.computeBoundingBox();
    const {min, max} = g.boundingBox;
    for (const [axis, size] of [
      ['x', w],
      ['y', h],
      ['z', d]
    ]) {
      assert.ok(Math.abs(min[axis] + size / 2) < 1e-6);
      assert.ok(Math.abs(max[axis] - size / 2) < 1e-6);
    }
    const normals = g.getAttribute('normal');
    for (let i = 0; i < normals.count; i++)
      assert.ok(Math.abs(1 - Math.hypot(normals.getX(i), normals.getY(i), normals.getZ(i))) < 1e-5);
    g.dispose();
  }
});

test('shoes and shadows follow the oak, rugs and runner without a vertical jump', () => {
  assert.equal(surfaceY(-4.5, 0), 0.14);
  assert.equal(surfaceY(AISLE_X, 0), 0.195);
  for (const {x, z} of [...PODS, LOUNGE.table, LOUNGE.sofa, PING_PONG]) assert.ok(surfaceY(x, z) > 0.2);
  for (const z of [-4.1, 0, 1.3, 3.12]) {
    for (let x = -11; x < 11; x += 0.04) assert.ok(Math.abs(surfaceY(x, z) - surfaceY(x + 0.04, z)) < 0.017);
  }
});

test('a planted sole stays level and stationary throughout its support phase', () => {
  for (const [side, offset] of [
    [0, 0.5],
    [1, 0]
  ]) {
    let anchor;
    for (let i = 0; i <= 100; i++) {
      const distance = LEG.cycle * (offset + i / 100);
      const {height, legs} = walkingPose(distance, 1);
      const {hip, knee, ankle} = legs[side];
      const y = LEG.thigh * (1 - Math.cos(hip)) + LEG.shin * (1 - Math.cos(hip + knee)) + height;
      const z = distance - LEG.thigh * Math.sin(hip) - LEG.shin * Math.sin(hip + knee);
      assert.ok(y >= -1e-6 && y < 0.1);
      if (i <= 34) {
        anchor ??= z;
        assert.ok(Math.abs(y) < 1e-6 && Math.abs(anchor - z) < 1e-6);
        assert.ok(Math.abs(hip + knee + ankle) < 1e-6);
      } else if (i === 67) assert.ok(y > 0.09);
    }
  }
});

test('22 places have clear approaches and all 462 directed routes avoid furniture, including rounded turns', () => {
  assert.equal(places.length, 22);
  for (const p of JUNCTIONS) assert.ok(walkable(p, p), 'junction ' + JSON.stringify(p));
  for (const start of places) {
    assert.ok(walkable(start.gate, start.gate), start.key + ' gate');
    for (const goal of places) {
      if (start === goal) continue;
      const name = start.key + ' to ' + goal.key;
      const trip = planTrip(atSpot(start), goal);
      assert.ok(end(trip) > 0 && end(trip) < 13, name);
      assert.deepEqual(sampleTrip(trip, 0), atSpot(start));
      assert.deepEqual(sampleTrip(trip, end(trip) + 0.001), atSpot(goal));
      const pts = trip.points;
      for (let i = 1; i < pts.length; i++) {
        assert.ok(walkable(pts[i - 1], pts[i]), name + ' clips a corner');
        assert.ok(pts[i].at > pts[i - 1].at, name + ' doubles a point');
      }
    }
  }
  assert.ok(!walkable({x: -10, z: 2.85}, {x: 1, z: 2.85}));
  assert.ok(walkable({x: -4.5, z: 5.3}, {x: -4.5, z: -5.05}));
  assert.ok(
    planTrip(atSpot(desks[0]), desks[4]).points.every(p => p.x < -9),
    'use the short outside aisle'
  );
});

test('changing a task in either seat transition, at a bend or mid-walk never queues stale destinations', () => {
  for (const a of desks)
    for (const b of REST_SPOTS) {
      const trip = planTrip(atSpot(a), b);
      for (const t of [0.21, 0.5, 1.12, trip.duration / 2, trip.duration - 0.25]) {
        const from = sampleTrip(trip, t),
          back = planTrip(from, a);
        assert.deepEqual(sampleTrip(back, 0), from);
        const next = sampleTrip(back, 0.001);
        assert.ok(gap(next, from) < 0.005 && Math.abs(next.y - from.y) < 0.005);
        assert.deepEqual(sampleTrip(back, end(back) + 0.01), atSpot(a));
        assert.ok(back.duration <= t + 1.2, 'does not continue to the lounge first');
      }
    }
  const trip = planTrip(atSpot(desks[0]), REST_SPOTS[1]);
  const p = sampleTrip(trip, 2.5);
  assert.equal(p.y, FLOOR_Y);
  assert.equal(p.sit, 0);
  assert.equal(p.stride, 1);
  assert.ok(Number.isFinite(p.yaw));
});

test('a recall midway out of the other side of a chair retraces the original arc', () => {
  const chair = desks[1];
  const alternate = {...chair, gate: {...chair.gate, x: 2 * chair.x - chair.gate.x}};
  const leaving = planTrip(atSpot(alternate), REST_SPOTS[0]);
  const mid = sampleTrip(leaving, 0.27);
  const back = planTrip(mid, chair);
  assert.ok(gap(mid, sampleTrip(back, 0.0001)) < 0.001);
  assert.ok(gap(chair, sampleTrip(back, end(back))) < 0.001);
});

test('the walking guide is fixed to the ground and clears as the selected member arrives', () => {
  const trip = planTrip(atSpot(desks[0]), REST_SPOTS[1]);
  const start = remainingSteps(trip, trip.start);
  const middle = remainingSteps(trip, sampleTrip(trip, trip.duration * 0.5));
  assert.ok(middle.length > 0 && middle.length < start.length);
  assert.deepEqual(middle, start.slice(0, middle.length));
  assert.ok(gap(start[0], trip.goal.gate) < 1e-6);
  assert.ok(start.every(p => walkable(p, p)));
  assert.deepEqual(remainingSteps(trip, sampleTrip(trip, trip.duration)), []);
  const late = sampleTrip(trip, trip.duration - 1.2);
  const reroute = planTrip(late, desks[0]);
  assert.ok(remainingSteps(reroute, late).length >= start.length - 6);
});

function checkSpacing(trips) {
  const until = Math.max(...trips.map(end));
  for (let time = 0; time <= until; time += 0.04) {
    const people = trips.map(t => sampleTrip(t, time));
    for (let i = 0; i < people.length; i++)
      for (let j = 0; j < i; j++)
        assert.ok(
          gap(people[i], people[j]) >= 0.75,
          'collision at ' + time + ' for ' + trips[i].goal.key + ' and ' + trips[j].goal.key
        );
  }
}
test('two-way swaps can use the other chair side, yield or pass around a pod', () => {
  for (const a of places)
    for (const b of places) {
      if (a === b) continue;
      const first = planTrip(atSpot(a), b);
      const second = planTrip(atSpot(b), a, [first]);
      checkSpacing([first, second]);
    }
});

test('six colleagues leaving and returning together keep clearance on the shared walk', () => {
  for (const group of [desks.slice(0, 6), desks.slice(-6), [0, 9, 4, 15, 1, 11].map(i => desks[i])]) {
    for (const [a, b] of [
      [group, REST_SPOTS],
      [REST_SPOTS, group]
    ]) {
      const trips = [];
      for (const [i, start] of a.entries()) trips.push(planTrip(atSpot(start), b[i], trips));
      checkSpacing(trips);
    }
  }
});

test('an entire room can rotate seats across the same narrow aisles', () => {
  for (const order of [
    [12, 15, 14, 6, 8, 11, 9, 5],
    [1, 4, 3, 13, 6, 16, 12, 7, 2, 8, 5, 10],
    [11, 2, 6, 1, 16, 14, 3, 5, 8, 10, 13, 7, 12, 9, 15, 4]
  ]) {
    const requests = order.map((n, i) => ({
      start: atSpot(desks[n - 1]),
      goal: desks[order[(i + 1) % order.length] - 1]
    }));
    const trips = planTrips(requests);
    checkSpacing(trips);
    trips.forEach((trip, i) => {
      assert.equal(trip.goal.key, requests[i].goal.key);
      assert.ok(gap(sampleTrip(trip, 0), requests[i].start) < 0.01);
    });
  }
});

test('lounge allocations survive sorting and overflow keeps a desk, without changing stored seat IDs', () => {
  const roster = desks.map((s, i) => ({id: 'a' + i, seatId: s.key, resting: i !== 0}));
  const available = a => a.resting;
  const first = chooseSpots(roster, new Map(), available);
  assert.equal(first.get('a0'), desks[0]);
  assert.equal(new Set(first.values()).size, roster.length);
  assert.equal([...first.values()].filter(s => s.kind !== 'desk').length, 6);
  assert.deepEqual(chooseSpots(roster.toReversed(), first, available), first);
  roster[1].resting = false;
  const next = chooseSpots(roster, first, available);
  assert.equal(next.get('a1'), desks[1]);
  assert.equal(next.get('a7'), first.get('a1'));
  assert.deepEqual(
    roster.map(a => a.seatId),
    desks.map(s => s.key)
  );
  assert.equal(chooseSpots([roster[2]], new Map(), available).get('a2').kind, 'sofa');
});

test('staggered rest arrivals pair up, and the last player moves to a quiet seat', () => {
  const a = {id: 'a', seatId: desks[0].key},
    b = {id: 'b', seatId: desks[1].key};
  const rest = () => true;
  const single = chooseSpots([a], new Map(), rest);
  const together = chooseSpots([a, b], single, rest);
  assert.deepEqual(new Set([...together.values()].map(p => p.key)), new Set(['pp-l', 'pp-r']));
  assert.deepEqual(chooseSpots([b, a], together, rest), together);
  const done = chooseSpots([a, b], together, member => member === a);
  assert.equal(done.get(a.id).kind, 'sofa');
  assert.equal(done.get(b.id), desks[1]);
});
