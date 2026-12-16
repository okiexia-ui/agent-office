import assert from 'node:assert/strict';
import test from 'node:test';
import {arcControlPoint, createSceneLinks, normalizeLinks, flowPath} from '../public/scene-links.js';

function createMockThree() {
  const liveGeometries = new Set();
  const liveMaterials = new Set();
  let createdGeometries = 0;
  let createdMaterials = 0;

  class Color {
    constructor(hex = '#000000') {
      this.value = hex;
    }
    set(hex) {
      this.value = hex;
      return this;
    }
  }

  class Vec3 {
    constructor(x = 0, y = 0, z = 0) {
      this.x = x;
      this.y = y;
      this.z = z;
    }
    set(x, y, z) {
      this.x = x;
      this.y = y;
      this.z = z;
      return this;
    }
    setScalar(s) {
      this.x = this.y = this.z = s;
      return this;
    }
  }

  class Object3D {
    constructor() {
      this.children = [];
      this.parent = null;
      this.position = new Vec3();
      this.scale = new Vec3(1, 1, 1);
      this.userData = {};
    }
    add(...items) {
      for (const item of items) {
        if (!item) continue;
        item.parent = this;
        if (!this.children.includes(item)) this.children.push(item);
      }
      return this;
    }
    remove(...items) {
      for (const item of items) {
        const index = this.children.indexOf(item);
        if (index !== -1) {
          this.children.splice(index, 1);
          item.parent = null;
        }
      }
      return this;
    }
  }

  class Group extends Object3D {}

  class BufferAttribute {
    constructor(array, itemSize) {
      this.array = array;
      this.itemSize = itemSize;
      this.needsUpdate = false;
    }
  }

  class BufferGeometry {
    constructor() {
      this.attributes = {};
      this.disposed = false;
      this.boundingSphereCalls = 0;
      createdGeometries++;
      liveGeometries.add(this);
    }
    setAttribute(name, attr) {
      this.attributes[name] = attr;
    }
    computeBoundingSphere() {
      this.boundingSphereCalls++;
    }
    dispose() {
      if (this.disposed) throw new Error('Double-disposed BufferGeometry');
      this.disposed = true;
      liveGeometries.delete(this);
    }
  }

  class SphereGeometry {
    constructor(radius, widthSegments, heightSegments) {
      this.radius = radius;
      this.widthSegments = widthSegments;
      this.heightSegments = heightSegments;
      this.disposed = false;
      createdGeometries++;
      liveGeometries.add(this);
    }
    dispose() {
      if (this.disposed) throw new Error('Double-disposed SphereGeometry');
      this.disposed = true;
      liveGeometries.delete(this);
    }
  }

  class LineBasicMaterial {
    constructor(opts = {}) {
      this.color = new Color(opts.color);
      this.transparent = Boolean(opts.transparent);
      this.opacity = opts.opacity ?? 1;
      this.depthWrite = opts.depthWrite ?? true;
      this.disposed = false;
      createdMaterials++;
      liveMaterials.add(this);
    }
    dispose() {
      if (this.disposed) throw new Error('Double-disposed LineBasicMaterial');
      this.disposed = true;
      liveMaterials.delete(this);
    }
  }

  class MeshStandardMaterial {
    constructor(opts = {}) {
      this.color = new Color(opts.color);
      this.emissive = new Color(opts.emissive);
      this.emissiveIntensity = opts.emissiveIntensity ?? 0;
      this.roughness = opts.roughness ?? 1;
      this.transparent = Boolean(opts.transparent);
      this.opacity = opts.opacity ?? 1;
      this.depthWrite = opts.depthWrite ?? true;
      this.disposed = false;
      createdMaterials++;
      liveMaterials.add(this);
    }
    dispose() {
      if (this.disposed) throw new Error('Double-disposed MeshStandardMaterial');
      this.disposed = true;
      liveMaterials.delete(this);
    }
  }

  class Line extends Object3D {
    constructor(geometry, material) {
      super();
      this.isLine = true;
      this.geometry = geometry;
      this.material = material;
    }
  }

  class Mesh extends Object3D {
    constructor(geometry, material) {
      super();
      this.isMesh = true;
      this.geometry = geometry;
      this.material = material;
    }
  }

  return {
    THREE: {
      Group,
      BufferGeometry,
      BufferAttribute,
      SphereGeometry,
      LineBasicMaterial,
      MeshStandardMaterial,
      Line,
      Mesh
    },
    stats: () => ({
      liveGeometries: liveGeometries.size,
      liveMaterials: liveMaterials.size,
      createdGeometries,
      createdMaterials
    })
  };
}

test('normalizeLinks drops invalid entries, self-links and unsupported kinds, dedupes and caps at 16', () => {
  assert.deepEqual(normalizeLinks(null), []);
  assert.deepEqual(normalizeLinks('not-an-array'), []);

  const cleaned = normalizeLinks([
    null,
    42,
    {from: 'a', to: 'a', kind: 'handoff', label: 'self'},
    {from: ' ', to: 'b', kind: 'handoff'},
    {from: 'a', to: 'b', kind: 'unknown'},
    {from: ' a ', to: ' b ', kind: 'handoff', label: '  交接任务  '},
    {from: 'a', to: 'b', kind: 'handoff', label: 'duplicate'},
    {from: 'a', to: 'b', kind: 'review', label: '独立验收'},
    {from: 'b', to: 'a', kind: 'rework', label: '退回修改'}
  ]);
  assert.deepEqual(cleaned, [
    {from: 'a', to: 'b', kind: 'handoff', label: '交接任务'},
    {from: 'a', to: 'b', kind: 'review', label: '独立验收'},
    {from: 'b', to: 'a', kind: 'rework', label: '退回修改'}
  ]);

  const many = Array.from({length: 25}, (_, i) => ({
    from: 'agent-' + i,
    to: 'agent-' + (i + 1),
    kind: 'handoff',
    label: 'L'.repeat(200)
  }));
  const capped = normalizeLinks(many);
  assert.equal(capped.length, 16);
  assert.equal(capped[0].label.length, 120);
});

test('arcControlPoint elevates midpoint above both endpoints and scales with distance', () => {
  const shortArc = arcControlPoint({x: 0, y: 2.17, z: 0}, {x: 2, y: 2.17, z: 0});
  const longArc = arcControlPoint({x: -8, y: 2.17, z: -3}, {x: 8, y: 2.17, z: 3});
  assert.equal(shortArc.x, 1);
  assert.equal(shortArc.z, 0);
  assert.ok(shortArc.y > 3, 'short arc clears agent head height');
  assert.equal(longArc.x, 0);
  assert.equal(longArc.z, 0);
  assert.ok(longArc.y > shortArc.y, 'longer distance arches higher');
  assert.ok(longArc.y <= 2.17 + 2.6 + 1e-9, 'lift stays gracefully bounded');

  const mixed = arcControlPoint({x: 1, y: 1.52, z: 2}, {x: 5, y: 2.17, z: -2}, 1.4);
  assert.deepEqual(mixed, {x: 3, y: 2.17 + 1.4, z: 0});
});

test('createSceneLinks builds, updates, themes, prunes and disposes links without resource leaks', () => {
  const {THREE, stats} = createMockThree();
  const parent = new THREE.Group();
  const links = createSceneLinks(THREE, parent);

  assert.equal(parent.children.length, 1);
  const root = parent.children[0];
  assert.equal(root.children.length, 0);
  assert.deepEqual(stats(), {liveGeometries: 0, liveMaterials: 0, createdGeometries: 0, createdMaterials: 0});

  const positions = new Map([
    ['writer', {x: -4, y: 0.82, z: 2}],
    ['critic', {x: 2, y: 0.82, z: -2}],
    ['coder', {x: -1, y: 0.17, z: 0}]
  ]);
  const getPos = id => positions.get(id) || null;

  links.setLinks([
    {from: 'writer', to: 'critic', kind: 'handoff', label: '交接'},
    {from: 'critic', to: 'writer', kind: 'rework', label: '退回'},
    {from: 'coder', to: 'critic', kind: 'review', label: '验收'},
    {from: 'missing', to: 'critic', kind: 'handoff', label: '缺席'}
  ]);
  links.update(0.1, getPos);

  // 3 resolvable links: 1 shared bead SphereGeometry + 3 BufferGeometries = 4 geometries; 3 * 2 materials = 6.
  assert.equal(root.children.length, 3);
  assert.equal(stats().liveGeometries, 4);
  assert.equal(stats().liveMaterials, 6);

  const handoffGroup = root.children[0];
  const [line, beadA, beadB] = handoffGroup.children;
  assert.equal(line.isLine, true);
  assert.equal(beadA.isMesh, true);
  assert.equal(beadB.isMesh, true);
  assert.equal(line.material.color.value, '#4c8c78');
  assert.equal(beadA.material.emissive.value, '#4c8c78');

  // Verify curve starts and ends at head height (y + 1.35).
  const pts = line.geometry.attributes.position.array;
  assert.equal(pts[0], -4);
  assert.ok(Math.abs(pts[1] - (0.82 + 1.35)) < 1e-5);
  assert.equal(pts[2], 2);
  assert.equal(pts[pts.length - 3], 2);
  assert.ok(Math.abs(pts[pts.length - 2] - (0.82 + 1.35)) < 1e-5);
  assert.equal(pts[pts.length - 1], -2);

  // Opposite link between the same pair arches higher so arcs do not overlap.
  const reworkPts = root.children[1].children[0].geometry.attributes.position.array;
  const midIdx = Math.floor(pts.length / 6) * 3;
  assert.ok(reworkPts[midIdx + 1] > pts[midIdx + 1], 'paired arcs separate vertically');
  assert.ok(Math.abs(reworkPts[midIdx + 2] - pts[midIdx + 2]) > 0.5, 'opposite lanes stay apart when seen from above');
  const curves = [];
  links.visitCurves((link, curve) => curves.push([link.kind, curve]));
  assert.equal(curves.length, 3);
  assert.equal(curves[0][0], 'handoff');
  assert.equal(curves[0][1][2].x, 2);

  // Advancing dt moves beads smoothly without reallocating geometry/materials.
  const prevX = beadA.position.x;
  const createdBefore = stats();
  links.update(0.25, getPos);
  assert.notEqual(beadA.position.x, prevX);
  assert.equal(stats().createdGeometries, createdBefore.createdGeometries);
  assert.equal(stats().createdMaterials, createdBefore.createdMaterials);

  // Moving an agent updates curve vertices in place.
  line.geometry.attributes.position.needsUpdate = false;
  positions.set('writer', {x: -2, y: 0.17, z: 3});
  links.update(0.05, getPos);
  assert.equal(line.geometry.attributes.position.needsUpdate, true);
  assert.equal(pts[0], -2);
  assert.ok(Math.abs(pts[1] - (0.17 + 1.35)) < 1e-5);

  // Night mode switches palette colors and boosts emissive/opacity.
  const dayOpacity = line.material.opacity;
  const dayEmissive = beadA.material.emissiveIntensity;
  links.setNight(true);
  assert.equal(line.material.color.value, '#73c2a8');
  assert.equal(root.children[1].children[0].material.color.value, '#e8826e');
  assert.equal(root.children[2].children[0].material.color.value, '#f0b35e');
  assert.ok(line.material.opacity > dayOpacity);
  assert.ok(beadA.material.emissiveIntensity > dayEmissive);
  links.setNight(false);
  assert.equal(line.material.color.value, '#4c8c78');

  // If an agent disappears from the scene, its links are disposed immediately on update.
  positions.delete('coder');
  links.update(0.05, getPos);
  assert.equal(root.children.length, 2);
  assert.equal(stats().liveGeometries, 3);
  assert.equal(stats().liveMaterials, 4);

  // Clearing links disposes every geometry (including shared bead geometry) and material.
  links.setLinks([]);
  assert.equal(root.children.length, 0);
  assert.equal(stats().liveGeometries, 0);
  assert.equal(stats().liveMaterials, 0);

  // Adding a link back then calling dispose() frees everything and detaches root from parentGroup.
  links.setLinks([{from: 'writer', to: 'critic', kind: 'review', label: '复审'}]);
  links.update(0.05, getPos);
  assert.equal(root.children.length, 1);
  assert.equal(stats().liveGeometries, 2);
  assert.equal(stats().liveMaterials, 2);

  links.dispose();
  links.dispose(); // idempotent
  assert.equal(parent.children.length, 0);
  assert.equal(stats().liveGeometries, 0);
  assert.equal(stats().liveMaterials, 0);

  // Calls after dispose do not allocate or throw.
  links.setLinks([{from: 'writer', to: 'critic', kind: 'handoff'}]);
  links.update(0.1, getPos);
  assert.equal(stats().liveGeometries, 0);
  assert.equal(stats().liveMaterials, 0);
});

test('stationary direction markers point to the recipient at any zoom', () => {
  const a = {x: 0, y: 10},
    b = {x: 50, y: 10},
    c = {x: 100, y: 10};
  const arrow = (from, to) =>
    flowPath(from, b, to)
      .arrow.match(/-?[\d.]+/g)
      .map(Number);
  const forward = arrow(a, c),
    reverse = arrow(c, a);
  assert.ok(forward[2] > forward[0] && forward[2] > forward[4]);
  assert.ok(reverse[2] < reverse[0] && reverse[2] < reverse[4]);
  assert.equal(flowPath(a, b, a), null);
  assert.doesNotMatch(flowPath(a, {x: 100, y: 12}, c).line, /NaN|undefined/);
  const top = flowPath({x: 0, y: 0}, {x: 50, y: 0}, {x: 100, y: 0}, 12, 0);
  const pts = top.line.match(/-?[\d.]+/g).map(Number);
  assert.ok(pts[0] >= 12 && pts[0] < 12.3 && pts[4] <= 88 && pts[4] > 87.7);
  assert.equal(pts[2], 50);
});
