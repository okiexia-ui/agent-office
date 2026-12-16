// Places the floating name labels of the 3D office so they never overlap.
//
// Each item has an anchor (x, and y = the label's bottom edge, in pixels), a width, a height
// and an optional priority. Higher priorities are placed first (the selected member, then
// members at work, then the rest) and nearer labels (lower on screen) win ties, so the labels
// that matter stay right above their heads. Every label takes the cheapest free spot: its
// anchor, or a spot just clear of a label already placed (above, below or beside it), inside
// the screen and the free band between `top` and `bottom` where no page controls are. Moving
// up is cheaper than moving down, which would cover the body.
//
// A label that has to leave its anchor gets `leader: true`, so the scene can draw a thin line
// back to the head. A label with a `compact` size (a resting member's dot, or a working
// member's label without its current step) folds to it (`collapsed: true`) instead of drifting
// far from its head; when that is what keeps working members close, they all fold. A label is
// hidden only when its anchor is outside the band or no free spot is left anywhere.
const MARGIN = 8,
  GAP = 3,
  // `top` leaves room for one label of this height above the band; taller labels keep their
  // top edge on the same line.
  STANDARD_HEIGHT = 24,
  EPS = 0.01;

const clash = (o, x, y, width, height) =>
  Math.abs(o.x - x) < (o.width + width) / 2 + GAP - EPS &&
  y - height < o.y + GAP - EPS &&
  o.y - o.height < y + GAP - EPS;

// The cheapest free spot for a box of this size within `reach` of the anchor, or null.
function findSpot(placed, item, width, height, reach, band) {
  const minX = width / 2 + MARGIN,
    maxX = band.width - width / 2 - MARGIN,
    minY = band.top + Math.max(0, height - STANDARD_HEIGHT),
    maxY = band.bottom;
  if (minX > maxX || minY > maxY) return null;
  const clampX = x => Math.min(Math.max(x, minX), maxX);
  const xs = [clampX(item.anchorX)],
    ys = [Math.min(Math.max(item.anchorY, minY), maxY)];
  if (xs[0] === item.anchorX && ys[0] === item.anchorY && !placed.some(o => clash(o, xs[0], ys[0], width, height)))
    return {x: xs[0], y: ys[0]};
  for (const o of placed) {
    xs.push(clampX(o.x - (o.width + width) / 2 - GAP), clampX(o.x + (o.width + width) / 2 + GAP));
    ys.push(o.y - o.height - GAP, o.y + height + GAP);
  }
  let best = null,
    bestCost = Infinity;
  for (const x of xs) {
    const dx = Math.abs(x - item.anchorX);
    if (dx > reach.x) continue;
    for (const y of ys) {
      const dy = y - item.anchorY;
      if (y < minY || y > maxY || dy < -reach.up || dy > reach.down) continue;
      const cost = dx * 1.2 + (dy < 0 ? -dy : dy * 1.8);
      if (cost >= bestCost || placed.some(o => clash(o, x, y, width, height))) continue;
      best = {x, y};
      bestCost = cost;
    }
  }
  return best;
}

// One greedy pass. With `fold`, foldable labels of members at work start out folded.
function place(order, band, fold) {
  const placed = [...band.keepClear],
    far = {x: Infinity, up: Infinity, down: Infinity};
  for (const item of order) {
    Object.assign(item, item.original, {collapsed: false, leader: false});
    item.hidden = item.y < band.top - item.height || item.y > band.bottom;
    if (item.hidden) continue;
    const {compact} = item,
      row = item.height + GAP;
    let spot = null;
    // A label that can fold moves only a little before it does (and never down over its own
    // face); the others may climb a few rows. A folding pass starts working members folded.
    if (fold && compact && item.priority > 0) item.collapsed = true;
    else
      spot = findSpot(
        placed,
        item,
        item.width,
        item.height,
        compact
          ? {x: item.width * 0.35, up: row * 1.2, down: 4}
          : {x: Math.max(36, item.width * 0.6), up: row * 2.6, down: row * 1.2},
        band
      );
    if (!spot && compact) {
      const step = compact.height + GAP;
      spot = findSpot(placed, item, compact.width, compact.height, {x: 48, up: step * 3, down: step}, band);
      item.collapsed = true;
    }
    if (!spot) {
      const size = compact || item;
      spot = findSpot(placed, item, size.width, size.height, far, band);
      item.collapsed = !!compact;
    }
    if (!spot) {
      item.hidden = true;
      continue;
    }
    const size = item.collapsed ? compact : item;
    Object.assign(item, spot, {width: size.width, height: size.height});
    item.leader = Math.abs(item.y - item.anchorY) > 3 || Math.abs(item.x - item.anchorX) > item.width / 2 - 4;
    placed.push(item);
  }
  // How far the layout strays from the heads: moving an important label, folding a working
  // member's step and hiding anything all cost more.
  return order.reduce(
    (sum, item) =>
      sum +
      (item.hidden
        ? 1e4
        : Math.hypot(item.x - item.anchorX, item.y - item.anchorY) * (1 + Math.max(0, item.priority || 0)) +
          (item.collapsed && item.priority > 0 ? 40 : 0)),
    0
  );
}

export function placeLabels(items, {width, top, bottom, keepClear = []}) {
  const band = {width, top, bottom, keepClear},
    order = [...items].sort((a, b) => (b.priority || 0) - (a.priority || 0) || b.y - a.y);
  for (const item of items) {
    item.anchorX = item.x;
    item.anchorY = item.y;
    item.original = {x: item.x, y: item.y, width: item.width, height: item.height};
  }
  const strain = place(order, band, false);
  // In a crowded room every working member showing one line beats one of them drifting far away.
  if (strain > 0 && items.some(item => item.compact && item.priority > 0)) {
    const first = items.map(({x, y, width, height, hidden, collapsed, leader}) => ({
      x,
      y,
      width,
      height,
      hidden,
      collapsed,
      leader
    }));
    if (place(order, band, true) >= strain) items.forEach((item, i) => Object.assign(item, first[i]));
  }
  for (const item of items) delete item.original;
  return items;
}
