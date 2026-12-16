import {FLOOR_Y, OBSTACLES, JUNCTIONS, DESK_SPOTS, REST_SPOTS} from './scene-floor.js';

const CLEARANCE = 0.4;
const SPEED = 2.65;
const RAMP = 0.28;
const distance = (a, b) => Math.hypot(b.x - a.x, b.z - a.z);
const between = (a, b, t) => ({x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t});
const clamp = t => Math.max(0, Math.min(1, t));
const smooth = t => t * t * (3 - 2 * t);
const heading = (a, b) => Math.atan2(b.x - a.x, b.z - a.z);

// Two-link leg in the character's local Y/Z plane. Each planted shoe moves
// backwards by exactly the distance the body covers, then lifts on recovery.
export const LEG = {thigh: 0.178, shin: 0.122, cycle: 0.98};
export function walkingPose(distance, weight) {
  const {thigh, shin, cycle} = LEG;
  const phase = (distance / cycle) % 1;
  const stance = 0.34;
  const angle = (phase - stance / 2) * Math.PI * 2;
  const height = (-0.061 + 0.025 * Math.cos(angle) ** 2) * weight;
  const legs = [(phase + 0.5) % 1, phase].map(p => {
    const u = Math.max(0, (p - stance) / (1 - stance));
    const lift = Math.sin(Math.PI * u) ** 2 * weight;
    const fore = cycle * weight * (p < stance ? stance / 2 - p : (-stance / 2) * Math.cos(Math.PI * u));
    const down = thigh + shin + height - 0.097 * lift;
    const cosine = (down * down + fore * fore - thigh * thigh - shin * shin) / (2 * thigh * shin);
    const knee = Math.acos(Math.max(-1, Math.min(1, cosine)));
    const hip = -Math.atan2(fore, down) - Math.atan2(shin * Math.sin(knee), thigh + shin * Math.cos(knee));
    return {hip, knee, ankle: 0.24 * lift - hip - knee};
  });
  return {height, swing: Math.sin(angle) * weight, legs};
}

// Continuous segment/box test. Checking just the waypoints lets shortcuts clip corners.
export function walkable(a, b, pad = CLEARANCE) {
  const dx = b.x - a.x,
    dz = b.z - a.z;
  for (const {x0, x1, z0, z1} of OBSTACLES) {
    if (
      Math.max(a.x, b.x) < x0 - pad ||
      Math.min(a.x, b.x) > x1 + pad ||
      Math.max(a.z, b.z) < z0 - pad ||
      Math.min(a.z, b.z) > z1 + pad
    )
      continue;
    if (!dx || !dz) return false;
    const u = (x0 - pad - a.x) / dx,
      v = (x1 + pad - a.x) / dx;
    const s = (z0 - pad - a.z) / dz,
      t = (z1 + pad - a.z) / dz;
    if (Math.max(0, Math.min(u, v), Math.min(s, t)) <= Math.min(1, Math.max(u, v), Math.max(s, t))) return false;
  }
  return true;
}

const junctions = JUNCTIONS.filter(p => walkable(p, p));
const neighbours = p => junctions.flatMap((q, i) => (p !== q && walkable(p, q) ? [i] : []));
const edges = junctions.map(neighbours);
function nearEdge(a, b, p) {
  const dx = b.x - a.x,
    dz = b.z - a.z;
  const t = clamp(((p.x - a.x) * dx + (p.z - a.z) * dz) / (dx * dx + dz * dz || 1));
  return distance(p, between(a, b, t)) < 0.8;
}

// Dijkstra on a tiny, precomputed visibility graph. The two temporary ends may be
// anywhere on the walkable floor, including halfway through an interrupted walk.
export function floorRoute(start, finish, avoid = []) {
  const points = [...junctions, start, finish],
    first = points.length - 2,
    last = first + 1;
  const costs = points.map(() => Infinity),
    prev = [],
    visited = new Set();
  costs[first] = 0;
  while (true) {
    let i = -1;
    for (let j = 0; j < points.length; j++) if (!visited.has(j) && costs[j] < (i < 0 ? Infinity : costs[i])) i = j;
    if (i < 0) return null;
    if (i === last) break;
    visited.add(i);
    const a = points[i],
      next = edges[i] || neighbours(a);
    for (const j of walkable(a, finish) ? [...next, last] : next) {
      if (visited.has(j)) continue;
      const b = points[j];
      const detour = avoid.some(p => nearEdge(a, b, p)) ? 12 : 0;
      const cost = costs[i] + distance(a, b) + 0.18 + detour;
      if (cost < costs[j]) {
        costs[j] = cost;
        prev[j] = i;
      }
    }
  }
  const path = [];
  for (let i = last; i !== undefined; i = prev[i]) path.unshift(points[i]);
  return roundCorners(path);
}

function roundCorners(path) {
  const route = [path[0]];
  for (let i = 1; i < path.length - 1; i++) {
    const a = path[i - 1],
      b = path[i],
      c = path[i + 1];
    let radius = Math.min(0.75, distance(a, b) * 0.46, distance(b, c) * 0.46);
    let bend = [b];
    while (radius > 0.04) {
      const enter = between(b, a, radius / distance(a, b)),
        leave = between(b, c, radius / distance(b, c));
      const samples = Array.from({length: 7}, (_, k) => {
        const t = k / 6;
        return between(between(enter, b, t), between(b, leave, t), t);
      });
      if (samples.every((p, j) => !j || walkable(samples[j - 1], p))) {
        bend = samples;
        break;
      }
      radius *= 0.5;
    }
    route.push(...bend);
  }
  route.push(path.at(-1));
  return route;
}

// The dock fraction runs from the clear gate (0) to the seat (1). Reversing a
// stand-up or sit-down follows the exact same arc with no snap in height.
export function atSpot(spot, fraction = 1) {
  const seated = spot.kind !== 'pingpong';
  const p = between(spot.gate, spot, fraction);
  return {
    ...p,
    y: FLOOR_Y + (spot.y - FLOOR_Y) * fraction + (seated ? 0.24 * Math.sin(Math.PI * fraction) : 0),
    yaw: spot.yaw,
    dock: spot,
    fraction,
    sit: seated ? smooth(fraction) : 0,
    stride: 0
  };
}

function buildTrip(start, goal, avoid) {
  const reverse = start.dock?.key === goal.key;
  const origin = start.dock?.gate || start;
  const route = reverse ? [goal.gate] : floorRoute(origin, goal.gate, avoid);
  if (!route) throw new Error('Unreachable office place ' + goal.key);
  let length = 0;
  const points = route.map((p, i) => {
    if (i) length += distance(route[i - 1], p);
    return {x: p.x, z: p.z, at: length};
  });
  const ramp = Math.min(RAMP, Math.sqrt((length * RAMP) / SPEED));
  const exit = !reverse && start.dock ? start.fraction * 0.56 : 0;
  const move = length ? length / SPEED + ramp : 0;
  const enter = 0.56 * (reverse ? 1 - start.fraction : 1);
  return {start, goal, points, length, exit, move, ramp, enter, duration: exit + move + enter, delay: 0, elapsed: 0};
}

function along(trip, s) {
  const {points} = trip;
  let i = 1;
  while (i < points.length - 1 && s > points[i].at) i++;
  const a = points[i - 1],
    b = points[i];
  return between(a, b, clamp((s - a.at) / (b.at - a.at || 1)));
}

// A sparse ground guide for the *selected* walker only. Markers are anchored
// to world distance so each one disappears underfoot instead of sliding.
export function remainingSteps(trip, pose, spacing = 0.48) {
  if (!trip || trip.length === 0 || pose.dock?.key === trip.goal.key || !(spacing > 0)) return [];
  const left = (pose === trip.start ? 0 : pose.distance || 0) + 0.38;
  const points = [];
  for (let s = trip.length; s > left && points.length < 64; s -= spacing) points.push(along(trip, s));
  return points;
}

// Sample by distance, with a short linear speed ramp at each end. Time sampling
// makes gait, turns and reservations independent of the browser frame rate.
export function sampleTrip(trip, time) {
  const {start, goal, delay, exit, move, enter, ramp, length} = trip;
  const t = time - delay;
  if (t <= 0) return start;
  if (t < exit) {
    const p = atSpot(start.dock, start.fraction * (1 - smooth(t / exit)));
    p.yaw = heading(start.dock, start.dock.gate);
    return p;
  }
  if (t >= exit + move) {
    const initial = start.dock?.key === goal.key ? start.fraction : 0;
    return atSpot(goal, initial + (1 - initial) * smooth(clamp((t - exit - move) / (enter || 1))));
  }
  const u = t - exit,
    remaining = move - u;
  const speed = length / (move - ramp);
  const s =
    u < ramp
      ? (speed * u * u) / (2 * ramp)
      : remaining < ramp
        ? length - (speed * remaining * remaining) / (2 * ramp)
        : speed * (u - ramp / 2);
  const p = along(trip, s);
  const yaw = heading(along(trip, s - 0.09), along(trip, s + 0.23));
  return {
    ...p,
    y: FLOOR_Y,
    yaw,
    dock: null,
    fraction: 0,
    sit: 0,
    distance: s,
    stride: Math.min(1, u / ramp, remaining / ramp)
  };
}

function otherGate(spot) {
  if (!spot) return null;
  const gate = {...spot.gate};
  if (spot.kind === 'desk') gate.x = 2 * spot.x - gate.x;
  else if (spot.kind === 'sofa') gate.x += spot.key === 'sofa-l' ? -1 : 0.54;
  else if (spot.kind === 'pingpong') {
    gate.x = spot.x;
    gate.z = spot.z - 1.4;
  } else {
    gate.x = spot.x;
    gate.z = spot.z - 1.13;
  }
  return neighbours(gate).length ? {...spot, gate} : null;
}

// Reserve moving neighbours once at dispatch. After a conflict try a brief
// pause, the other side of the chair, or a route around the busy junction.
const STEP = 0.06;
const duration = trip => trip.duration + trip.delay;
function samples(trip) {
  return Array.from({length: Math.ceil((duration(trip) - trip.elapsed) / STEP) + 1}, (_, i) =>
    sampleTrip(trip, trip.elapsed + i * STEP)
  );
}

function reserveTrip(start, goal, reservations, extended = false) {
  // A walker may have left on the far side to let a neighbour pass. A recall
  // during that step must reverse the same arc, including its actual gate.
  if (start.dock?.key === goal.key) return buildTrip(start, start.dock, []);
  const direct = buildTrip(start, goal, []);
  if (!reservations.length) return direct;
  const maxWait = extended ? Math.max(...reservations.map(r => r.length)) : 45;
  const avoid = [];
  let best;
  function tryPath(trip) {
    if (best && trip.duration >= duration(best)) return;
    const route = samples(trip);
    const clash = wait => {
      for (const other of reservations) {
        for (let i = 0; i < Math.max(route.length + wait, other.length); i++) {
          const p = route[Math.max(0, i - wait)] || route.at(-1),
            q = other[i] || other.at(-1);
          if ((p.x - q.x) ** 2 + (p.z - q.z) ** 2 < 0.8 ** 2) return q;
        }
      }
    };
    for (let wait = 0; wait <= maxWait; wait += 3) {
      if (best && trip.duration + wait * STEP >= duration(best)) break;
      const hit = clash(wait);
      if (!hit) {
        trip.delay = wait * STEP;
        best = trip;
        return;
      }
      if (!wait) avoid.push(hit);
    }
  }
  tryPath(direct);
  if (best && best.delay <= 0.36) return best;
  const exit = start.fraction === 1 && otherGate(start.dock);
  const entry = otherGate(goal);
  if (exit) tryPath(buildTrip(atSpot(exit), goal, []));
  if (entry) tryPath(buildTrip(start, entry, []));
  if (exit && entry) {
    tryPath(buildTrip(atSpot(exit), entry, []));
    if (!best) tryPath(buildTrip(atSpot(exit), entry, avoid));
  }
  if (avoid.length) tryPath(buildTrip(start, goal, avoid));
  return best;
}

export function planTrip(start, goal, others = []) {
  return planTrips([{start, goal}], others)[0];
}

// A cycle of seat changes can trap its last walker because someone is already
// arriving at their chair. Give that walker priority and replan *only* the
// simultaneous departures. Routes in progress always keep their reservations.
export function planTrips(requests, ongoing = []) {
  const fixed = ongoing.map(samples);
  const order = requests.map((_, i) => i);
  const trips = [];
  const limit = order.length > 1 ? order.length + 4 : 0;
  for (let pass = 0; pass <= limit; pass++) {
    const reservations = fixed.slice();
    let retry = false;
    for (const [rank, index] of order.entries()) {
      const {start, goal} = requests[index];
      const route = reserveTrip(start, goal, reservations, !rank || pass === limit);
      if (!route && rank && pass < limit) {
        order.splice(rank, 1);
        // Rotate the promoted walker among the earlier slots if two requests
        // keep trading first priority at the same bottleneck.
        order.splice(pass < 6 ? 0 : (pass - 5) % rank, 0, index);
        retry = true;
        break;
      }
      trips[index] = route || buildTrip(start, goal, []);
      if (rank + 1 < order.length) reservations.push(samples(trips[index]));
    }
    if (!retry) break;
  }
  return trips;
}

// Keep existing reservations through harmless roster reorders. Only two people
// play a game. A single resting member chooses the sofa first.
export function chooseSpots(agents, previous, canRest) {
  const choices = new Map(),
    taken = new Set(),
    resting = agents.filter(canRest);
  const reserve = (member, spot) => {
    taken.add(spot.key);
    choices.set(member.id, spot);
  };
  // A game needs two players even when their resting heartbeats arrive at
  // different times. Prefer a new arrival over moving someone already seated.
  const players = resting.length >= 2;
  for (const member of resting) {
    const held = previous.get(member.id);
    if (held && held.kind !== 'desk' && (players || held.kind !== 'pingpong') && !taken.has(held.key))
      reserve(member, held);
  }
  if (players)
    for (const spot of REST_SPOTS.filter(p => p.kind === 'pingpong')) {
      if (taken.has(spot.key)) continue;
      const member = resting.find(a => !choices.has(a.id)) || resting.find(a => choices.get(a.id).kind !== 'pingpong');
      const held = choices.get(member.id);
      if (held) taken.delete(held.key);
      reserve(member, spot);
    }
  for (const member of resting) {
    if (choices.has(member.id)) continue;
    const free = REST_SPOTS.find(s => !taken.has(s.key) && s.kind !== 'pingpong');
    if (free) reserve(member, free);
  }
  for (const member of agents) if (!choices.has(member.id)) choices.set(member.id, DESK_SPOTS.get(member.seatId));
  return choices;
}
