// Positions are shared by the furniture, walk planner and the moving characters.
// Only a desk ID belongs to saved state. Lounge places are local to the view.
import {DESKS, seatOf} from './layout.js';

export const FLOOR_Y = 0.22;
export const AISLE_X = 2.95;
export const PODS = [0, 2, 8, 10].map((i, n) => ({
  x: (DESKS[i].x + DESKS[i + 1].x) / 2,
  z: (DESKS[i].z + DESKS[i + 4].z) / 2,
  rug: ['#dc9674', '#76aa9f', '#82a6bd', '#dbb068'][n],
  trim: ['#a4452c', '#206b63', '#395e80', '#a16327'][n]
}));

export const PING_PONG = {x: 7.3, z: 0.9, top: 0.96, paddleX: [5.93, 8.67]};
export const LOUNGE = {
  sofa: {x: 7, z: -4.45},
  coffeeTable: {x: 7, z: -2.18},
  beanBag: {x: 9.16, z: -2.85},
  table: {x: 7, z: 4.3},
  catBed: {x: 9.88, z: 3.5},
  stools: [
    {x: 5.76, z: 4.3},
    {x: 8.24, z: 4.3}
  ]
};

// Blend across the width of a shoe so a step onto felt never pops vertically.
// The planner only needs XZ; the renderer also uses this for contact shadows.
export function surfaceY(x, z) {
  const base = 0.14;
  const edge = (inset, height) => base + (height - base) * Math.max(0, Math.min(1, 0.5 + inset / 0.24));
  if (x < 1) {
    const across = Math.min(Math.abs(x - PODS[0].x), Math.abs(x - PODS[1].x));
    const along = Math.min(Math.abs(z - PODS[0].z), Math.abs(z - PODS[2].z));
    return edge(Math.min(2.46 - across, 2 - along), 0.205);
  }
  if (x < 4.1) return edge(Math.min(0.86 - Math.abs(x - AISLE_X), 6.14 - Math.abs(z - 0.16)), 0.195);
  if (z < -0.85) return edge(Math.min(3.1 - Math.abs(x - 7.42), 2.17 - Math.abs(z - LOUNGE.sofa.z - 1.13)), 0.204);
  if (z < 2.5) return edge(Math.min(2.47 - Math.abs(x - PING_PONG.x), 1.35 - Math.abs(z - PING_PONG.z)), 0.206);
  return edge(1.8 - Math.hypot(x - LOUNGE.table.x, (z - LOUNGE.table.z) / 0.86), 0.22);
}

// A gate is the first free point beside a chair, rather than behind its backrest.
// Use opposite ends of the pair, so two neighbours can stand up together.
export const DESK_SPOTS = new Map(
  DESKS.map((desk, i) => {
    const {x, z, yaw} = seatOf(desk);
    return [
      desk.id,
      {
        key: desk.id,
        kind: 'desk',
        x,
        y: 0.625,
        z,
        yaw,
        gate: {x: x + (i % 2 ? 0.83 : -0.83), z: z + desk.dir * 0.23}
      }
    ];
  })
);

const {sofa, stools, catBed} = LOUNGE;
export const REST_SPOTS = [
  {
    key: 'pp-l',
    kind: 'pingpong',
    x: 5.48,
    y: FLOOR_Y,
    z: PING_PONG.z,
    yaw: Math.PI / 2,
    gate: {x: 4.58, z: PING_PONG.z}
  },
  {key: 'pp-r', kind: 'pingpong', x: 9.12, y: FLOOR_Y, z: PING_PONG.z, yaw: -Math.PI / 2, gate: {x: 9.18, z: 2.26}},
  ...[-1, 1].map(sign => ({
    key: sign < 0 ? 'sofa-l' : 'sofa-r',
    kind: 'sofa',
    x: sofa.x + sign * 0.65,
    y: 0.615,
    z: sofa.z + 0.19,
    yaw: 0,
    gate: {x: sofa.x + sign * 0.65, z: sofa.z + 1.15}
  })),
  {key: 'stool-l', kind: 'stool', ...stools[0], y: 0.53, yaw: Math.PI / 2, gate: {x: 4.88, z: 4.5}},
  {key: 'stool-r', kind: 'stool', ...stools[1], y: 0.53, yaw: -Math.PI / 2, gate: {x: stools[1].x, z: 5.25}}
];

// Keep the central cross-aisle open. The two long planters now edge the main walk.
export const PLANTERS = [PODS[0], PODS[2]].map(({z}) => ({x: 1.22, z}));
const rect = ({x, z}, w, d) => ({x0: x - w / 2, x1: x + w / 2, z0: z - d / 2, z1: z + d / 2});
export const OBSTACLES = [
  ...PODS.map(p => rect(p, 4.4, 2.08)),
  ...Array.from(DESK_SPOTS.values(), p => rect(p, 0.75, 0.76)),
  ...PLANTERS.map(p => rect(p, 0.48, 2.48)),
  rect(sofa, 3, 1.15),
  rect(LOUNGE.coffeeTable, 1.2, 1.2),
  rect(LOUNGE.beanBag, 1.04, 1.04),
  rect(PING_PONG, 2.43, 1.5),
  ...REST_SPOTS.slice(0, 2).map(p => rect(p, 0.74, 1.18)),
  rect(LOUNGE.table, 1.65, 1.65),
  ...stools.map(p => rect(p, 0.72, 0.72)),
  rect(catBed, 1.12, 1.12),
  // Behind the walking envelope are the windows, cabinets and coffee station.
  rect({x: 0, z: -6.15}, 22.1, 0.95),
  rect({x: 7.4, z: -5.36}, 7.6, 1.95),
  rect({x: 10.45, z: -2.24}, 0.84, 3.24)
];

// Walkway junctions. Direct visibility between junctions permits diagonal shortcuts.
// The two routes around a pod and both ends of the games table are usable.
export const JUNCTIONS = [
  ...[5.36, 0.05, -5.07].flatMap(z => [-10.18, -7.4, -4.5, -1.6, 2.12, AISLE_X].map(x => ({x, z}))),
  ...[
    [4.52, -3.3],
    [5.38, -3.3],
    [8.18, -3.3],
    [5.4, -0.85],
    [8.14, -0.85],
    [9.2, -0.85],
    [4.5, 0.05],
    [4.58, 2.38],
    [5.36, 2.57],
    [8.54, 2.57],
    [9.12, 2.48],
    [4.68, 5.72],
    [8.3, 5.72]
  ].map(([x, z]) => ({x, z}))
];

// The third value is the cat's pause in seconds. The service robot patrols the
// outside edges instead of repeatedly retracing the agents' busiest aisle.
export const CAT_ROUTE = [
  [catBed.x, catBed.z, 10],
  [9.31, 2.5, 0],
  [4.12, 2.5, 2],
  [3.7, 0.69, 0],
  [-1.6, 0.69, 4],
  [-4.5, 0.69, 1],
  [-4.5, -5.06, 3],
  [-10.12, -5.06, 1],
  [-10.12, 0.69, 0],
  [-7.4, 0.69, 4],
  [3.7, 0.69, 0],
  [4.58, -3.3, 4],
  [3.7, 0.69, 0],
  [4.12, 2.5, 0],
  [9.31, 2.5, 0]
];
export const VACUUM_ROUTE = [
  [2.18, 6.04],
  [-9.64, 6.04],
  [-10.28, 5.43],
  [-10.28, -0.6],
  [2.18, -0.6],
  [2.18, -5.28],
  [-10.21, -5.28]
];
