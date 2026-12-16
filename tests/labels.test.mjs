import {test} from 'node:test';
import assert from 'node:assert/strict';
import {placeLabels} from '../public/labels.js';

// Labels are anchored at their bottom edge: a label covers [x - w/2, x + w/2] × [y - h, y].
const overlaps = (a, b) =>
  Math.abs(a.x - b.x) < (a.width + b.width) / 2 && a.y - a.height < b.y && b.y - b.height < a.y;

function assertClear(items, {width, top, bottom}) {
  const shown = items.filter(item => !item.hidden);
  for (const a of shown) {
    assert.ok(a.y >= top && a.y <= bottom, `label ${a.id} stays between the page controls (${a.y})`);
    assert.ok(a.x - a.width / 2 >= 8 && a.x + a.width / 2 <= width - 8, `label ${a.id} stays on screen`);
    for (const b of shown) if (a !== b) assert.ok(!overlaps(a, b), `labels ${a.id} and ${b.id} overlap`);
  }
  return shown;
}

test('Crowded labels are spread out without overlapping and stay inside the free band', () => {
  // Eight names anchored almost on the same spot, as on a small phone screen.
  const items = Array.from({length: 8}, (_, i) => ({id: i, x: 180 + i * 3, y: 120 - i * 2, width: 70, height: 24}));
  const band = {width: 360, top: 30, bottom: 230};
  placeLabels(items, band);
  assert.equal(assertClear(items, band).length, 8, 'there is room for every label here');
});

test('The label nearest the viewer keeps its own spot', () => {
  const front = {x: 100, y: 150, width: 60, height: 24},
    back = {x: 104, y: 146, width: 60, height: 24};
  placeLabels([back, front], {width: 400, top: 20, bottom: 300});
  assert.deepEqual([front.x, front.y], [100, 150]);
  assert.ok(!overlaps(front, back));
  assert.equal(front.leader, false, 'a label on its anchor needs no leader line');
  assert.equal(back.leader, true, 'a label that moved points back to its head');
});

test('A tall label with a progress line and a short one next to it never overlap', () => {
  // The case that used to overlap: the clash test only knew the height of the label being placed.
  const working = {id: 'working', x: 200, y: 150, width: 150, height: 40, priority: 3},
    resting = {id: 'resting', x: 215, y: 172, width: 90, height: 24};
  const band = {width: 600, top: 40, bottom: 400};
  placeLabels([resting, working], band);
  assertClear([working, resting], band);
  assert.deepEqual([working.x, working.y], [200, 150], 'the member at work stays above their head');
});

test('Members at work keep their spot; a resting neighbour collapses to a dot nearby', () => {
  // A resting member between two working ones, all three heads a few pixels apart.
  const dot = {width: 18, height: 18};
  const items = [
    {id: 'left', x: 250, y: 200, width: 120, height: 26, priority: 3},
    {id: 'resting', x: 315, y: 205, width: 96, height: 22, compact: dot},
    {id: 'right', x: 380, y: 200, width: 120, height: 26, priority: 3}
  ];
  const band = {width: 800, top: 60, bottom: 560};
  placeLabels(items, band);
  assertClear(items, band);
  const [left, resting, right] = items;
  assert.deepEqual([left.x, left.y, right.x, right.y], [250, 200, 380, 200]);
  assert.equal(resting.hidden, false);
  assert.equal(resting.collapsed, true);
  assert.deepEqual([resting.width, resting.height], [18, 18], 'the placed size is the dot');
  assert.ok(Math.hypot(resting.x - 315, resting.y - 205) < 60, 'the dot stays near its head');
});

test('Crowded members at work fold to one line instead of one of them drifting away', () => {
  const line = {width: 100, height: 26};
  const make = () => [
    {id: 'a', x: 160, y: 200, width: 150, height: 40, priority: 3, compact: line},
    {id: 'b', x: 200, y: 215, width: 150, height: 40, priority: 3, compact: line},
    {id: 'c', x: 240, y: 230, width: 150, height: 40, priority: 3, compact: line}
  ];
  const band = {width: 420, top: 60, bottom: 330};
  const crowded = make();
  placeLabels(crowded, band);
  assertClear(crowded, band);
  assert.ok(crowded.every(item => item.collapsed));
  assert.ok(crowded.every(item => Math.hypot(item.x - item.anchorX, item.y - item.anchorY) < 60));
  // Spread out, the same labels keep their current step.
  const roomy = make().map((item, i) => ({...item, x: 90 + i * 160}));
  placeLabels(roomy, {...band, width: 600});
  assert.ok(roomy.every(item => !item.collapsed && !item.leader));
});

test('A resting label keeps its full name when there is room', () => {
  const resting = {x: 100, y: 100, width: 80, height: 22, compact: {width: 18, height: 18}};
  placeLabels([resting], {width: 400, top: 20, bottom: 300});
  assert.equal(resting.collapsed, false);
  assert.equal(resting.width, 80);
});

test('Sixteen members and three hotspots never overlap at phone and desktop sizes', () => {
  // Pseudo-random but repeatable layouts: heads clustered in pods, mixed label kinds.
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  for (const [width, height] of [
    [390, 240],
    [800, 600],
    [1440, 900]
  ])
    for (let round = 0; round < 60; round++) {
      const band = {width, top: 60, bottom: height - 12};
      const items = Array.from({length: 19}, (_, i) => {
        const pod = i % 4,
          working = random() < 0.4,
          hotspot = i >= 16;
        return {
          id: i,
          x: width * (0.25 + 0.17 * pod) + random() * 60 - 30,
          y: height * (0.35 + 0.08 * (pod % 2)) + random() * 70,
          width: hotspot ? 26 : 70 + Math.round(random() * 90),
          height: hotspot ? 26 : working ? 40 : 24,
          priority: hotspot ? -1 : working ? 3 : 0,
          compact: !hotspot && !working ? {width: 18, height: 18} : undefined
        };
      });
      placeLabels(items, band);
      const shown = assertClear(items, band);
      if (width >= 800) assert.equal(shown.length, items.length, `every label fits at ${width}×${height}`);
    }
});

test('A label with no free spot anywhere is hidden instead of covering another', () => {
  // A band only one label tall and one label wide: the second label cannot fit anywhere.
  const items = [
    {x: 40, y: 50, width: 60, height: 24},
    {x: 40, y: 50, width: 60, height: 24}
  ];
  placeLabels(items, {width: 80, top: 50, bottom: 50});
  assert.equal(items.filter(item => item.hidden).length, 1);
});

test('Anchors above or below the free band are not shown', () => {
  const items = [
    {x: 100, y: 10, width: 40, height: 20},
    {x: 100, y: 400, width: 40, height: 20}
  ];
  placeLabels(items, {width: 300, top: 60, bottom: 200});
  assert.ok(items.every(item => item.hidden));
});

test('projected heads and the zoom dock remain clear without modifying their bounds', () => {
  const items = [
    {id: 'a', x: 155, y: 140, width: 95, height: 24},
    {id: 'b', x: 303, y: 170, width: 57, height: 22}
  ];
  const keepClear = [
    {x: 140, y: 139, width: 22, height: 22},
    {x: 261, y: 181, width: 158, height: 38}
  ];
  const fixed = structuredClone(keepClear);
  const band = {width: 353, top: 28, bottom: 180, keepClear};
  placeLabels(items, band);
  assert.equal(assertClear(items, band).length, 2);
  for (const item of items) assert.ok(keepClear.every(box => !overlaps(item, box)));
  assert.deepEqual(keepClear, fixed);
});
