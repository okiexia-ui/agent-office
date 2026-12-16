// 3D collaboration link arcs between office members: translucent quadratic Bezier curves
// with travelling light beads showing active handoffs, independent reviews and rework loops.
const LINK_KINDS = new Set(['handoff', 'review', 'rework']);
const MAX_LINKS = 16;
const HEAD_OFFSET_Y = 1.35;
const SEGMENTS = 18;

const PALETTE = {
  handoff: {day: '#4c8c78', night: '#73c2a8', speed: 0.42},
  review: {day: '#c8883a', night: '#f0b35e', speed: 0.4},
  rework: {day: '#c25d4a', night: '#e8826e', speed: 0.54}
};

export function normalizeLinks(links) {
  if (!Array.isArray(links)) return [];
  const out = [];
  const seen = new Set();
  for (const item of links) {
    if (out.length >= MAX_LINKS) break;
    if (!item || typeof item !== 'object') continue;
    const from = typeof item.from === 'string' ? item.from.trim() : '';
    const to = typeof item.to === 'string' ? item.to.trim() : '';
    const kind = typeof item.kind === 'string' ? item.kind.trim() : '';
    if (!from || !to || from === to || !LINK_KINDS.has(kind)) continue;
    const key = `${from}->${to}:${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = typeof item.label === 'string' ? item.label.trim().slice(0, 120) : '';
    out.push({from, to, kind, label});
  }
  return out;
}

export function arcControlPoint(from, to, lift) {
  const dist = Math.hypot(to.x - from.x, to.z - from.z);
  const extra = Number.isFinite(lift) ? lift : Math.min(2.6, Math.max(0.9, 0.65 + dist * 0.18));
  return {
    x: (from.x + to.x) / 2,
    y: Math.max(from.y, to.y) + extra,
    z: (from.z + to.z) / 2
  };
}

function validPos(p) {
  return Boolean(p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z));
}

function sampleQuad(p0, p1, p2, t) {
  const inv = 1 - t;
  const a = inv * inv;
  const b = 2 * inv * t;
  const c = t * t;
  return {
    x: a * p0.x + b * p1.x + c * p2.x,
    y: a * p0.y + b * p1.y + c * p2.y,
    z: a * p0.z + b * p1.z + c * p2.z
  };
}

function pairKey(a, b) {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

// Project the same curve as the WebGL beads. A screen-sized arrow stays legible
// on a small stage and still shows direction with reduced motion enabled.
export function flowPath(a, b, c, radius = 0, headOffset = 0) {
  const length = Math.hypot(c.x - a.x, c.y - a.y);
  if (length < 10) return null;
  // Clip the overlay at each head. In plan view the 3D head offset
  // projects to almost zero, and the line would otherwise cross the hat.
  const trim = (center, reverse) => {
    let lo = 0,
      hi = 0.26;
    if (radius <= headOffset) return 0;
    for (let i = 0; i < 7; i++) {
      const mid = (lo + hi) / 2;
      const q = sampleQuad(a, b, c, reverse ? 1 - mid : mid);
      if (Math.hypot(q.x - center.x, q.y - center.y - headOffset) < radius) lo = mid;
      else hi = mid;
    }
    return hi;
  };
  const start = trim(a, false),
    end = 1 - trim(c, true);
  const from = sampleQuad(a, b, c, start),
    to = sampleQuad(a, b, c, end);
  const control = axis =>
    from[axis] + (end - start) * ((1 - start) * (b[axis] - a[axis]) + start * (c[axis] - b[axis]));
  const t = start + (end - start) * 0.63;
  const p = sampleQuad(a, b, c, t);
  const dx = (1 - t) * (b.x - a.x) + t * (c.x - b.x);
  const dy = (1 - t) * (b.y - a.y) + t * (c.y - b.y);
  const k = Math.min(5.3, length * 0.105) / (Math.hypot(dx, dy) || 1);
  const x = dx * k,
    y = dy * k;
  const point = (x, y) => x.toFixed(1) + ' ' + y.toFixed(1);
  return {
    line: 'M' + point(from.x, from.y) + 'Q' + point(control('x'), control('y')) + ' ' + point(to.x, to.y),
    arrow:
      'M' +
      point(p.x - x - y * 0.78, p.y - y + x * 0.78) +
      'L' +
      point(p.x + x, p.y + y) +
      'L' +
      point(p.x - x + y * 0.78, p.y - y - x * 0.78) +
      'Z'
  };
}

const noopRaycast = () => {};

export function createSceneLinks(THREE, parentGroup) {
  const root = new THREE.Group();
  root.name = 'coordinator-links';
  if (root.userData) root.userData.dynamic = true;
  parentGroup.add(root);

  let night = false;
  let disposed = false;
  let activeLinks = [];
  let beadGeo = null;
  const entries = new Map();

  const colorOf = kind => (night ? PALETTE[kind].night : PALETTE[kind].day);

  function applyTheme(entry) {
    const color = colorOf(entry.link.kind);
    entry.lineMat.color.set(color);
    entry.lineMat.opacity = night ? 0.74 : 0.48;
    entry.beadMat.color.set(color);
    entry.beadMat.emissive.set(color);
    entry.beadMat.emissiveIntensity = night ? 1.15 : 0.45;
    entry.beadMat.opacity = night ? 0.96 : 0.86;
  }

  function releaseSharedGeo() {
    if (entries.size === 0 && beadGeo) {
      beadGeo.dispose();
      beadGeo = null;
    }
  }

  function removeEntry(key) {
    const entry = entries.get(key);
    if (!entry) return;
    root.remove(entry.group);
    entry.lineGeo.dispose();
    entry.lineMat.dispose();
    entry.beadMat.dispose();
    entries.delete(key);
    releaseSharedGeo();
  }

  function createEntry(key, link) {
    if (!beadGeo) beadGeo = new THREE.SphereGeometry(0.068, 10, 8);
    const positions = new Float32Array((SEGMENTS + 1) * 3);
    const lineGeo = new THREE.BufferGeometry();
    const attr = new THREE.BufferAttribute(positions, 3);
    lineGeo.setAttribute('position', attr);

    const color = colorOf(link.kind);
    const lineMat = new THREE.LineBasicMaterial({
      color,
      transparent: true,
      opacity: night ? 0.74 : 0.48,
      depthWrite: false
    });
    const line = new THREE.Line(lineGeo, lineMat);
    line.raycast = noopRaycast;

    const beadMat = new THREE.MeshStandardMaterial({
      color,
      emissive: color,
      emissiveIntensity: night ? 1.15 : 0.45,
      roughness: 0.35,
      transparent: true,
      opacity: night ? 0.96 : 0.86,
      depthWrite: false
    });
    const beads = [0, 1].map(() => {
      const mesh = new THREE.Mesh(beadGeo, beadMat);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      mesh.raycast = noopRaycast;
      return mesh;
    });

    const group = new THREE.Group();
    group.add(line, beads[0], beads[1]);
    root.add(group);

    const entry = {key, link, group, line, lineGeo, lineMat, attr, positions, beadMat, beads, phase: 0, stamp: ''};
    entries.set(key, entry);
    return entry;
  }

  function setLinks(links) {
    if (disposed) return;
    activeLinks = normalizeLinks(links);
    const keep = new Set(activeLinks.map(l => `${l.from}->${l.to}:${l.kind}`));
    for (const key of [...entries.keys()]) {
      if (!keep.has(key)) removeEntry(key);
    }
  }

  function setNight(value) {
    night = Boolean(value);
    for (const entry of entries.values()) applyTheme(entry);
  }

  function update(dt, getAgentPosition) {
    if (disposed || typeof getAgentPosition !== 'function') return;
    const step = Number.isFinite(dt) && dt > 0 ? Math.min(0.5, dt) : 0;
    const pairCounts = new Map();
    const resolved = new Set();

    for (const link of activeLinks) {
      const key = `${link.from}->${link.to}:${link.kind}`;
      const rawFrom = getAgentPosition(link.from);
      const rawTo = getAgentPosition(link.to);
      if (!validPos(rawFrom) || !validPos(rawTo)) {
        removeEntry(key);
        continue;
      }
      resolved.add(key);
      let entry = entries.get(key);
      if (!entry) entry = createEntry(key, link);
      else entry.link = link;

      const pk = pairKey(link.from, link.to);
      const lane = pairCounts.get(pk) || 0;
      pairCounts.set(pk, lane + 1);

      const p0 = {x: rawFrom.x, y: rawFrom.y + HEAD_OFFSET_Y, z: rawFrom.z};
      const p2 = {x: rawTo.x, y: rawTo.y + HEAD_OFFSET_Y, z: rawTo.z};
      const base = arcControlPoint(p0, p2);
      // Height alone cannot separate reverse links in the top view. Offset
      // lanes perpendicular to the pair in a consistent world direction.
      const dx = p2.x - p0.x,
        dz = p2.z - p0.z;
      const len = Math.hypot(dx, dz);
      const offset =
        ((link.from < link.to ? 1 : -1) *
          (lane % 2 ? -1 : 1) *
          (1 + Math.floor(lane / 2)) *
          Math.min(0.91, len * 0.19)) /
        (len || 1);
      const p1 = {x: base.x - dz * offset, y: base.y + lane * 0.34, z: base.z + dx * offset};

      const stamp = `${p0.x.toFixed(3)},${p0.y.toFixed(3)},${p0.z.toFixed(3)}|${lane}|${p2.x.toFixed(3)},${p2.y.toFixed(3)},${p2.z.toFixed(3)}`;
      if (entry.stamp !== stamp) {
        entry.stamp = stamp;
        entry.curve = [p0, p1, p2];
        for (let i = 0; i <= SEGMENTS; i++) {
          const pt = sampleQuad(p0, p1, p2, i / SEGMENTS);
          const at = i * 3;
          entry.positions[at] = pt.x;
          entry.positions[at + 1] = pt.y;
          entry.positions[at + 2] = pt.z;
        }
        entry.attr.needsUpdate = true;
        entry.lineGeo.computeBoundingSphere?.();
      }

      entry.phase = (entry.phase + step * PALETTE[link.kind].speed * Math.min(1.5, 6 / (len + 1))) % 1;
      for (let i = 0; i < 2; i++) {
        const u = (entry.phase + 0.15 + i * 0.5) % 1;
        const pt = sampleQuad(p0, p1, p2, u);
        const bead = entry.beads[i];
        bead.position.set(pt.x, pt.y, pt.z);
        bead.scale.setScalar(0.8 + 0.66 * Math.sin(Math.PI * u));
      }
    }

    for (const key of [...entries.keys()]) {
      if (!resolved.has(key)) removeEntry(key);
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    activeLinks = [];
    for (const key of [...entries.keys()]) removeEntry(key);
    releaseSharedGeo();
    parentGroup.remove(root);
  }

  function visitCurves(visit) {
    for (const entry of entries.values()) visit(entry.link, entry.curve);
  }

  return {setLinks, setNight, update, visitCurves, dispose};
}
