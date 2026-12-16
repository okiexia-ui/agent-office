import * as THREE from 'three';
import {oakTexture, roundedBox, softSpots} from './scene-geometry.js';
import {OrbitControls} from './vendor/OrbitControls.js';
import {MODELS} from './data.js';
import {codingEngine} from './coding-activity.js';
import {DESKS, assignSeats} from './layout.js';
import {
  FLOOR_Y,
  AISLE_X,
  PODS,
  PLANTERS,
  LOUNGE,
  DESK_SPOTS,
  REST_SPOTS,
  PING_PONG,
  CAT_ROUTE,
  VACUUM_ROUTE,
  surfaceY
} from './scene-floor.js';
import {atSpot, chooseSpots, planTrips, sampleTrip, remainingSteps, LEG, walkingPose} from './scene-motion.js';
import {CAMERA_LIMITS, CAMERA_PRESETS, cameraFrame, boundedZoom, orbitPosition} from './camera.js';
import {placeLabels} from './labels.js';
import {appearanceOf, FACE_COLORS} from './appearance.js';
import {createSceneLinks, normalizeLinks, flowPath} from './scene-links.js';
import {SPACE_LANDMARKS, pickSceneHit, resolveHoverCue} from './scene-nav.js';

// Parts smaller than this (world units, about 12 cm) cast no shadow.
const SMALL_PART = 0.12;
const memberColor = agent => (/^#[0-9a-f]{6}$/i.test(agent.color) ? agent.color : MODELS[agent.model].color);
// Colour and look together decide how a member is built; a change to either rebuilds the body.
const lookKey = agent => [memberColor(agent), ...Object.values(appearanceOf(agent.appearance))].join(',');
// Blend two #rrggbb colours in sRGB, for details that follow the face colour.
const mix = (a, b, k) =>
  '#' +
  [1, 3, 5]
    .map(i =>
      Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - k) + parseInt(b.slice(i, i + 2), 16) * k)
        .toString(16)
        .padStart(2, '0')
    )
    .join('');
const SVG = 'http://www.w3.org/2000/svg';
const vec = (x, y, z) => new THREE.Vector3(x, y, z);
const turn = (from, to) => {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
};
const hash = n => {
  let x = Math.imul(n | 0, 2654435761) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 2246822519) >>> 0;
  return (x ^ (x >>> 13)) >>> 0;
};
const smooth = (a, b, v) => {
  const k = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return k * k * (3 - 2 * k);
};
const bounce = v => 1 - Math.abs((((v % 2) + 2) % 2) - 1);

export class OfficeScene {
  constructor(container, labels, onSelect, onZoom, onDesk, onActivity, onViewChange, options = {}) {
    this.onViewChange = onViewChange;
    // Embedded beside the chat, the scene is small: fewer pixels and a smaller shadow map
    // look the same there and cost far less.
    this.embedded = options.embedded ?? document.body.classList.contains('embedded-office');
    // Pixels kept clear of the room (frame) and of label anchors (labels) by page controls.
    this.insets = this.embedded
      ? {frame: {top: 42, bottom: 10}, labelTop: 62, labelBottom: 12}
      : {frame: {top: 64, bottom: 18}, labelTop: 88, labelBottom: 12};
    this.onScreen = true;
    this.dragMode = 'rotate';
    this.onDesk = onDesk;
    this.onActivity = onActivity;
    this.onSpaceAction = options.onSpaceAction || null;
    this.workstations = new Map();
    this.hotspots = [];
    this.spaceTargets = [];
    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.hoverRaf = 0;
    this.hoverEvent = null;
    this.hoverCursor = '';
    this.hoverTitle = '';
    this.hoveredSpace = null;
    this.effects = {};
    this.container = container;
    this.labels = labels;
    // Thin lines from a label that had to move back to the head it belongs to.
    this.leaders = document.createElementNS(SVG, 'svg');
    this.leaders.setAttribute('class', 'label-leaders');
    this.leaders.setAttribute('aria-hidden', 'true');
    this.leaderLines = document.createElementNS(SVG, 'path');
    this.leaderTips = document.createElementNS(SVG, 'path');
    this.leaderTips.setAttribute('class', 'tips');
    this.flowGuides = ['handoff', 'review', 'rework'].map(kind => {
      const path = document.createElementNS(SVG, 'path');
      const tip = document.createElementNS(SVG, 'path');
      path.setAttribute('class', 'flow-track ' + kind);
      tip.setAttribute('class', 'flow-tip ' + kind);
      this.leaders.append(path, tip);
      return {kind, path, tip};
    });
    this.leaders.append(this.leaderLines, this.leaderTips);
    labels.prepend(this.leaders);
    this.onSelect = onSelect;
    this.onZoom = onZoom;
    this.characters = new Map();
    this.clock = new THREE.Clock();
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    this.reducedMotion = motion.matches;
    motion.addEventListener('change', event => {
      this.reducedMotion = event.matches;
      if (this.reducedMotion) {
        for (const obj of this.characters.values()) this.place(obj, obj.destination || obj.spot);
        this.confetti.visible = false;
      }
    });
    this.night = false;
    this.labelAnchor = new THREE.Vector3();
    this.dragging = false;
    this.lastCameraMove = 0;
    this.lastFrame = 0;
    this.agentSignature = '';
    this.trees = [];
    this.bursts = [];
    this.spriteMaterials = new Map();
    this.podLights = [];
    this.linkedMembers = new Set();
    this.lastTime = 0;
    this.rallyTime = 0;
    this.players = [undefined, undefined];
    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(-10, 10, 8, -8, 0.1, 150);
    this.camera.position.set(...CAMERA_PRESETS.overview.pos);
    this.renderer = new THREE.WebGLRenderer({antialias: true, alpha: true, powerPreference: 'low-power'});
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, this.embedded ? 1.5 : 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.82;
    container.appendChild(this.renderer.domElement);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(...CAMERA_PRESETS.overview.target);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.09;
    this.controls.enablePan = true;
    this.controls.rotateSpeed = 0.65;
    this.controls.zoomSpeed = 0.8;
    this.controls.panSpeed = 0.8;
    Object.assign(this.controls, {
      minPolarAngle: CAMERA_LIMITS.minPolar,
      maxPolarAngle: CAMERA_LIMITS.maxPolar,
      minZoom: CAMERA_LIMITS.minZoom,
      maxZoom: CAMERA_LIMITS.maxZoom
    });
    this.controls.touches = {ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN};
    this.controls.update();
    this.controls.addEventListener('start', () => {
      this.cameraAnimation = null;
      this.dragging = true;
      this.clearHover();
      this.onViewChange?.(null);
    });
    this.controls.addEventListener('end', () => {
      this.dragging = false;
    });
    this.renderer.domElement.tabIndex = 0;
    this.renderer.domElement.setAttribute('aria-label', '旋转和平移办公室');
    this.renderer.domElement.setAttribute('aria-describedby', 'camera-help');
    this.renderer.domElement.addEventListener('keydown', event => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const steps = {ArrowLeft: [-0.2, 0], ArrowRight: [0.2, 0], ArrowUp: [0, -0.15], ArrowDown: [0, 0.15]};
      if (steps[event.key]) this.orbit(...steps[event.key]);
      else if (event.key === '+' || event.key === '=') this.zoom(0.15);
      else if (event.key === '-') this.zoom(-0.15);
      else if (event.key === '0') this.setView('overview');
      else return;
      event.preventDefault();
      event.stopPropagation();
    });
    this.controls.addEventListener('change', () => {
      this.lastCameraMove = performance.now();
      this.onZoom?.(Math.round(this.camera.zoom * 100));
    });
    this.hemi = new THREE.HemisphereLight(0xfffaf2, 0xe2ccbb, 1.82);
    this.scene.add(this.hemi);
    this.sun = new THREE.DirectionalLight(0xfff1db, 2.45);
    this.sun.position.set(-9, 18, 8);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.setScalar(this.embedded ? 1024 : 2048);
    Object.assign(this.sun.shadow.camera, {left: -19, right: 19, top: 19, bottom: -19, near: 1, far: 60});
    this.sun.shadow.normalBias = 0.022;
    this.sun.shadow.bias = -0.00015;
    this.sun.shadow.radius = 4;
    this.scene.add(this.sun);
    this.fill = new THREE.DirectionalLight(0xdcecff, 1.02);
    this.fill.position.set(8, 7, -7);
    this.scene.add(this.fill);
    this.materialCache = new Map();
    this.swayTime = {value: 0};
    this.buildOffice();
    this.guide = new THREE.InstancedMesh(
      new THREE.CircleGeometry(0.078, 12).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({color: '#006f64', toneMapped: false, depthWrite: false}),
      64
    );
    this.guide.visible = false;
    this.guide.frustumCulled = false;
    this.guideMatrix = new THREE.Matrix4();
    this.footShadows = softSpots([], '#37251e', 0.42, DESKS.length + 2);
    this.shadowMatrix = new THREE.Matrix4();
    this.scene.add(this.guide, this.footShadows);
    // Passing the entire THREE namespace here prevents esbuild from dropping unused renderers and loaders.
    this.links = createSceneLinks(
      {
        Group: THREE.Group,
        Mesh: THREE.Mesh,
        Line: THREE.Line,
        BufferAttribute: THREE.BufferAttribute,
        BufferGeometry: THREE.BufferGeometry,
        SphereGeometry: THREE.SphereGeometry,
        MeshStandardMaterial: THREE.MeshStandardMaterial,
        LineBasicMaterial: THREE.LineBasicMaterial
      },
      this.scene
    );
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    // Stop drawing while the office is scrolled out of view (also inside an iframe).
    if ('IntersectionObserver' in window)
      new IntersectionObserver(([entry]) => {
        this.onScreen = entry.isIntersecting;
      }).observe(container);
    this.resize();
    this.pointerStart = null;
    container.addEventListener('pointerdown', event => {
      this.cameraAnimation = null;
      this.pointerStart =
        event.isPrimary && event.button === 0
          ? {id: event.pointerId, x: event.clientX, y: event.clientY, moved: false}
          : null;
    });
    container.addEventListener('pointermove', event => {
      const p = this.pointerStart;
      if (p && p.id === event.pointerId && Math.hypot(event.clientX - p.x, event.clientY - p.y) > 5) p.moved = true;
      this.hover(event);
    });
    container.addEventListener('pointerleave', () => this.clearHover());
    container.addEventListener('pointerup', event => {
      const p = this.pointerStart;
      this.pointerStart = null;
      if (p && p.id === event.pointerId && !p.moved && Math.hypot(event.clientX - p.x, event.clientY - p.y) < 5)
        this.pick(event);
    });
    container.addEventListener('pointercancel', () => {
      this.pointerStart = null;
      this.clearHover();
    });
    for (const type of ['pointerup', 'pointercancel', 'blur'])
      window.addEventListener(type, () => {
        this.dragging = false;
        this.pointerStart = null;
      });
    this.animate = this.animate.bind(this);
    this.renderer.setAnimationLoop(this.animate);
  }
  mat(color, roughness = 0.8) {
    const key = color + ':' + roughness;
    if (!this.materialCache.has(key)) {
      const m = new THREE.MeshStandardMaterial({color, roughness});
      m.userData.bake = true;
      this.materialCache.set(key, m);
    }
    return this.materialCache.get(key);
  }
  bakedMaterial(roughness) {
    const key = 'baked:' + roughness;
    if (!this.materialCache.has(key))
      this.materialCache.set(key, new THREE.MeshStandardMaterial({vertexColors: true, roughness}));
    return this.materialCache.get(key);
  }
  // Foliage: a colour like mat(), but bake() gives it swayMaterial(), whose vertices move a
  // few centimetres in the breeze, all plants in a single draw call. The phase follows the
  // position, so no two leaves move together. Shadows stay put; at this size nobody can tell.
  leafMat(color) {
    const key = 'sway:' + color;
    if (!this.materialCache.has(key)) {
      const m = new THREE.MeshStandardMaterial({color, roughness: 0.8});
      m.userData.bake = m.userData.sway = true;
      this.materialCache.set(key, m);
    }
    return this.materialCache.get(key);
  }
  swayMaterial(roughness) {
    const key = 'swaying:' + roughness;
    if (!this.materialCache.has(key)) {
      const m = new THREE.MeshStandardMaterial({vertexColors: true, roughness});
      m.onBeforeCompile = shader => {
        shader.uniforms.swayTime = this.swayTime;
        shader.vertexShader =
          'uniform float swayTime;\n' +
          shader.vertexShader.replace(
            '#include <begin_vertex>',
            `#include <begin_vertex>
            float swayPhase = swayTime * 1.3 + position.x * 0.9 + position.z * 0.6 + position.y * 2.2;
            transformed.x += sin(swayPhase) * 0.022;
            transformed.z += sin(swayPhase * 0.8 + 1.7) * 0.016;`
          );
      };
      m.customProgramCacheKey = () => 'office-sway';
      this.materialCache.set(key, m);
    }
    return this.materialCache.get(key);
  }
  // Draw calls, not triangles, are what made this scene heavy: every plank, key and cushion
  // was its own mesh. bake() folds the meshes under `root` into one vertex-coloured mesh per
  // roughness and shadow setting (foliage gets its own, swaying one). Subtrees marked `userData.dynamic` are left alone so they
  // can keep moving. The originals stay in the graph, hidden, because clicks are still
  // resolved against them (Raycaster ignores `visible`).
  bake(root) {
    root.updateWorldMatrix(true, true);
    const inverse = new THREE.Matrix4().copy(root.matrixWorld).invert(),
      buckets = new Map();
    const collect = o => {
      if (o !== root && o.userData.dynamic) return;
      if (o.isMesh && o.visible) {
        const m = o.material,
          kind = m.userData.bake
            ? (m.userData.sway ? 's:' : 'c:') + m.roughness
            : m.userData.merge
              ? 'm:' + m.uuid
              : null;
        if (kind) {
          const key = `${kind}:${+o.castShadow}:${+o.receiveShadow}`;
          if (!buckets.has(key)) buckets.set(key, []);
          buckets.get(key).push(o);
        }
      }
      for (const child of o.children) collect(child);
    };
    collect(root);
    const local = new THREE.Matrix4(),
      normalMatrix = new THREE.Matrix3(),
      v = new THREE.Vector3();
    for (const meshes of buckets.values()) {
      if (meshes.length < 2) continue;
      const first = meshes[0],
        colored = !!first.material.userData.bake,
        sway = !!first.material.userData.sway;
      let vertexCount = 0,
        indexCount = 0;
      for (const mesh of meshes) {
        const g = mesh.geometry;
        vertexCount += g.attributes.position.count;
        indexCount += g.index ? g.index.count : g.attributes.position.count;
      }
      const position = new Float32Array(vertexCount * 3),
        normal = new Float32Array(vertexCount * 3),
        color = colored ? new Float32Array(vertexCount * 3) : null,
        index = new Uint32Array(indexCount);
      let vertexOffset = 0,
        indexOffset = 0;
      for (const mesh of meshes) {
        const g = mesh.geometry,
          p = g.attributes.position,
          n = g.attributes.normal,
          c = mesh.material.color;
        local.multiplyMatrices(inverse, mesh.matrixWorld);
        normalMatrix.getNormalMatrix(local);
        for (let i = 0; i < p.count; i++) {
          const at = (vertexOffset + i) * 3;
          v.fromBufferAttribute(p, i).applyMatrix4(local);
          position[at] = v.x;
          position[at + 1] = v.y;
          position[at + 2] = v.z;
          v.fromBufferAttribute(n, i).applyMatrix3(normalMatrix).normalize();
          normal[at] = v.x;
          normal[at + 1] = v.y;
          normal[at + 2] = v.z;
          if (color) {
            color[at] = c.r;
            color[at + 1] = c.g;
            color[at + 2] = c.b;
          }
        }
        if (g.index) for (let i = 0; i < g.index.count; i++) index[indexOffset++] = g.index.getX(i) + vertexOffset;
        else for (let i = 0; i < p.count; i++) index[indexOffset++] = vertexOffset + i;
        vertexOffset += p.count;
        mesh.visible = false;
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
      geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
      if (color) geometry.setAttribute('color', new THREE.BufferAttribute(color, 3));
      geometry.setIndex(new THREE.BufferAttribute(index, 1));
      const merged = new THREE.Mesh(
        geometry,
        sway
          ? this.swayMaterial(first.material.roughness)
          : colored
            ? this.bakedMaterial(first.material.roughness)
            : first.material
      );
      merged.castShadow = first.castShadow;
      merged.receiveShadow = first.receiveShadow;
      merged.raycast = () => {};
      root.add(merged);
    }
  }
  group(x, y, z, parent = this.scene) {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    parent.add(g);
    return g;
  }
  box(w, h, d, color, x, y, z, parent = this.scene, round = 0) {
    const geo = round ? roundedBox(w, h, d, round, round >= 0.075 ? 2 : 1) : new THREE.BoxGeometry(w, h, d);
    const m = new THREE.Mesh(geo, this.mat(color));
    m.position.set(x, y, z);
    // Shadows of keys, buttons and other tiny parts are invisible at this distance,
    // but each one would still be drawn again into the shadow map.
    m.castShadow = Math.max(w, h, d) >= SMALL_PART;
    m.receiveShadow = true;
    parent.add(m);
    return m;
  }
  // Detail follows size: a 3 cm eye does not need the segments of a tree crown.
  sphere(r, color, x, y, z, parent = this.scene, sx = 1, sy = 1, sz = 1) {
    const size = r * Math.max(sx, sy, sz),
      [widthSegments, heightSegments] =
        size >= 0.4 ? [20, 14] : size >= 0.15 ? [14, 10] : size >= 0.07 ? [10, 8] : [8, 6];
    const m = new THREE.Mesh(new THREE.SphereGeometry(r, widthSegments, heightSegments), this.mat(color, 0.8));
    m.position.set(x, y, z);
    m.scale.set(sx, sy, sz);
    m.castShadow = size * 2 >= SMALL_PART;
    m.receiveShadow = true;
    parent.add(m);
    return m;
  }
  cylinder(rt, rb, h, color, x, y, z, parent = this.scene, segments = 24) {
    const r = Math.max(rt, rb),
      detail = Math.min(segments, r >= 0.3 ? 24 : r >= 0.1 ? 16 : 10);
    const m = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, detail), this.mat(color));
    m.position.set(x, y, z);
    m.castShadow = Math.max(r * 2, h) >= SMALL_PART;
    m.receiveShadow = true;
    parent.add(m);
    return m;
  }
  text(text, w = 256, h = 80, size = 28, color = '#7d836d', background = null) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.fillStyle = color;
    ctx.font = `500 ${size}px Arial, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, w / 2, h / 2);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return new THREE.MeshBasicMaterial({map: tex, transparent: !background, side: THREE.DoubleSide});
  }
  floorText(text, w, x, z, color) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(w, (w * 96) / 768), this.text(text, 768, 96, 27, color));
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, 0.24, z);
    this.scene.add(m);
  }

  buildOffice() {
    const s = this.scene;
    // The page shows through the canvas; this plane only catches shadows.
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), new THREE.ShadowMaterial({opacity: 0.13}));
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.38;
    ground.receiveShadow = true;
    s.add(ground);
    this.ground = ground;
    // A recessed dark foot, birch edge and oak surface make a single plinth.
    this.box(22.06, 0.24, 13.34, '#234e4b', 0, -0.255, 0, s, 0.11);
    this.box(22.42, 0.25, 13.68, '#b77747', 0, -0.06, 0, s, 0.1);
    this.box(22.38, 0.09, 13.64, '#f7d5a6', 0, 0.093, 0, s, 0.052);
    const wood = new THREE.Mesh(
      new THREE.PlaneGeometry(22.14, 13.4),
      new THREE.MeshStandardMaterial({map: oakTexture(), roughness: 0.84})
    );
    wood.rotation.x = -Math.PI / 2;
    wood.position.y = 0.14;
    wood.receiveShadow = true;
    s.add(wood);
    this.contacts = [[0, -0.373, 0, 30, 19]];
    this.warmSpots = [];
    this.buildRugs();
    const glass = new THREE.MeshPhysicalMaterial({
      color: '#92d8ec',
      transparent: true,
      opacity: 0.23,
      roughness: 0.12,
      depthWrite: false,
      side: THREE.DoubleSide
    });
    glass.userData.merge = true;
    this.glass = glass;
    // The lanterns, floor lamps and phone booth light share one material, lit at night.
    this.glow = new THREE.MeshStandardMaterial({
      color: '#fff4dc',
      emissive: '#ffc77a',
      emissiveIntensity: 0,
      roughness: 0.4
    });
    this.glow.userData.merge = true;
    this.buildWindows();
    // Garden glimpses are behind the cutaway. Keep the two open sides clear.
    for (const pos of [
      [-12.1, -4.6, 1.02],
      [-8.2, -7.8, 1.06],
      [-1.1, -7.95, 0.94],
      [7.8, -7.94, 1.08],
      [-12.15, 3.95, 0.88]
    ])
      this.tree(...pos);
    this.plant(-10.55, -6.1, 0.8);
    this.plant(-10.55, 6.15, 0.8);
    this.plant(1.6, -6.15, 0.75);
    this.plant(10.5, -0.9, 0.85);
    this.plant(10.5, 5.9, 0.9);
    this.buildDetails();
    this.wallClock(2.8, 2.56, -6.38);
    DESKS.forEach((desk, i) => this.desk(desk, i));
    for (const {x, z} of PODS) {
      const light = new THREE.PointLight('#ffcf8f', 0, 8.5, 1.4);
      light.visible = false;
      light.position.set(x, 2.3, z);
      s.add(light);
      this.podLights.push({light, x, z});
    }
    this.loungeLight = new THREE.PointLight('#ffd6a0', 0, 9, 1.4);
    this.loungeLight.visible = false;
    this.loungeLight.position.set(7.4, 2.4, -0.5);
    s.add(this.loungeLight);
    this.buildLounge();
    this.bakeContacts();
    this.buildCat();
    this.buildVacuum();
    this.confetti = new THREE.Group();
    s.add(this.confetti);
    this.confetti.visible = false;
    for (let i = 0; i < 96; i++) {
      const piece = new THREE.Mesh(
        new THREE.PlaneGeometry(0.13, 0.19),
        new THREE.MeshBasicMaterial({
          color: ['#e8ad75', '#a9be98', '#e6cf8b', '#93b8bc', '#d9a0b4'][i % 5],
          side: THREE.DoubleSide
        })
      );
      const h = hash(i + 7);
      piece.userData = {x: -10 + (h % 2000) / 100, z: -5.6 + ((h >>> 11) % 1120) / 100, phase: ((h >>> 4) % 500) / 100};
      this.confetti.add(piece);
    }
    this.wallSign('AGENT OFFICE', 6.78, 2.72, -6.37, 3.55, '#fff6de', '#15564e');
    this.bake(s);
  }
  buildRugs() {
    const s = this.scene;
    for (const {x, z, rug, trim} of PODS) {
      this.box(4.96, 0.03, 4.04, trim, x, 0.161, z, s, 0.26);
      this.box(4.9, 0.024, 3.98, rug, x, 0.182, z, s, 0.25);
      this.box(4.65, 0.018, 3.72, mix(rug, '#ffefcf', 0.18), x, 0.196, z, s, 0.2);
      // A double row of woven edge stitches, visible at work-desk zoom.
      for (const sign of [-1, 1])
        for (let k = 0; k < 17; k++)
          this.box(0.115, 0.008, 0.026, '#ffebc7', x + (k - 8) * 0.25, 0.196, z + sign * 1.92);
      this.contacts.push([x, 0.208, z, 6, 3.66]);
      // Low felt screen between the back-to-back monitors.
      this.box(4.25, 0.55, 0.055, trim, x, 1.32, z, s, 0.07);
      this.box(4.18, 0.028, 0.076, rug, x, 1.596, z, s, 0.013);
    }
    // Three different silhouettes make the lounge easy to read from above.
    const {sofa, table} = LOUNGE;
    this.box(6.25, 0.04, 4.34, '#52897e', 7.42, 0.17, sofa.z + 1.13, s, 0.78);
    this.box(6, 0.018, 4.12, '#8db9a5', 7.42, 0.195, sofa.z + 1.13, s, 0.75);
    this.box(4.97, 0.032, 2.72, '#427e7c', PING_PONG.x, 0.162, PING_PONG.z, s, 0.32);
    this.box(4.83, 0.02, 2.58, '#7bb8af', PING_PONG.x, 0.188, PING_PONG.z, s, 0.26);
    this.box(4.72, 0.012, 2.47, '#56958e', PING_PONG.x, 0.2, PING_PONG.z, s, 0.22);
    this.cylinder(1.86, 1.86, 0.046, '#b96b3e', table.x, 0.167, table.z, s, 24).scale.z = 0.86;
    this.cylinder(1.78, 1.78, 0.02, '#efbb76', table.x, 0.2, table.z, s, 24).scale.z = 0.86;
    this.cylinder(1.64, 1.64, 0.012, '#e19b66', table.x, 0.214, table.z, s, 24).scale.z = 0.86;
  }
  buildWindows() {
    const s = this.scene,
      frame = '#31665e',
      timber = '#b67845';
    // Deep sills, mullions and transoms frame the two closed faces of the model.
    const wall = (x, z, count, pitch, yaw) => {
      const g = this.group(x, 0, z);
      g.rotation.y = yaw;
      const length = count * pitch;
      this.box(length, 0.55, 0.15, '#609285', 0, 0.42, 0, g);
      this.box(length + 0.06, 0.09, 0.27, timber, 0, 0.73, 0, g, 0.025);
      this.box(length + 0.12, 0.14, 0.19, frame, 0, 3.22, 0, g, 0.026);
      this.box(length + 0.14, 0.045, 0.22, timber, 0, 3.315, 0, g, 0.022);
      this.box(length, 0.046, 0.07, frame, 0, 2.66, 0, g);
      for (let i = 0; i <= count; i++) {
        const u = -length / 2 + i * pitch;
        this.box(0.087, 3.08, 0.095, frame, u, 1.68, 0, g, 0.015);
        if (i === count) break;
        const glass = new THREE.Mesh(new THREE.PlaneGeometry(pitch - 0.075, 2.48), this.glass);
        glass.position.set(u + pitch / 2, 1.96, 0);
        g.add(glass);
        this.box(pitch - 0.12, 0.032, 0.16, '#f6dda9', u + pitch / 2, 3.105, 0.04, g);
      }
    };
    wall(0, -6.59, 10, 2.2, 0);
    wall(-11, -1.09, 5, 2.2, Math.PI / 2);
    for (let i = 0; i < 2; i++) {
      const g = this.group(i ? 9.38 : -4.54, 0, 6.54);
      const length = i ? 3.15 : 12.85;
      this.box(length, 0.082, 0.107, timber, 0, 0.55, 0, g, 0.033);
      this.box(length, 0.042, 0.064, frame, 0, 0.25, 0, g);
      const count = i ? 2 : 8;
      for (let j = 0; j <= count; j++) this.box(0.062, 0.4, 0.065, frame, (j / count - 0.5) * length, 0.347, 0, g);
    }
    // The entrance sits exactly on the main walk.
    this.box(2.05, 0.085, 0.29, '#214f49', AISLE_X, 0.104, 6.57, s, 0.04);
    for (const sign of [-1, 1]) {
      const x = AISLE_X + sign * 1.02;
      this.box(0.15, 0.51, 0.15, frame, x, 0.395, 6.57, s, 0.025);
      this.box(0.18, 0.09, 0.18, timber, x, 0.68, 6.57, s, 0.035).material = this.glow;
    }
  }
  wallSign(title, x, y, z, w, ink, background) {
    this.box(w + 0.11, 0.61, 0.095, '#ad784b', x, y, z - 0.052, this.scene, 0.09);
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(w, 0.52), this.text(title, 704, 104, 59, ink, background));
    plate.material.toneMapped = false;
    plate.position.set(x, y, z);
    this.scene.add(plate);
  }
  bakeContacts() {
    const {sofa, coffeeTable, table, beanBag, stools, catBed} = LOUNGE;
    this.contacts.push(
      [sofa.x, 0.212, sofa.z, 4.1, 1.88],
      [coffeeTable.x, 0.212, coffeeTable.z, 1.68, 1.53],
      [table.x, 0.222, table.z, 2.46, 2.04],
      [beanBag.x, 0.212, beanBag.z, 1.52, 1.42],
      [catBed.x, 0.145, catBed.z, 1.63, 1.56],
      [PING_PONG.x, 0.213, PING_PONG.z, 3.5, 2.06]
    );
    for (const {x, z} of stools) this.contacts.push([x, 0.222, z, 1.05, 1.02]);
    for (const {x, z} of PLANTERS) this.contacts.push([x, 0.145, z, 1.08, 3.8]);
    for (const z of [-3.4, 0, 3.4]) this.warmSpots.push([AISLE_X, 0.228, z, 3.17, 3.3]);
    this.warmSpots.push([7, 0.22, -3.45, 5.3, 3.7], [0.35, 0.145, -5.64, 2.84, 2.12]);
    this.pools = softSpots(this.warmSpots, '#ffb449', 0.35);
    this.pools.visible = false;
    this.scene.add(softSpots(this.contacts, '#462c21', 0.35), this.pools);
  }
  buildLounge() {
    const s = this.scene;
    const {sofa, coffeeTable, beanBag, table, stools} = LOUNGE;
    this.sofa(sofa.x, sofa.z);
    this.coffeeTable(coffeeTable.x, coffeeTable.z);
    this.beanBag(beanBag.x, beanBag.z, '#d97e48');
    this.pingPongTable();
    this.roundTable(table.x, table.z);
    stools.forEach(({x, z}, i) => this.stool(x, z, i ? '#568d83' : '#d69646'));
    this.bookcase(10.4, -2.6);
    // Coffee bar against the back wall.
    const coffee = this.group(9.75, 0, -5.75);
    this.box(1.9, 1.02, 0.72, '#d4bfa0', 0, 0.7, 0, coffee, 0.04);
    this.box(2, 0.08, 0.84, '#f5edda', 0, 1.24, 0, coffee);
    this.box(0.65, 0.6, 0.5, '#345d51', -0.35, 1.58, -0.05, coffee, 0.04);
    this.box(0.45, 0.3, 0.03, '#354c40', -0.35, 1.6, 0.21, coffee, 0.01);
    this.cylinder(0.035, 0.035, 0.14, '#c6bfac', -0.35, 1.38, 0.23, coffee);
    this.cup(-0.35, 1.28, 0.24, '#e4c58b', coffee);
    this.cup(0.3, 1.28, 0.12, '#a9be98', coffee);
    this.cup(0.52, 1.28, 0.02, '#f2eee0', coffee);
    this.cylinder(0.11, 0.11, 0.26, '#c99f72', 0.62, 1.41, -0.2, coffee, 16);
    this.steam = this.group(9.4, 1.48, -5.51);
    for (let i = 0; i < 5; i++) {
      const puff = new THREE.Mesh(
        new THREE.SphereGeometry(0.085, 8, 6),
        new THREE.MeshBasicMaterial({color: '#fff6dc', transparent: true, opacity: 0, depthWrite: false})
      );
      puff.userData.phase = i / 5;
      this.steam.add(puff);
    }
    for (const x of [-0.485, -0.353, -0.222])
      this.cylinder(0.027, 0.027, 0.021, '#ffce7e', x, 1.791, 0.211, coffee, 10).rotation.x = Math.PI / 2;
    this.box(0.7, 0.04, 0.513, '#223f3d', -0.35, 1.872, -0.05, coffee, 0.023);
    for (const sign of [-1, 1]) {
      this.box(0.866, 0.908, 0.045, '#a9683d', sign * 0.45, 0.7, 0.372, coffee, 0.023);
      for (let k = 0; k < 6; k++)
        this.box(0.078, 0.817, 0.023, '#c88c57', sign * 0.45 - 0.328 + k * 0.132, 0.7, 0.402, coffee, 0.01);
    }
    this.addHotspot(coffee, 'coffee', '来杯咖啡', [9.75, 2.6, -5.75]);
    // The small-wins board doubles as the celebration button.
    const board = this.group(4.45, 0, -5.75);
    this.box(1.7, 1.1, 0.09, '#b16d43', 0, 1.65, 0, board, 0.06);
    this.box(0.07, 1.5, 0.07, '#bdac86', -0.6, 0.95, 0, board);
    this.box(0.07, 1.5, 0.07, '#bdac86', 0.6, 0.95, 0, board);
    const note = new THREE.Mesh(
      new THREE.PlaneGeometry(1.45, 0.7),
      this.text('SMALL WINS', 512, 180, 59, '#72502d', '#fff0c4')
    );
    note.position.set(0, 1.65, 0.06);
    board.add(note);
    for (const [x, y, c] of [
      [-0.55, 2.05, '#e6cf8b'],
      [0.5, 1.3, '#a9be98'],
      [0.58, 2.02, '#e8ad75']
    ])
      this.box(0.18, 0.18, 0.012, c, x, y, 0.055, board);
    this.addHotspot(board, 'celebrate', '庆祝一下', [4.45, 2.6, -5.75]);
  }
  buildCat() {
    const {x, z} = LOUNGE.catBed;
    const bed = this.group(x, 0.14, z);
    this.cylinder(0.532, 0.462, 0.178, '#ac5937', 0, 0.089, 0, bed, 24);
    this.cylinder(0.485, 0.47, 0.078, '#efcc89', 0, 0.163, 0, bed, 24);
    const rim = this.part(new THREE.TorusGeometry(0.481, 0.073, 7, 24), '#e88851', 0, 0.209, 0, bed);
    rim.rotation.x = Math.PI / 2;
    this.cat = this.group(x, 0.33, z);
    this.cat.userData.dynamic = true;
    this.catBody = this.group(0, 0, 0, this.cat);
    const c = this.catBody,
      ginger = '#e99345',
      cream = '#fff0cb',
      stripe = '#a84d26';
    this.sphere(0.277, ginger, 0, 0.279, -0.024, c, 0.88, 0.82, 1.4);
    this.sphere(0.225, cream, 0, 0.246, 0.101, c, 0.87, 0.79, 1.25);
    for (let i = 0; i < 3; i++) {
      this.sphere(0.044, stripe, 0, 0.477 - i * 0.027, 0.012 - i * 0.124, c, 2.39, 0.66, 0.75);
    }
    const head = this.group(0, 0.47, 0.256, c);
    this.sphere(0.236, ginger, 0, 0, 0, head, 1.1, 0.92, 0.95);
    for (const sign of [-1, 1]) {
      this.part(new THREE.ConeGeometry(0.119, 0.219, 4), ginger, sign * 0.163, 0.194, 0.008, head).rotation.z =
        -sign * 0.18;
      this.part(new THREE.ConeGeometry(0.062, 0.13, 4), '#ea9682', sign * 0.173, 0.192, 0.076, head).rotation.z =
        -sign * 0.18;
      this.sphere(0.072, cream, sign * 0.046, -0.064, 0.184, head, 1, 0.797, 0.707);
      this.sphere(0.027, '#4a3425', sign * 0.102, 0.021, 0.203, head, 0.89, 1.23, 0.65);
      for (const dy of [-0.068, -0.103])
        this.box(0.116, 0.009, 0.009, '#80432e', sign * 0.187, dy, 0.199, head).rotation.z = sign * (dy + 0.085) * 6;
    }
    this.sphere(0.024, '#b05442', 0, -0.033, 0.241, head);
    this.catHead = this.joint(head);
    this.catFeet = [];
    for (const x of [-0.13, 0.13])
      for (const z of [-0.202, 0.193]) {
        const foot = this.group(x, 0.243, z, c);
        this.sphere(0.077, ginger, 0, -0.085, 0, foot, 1, 1.58, 1);
        this.sphere(0.086, cream, 0, -0.193, 0.02, foot, 1, 0.6, 1.17);
        this.catFeet.push(this.joint(foot));
      }
    this.catTail = this.group(0, 0.228, -0.291, c);
    const points = [vec(0, 0, 0), vec(0.096, 0.115, -0.239), vec(0.242, 0.358, -0.312), vec(0.186, 0.506, -0.293)];
    const curve = new THREE.CatmullRomCurve3(points);
    this.part(new THREE.TubeGeometry(curve, 12, 0.056, 7, false), ginger, 0, 0, 0, this.catTail);
    this.sphere(0.06, cream, 0.186, 0.506, -0.293, this.catTail);
    this.joint(this.catTail);
    this.bake(c);
    this.catState = {index: 0, waitUntil: 6, yaw: 0, steps: 0, rest: 1};
    this.addHotspot(this.cat, 'cat', '摸摸小猫', [x, 1.45, z], this.cat);
  }
  buildVacuum() {
    const [x, z] = VACUUM_ROUTE[0];
    this.vacuum = this.group(x, surfaceY(x, z), z);
    this.vacuum.userData.dynamic = true;
    this.cylinder(0.3, 0.3, 0.09, '#f1eee4', 0, 0.05, 0, this.vacuum, 28);
    this.cylinder(0.22, 0.22, 0.02, '#8f9a92', 0, 0.105, 0, this.vacuum, 28);
    this.box(0.36, 0.05, 0.07, '#213f43', 0, 0.05, 0.27, this.vacuum, 0.02);
    this.cylinder(0.093, 0.1, 0.051, '#456766', 0, 0.14, -0.086, this.vacuum, 12);
    this.cylinder(0.065, 0.065, 0.011, '#dc995e', 0, 0.169, -0.086, this.vacuum, 12);
    this.bake(this.vacuum);
    this.vacuumLed = new THREE.Mesh(
      new THREE.SphereGeometry(0.03, 10, 8),
      new THREE.MeshBasicMaterial({color: '#7fd39b'})
    );
    this.vacuumLed.position.set(0, 0.12, 0.16);
    this.vacuum.add(this.vacuumLed);
    this.vacuum.traverse(o => {
      if (o.isMesh) o.userData.hotspot = 'vacuum';
    });
    this.vacuumState = {index: 0, step: 1, spinAt: -9};
  }
  addHotspot(group, id, label, position, follow = null) {
    group.traverse(o => {
      if (o.isMesh) o.userData.hotspot = id;
    });
    const button = document.createElement('button');
    button.className = 'agent-label hotspot-label';
    button.innerHTML = `<svg aria-hidden="true"><use href="#i-${{coffee: 'coffee', cat: 'cat', celebrate: 'spark'}[id]}"/></svg><span>${label}</span>`;
    button.setAttribute('aria-label', label);
    button.onclick = e => {
      e.stopPropagation();
      this.onActivity?.(id);
    };
    this.labels.appendChild(button);
    this.hotspots.push({group, id, label: button, position: new THREE.Vector3(...position), follow});
  }
  playActivity(kind) {
    const t = this.clock.getElapsedTime();
    this.effects[kind] = t;
    if (kind === 'celebrate') {
      this.confetti.visible = !this.reducedMotion;
      [...this.characters.values()].forEach((o, i) => (o.hopAt = t + 0.2 + i * 0.09));
    }
    if (kind === 'cat') {
      this.catState.waitUntil = Math.max(this.catState.waitUntil, t + 3.5);
      this.burst(this.cat.position.clone().setY(0.9), 'heart');
    }
    if (kind === 'vacuum') this.vacuumState.spinAt = t;
  }

  // Low furniture and fixtures outside the circulation lanes.
  buildDetails() {
    const s = this.scene,
      base = 0.14;
    // A runner marks the aisle between the pods and the lounge.
    this.box(1.73, 0.026, 12.28, '#295d57', AISLE_X, 0.16, 0.16, s, 0.18);
    this.box(1.63, 0.023, 12.16, '#4e8b81', AISLE_X, 0.181, 0.16, s, 0.165);
    for (const sign of [-1, 1]) {
      this.box(0.032, 0.012, 11.89, '#ead5a1', AISLE_X + sign * 0.706, 0.195, 0.16, s);
      for (const z of [-5.02, 0.05, 5.36])
        this.box(0.24, 0.012, 0.09, '#f6cd80', AISLE_X + sign * 0.68, 0.203, z, s, 0.02);
    }
    // Low planters edge the promenade without closing the cross-aisle.
    for (const {x, z} of PLANTERS) {
      const g = this.group(x, base, z);
      this.box(0.46, 0.42, 2.46, '#996842', 0, 0.21, 0, g, 0.05);
      this.box(0.42, 0.04, 2.4, '#544736', 0, 0.42, 0, g);
      for (let i = 0; i < 8; i++) {
        for (const sign of [-1, 1]) {
          const h = hash(17 * i + sign * 7);
          this.leaf(
            0.15,
            ['#397858', '#79aa57', '#4e966b'][h % 3],
            sign * 0.09,
            0.58 + (h % 4) * 0.045,
            -1.06 + i * 0.3,
            g,
            0.85,
            1.75,
            0.7
          ).rotation.z = -sign * (0.3 + (h % 6) * 0.08);
        }
      }
    }
    this.waterCooler(-9.75, base, -6.05);
    this.printer(-8.55, base, -6.08);
    this.kanban(-5.4, base, -6.02);
    this.credenza(-2, base, -6.2);
    this.phoneBooth(5.95, base, -5.92);
    this.plant(8.35, -6.05, 1);
    // Lamps that glow at night: paper lanterns over the aisle (never between the camera and
    // someone at a desk or in the lounge) and two floor lamps.
    // An entrance beam supports the three pendant lamps at the open end.
    for (const sign of [-1, 1]) {
      const x = AISLE_X + sign * 1.02;
      this.box(0.065, 2.62, 0.072, '#305e55', x, 1.975, 6.57, s);
      this.box(0.116, 0.46, 0.125, '#c0844e', x, 3.121, 6.57, s, 0.018);
    }
    this.box(2.26, 0.127, 0.139, '#a36840', AISLE_X, 3.34, 6.57, s, 0.024);
    this.box(0.052, 0.063, 13.18, '#375d54', AISLE_X, 3.34, 0, s);
    for (const z of [-3.4, 0, 3.4]) {
      this.cylinder(0.014, 0.014, 0.54, '#324e45', AISLE_X, 3.06, z, s, 8);
      this.cylinder(0.055, 0.095, 0.12, '#b2783c', AISLE_X, 2.84, z, s, 12);
      this.cylinder(0.115, 0.302, 0.196, '#ed9650', AISLE_X, 2.71, z, s, 16);
      this.cylinder(0.305, 0.29, 0.036, '#b7773d', AISLE_X, 2.61, z, s, 16);
      const bulb = this.sphere(0.195, '#ffebbe', AISLE_X, 2.59, z, s, 1, 0.72, 1);
      bulb.material = this.glow;
      bulb.castShadow = false;
    }
    this.floorLamp(8.9, base, -4.75);
    this.floorLamp(0.35, base, -6.2);
  }
  floorLamp(x, y, z) {
    const g = this.group(x, y, z);
    this.cylinder(0.2, 0.22, 0.04, '#c9c2ab', 0, 0.02, 0, g, 18);
    this.cylinder(0.018, 0.018, 1.62, '#b9b29c', 0, 0.85, 0, g, 8);
    const shade = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.23, 0.3, 18), this.glow);
    shade.position.y = 1.78;
    g.add(shade);
  }
  // Leaves and other foliage use a material that sways gently in the vertex shader (see bake()).
  leaf(r, color, x, y, z, parent, sx = 1, sy = 1, sz = 1) {
    const m = this.sphere(r, color, x, y, z, parent, sx, sy, sz);
    m.material = this.leafMat(color);
    return m;
  }
  waterCooler(x, y, z) {
    const g = this.group(x, y, z);
    this.box(0.5, 0.95, 0.45, '#ebe8dc', 0, 0.475, 0, g, 0.04);
    this.box(0.3, 0.03, 0.12, '#c6c7b6', 0, 0.6, 0.24, g);
    this.box(0.05, 0.06, 0.05, '#7fa6c9', -0.07, 0.78, 0.245, g);
    this.box(0.05, 0.06, 0.05, '#d98a7a', 0.07, 0.78, 0.245, g);
    this.cylinder(0.12, 0.06, 0.08, '#d9e7e3', 0, 0.99, 0, g, 16);
    this.cylinder(0.17, 0.17, 0.42, '#c3dcdc', 0, 1.24, 0, g, 18);
    this.cylinder(0.12, 0.17, 0.08, '#c3dcdc', 0, 1.49, 0, g, 18);
    this.cylinder(0.04, 0.035, 0.18, '#f4f1e6', 0.31, 0.6, 0.02, g, 10);
  }
  printer(x, y, z) {
    const g = this.group(x, y, z);
    this.box(1, 0.62, 0.58, '#d6cbb2', 0, 0.31, 0, g, 0.03);
    for (const dy of [0.2, 0.42]) this.box(0.9, 0.012, 0.01, '#bfb294', 0, dy, 0.3, g);
    this.box(0.82, 0.3, 0.52, '#efede4', 0, 0.78, 0, g, 0.04);
    this.box(0.68, 0.04, 0.38, '#cfd2c8', -0.04, 0.94, -0.02, g, 0.015);
    this.box(0.16, 0.03, 0.1, '#5f6b66', 0.3, 0.94, 0.17, g, 0.01);
    this.sphere(0.016, '#7fd39b', 0.36, 0.96, 0.2, g);
    const tray = this.box(0.5, 0.015, 0.2, '#f7f6ef', 0, 0.71, 0.27, g);
    tray.rotation.x = 0.12;
    this.box(0.36, 0.006, 0.17, '#ffffff', 0, 0.725, 0.265, g).rotation.x = 0.12;
    this.addSpaceTarget(g, 'open-results');
  }
  // A kanban board: to do, doing and done, with a few sticky notes in each column.
  kanban(x, y, z) {
    const g = this.group(x, y, z);
    for (const side of [-1, 1]) {
      this.box(0.07, 1.62, 0.07, '#bdac86', side * 1.35, 0.81, -0.05, g);
      this.box(0.08, 0.05, 0.5, '#bdac86', side * 1.35, 0.025, -0.05, g);
    }
    this.box(3, 1.36, 0.05, '#c9b48f', 0, 1.55, -0.04, g, 0.05);
    this.box(2.9, 1.26, 0.06, '#fbf8ee', 0, 1.55, 0, g, 0.04);
    const notes = ['#f2d98b', '#f4c3a8', '#bfd8b8', '#c6d6e6', '#e9c1cf'];
    [3, 2, 4].forEach((count, col) => {
      const cx = (col - 1) * 0.95;
      this.box(0.82, 0.08, 0.012, ['#d9a27c', '#e6cf8b', '#a9be98'][col], cx, 2.06, 0.056, g);
      if (col) this.box(0.012, 1.05, 0.01, '#e4dccb', cx - 0.475, 1.5, 0.054, g);
      for (let i = 0; i < count; i++) {
        const note = this.box(
          0.22,
          0.22,
          0.012,
          notes[(col * 2 + i) % notes.length],
          cx + (i % 2 ? 0.18 : -0.18),
          1.82 - Math.floor(i / 2) * 0.3 - (i % 2) * 0.05,
          0.058,
          g
        );
        note.rotation.z = ((hash(col * 5 + i) % 7) - 3) * 0.025;
      }
    });
    this.box(1.2, 0.04, 0.1, '#d6cdb8', 0.6, 0.93, 0.06, g);
    ['#d9645a', '#4d8078', '#376988'].forEach((c, i) => {
      this.cylinder(0.014, 0.014, 0.13, c, 0.35 + i * 0.1, 0.965, 0.07, g, 8).rotation.z = Math.PI / 2;
    });
    this.addSpaceTarget(g, 'open-workflows');
  }
  addSpaceTarget(group, action) {
    const landmark = SPACE_LANDMARKS[action];
    if (!landmark) return;
    group.userData.dynamic = true;
    group.traverse(o => {
      if (o.isMesh) {
        o.userData.spaceAction = landmark.action;
        o.userData.spaceLabel = landmark.label;
      }
    });
    this.bake(group);
    this.spaceTargets.push({
      group,
      action: landmark.action,
      label: landmark.label,
      baseY: group.position.y,
      pulseAt: -9
    });
  }
  credenza(x, y, z) {
    const g = this.group(x, y, z);
    this.box(2.3, 0.68, 0.46, '#d8c3a0', 0, 0.34, 0, g, 0.03);
    this.box(2.36, 0.05, 0.5, '#ecdcc0', 0, 0.705, 0, g, 0.015);
    for (const dx of [-0.75, 0, 0.75]) {
      this.box(0.7, 0.54, 0.02, '#e3d1b0', dx, 0.34, 0.235, g, 0.01);
      this.box(0.12, 0.025, 0.025, '#b8a27c', dx, 0.52, 0.25, g);
    }
    ['#93afa3', '#d59d7c', '#d7c18b', '#9da2b2', '#b1bd93'].forEach((c, i) => {
      const binder = this.box(0.08, 0.3, 0.24, c, -0.95 + i * 0.09, 0.88, 0, g, 0.01);
      if (i === 4) binder.rotation.z = -0.25;
    });
    ['#e9dbb6', '#a1b8a4', '#d8a78a'].forEach((c, i) =>
      this.box(0.34 - i * 0.03, 0.05, 0.24, c, 0.75, 0.755 + i * 0.05, 0, g, 0.01)
    );
    this.cylinder(0.11, 0.09, 0.16, '#e9d8b9', 0.1, 0.81, 0, g, 14);
    for (let i = 0; i < 5; i++) {
      const a = i * 1.3;
      this.leaf(
        0.09,
        i % 2 ? '#90ae7e' : '#a1bc88',
        Math.cos(a) * 0.06,
        0.95 + (i % 2) * 0.05,
        Math.sin(a) * 0.06,
        g,
        0.8,
        1.3,
        0.6
      );
    }
  }
  // A one-person phone booth: felt walls, a glass front and side, and a light that is on at night.
  phoneBooth(x, y, z) {
    const g = this.group(x, y, z),
      felt = '#377d73';
    this.box(1.2, 0.08, 1.1, '#c9b48f', 0, 0.04, 0, g, 0.02);
    this.box(1.2, 2.2, 0.07, felt, 0, 1.18, -0.515, g, 0.02);
    this.box(0.07, 2.2, 1.1, felt, -0.565, 1.18, 0, g, 0.02);
    for (const dx of [-0.3, 0, 0.3]) this.box(0.2, 1.5, 0.02, '#b2c6b8', dx, 1.25, -0.47, g, 0.01);
    this.box(1.26, 0.1, 1.16, '#a9bfb1', 0, 2.33, 0, g, 0.03);
    for (const [px, pz] of [
      [0.57, 0.52],
      [-0.57, 0.52],
      [0.57, -0.52]
    ])
      this.box(0.045, 2.2, 0.045, '#e7e9d9', px, 1.18, pz, g);
    for (const [w, d, px, pz] of [
      [1.1, 0.01, 0, 0.53],
      [0.01, 1.0, 0.58, 0]
    ]) {
      const pane = new THREE.Mesh(new THREE.BoxGeometry(w, 2.1, d), this.glass);
      pane.position.set(px, 1.18, pz);
      g.add(pane);
    }
    this.box(0.03, 0.32, 0.04, '#c9c2ab', 0.42, 1.15, 0.56, g);
    this.box(0.8, 0.05, 0.34, '#e8dcc0', 0, 1.02, -0.3, g, 0.015);
    this.cylinder(0.17, 0.17, 0.07, '#d4b47e', 0.05, 0.6, 0.12, g, 16);
    this.cylinder(0.035, 0.05, 0.5, '#c5b289', 0.05, 0.33, 0.12, g, 8);
    const light = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.025, 0.5), this.glow);
    light.position.set(0, 2.26, 0);
    g.add(light);
  }
  // A tiny succulent for some of the desks.
  succulent(x, y, z, parent) {
    this.cylinder(0.065, 0.05, 0.1, '#e6d4b4', x, y + 0.05, z, parent, 10);
    for (let i = 0; i < 5; i++) {
      const a = i * 1.26;
      this.leaf(
        0.045,
        i % 2 ? '#8fb08a' : '#a6c39a',
        x + Math.cos(a) * 0.03,
        y + 0.13,
        z + Math.sin(a) * 0.03,
        parent,
        0.8,
        1.3,
        0.8
      );
    }
  }
  tree(x, z, scale) {
    const g = this.group(x, -0.38, z);
    g.userData.dynamic = true;
    g.scale.setScalar(scale);
    this.trees.push(g);
    this.contacts.push([x, -0.372, z, 1.9 * scale, 1.8 * scale]);
    this.cylinder(0.52, 0.379, 0.365, '#ad6947', 0, 0.192, 0, g, 16);
    this.cylinder(0.536, 0.54, 0.08, '#cf8957', 0, 0.34, 0, g, 16);
    this.cylinder(0.477, 0.477, 0.014, '#68513c', 0, 0.381, 0, g, 16);
    this.cylinder(0.091, 0.151, 1.45, '#8b5735', 0, 1.062, 0, g, 12);
    const variant = this.trees.length % 3;
    const leaves = [
      ['#71a55d', '#489368', '#8dba68'],
      ['#79ad69', '#468a64', '#abcd75'],
      ['#75a866', '#508b50', '#92bc53']
    ][variant];
    for (let i = 0; i < 5; i++) {
      const angle = i * 2.4 + variant;
      const branch = this.group(0, 1.16, 0, g);
      branch.rotation.y = angle;
      this.cylinder(0.041, 0.065, 0.649, '#845632', 0, 0.258, 0.19, branch, 8).rotation.x = 0.63;
      this.sphere(0.513, leaves[i % 3], 0, 0.72 + (i % 2) * 0.216, 0.432, branch, 1, 1.075, 0.935);
    }
    this.sphere(0.728, leaves[2], 0, 2.312, 0, g, 0.92, 1, 0.965);
    this.bake(g);
  }
  plant(x, z, scale) {
    const g = this.group(x, 0.145, z);
    g.scale.setScalar(scale);
    this.contacts.push([x, 0.151, z, 1.27 * scale, 1.12 * scale]);
    this.cylinder(0.329, 0.238, 0.467, '#ad5d3e', 0, 0.234, 0, g, 16);
    this.cylinder(0.349, 0.348, 0.101, '#d78053', 0, 0.453, 0, g, 16);
    this.cylinder(0.303, 0.303, 0.022, '#483627', 0, 0.505, 0, g, 16);
    this.cylinder(0.027, 0.045, 0.781, '#4f7642', 0, 0.876, 0, g, 8);
    for (let i = 0; i < 10; i++) {
      const leafGroup = this.group(0, 0.639 + i * 0.068, 0, g);
      leafGroup.rotation.y = i * 2.4;
      const blade = this.leaf(
        0.166,
        ['#39825b', '#5eaa5e', '#8fb64b', '#3d966a'][i % 4],
        0,
        0.148,
        0.213,
        leafGroup,
        0.86,
        2.11,
        0.397
      );
      blade.rotation.x = 0.976 - i * 0.05;
    }
  }
  bookcase(x, z) {
    const g = this.group(x, 0, z);
    g.rotation.y = Math.PI / 2;
    this.box(1.6, 2.45, 0.15, '#895739', 0, 1.4, -0.25, g);
    this.box(0.09, 2.5, 0.6, '#d4ba91', -0.8, 1.4, 0, g);
    this.box(0.09, 2.5, 0.6, '#d4ba91', 0.8, 1.4, 0, g);
    for (let i = 0; i < 4; i++) {
      const y = 0.25 + i * 0.8;
      this.box(1.7, 0.1, 0.65, '#d6bd94', 0, y, 0, g);
      if (i < 3)
        for (let j = 0; j < 8; j++) {
          const colors = ['#93afa3', '#d59d7c', '#d7c18b', '#9da2b2', '#b1bd93'];
          this.box(0.11, 0.4 + (j % 3) * 0.07, 0.3, colors[(i + j) % 5], -0.66 + j * 0.18, y + 0.29, 0.04, g, 0.01);
        }
    }
  }
  // A real clock: the hands show the viewer's local time.
  wallClock(x, y, z) {
    const rim = this.cylinder(0.28, 0.28, 0.055, '#d6d8c8', x, y, z);
    rim.rotation.x = Math.PI / 2;
    const face = this.cylinder(0.25, 0.25, 0.061, '#fcf9ed', x, y, z + 0.01);
    face.rotation.x = Math.PI / 2;
    const hand = (length, width, color, depth) => {
      const pivot = this.group(x, y, z + depth);
      pivot.userData.dynamic = true;
      this.box(width, length, 0.008, color, 0, length / 2 - 0.02, 0, pivot);
      return pivot;
    };
    this.clockHands = {
      hour: hand(0.13, 0.022, '#6f7d66', 0.048),
      minute: hand(0.19, 0.016, '#819077', 0.054),
      second: hand(0.21, 0.006, '#d48a63', 0.06)
    };
  }
  desk(desk, i) {
    const g = this.group(desk.x, 0, desk.z);
    g.rotation.y = desk.dir > 0 ? 0 : Math.PI;
    const {trim, rug} = PODS[(i >> 3) * 2 + ((i % 4) >> 1)];
    const ink = '#30494a',
      wood = '#b47c50';
    // Floating oak edge over a drawer bank and a folded steel end frame.
    this.box(2.12, 0.072, 1.015, wood, 0, 1.065, 0, g, 0.035);
    this.box(2.14, 0.085, 1.029, '#fff6e4', 0, 1.13, 0, g, 0.05);
    this.box(0.51, 0.81, 0.8, '#b8845c', -0.71, 0.637, 0, g, 0.034);
    this.box(0.43, 0.08, 0.69, ink, -0.71, 0.238, 0, g);
    for (const y of [0.43, 0.704, 0.91]) {
      this.box(0.48, y === 0.43 ? 0.296 : 0.19, y === 0.91 ? 0.06 : 0.05, '#e6ba89', -0.71, y, 0.404, g, 0.022);
      this.box(0.172, 0.025, 0.031, ink, -0.71, y + 0.014, 0.445, g, 0.01);
    }
    for (const z of [-0.375, 0.375]) this.box(0.065, 0.84, 0.068, ink, 0.9, 0.636, z, g, 0.014);
    this.box(0.094, 0.045, 0.84, ink, 0.9, 0.233, 0, g, 0.012);
    this.box(1.92, 0.11, 0.075, ink, 0, 0.94, -0.41, g);
    this.contacts.push([desk.x - 0.71 * desk.dir, 0.209, desk.z, 1.05, 1.42]);
    const seat = DESK_SPOTS.get(desk.id);
    this.contacts.push([seat.x, 0.209, seat.z - 0.05 * desk.dir, 1.32, 1.18]);

    // The monitor, keyboard and mouse are centred on the actual sitting pose.
    this.box(0.34, 0.032, 0.27, ink, 0.05, 1.19, -0.28, g, 0.024);
    this.box(0.087, 0.28, 0.071, ink, 0.05, 1.33, -0.31, g, 0.012);
    this.box(0.967, 0.584, 0.087, ink, 0.05, 1.596, -0.28, g, 0.048);
    this.box(0.84, 0.46, 0.046, '#58706f', 0.05, 1.596, -0.337, g, 0.07);
    this.box(0.18, 0.038, 0.014, rug, 0.05, 1.61, -0.362, g, 0.012);
    const screen = this.screen(i);
    screen.mesh.position.set(0.05, 1.607, -0.232);
    g.add(screen.mesh);
    this.box(1.19, 0.014, 0.426, mix(rug, '#f7efdd', 0.44), 0.18, 1.181, 0.265, g, 0.067);
    this.box(0.64, 0.026, 0.235, '#708382', 0.063, 1.204, 0.292, g, 0.025);
    for (let row = 0; row < 3; row++) {
      for (let c = 0; c < 9; c++) {
        if (row === 2 && c >= 2 && c <= 6) continue;
        this.box(
          0.053,
          0.012,
          0.051,
          c === 8 && row === 1 ? trim : '#fffcf0',
          -0.211 + c * 0.0685,
          1.223,
          0.225 + row * 0.068,
          g
        );
      }
    }
    this.box(0.321, 0.012, 0.05, '#fffcf0', 0.063, 1.223, 0.361, g);
    this.sphere(0.093, '#fffaf1', 0.57, 1.211, 0.283, g, 0.63, 0.4, 1);
    this.box(0.018, 0.008, 0.041, ink, 0.57, 1.248, 0.256, g);
    this.cup(-0.63, 1.174, -0.046, rug, g);
    if (i % 3 === 1) this.succulent(-0.85, 1.174, -0.3, g);
    else {
      this.box(0.31, 0.038, 0.23, trim, -0.731, 1.193, -0.331, g, 0.015);
      this.box(0.292, 0.025, 0.22, '#fff6da', -0.731, 1.224, -0.331, g, 0.006);
    }
    // Two-part anglepoise, with a visibly brighter lens on occupied desks at night.
    const lamp = this.group(0.846, 1.174, -0.315, g);
    this.cylinder(0.089, 0.106, 0.032, ink, 0, 0.016, 0, lamp, 12);
    this.cylinder(0.018, 0.018, 0.38, ink, 0.038, 0.21, 0, lamp, 7).rotation.z = -0.2;
    this.cylinder(0.019, 0.019, 0.283, wood, -0.04, 0.471, 0, lamp, 7).rotation.z = 1.04;
    this.sphere(0.035, wood, 0.073, 0.4, 0, lamp);
    this.cylinder(0.054, 0.129, 0.134, trim, -0.165, 0.496, 0, lamp, 14).rotation.z = -0.28;
    const bulb = this.cylinder(0.112, 0.109, 0.021, '#fff1cf', -0.186, 0.43, 0, lamp, 14);
    bulb.rotation.z = -0.28;
    bulb.castShadow = false;
    bulb.material = new THREE.MeshStandardMaterial({color: '#fff2d2', emissive: '#ffb04a', emissiveIntensity: 0});
    const chair = this.chair(g, i);
    g.traverse(o => {
      if (o.isMesh) o.userData.deskId = desk.id;
    });
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.47, 0.18), this.plateMaterial(desk.id.slice(-2), false));
    plate.position.set(-0.73, 1.176, 0.322);
    plate.rotation.x = -Math.PI / 2;
    g.add(plate);
    plate.userData.deskId = desk.id;
    this.workstations.set(desk.id, {group: g, plate, screen, chair, bulb, owner: null, desk});
  }
  plateMaterial(text, owned) {
    const m = this.text(
      text,
      240,
      92,
      owned ? Math.min(57, 223 / text.length) : 56,
      owned ? '#fff8df' : '#74553b',
      owned ? '#215e59' : '#e7d4b5'
    );
    m.toneMapped = false;
    m.side = THREE.FrontSide;
    return m;
  }
  screen(i) {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 160;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.888, 0.497),
      new THREE.MeshBasicMaterial({map: texture, toneMapped: false})
    );
    const screen = {
      mesh,
      canvas,
      ctx: canvas.getContext('2d'),
      texture,
      number: String(i + 1).padStart(2, '0'),
      seed: i * 37 + 5,
      mode: '',
      drawnAt: -9,
      every: 0.16 + (i % 8) * 0.011
    };
    this.drawScreen(screen, 0);
    return screen;
  }
  // Screens tell you what is going on at a glance: code scrolling while working, ideas
  // orbiting while thinking, a bouncing logo while the owner is away, and dark when empty.
  drawScreen(screen, t) {
    const c = screen.ctx,
      W = 256,
      H = 160,
      mode = screen.mode || 'off';
    screen.drawnAt = t;
    if (mode === 'empty') {
      c.fillStyle = '#394f51';
      c.fillRect(0, 0, W, H);
      c.fillStyle = '#90aaa6';
      c.font = '500 62px Arial, sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(screen.number, W / 2, H / 2);
      screen.texture.needsUpdate = true;
      return;
    }
    if (mode === 'off') {
      c.fillStyle = '#1c2725';
      c.fillRect(0, 0, W, H);
      c.fillStyle = 'rgba(255,255,255,.05)';
      c.beginPath();
      c.moveTo(60, 0);
      c.lineTo(120, 0);
      c.lineTo(50, H);
      c.lineTo(-10, H);
      c.fill();
      screen.texture.needsUpdate = true;
      return;
    }
    if (mode === 'away') {
      c.fillStyle = '#18221f';
      c.fillRect(0, 0, W, H);
      c.font = 'bold 34px Arial, sans-serif';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillStyle = screen.color;
      c.fillText(
        screen.mark,
        24 + bounce(t * 0.21 + screen.seed * 0.13) * (W - 48),
        22 + bounce(t * 0.29 + screen.seed * 0.07) * (H - 44)
      );
      screen.texture.needsUpdate = true;
      return;
    }
    c.fillStyle = '#243f3a';
    c.fillRect(0, 0, W, H);
    c.fillStyle = '#35534a';
    c.fillRect(0, 0, W, 14);
    c.fillStyle = '#7d9a83';
    for (const x of [8, 17, 26]) {
      c.beginPath();
      c.arc(x, 7, 2, 0, Math.PI * 2);
      c.fill();
    }
    c.fillStyle = '#2b4941';
    c.fillRect(0, 14, 37, H - 14);
    if (mode === 'thinking') {
      const cx = 148,
        cy = 88,
        pulse = Math.sin(t * 3) * 2;
      c.strokeStyle = 'rgba(195,179,129,.55)';
      c.lineWidth = 2;
      const nodes = [0, 1, 2, 3].map(k => {
        const a = t * 0.45 + (k * Math.PI) / 2 + screen.seed;
        return [cx + Math.cos(a) * 48, cy + Math.sin(a) * 30];
      });
      for (const [x, y] of nodes) {
        c.beginPath();
        c.moveTo(cx, cy);
        c.lineTo(x, y);
        c.stroke();
      }
      nodes.forEach(([x, y], k) => {
        c.fillStyle = ['#87ae9b', '#c3b381', '#7d9a93', '#d39a7c'][k];
        c.beginPath();
        c.arc(x, y, 6, 0, Math.PI * 2);
        c.fill();
      });
      c.fillStyle = screen.color;
      c.beginPath();
      c.arc(cx, cy, 11 + pulse, 0, Math.PI * 2);
      c.fill();
    } else {
      const scroll = t * 2.4 + screen.seed,
        first = Math.floor(scroll),
        shift = (scroll - first) * 12;
      c.save();
      c.beginPath();
      c.rect(37, 14, W - 37, H - 14);
      c.clip();
      for (let r = 0; r < 13; r++) {
        const h = hash(first + r + screen.seed * 31),
          y = 24 + r * 12 - shift,
          indent = (h % 4) * 8,
          w = 22 + ((h >>> 3) % 100);
        c.fillStyle = ['#c3b381', '#87ae9b', '#7d9a93', '#d39a7c'][(h >>> 2) % 4];
        c.fillRect(49 + indent, y, w, 3);
        if (h % 3 === 0) c.fillRect(55 + indent + w, y, 16 + ((h >>> 5) % 40), 3);
        c.fillStyle = '#3f5d54';
        c.fillRect(10, y, 14, 3);
      }
      c.restore();
      if (Math.floor(t * 2.2) % 2) {
        c.fillStyle = '#e9e2c5';
        c.fillRect(50, H - 14, 7, 10);
      }
    }
    screen.texture.needsUpdate = true;
  }
  chair(parent, index) {
    // All sixteen share a single upholstered swivel-chair mesh and shadow pass.
    // Invisible local copies are precise raycast targets for the desk picker.
    if (!this.chairs) {
      const g = new THREE.Group();
      const ink = '#273f42',
        felt = '#46726d';
      this.cylinder(0.055, 0.072, 0.411, ink, 0, 0.532, 0, g, 10);
      this.cylinder(0.11, 0.08, 0.1, '#8b9d92', 0, 0.67, 0, g, 12);
      for (let i = 0; i < 5; i++) {
        const a = (i * 2 * Math.PI) / 5;
        const spoke = this.group(0, 0, 0, g);
        spoke.rotation.y = a;
        this.box(0.067, 0.046, 0.35, ink, 0, 0.306, 0.15, spoke).rotation.x = 0.13;
        this.cylinder(0.051, 0.051, 0.08, ink, 0, 0.251, 0.301, spoke, 8).rotation.z = Math.PI / 2;
      }
      this.box(0.595, 0.089, 0.59, ink, 0, 0.715, 0, g, 0.064);
      this.box(0.661, 0.136, 0.631, felt, 0, 0.786, 0, g, 0.088);
      this.box(0.12, 0.45, 0.065, ink, 0, 0.925, 0.33, g, 0.028).rotation.x = 0.13;
      const back = this.group(0, 1.15, 0.318, g);
      back.rotation.x = 0.11;
      this.box(0.64, 0.538, 0.107, ink, 0, 0, 0, back, 0.114);
      this.box(0.59, 0.486, 0.117, felt, 0, 0.01, -0.04, back, 0.092);
      this.box(0.51, 0.345, 0.036, '#426560', 0, 0.027, 0.051, back, 0.058);
      this.box(0.266, 0.038, 0.014, '#78978c', 0, 0.106, 0.069, back, 0.017);
      for (const sign of [-1, 1]) {
        this.box(0.046, 0.271, 0.052, ink, sign * 0.349, 0.879, 0.03, g);
        this.box(0.078, 0.054, 0.308, ink, sign * 0.349, 1.005, 0.022, g, 0.028);
      }
      g.traverse(o => {
        if (o.isMesh) o.castShadow = true;
      });
      this.bake(g);
      const mesh = g.children.at(-1);
      this.chairs = new THREE.InstancedMesh(mesh.geometry, mesh.material, DESKS.length);
      this.chairs.castShadow = this.chairs.receiveShadow = true;
      this.scene.add(this.chairs);
    }
    const chair = new THREE.Mesh(this.chairs.geometry, this.chairs.material);
    chair.visible = false;
    chair.userData.index = index;
    parent.add(chair);
    this.positionChair(chair, false);
    return chair;
  }
  positionChair(chair, occupied) {
    chair.position.set(0.1, 0, occupied ? 0.84 : 0.67);
    chair.rotation.y = occupied ? 0 : 0.13;
    chair.updateWorldMatrix(true, false);
    this.chairs.setMatrixAt(chair.userData.index, chair.matrixWorld);
    this.chairs.instanceMatrix.needsUpdate = true;
    this.chairs.boundingSphere = null;
  }
  cup(x, y, z, color, parent = this.scene) {
    this.cylinder(0.075, 0.062, 0.15, color, x, y + 0.075, z, parent);
    this.cylinder(0.059, 0.059, 0.006, '#947d5d', x, y + 0.153, z, parent);
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.042, 0.013, 5, 12), this.mat(color));
    handle.position.set(x + 0.075, y + 0.08, z);
    parent.add(handle);
  }
  sofa(x, z) {
    const g = this.group(x, 0, z);
    this.box(2.86, 0.166, 1, '#965f36', 0, 0.409, 0, g, 0.078);
    this.box(2.8, 0.31, 1.058, '#28695d', 0, 0.566, 0, g, 0.114);
    this.box(2.76, 0.881, 0.298, '#317868', 0, 0.98, -0.434, g, 0.126).rotation.x = -0.095;
    for (const sign of [-1, 1]) {
      this.box(0.285, 0.668, 1.114, '#448c77', sign * 1.335, 0.776, 0, g, 0.12);
      this.box(1.174, 0.211, 0.798, '#77b199', sign * 0.591, 0.729, 0.116, g, 0.088);
      this.box(1.162, 0.671, 0.258, '#5b9c84', sign * 0.585, 1.086, -0.268, g, 0.094).rotation.x = -0.133;
      const cushion = this.group(sign * 1.023, 1.042, -0.01, g);
      cushion.rotation.set(-0.19, -sign * 0.21, sign * 0.21);
      this.box(0.379, 0.401, 0.187, sign < 0 ? '#f6c573' : '#e3804d', 0, 0, 0, cushion, 0.088);
      for (const px of [-0.07, 0.07]) this.box(0.036, 0.284, 0.014, '#ffe3aa', px, 0, 0.093, cushion, 0.007);
      for (const pz of [-0.354, 0.354]) this.cylinder(0.058, 0.077, 0.19, '#81532e', sign * 1.172, 0.291, pz, g, 10);
    }
  }
  coffeeTable(x, z) {
    this.cylinder(0.613, 0.61, 0.067, '#a9754b', x, 0.646, z);
    this.cylinder(0.594, 0.6, 0.04, '#ffefcf', x, 0.687, z);
    for (let i = 0; i < 3; i++) {
      const a = (i * 2 * Math.PI) / 3;
      this.cylinder(
        0.044,
        0.067,
        0.428,
        '#845a3f',
        x + Math.cos(a) * 0.37,
        0.413,
        z + Math.sin(a) * 0.37,
        this.scene,
        10
      );
    }
    const books = this.group(x + 0.14, 0.725, z + 0.058);
    books.rotation.y = -0.3;
    this.box(0.328, 0.035, 0.39, '#286b77', 0, 0, 0, books);
    this.box(0.29, 0.047, 0.353, '#f9e8ca', -0.024, 0.04, 0, books);
    this.box(0.296, 0.012, 0.36, '#dc7144', -0.028, 0.069, 0, books);
    this.box(0.117, 0.01, 0.083, '#ffe8c4', -0.067, 0.078, 0, books);
    this.cup(x - 0.267, 0.707, z - 0.124, '#fdf3de');
  }
  beanBag(x, z, color) {
    this.sphere(0.5, color, x, 0.45, z, this.scene, 1, 0.62, 1);
    this.sphere(0.32, color, x - 0.05, 0.68, z - 0.18, this.scene, 1, 0.6, 0.8);
  }
  roundTable(x, z) {
    this.cylinder(0.82, 0.807, 0.096, '#a77146', x, 0.984, z);
    this.cylinder(0.808, 0.82, 0.042, '#f8d8a7', x, 1.053, z);
    this.cylinder(0.087, 0.128, 0.73, '#355954', x, 0.594, z);
    this.cylinder(0.33, 0.405, 0.073, '#426c63', x, 0.255, z);
    for (const side of [-1, 1]) {
      this.cylinder(0.14, 0.14, 0.018, '#996b41', x + side * 0.45, 1.082, z - side * 0.14);
      this.cup(x + side * 0.45, 1.091, z - side * 0.14, side < 0 ? '#fefbdf' : '#3b8a7c');
    }
    this.box(0.393, 0.034, 0.267, '#52716c', x, 1.092, z + 0.16);
    this.box(0.37, 0.016, 0.248, '#fdf2d1', x, 1.115, z + 0.16);
    this.box(0.023, 0.014, 0.223, '#b09060', x, 1.127, z + 0.16);
    this.succulent(x, 1.074, z - 0.29, this.scene);
  }
  stool(x, z, color) {
    this.cylinder(0.33, 0.354, 0.113, color, x, 0.692, z);
    this.cylinder(0.354, 0.35, 0.058, '#9e6945', x, 0.607, z);
    for (let i = 0; i < 3; i++) {
      const a = (i * 2 * Math.PI) / 3;
      this.cylinder(
        0.043,
        0.049,
        0.365,
        '#8e5837',
        x + Math.cos(a) * 0.23,
        0.4,
        z + Math.sin(a) * 0.23,
        this.scene,
        10
      );
    }
  }
  pingPongTable() {
    const {x, z, top} = PING_PONG,
      g = this.group(x, 0, z);
    this.box(2.4, 0.065, 1.35, '#216b79', 0, top - 0.03, 0, g);
    this.box(2.4, 0.008, 0.02, '#f5f1e4', 0, top + 0.002, 0, g);
    for (const ex of [-1.19, 1.19]) this.box(0.02, 0.008, 1.35, '#f5f1e4', ex, top + 0.002, 0, g);
    for (const ez of [-0.665, 0.665]) this.box(2.4, 0.008, 0.02, '#f5f1e4', 0, top + 0.002, ez, g);
    this.box(2.36, 0.069, 1.32, '#153f47', 0, top - 0.097, 0, g);
    this.box(0.021, 0.022, 1.48, '#fff4da', 0, top + 0.17, 0, g);
    for (let i = -9; i <= 9; i++) this.box(0.01, 0.15, 0.012, '#cee3de', 0, top + 0.085, i * 0.075, g);
    for (let i = 1; i <= 3; i++) this.box(0.012, 0.01, 1.44, '#cee3de', 0, top + i * 0.047, 0, g);
    for (const sign of [-1, 1]) {
      this.cylinder(0.025, 0.025, 0.23, '#1e3d44', 0, top + 0.062, sign * 0.74, g, 8);
      this.box(0.071, 0.058, 1.077, '#29454b', sign * 0.98, 0.293, 0, g);
      this.box(1.96, 0.054, 0.06, '#416264', 0, 0.48, sign * 0.51, g);
      for (const ez of [-0.51, 0.51]) {
        this.box(0.07, top - 0.39, 0.073, '#29454b', sign * 0.98, (top - 0.39) / 2 + 0.277, ez, g);
        this.cylinder(0.064, 0.064, 0.07, '#203942', sign * 0.98, 0.268, ez, g, 10).rotation.x = Math.PI / 2;
      }
    }
    this.ball = new THREE.Mesh(new THREE.SphereGeometry(0.045, 12, 10), this.mat('#f4a35c', 0.5));
    this.ball.castShadow = true;
    this.ball.userData.dynamic = true;
    this.ball.position.set(x - 0.45, top + 0.045, z + 0.35);
    this.scene.add(this.ball);
    this.paddles = [0, 1].map(() => {
      const p = this.group(0, 0, 0);
      p.userData.dynamic = true;
      const blade = this.cylinder(0.117, 0.117, 0.03, '#df4231', 0, 0, 0, p, 18);
      blade.rotation.z = Math.PI / 2;
      this.box(0.044, 0.183, 0.046, '#c38243', 0, -0.162, 0, p, 0.016);
      return p;
    });
    g.traverse(o => {
      if (o.isMesh) o.userData.hotspot = 'pingpong';
    });
    this.pingPong = g;
  }

  createCharacter(agent, index) {
    const group = new THREE.Group();
    this.scene.add(group);
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.47, 0.51, 40),
      new THREE.MeshBasicMaterial({color: '#dbad6e', transparent: true, opacity: 0.8, side: THREE.DoubleSide})
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.01;
    ring.visible = false;
    ring.userData.agentId = agent.id;
    group.add(ring);
    const label = document.createElement('button');
    label.className = 'agent-label';
    label.dataset.agentId = agent.id;
    label.setAttribute('aria-label', `查看 ${agent.name}`);
    label.addEventListener('click', e => {
      e.stopPropagation();
      this.hop(agent.id);
      this.select(agent.id);
      this.onSelect(agent.id);
    });
    this.labels.appendChild(label);
    const obj = {
      id: agent.id,
      group,
      body: null,
      ring,
      label,
      labelPriority: 0,
      phase: index * 1.7,
      pos: new THREE.Vector3(),
      yaw: 0,
      targetYaw: 0,
      trip: null,
      pose: null,
      spot: null,
      walked: 0,
      hopAt: -9,
      completed: agent.completed || 0,
      status: agent.status
    };
    this.dress(obj, agent);
    this.characters.set(agent.id, obj);
    return obj;
  }
  // Only the joints move. Each rigid part is baked once, including the gloves,
  // shoes and accessories so none of them drift when a limb turns.
  joint(group) {
    group.userData.dynamic = true;
    group.traverse(o => {
      if (o.isMesh) o.castShadow = true;
    });
    this.bake(group);
    return group;
  }
  dress(obj, agent) {
    if (obj.body) {
      obj.group.remove(obj.body);
      obj.body.traverse(o => {
        if (o.isMesh) o.geometry.dispose();
      });
    }
    const body = new THREE.Group(),
      color = memberColor(agent),
      look = appearanceOf(agent.appearance),
      face = FACE_COLORS[look.face],
      cream = look.face === 'cream';
    obj.group.add(body);
    const dark = mix(color, '#162c33', 0.36),
      light = mix(color, '#fff9da', 0.35);
    this.box(0.492, 0.495, 0.392, color, 0, 0.483, 0, body, 0.165);
    this.box(0.417, 0.24, 0.104, dark, 0, 0.46, -0.165, body, 0.072);
    this.box(0.235, 0.031, 0.021, light, 0, 0.48, -0.222, body, 0.012);
    this.cylinder(0.177, 0.192, 0.073, dark, 0, 0.718, 0, body, 16);
    const head = this.group(0, 0.747, 0, body);
    const shell = this.group(0, -0.747, 0, head);
    this.box(0.67, 0.593, 0.566, color, 0, 0.997, -0.017, shell, 0.237);
    this.box(0.62, 0.459, 0.285, dark, 0, 0.976, 0.137, shell, 0.188);
    this.box(0.596, 0.433, 0.251, face, 0, 0.976, 0.167, shell, 0.179);
    const cheek = cream ? '#eea288' : mix(face, '#cc5a49', 0.55);
    for (const side of [-1, 1]) {
      this.cylinder(0.103, 0.103, 0.055, dark, side * 0.332, 0.978, -0.01, shell, 14).rotation.z = Math.PI / 2;
      this.cylinder(0.072, 0.072, 0.026, light, side * 0.365, 0.978, -0.01, shell, 12).rotation.z = Math.PI / 2;
      this.sphere(0.032, '#192c31', side * 0.107, 0.997, 0.291, shell, 0.92, 1.39, 0.6);
      this.sphere(0.01, '#ffffff', side * 0.107 - 0.008, 1.014, 0.307, shell);
      this.sphere(0.04, cheek, side * 0.181, 0.925, 0.287, shell, 1, 0.46, 0.26);
      this.box(0.043, 0.013, 0.014, '#794e40', side * 0.017, 0.934, 0.296, shell).rotation.z = side * 0.25;
    }
    this.box(0.137, 0.04, 0.021, light, 0, 0.967, -0.302, shell, 0.013);
    if (look.neckwear === 'none' || look.neckwear === 'scarf') {
      this.box(0.177, 0.116, 0.037, dark, 0, 0.526, 0.19, body, 0.034);
      this.box(0.103, 0.032, 0.016, '#ffdb78', 0, 0.528, 0.214, body, 0.011);
    }
    this.headwear(look.headwear, color, shell);
    this.eyewear(look.eyewear, shell);
    this.neckwear(look.neckwear, color, body);
    this.joint(head);
    const arms = [],
      legs = [],
      knees = [],
      feet = [];
    for (const side of [-1, 1]) {
      const arm = this.group(side * 0.277, 0.608, 0.046, body);
      this.sphere(0.098, color, 0, -0.059, 0, arm, 0.95, 1.28, 1);
      this.sphere(0.091, dark, 0, -0.197, 0.018, arm);
      this.sphere(0.087, color, 0, -0.25, 0.044, arm, 1, 1.16, 1);
      this.cylinder(0.083, 0.079, 0.055, light, 0, -0.302, 0.07, arm, 10).rotation.x = -0.4;
      this.sphere(0.085, '#fff2d9', 0, -0.366, 0.098, arm, 1, 1.07, 1.06);
      arms.push(this.joint(arm));
      const leg = this.group(side * 0.134, 0.344, 0.015, body);
      this.sphere(0.104, dark, 0, -0.097, 0, leg, 0.94, 1.48, 0.91);
      this.sphere(0.092, color, 0, -LEG.thigh, 0.003, leg, 1, 1.08, 0.91);
      const knee = this.group(0, -LEG.thigh, 0, leg);
      knee.userData.dynamic = true;
      const foot = this.group(0, -LEG.shin, 0, knee);
      this.box(0.202, 0.135, 0.27, '#fff2db', 0, 0.029, 0.05, foot, 0.062);
      this.box(0.204, 0.035, 0.273, dark, 0, -0.026, 0.05, foot, 0.023);
      feet.push(this.joint(foot));
      knees.push(knee);
      legs.push(this.joint(leg));
    }
    body.traverse(o => {
      if (o.isMesh) {
        o.userData.agentId = agent.id;
        o.castShadow = true;
      }
    });
    this.bake(body);
    Object.assign(obj, {
      body,
      head,
      arms,
      leftArm: arms[0],
      rightArm: arms[1],
      legs,
      knees,
      feet,
      look: lookKey(agent)
    });
  }
  // A small mesh in the scene's shared materials, so bake() folds it in with the rest.
  part(geometry, color, x, y, z, parent, roughness = 0.8) {
    const m = new THREE.Mesh(geometry, this.mat(color, roughness));
    geometry.computeBoundingSphere();
    m.position.set(x, y, z);
    m.castShadow = geometry.boundingSphere.radius * 2 >= SMALL_PART;
    m.receiveShadow = true;
    parent.add(m);
    return m;
  }
  dome(r, color, x, y, z, parent, sx = 1, sy = 1, sz = 1) {
    const m = this.part(new THREE.SphereGeometry(r, 16, 6, 0, Math.PI * 2, 0, Math.PI / 2), color, x, y, z, parent);
    m.scale.set(sx, sy, sz);
    return m;
  }
  // The head is about 0.62 wide, centred 0.96 above the floor; the hair cap tops out at 1.26.
  headwear(kind, color, body) {
    if (kind === 'antenna') {
      this.cylinder(0.023, 0.023, 0.14, color, 0, 1.32, -0.03, body);
      this.sphere(0.05, '#e8d6a0', 0, 1.41, -0.03, body);
    } else if (kind === 'beanie') {
      this.dome(0.356, '#d95f42', 0, 1.146, -0.012, body, 1, 0.76, 0.96);
      const rim = this.part(new THREE.TorusGeometry(0.335, 0.052, 8, 24), '#f7cf84', 0, 1.143, -0.01, body);
      rim.rotation.x = Math.PI / 2;
      rim.scale.set(1, 0.93, 1);
      this.sphere(0.075, '#fff2d6', 0, 1.443, -0.01, body);
    } else if (kind === 'cap') {
      this.dome(0.356, '#325f91', 0, 1.122, 0, body, 1.02, 0.715, 0.97);
      const brim = this.cylinder(0.227, 0.227, 0.029, '#325f91', 0, 1.143, 0.247, body);
      brim.rotation.x = 0.12;
      brim.scale.set(1.05, 1, 0.95);
      this.sphere(0.037, '#ffcc72', 0, 1.382, 0, body);
    } else if (kind === 'headphones') {
      this.part(new THREE.TorusGeometry(0.37, 0.033, 6, 20, Math.PI), '#5f6b66', 0, 0.97, -0.02, body);
      for (const side of [-1, 1]) {
        this.cylinder(0.122, 0.122, 0.1, '#263940', side * 0.36, 0.96, -0.01, body).rotation.z = Math.PI / 2;
        this.cylinder(0.081, 0.081, 0.026, '#f7b344', side * 0.412, 0.96, -0.01, body).rotation.z = Math.PI / 2;
      }
    } else if (kind === 'bow') {
      const bow = this.group(0.216, 1.278, 0.074, body);
      bow.rotation.set(0, 0.25, -0.5);
      for (const side of [-1, 1])
        this.part(new THREE.ConeGeometry(0.075, 0.15, 10), '#e58f9c', side * 0.075, 0, 0, bow).rotation.z =
          (side * Math.PI) / 2;
      this.sphere(0.04, '#d46f80', 0, 0, 0, bow);
    } else if (kind === 'crown') {
      const crown = this.group(0, 1.32, -0.01, body);
      crown.rotation.z = 0.12;
      this.cylinder(0.15, 0.13, 0.08, '#e6c15d', 0, 0, 0, crown);
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2 + 0.3,
          x = Math.cos(a) * 0.125,
          z = Math.sin(a) * 0.125;
        this.part(new THREE.ConeGeometry(0.035, 0.09, 6), '#e6c15d', x, 0.08, z, crown);
        this.sphere(0.02, i % 2 ? '#e58f9c' : '#93b8bc', x, 0.135, z, crown);
      }
    }
  }
  eyewear(kind, body) {
    if (kind === 'round') {
      for (const x of [-0.105, 0.105])
        this.part(new THREE.TorusGeometry(0.076, 0.013, 6, 18), '#303b3d', x, 0.995, 0.315, body);
      this.box(0.08, 0.014, 0.014, '#5b4f45', 0, 1, 0.315, body);
    } else if (kind === 'sunglasses') {
      for (const x of [-0.105, 0.105]) this.sphere(0.07, '#2f3834', x, 0.985, 0.288, body, 1.15, 0.8, 0.35);
      this.box(0.36, 0.02, 0.02, '#2f3834', 0, 1.04, 0.29, body);
    }
  }
  // The neck is about 0.38 wide at 0.7 above the floor; the chest faces +z at about 0.23.
  neckwear(kind, color, body) {
    if (kind === 'scarf') {
      const loop = this.part(new THREE.TorusGeometry(0.19, 0.065, 8, 20), '#d9775f', 0, 0.7, 0, body);
      loop.rotation.x = Math.PI / 2;
      loop.scale.set(1.04, 0.9, 1);
      const tail = this.box(0.1, 0.22, 0.05, '#d9775f', 0.1, 0.57, 0.2, body, 0.02);
      tail.rotation.set(-0.15, 0, 0.12);
      const stripe = this.box(0.104, 0.025, 0.052, '#f1d9a7', 0.112, 0.5, 0.21, body);
      stripe.rotation.set(-0.15, 0, 0.12);
    } else if (kind === 'tie') {
      this.box(0.075, 0.055, 0.04, '#5d7ea0', 0, 0.665, 0.205, body, 0.015);
      const blade = new THREE.CylinderGeometry(0.03, 0.058, 0.2, 4).rotateY(Math.PI / 4).scale(1, 1, 0.3);
      this.part(blade, '#5d7ea0', 0, 0.53, 0.232, body, 0.75).rotation.x = -0.1;
      const tip = new THREE.ConeGeometry(0.058, 0.06, 4)
        .rotateY(Math.PI / 4)
        .rotateX(Math.PI)
        .scale(1, 1, 0.3);
      this.part(tip, '#5d7ea0', 0, 0.4, 0.245, body, 0.75).rotation.x = -0.1;
    } else if (kind === 'badge') {
      const strap = this.part(new THREE.TorusGeometry(0.215, 0.012, 4, 24), '#6f98cb', 0, 0.68, 0.03, body);
      strap.rotation.x = Math.PI / 2 + 0.6;
      this.box(0.03, 0.045, 0.02, '#c9c2ab', 0, 0.535, 0.215, body);
      const card = this.box(0.13, 0.16, 0.02, '#f7f3e7', 0, 0.44, 0.245, body, 0.01);
      card.rotation.x = -0.05;
      this.box(0.13, 0.04, 0.022, color, 0, 0.495, 0.247, body);
      this.box(0.07, 0.012, 0.022, '#b8b9a5', 0, 0.43, 0.257, body);
    }
  }
  updateAgents(agents) {
    // Members without a workstation stay in the roster and task picker.
    this.agents = assignSeats(agents).filter(a => a.seatId);
    const isOffline = a =>
      a.managedDisabled ||
      (!codingEngine(a.officeActivity?.engine) && 'lastSeen' in a && (!a.lastSeen || Date.now() - a.lastSeen > 300000));
    const signature = JSON.stringify(
      this.agents.map(a => [
        a.id,
        a.name,
        a.model,
        a.status,
        a.seatId,
        lookKey(a),
        a.officeActivity,
        a.projectOnly,
        a.completed || 0,
        isOffline(a),
        !a.lastSeen,
        !!a.managedDisabled
      ])
    );
    if (signature === this.agentSignature) return;
    this.agentSignature = signature;
    // Members who left take their character and label with them.
    for (const [id, obj] of this.characters) {
      if (!this.agents.some(a => a.id === id)) {
        obj.label.remove();
        this.scene.remove(obj.group);
        obj.ring.material.dispose();
        obj.group.traverse(o => {
          if (o.isMesh) o.geometry.dispose();
        });
        this.characters.delete(id);
      }
    }
    // Desks follow their owners: name plate, chair pulled out, screen and lamp.
    for (const desk of DESKS) {
      const station = this.workstations.get(desk.id),
        owner = this.agents.find(a => a.seatId === desk.id),
        offline = owner && isOffline(owner);
      const signature = owner ? owner.id + '\0' + owner.name : null;
      if (station.owner !== signature) {
        station.plate.material.map?.dispose();
        station.plate.material.dispose();
        station.plate.material = this.plateMaterial(
          owner ? Array.from(owner.name).slice(0, 5).join('') : desk.id.slice(-2),
          !!owner
        );
        this.positionChair(station.chair, !!owner);
        station.owner = signature;
      }
      station.present = !!owner && !offline;
      const mode = !owner
        ? 'empty'
        : offline
          ? 'off'
          : owner.status === 'resting'
            ? 'away'
            : owner.status === 'thinking'
              ? 'thinking'
              : 'working';
      const color = owner && memberColor(owner),
        mark = owner && MODELS[owner.model].mark;
      const {screen} = station;
      if (screen.mode !== mode || screen.color !== color || screen.mark !== mark) {
        Object.assign(screen, {mode, color, mark});
        this.drawScreen(screen, this.clock.getElapsedTime());
      }
    }
    const t = this.clock.getElapsedTime();
    this.agents.forEach((a, i) => {
      const fresh = !this.characters.has(a.id),
        obj = this.characters.get(a.id) || this.createCharacter(a, i);
      if (obj.look !== lookKey(a)) this.dress(obj, a);
      if (fresh) this.place(obj, DESK_SPOTS.get(a.seatId));
      if (!fresh && (a.completed || 0) > obj.completed) {
        obj.hopAt = t;
        this.burst(obj.pos.clone().setY(obj.pos.y + 1.1), 'star');
      }
      obj.completed = a.completed || 0;
      obj.status = a.status;
      const offline = isOffline(a);
      obj.offline = !!offline;
      const dot = document.createElement('span');
      dot.className = 'label-color';
      dot.style.background = memberColor(a);
      const name = document.createElement('span');
      name.className = 'label-name';
      name.textContent = a.name;
      const suffix = document.createElement('span');
      suffix.className = a.status === 'working' && !offline ? 'label-busy' : 'label-sleep';
      if (a.status === 'working' && !offline) {
        for (let j = 0; j < 3; j++) suffix.appendChild(document.createElement('i'));
      } else
        suffix.textContent = a.managedDisabled
          ? '已停用'
          : offline
            ? !a.lastSeen
              ? '待连'
              : '离线'
            : a.status === 'thinking'
              ? '···'
              : 'zᶻ';
      const activity = a.officeActivity;
      const working = Boolean(activity && !a.managedDisabled);
      const stateLabel = a.managedDisabled
        ? '已停用'
        : offline
          ? '待连接'
          : activity?.waiting && codingEngine(activity.engine)
            ? '等待登录'
            : a.status === 'working'
              ? '工作中'
              : a.status === 'thinking'
                ? '思考中'
                : '待命';
      const step = working
        ? [activity.title, activity.step > 0 ? '第 ' + activity.step + ' 步' : '', activity.detail]
            .filter(Boolean)
            .join(' · ')
        : stateLabel;
      if (this.embedded) {
        suffix.className = 'label-state';
        suffix.textContent = stateLabel;
      }
      obj.label.replaceChildren(dot, name, suffix);
      // Members at work keep their labels right above their heads; resting and offline
      // members get a quieter label that collapses to a dot when the room is crowded.
      obj.labelPriority =
        a.managedDisabled || offline ? 0 : working ? 3 : a.status === 'working' ? 2.5 : a.status === 'thinking' ? 2 : 0;
      obj.label.classList.toggle('quiet', !obj.labelPriority);
      obj.label.classList.toggle('has-activity', working);
      if (working) {
        const detail = document.createElement('span');
        detail.className = 'label-progress';
        detail.textContent = step;
        obj.label.append(detail);
      }
      obj.label.labelWidth = 0;
      obj.label.setAttribute(
        'aria-label',
        (a.projectOnly ? '查看 ' + a.name + ' 的项目，' : '与 ' + a.name + ' 聊天，') + step
      );
      obj.label.title = a.name + ' · ' + step;
    });
    this.updateDestinations(t);
    this.refreshLights();
  }
  updateLinks(links) {
    const active = normalizeLinks(links);
    this.links.setLinks(active);
    this.linkedMembers = new Set(active.flatMap(({from, to}) => [from, to]));
    if (this.agents) this.updateDestinations(this.clock.getElapsedTime());
  }
  updateDestinations(t) {
    const previous = new Map();
    for (const [id, obj] of this.characters) previous.set(id, obj.destination);
    const targets = chooseSpots(
      this.agents,
      previous,
      a =>
        a.status === 'resting' &&
        !a.officeActivity &&
        !this.characters.get(a.id).offline &&
        !this.linkedMembers.has(a.id)
    );
    for (const [i, a] of this.agents.entries()) {
      const obj = this.characters.get(a.id),
        goal = targets.get(a.id);
      if (goal.key === obj.destination?.key) continue;
      obj.destination = goal;
      // A brief pause filters transient 'resting' heartbeats between work steps.
      // A real task or a seat change always takes effect in the current frame.
      const leavingDesk = this.embedded && goal.kind !== 'desk' && obj.spot.kind === 'desk' && !obj.trip;
      obj.leaveAt = leavingDesk ? t + 4 + i * 0.38 : t;
      if (this.reducedMotion) this.place(obj, goal);
    }
    this.dispatch(t);
  }
  place(obj, spot) {
    obj.spot = obj.destination = spot;
    obj.trip = null;
    obj.pose = atSpot(spot);
    obj.pos.set(spot.x, spot.y, spot.z);
    obj.yaw = obj.targetYaw = spot.yaw;
    obj.walked = 0;
    obj.trackZ = 0;
  }
  dispatch(t) {
    const ready = [],
      ongoing = [];
    for (const obj of this.characters.values()) {
      if (obj.spot.key === obj.destination.key || t < obj.leaveAt) {
        if (obj.trip) ongoing.push(obj.trip);
        continue;
      }
      if (obj.pose.dock?.key === obj.destination.key && obj.pose.fraction === 1) this.place(obj, obj.destination);
      else ready.push(obj);
    }
    if (!ready.length) return;
    const trips = planTrips(
      ready.map(obj => ({start: obj.pose, goal: obj.destination})),
      ongoing
    );
    ready.forEach((obj, i) => {
      obj.spot = obj.destination;
      obj.trip = trips[i];
    });
  }
  hop(id) {
    const obj = this.characters.get(id);
    if (obj) obj.hopAt = this.clock.getElapsedTime();
  }
  refreshLights() {
    for (const station of this.workstations.values())
      station.bulb.material.emissiveIntensity = this.night && station.present ? 2.6 : 0;
    for (const pod of this.podLights) {
      const lit = [...this.workstations.values()].some(
        s => s.present && Math.abs(s.desk.x - pod.x) < 2.5 && Math.abs(s.desk.z - pod.z) < 2
      );
      pod.light.intensity = this.night && lit ? 12 : 0;
      pod.light.visible = this.night;
    }
    this.glow.emissiveIntensity = this.night ? 2.4 : 0;
    this.loungeLight.intensity = this.night ? 10 : 0;
    this.loungeLight.visible = this.night;
  }

  resize() {
    const w = this.container.clientWidth,
      h = this.container.clientHeight;
    if (!w || !h) return;
    for (const label of this.labels.children) label.labelWidth = 0;
    this.labelKey = null;
    const dock = document.getElementById('camera-dock')?.getBoundingClientRect();
    const stage = this.container.getBoundingClientRect();
    this.dockBox =
      dock && dock.top < stage.bottom
        ? {
            x: dock.left - stage.left + dock.width / 2,
            y: dock.bottom - stage.top,
            width: dock.width + 4,
            height: dock.height + 4
          }
        : null;
    this.renderer.setSize(w, h, false);
    Object.assign(this.camera, cameraFrame(w, h, this.insets.frame));
    this.camera.updateProjectionMatrix();
  }
  // The page reports where its controls sit so the room and the name labels avoid them.
  setInsets({frame, labelTop, labelBottom} = {}) {
    if (frame) this.insets.frame = frame;
    if (Number.isFinite(labelTop)) this.insets.labelTop = labelTop;
    if (Number.isFinite(labelBottom)) this.insets.labelBottom = labelBottom;
    this.resize();
  }
  settleCamera() {
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.update();
    this.controls.enableDamping = damping;
    this.cameraAnimation = null;
  }
  setView(view) {
    this.settleCamera();
    const p = CAMERA_PRESETS[view] || CAMERA_PRESETS.overview;
    this.cameraAnimation = {
      from: this.camera.position.clone(),
      to: new THREE.Vector3(...p.pos),
      targetFrom: this.controls.target.clone(),
      targetTo: new THREE.Vector3(...p.target),
      zoomFrom: this.camera.zoom,
      zoomTo: p.zoom,
      start: performance.now()
    };
    this.onViewChange?.(view);
  }
  setZoom(value) {
    this.settleCamera();
    this.camera.zoom = boundedZoom(value);
    this.camera.updateProjectionMatrix();
    this.controls.update();
    this.onZoom?.(Math.round(this.camera.zoom * 100));
    this.onViewChange?.(null);
  }
  zoom(delta) {
    this.setZoom(this.camera.zoom + delta);
  }
  orbit(horizontal, vertical) {
    this.settleCamera();
    this.camera.position.copy(orbitPosition(this.camera.position, this.controls.target, horizontal, vertical));
    this.controls.update();
    this.onViewChange?.(null);
  }
  setDragMode(mode) {
    this.dragMode = mode;
    const pan = mode === 'pan';
    this.container.dataset.dragMode = mode;
    this.controls.mouseButtons.LEFT = pan ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE;
    this.controls.touches.ONE = pan ? THREE.TOUCH.PAN : THREE.TOUCH.ROTATE;
  }
  select(id) {
    this.selectedId = id;
    for (const [key, o] of this.characters) {
      o.ring.visible = key === id;
      // A selected label can be wider (compact stages show its name), so measure it again.
      if (o.label.classList.toggle('selected', key === id) !== o.wasSelected) o.label.labelWidth = 0;
      o.wasSelected = key === id;
    }
  }
  setNight(night) {
    this.night = night;
    this.guide.material.color.set(night ? '#7bffdb' : '#00685e');
    this.ground.material.opacity = night ? 0.34 : 0.13;
    this.hemi.intensity = night ? 0.74 : 1.82;
    this.hemi.color.set(night ? '#97b7ff' : '#fffaf2');
    this.hemi.groundColor.set(night ? '#867e98' : '#e2ccbb');
    this.sun.intensity = night ? 0.68 : 2.45;
    this.sun.color.set(night ? '#a0baff' : '#fff1db');
    this.fill.intensity = night ? 1.25 : 1.02;
    this.fill.color.set(night ? '#92aaff' : '#dcecff');
    this.pools.visible = night;
    this.glass.color.set(night ? '#3e79b7' : '#92d8ec');
    this.glass.opacity = night ? 0.38 : 0.23;
    this.links.setNight(night);
    this.refreshLights();
  }
  raycastHit(event) {
    const bounds = this.container.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return null;
    this.pointer.set(
      ((event.clientX - bounds.left) / bounds.width) * 2 - 1,
      (-(event.clientY - bounds.top) / bounds.height) * 2 + 1
    );
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const targets = [...this.characters.values()]
      .map(o => o.group)
      .concat(
        [...this.workstations.values()].map(o => o.group),
        this.hotspots.map(o => o.group),
        [this.vacuum, this.pingPong],
        this.spaceTargets.map(o => o.group)
      );
    return pickSceneHit(this.raycaster.intersectObjects(targets, true));
  }
  applyHover(cursor, title, spaceAction) {
    if (this.hoverCursor !== cursor) {
      this.hoverCursor = cursor;
      this.container.style.cursor = cursor;
    }
    if (this.hoverTitle !== title) {
      this.hoverTitle = title;
      if (title) this.container.title = title;
      else this.container.removeAttribute('title');
    }
    this.hoveredSpace = spaceAction;
  }
  clearHover() {
    this.hoverEvent = null;
    this.applyHover('', '', null);
  }
  hover(event) {
    if (event.pointerType === 'touch' || this.dragging || event.buttons) {
      this.clearHover();
      return;
    }
    this.hoverEvent = {clientX: event.clientX, clientY: event.clientY};
    if (this.hoverRaf) return;
    this.hoverRaf = requestAnimationFrame(() => {
      this.hoverRaf = 0;
      if (!this.hoverEvent || this.dragging) return;
      const cue = resolveHoverCue(this.raycastHit(this.hoverEvent), this.agents);
      this.hoverEvent = null;
      this.applyHover(cue.cursor, cue.title, cue.spaceAction);
    });
  }
  pick(event) {
    const data = this.raycastHit(event);
    if (!data) return;
    if (data.agentId) {
      this.hop(data.agentId);
      this.select(data.agentId);
      this.onSelect(data.agentId);
    } else if (data.deskId) this.onDesk?.(data.deskId);
    else if (data.hotspot) this.onActivity?.(data.hotspot);
    else if (data.spaceAction) {
      const target = this.spaceTargets.find(item => item.action === data.spaceAction);
      if (target) target.pulseAt = this.clock.getElapsedTime();
      this.onSpaceAction?.({action: data.spaceAction});
    }
  }
  // Project every label above its head and let placeLabels give each one a free spot: the
  // selected member first, then members at work; crowded resting members collapse to a dot,
  // and a label that had to move gets a thin leader line back to its head. Nothing is laid
  // out again until a label, the camera or the stage size actually changes.
  layoutLabels() {
    const w = this.container.clientWidth,
      h = this.container.clientHeight,
      {labelTop, labelBottom} = this.insets,
      items = [];
    let key = w + 'x' + h,
      index = 0;
    const setVisible = (label, visible) => {
      if (label.labelVisible !== visible) {
        label.labelVisible = visible;
        label.style.visibility = visible ? 'visible' : 'hidden';
      }
    };
    const project = (x, y, z) => {
      const p = this.labelAnchor.set(x, y, z).project(this.camera);
      return [(p.x * 0.5 + 0.5) * w, (-p.y * 0.5 + 0.5) * h, p.z];
    };
    const keepClear = this.dockBox ? [this.dockBox] : [];
    const unit = (w * this.camera.zoom) / (this.camera.right - this.camera.left);
    const add = (label, position, lift, priority, tipLift = lift) => {
      index++;
      const [x, rawY, z] = project(position.x, position.y + lift, position.z);
      const person = tipLift !== lift;
      // In a true plan view world-space height projects to almost zero. Keep
      // the tag clear of the head silhouette even when the camera is overhead.
      const center = person ? project(position.x, position.y + 1, position.z)[1] : rawY;
      const radius = person ? Math.max(4, unit * 0.4) : 0;
      const y = person ? Math.min(rawY, center - radius - 4) : rawY;
      if (z > 1 || z < -1 || x < 10 || x > w - 10 || center < labelTop - 12 || y > h - labelBottom) {
        setVisible(label, false);
        return;
      }
      if (person) keepClear.push({x, y: center + radius, width: radius * 2, height: radius * 2});
      if (!label.labelWidth) {
        // Measure both forms: the full label, and the collapsed one of a label that can fold
        // up when crowded (a resting member's dot, a working member's label without its step).
        const collapsed = label.classList.contains('collapsed'),
          folds = label.classList.contains('quiet') || label.classList.contains('has-activity');
        label.classList.remove('collapsed');
        label.labelWidth = label.offsetWidth || 60;
        label.labelHeight = label.offsetHeight || 26;
        label.labelCompact = null;
        if (folds) {
          label.classList.add('collapsed');
          label.labelCompact = {width: label.offsetWidth || 18, height: label.offsetHeight || 18};
        }
        label.classList.toggle('collapsed', collapsed);
      }
      const [tipX, tipY] = person ? [x, center - radius] : [x, y],
        width = label.labelWidth,
        height = label.labelHeight,
        compact = priority < 10 ? label.labelCompact : null;
      items.push({
        label,
        x: Math.round(x),
        y: Math.max(labelTop, Math.round(y)),
        z,
        width,
        height,
        priority,
        compact,
        tipX,
        tipY
      });
      key += `|${index}:${label.dataset.agentId || ''},${Math.round(x)},${Math.round(y)},${Math.round(center)},${width},${height},${priority}`;
    };
    for (const obj of this.characters.values())
      add(obj.label, obj.group.position, 1.72, obj.wasSelected ? 10 : obj.labelPriority, 1.42);
    for (const spot of this.hotspots) {
      if (spot.follow) spot.position.set(spot.follow.position.x, 1.45, spot.follow.position.z);
      add(spot.label, spot.position, 0, -1);
    }
    this.drawFlowGuides(project, unit);
    if (key === this.labelKey) return;
    this.labelKey = key;
    let lines = '',
      tips = '';
    for (const item of placeLabels(items, {width: w, top: labelTop, bottom: h - labelBottom, keepClear})) {
      const label = item.label;
      setVisible(label, !item.hidden);
      if (item.hidden) continue;
      if (label.labelCollapsed !== item.collapsed) {
        label.labelCollapsed = item.collapsed;
        label.classList.toggle('collapsed', item.collapsed);
      }
      const transform = `translate3d(${item.x.toFixed(1)}px,${item.y.toFixed(1)}px,0) translate(-50%,-100%)`,
        depth = Math.round(100 - item.z * 50);
      if (label.labelTransform !== transform) {
        label.labelTransform = transform;
        label.style.transform = transform;
      }
      if (label.labelDepth !== depth) {
        label.labelDepth = depth;
        label.style.zIndex = String(depth);
      }
      if (!item.leader) continue;
      // From the edge of the label nearest the head to the top of the head.
      const left = item.x - item.width / 2,
        right = item.x + item.width / 2,
        top = item.y - item.height,
        {tipX, tipY} = item;
      if (tipX > left && tipX < right && tipY > top && tipY < item.y) continue;
      const along = (v, a, b) => Math.min(Math.max(v, a), b),
        [x, y] =
          tipY >= item.y
            ? [along(tipX, left + 6, right - 6), item.y]
            : tipY <= top
              ? [along(tipX, left + 6, right - 6), top]
              : [tipX < left ? left : right, along(tipY, top + 4, item.y - 4)];
      lines += `M${x.toFixed(1)} ${y.toFixed(1)}L${tipX.toFixed(1)} ${tipY.toFixed(1)}`;
      tips += `M${tipX.toFixed(1)} ${tipY.toFixed(1)}h0`;
    }
    if (this.leaderLines.getAttribute('d') !== lines) {
      this.leaderLines.setAttribute('d', lines);
      this.leaderTips.setAttribute('d', tips);
    }
  }

  drawFlowGuides(project, unit) {
    const paths = {};
    const headOffset = project(0, 0, 0)[1] - project(0, 0.35, 0)[1];
    this.links.visitCurves(({kind}, curve) => {
      const shape = flowPath(
        ...curve.map(p => {
          const [x, y] = project(p.x, p.y, p.z);
          return {x, y};
        }),
        unit * 0.43,
        headOffset
      );
      if (!shape) return;
      const target = (paths[kind] ??= {line: '', arrow: ''});
      target.line += shape.line;
      target.arrow += shape.arrow;
    });
    for (const {kind, path, tip} of this.flowGuides) {
      const {line = '', arrow = ''} = paths[kind] || {};
      if (path.getAttribute('d') !== line) path.setAttribute('d', line);
      if (tip.getAttribute('d') !== arrow) tip.setAttribute('d', arrow);
    }
  }
  drawWalkGuide() {
    const obj = this.characters.get(this.selectedId);
    const steps = obj?.trip && !this.reducedMotion ? remainingSteps(obj.trip, obj.pose) : [];
    this.guide.visible = steps.length > 0;
    if (!steps.length) return;
    this.guide.count = steps.length;
    for (const [i, {x, z}] of steps.entries()) {
      const scale = i === 0 ? 1.68 : 1;
      this.guide.setMatrixAt(i, this.guideMatrix.makeScale(scale, 1, scale).setPosition(x, surfaceY(x, z) + 0.015, z));
    }
    this.guide.instanceMatrix.needsUpdate = true;
  }
  walk(obj, dt) {
    const trip = obj.trip;
    trip.elapsed += dt;
    if (trip.elapsed >= trip.duration + trip.delay) {
      obj.trip = null;
      obj.pose = atSpot(obj.spot);
    } else obj.pose = sampleTrip(trip, trip.elapsed);
    const {x, y, z, yaw} = obj.pose;
    obj.walked += Math.hypot(x - obj.pos.x, z - obj.pos.z);
    obj.pos.set(x, y, z);
    obj.targetYaw = yaw;
  }
  animateCharacter(obj, t, dt, idle) {
    if (obj.trip) this.walk(obj, dt);
    obj.yaw += turn(obj.yaw, obj.targetYaw) * (1 - Math.exp(-dt * 13));
    obj.group.position.copy(obj.pos);
    obj.group.rotation.y = obj.yaw;
    const {sit, stride, dock} = obj.pose;
    const floor = surfaceY(obj.pos.x, obj.pos.z);
    obj.group.position.y += (floor + 0.003 - FLOOR_Y) * (1 - sit);
    if (obj.trip || obj.spot.kind !== 'pingpong') {
      obj.trackZ *= Math.exp(-dt * 12);
      obj.group.position.z += obj.trackZ;
    }
    const working = dock?.kind === 'desk' && !obj.offline && obj.status === 'working';
    const thinking = dock?.kind === 'desk' && !obj.offline && obj.status === 'thinking';
    const clock = t + obj.phase;
    const gait = stride > 0 ? walkingPose(obj.walked, stride) : null;
    const step = gait?.swing || 0;
    const sway = idle && !obj.trip && !obj.offline;
    const hop = (t - obj.hopAt) / 0.55;
    const wave = idle && hop > 0 && hop < 1 ? Math.sin(hop * Math.PI) : 0;
    const typing = working ? sit : 0;
    const breathe = sway ? Math.sin(clock * 1.9) * 0.012 : 0;
    obj.ring.position.y = floor + 0.017 - obj.group.position.y;
    obj.body.position.set(0, (gait?.height || 0) + wave * 0.27, 0.061 * sit);
    obj.body.scale.y = 1 + breathe;
    obj.body.rotation.z = step * 0.043 + (sway ? Math.sin(clock * 0.86) * 0.022 : 0);
    obj.body.rotation.x = typing * 0.046 - 0.063 * sit * (dock?.kind === 'sofa' ? 1 : 0);
    obj.head.rotation.y = sway
      ? Math.sin(clock * 0.87) * (thinking ? 0.38 : 0.085)
      : turn(obj.yaw, obj.targetYaw) * 0.17;
    obj.head.rotation.x = thinking ? -0.09 : typing * (0.1 + (sway ? 0.04 * Math.cos(clock * 2) : 0));
    obj.head.rotation.z = thinking && sway ? 0.13 * Math.sin(clock * 1.26) : 0;
    for (let i = 0; i < 2; i++) {
      const side = i ? 1 : -1;
      const tap = sway ? 0.063 * Math.sin(clock * 10 + 2.1 * i) : 0;
      const swing = step * side;
      obj.arms[i].rotation.set(
        -0.15 - swing * 0.64 - sit * 0.54 + typing * (-0.74 + tap),
        -side * typing * 0.19,
        side * (0.15 - typing * 0.16) + (i ? wave * 2.26 : 0)
      );
      const leg = gait?.legs[i];
      obj.legs[i].rotation.x = leg?.hip ?? -sit * 1.43;
      obj.knees[i].rotation.x = leg?.knee ?? sit * 1.06;
      obj.feet[i].rotation.x = leg?.ankle ?? 0;
    }
    if (thinking) obj.rightArm.rotation.x = -1.83 * sit;
    if (working && wave) obj.rightArm.rotation.x += wave * 1.2;
  }
  // Locate the grip from the actual wrist. The rally traverses the net on two
  // ballistic arcs with a bounce in the receiver's half, then switches hands.
  animatePingPong(dt, idle) {
    const {x, z, top} = PING_PONG,
      players = this.players;
    players.fill(undefined);
    for (const o of this.characters.values()) {
      if (o.trip) continue;
      if (o.spot?.key === REST_SPOTS[0].key) players[0] = o;
      if (o.spot?.key === REST_SPOTS[1].key) players[1] = o;
    }
    const live = idle && players[0] && players[1];
    this.rallyTime = live ? this.rallyTime + dt : 0;
    const cycle = this.rallyTime / 0.94,
      n = Math.floor(cycle),
      u = cycle - n;
    const side = n % 2;
    const lane = k => z + Math.sin(k * 2.3) * 0.22 + (k % 2 ? 0.18 : -0.18);
    this.paddles.forEach((p, i) => {
      const obj = players[i];
      if (!obj) {
        p.position.set(x + (i ? 0.6 : -0.6), top + 0.024, z + (i ? -0.35 : 0.35));
        p.rotation.set(0, i ? -0.5 : 0.5, Math.PI / 2);
        return;
      }
      const swing = live ? (side === i ? 1 - smooth(0, 0.27, u) : smooth(0.73, 1, u)) : 0;
      obj.rightArm.rotation.set(-1.34 - swing * 0.41, -0.29, 0);
      obj.leftArm.rotation.x = -0.64 + swing * 0.21;
      obj.head.rotation.y = (i ? 1 : -1) * 0.23 * Math.cos(u * Math.PI + n * Math.PI);
      const track = side === i ? lane(n) : THREE.MathUtils.lerp(lane(n - 1), lane(n + 1), smooth(0, 0.7, u));
      const offset = live ? track - z + (i ? -0.168 : 0.168) : 0;
      obj.trackZ += (offset - obj.trackZ) * (idle ? 1 - Math.exp(-dt * 16) : 1);
      obj.group.position.z = obj.pos.z + obj.trackZ;
      obj.rightArm.localToWorld(p.position.set(0, -0.366, 0.098));
      p.position.y += 0.17;
      p.rotation.set(0, (i ? 1 : -1) * swing * 0.29, 0);
    });
    if (!live) {
      this.ball.position.set(x - 0.29, top + 0.045, z + 0.34);
      return;
    }
    const land = 0.69,
      first = u < land,
      f = first ? u / land : (u - land) / (1 - land);
    const bounce = top + 0.045,
      hit = 1.155;
    const by =
      THREE.MathUtils.lerp(first ? hit : bounce, first ? bounce : hit, f) + (first ? 1.25 : 0.255) * f * (1 - f);
    this.ball.position.set(
      THREE.MathUtils.lerp(PING_PONG.paddleX[side], PING_PONG.paddleX[1 - side], u),
      by,
      THREE.MathUtils.lerp(lane(n), lane(n + 1), u)
    );
  }
  animateCat(t, dt) {
    const cat = this.cat,
      state = this.catState;
    if (this.reducedMotion) return;
    const petAge = t - (this.effects.cat ?? -100),
      resting = t < state.waitUntil,
      sleeping = resting && state.index === 0;
    if (!resting) {
      const [tx, tz] = CAT_ROUTE[(state.index + 1) % CAT_ROUTE.length],
        dx = tx - cat.position.x,
        dz = tz - cat.position.z,
        dist = Math.hypot(dx, dz),
        stride = 0.8 * dt;
      if (dist > 0.001) state.yaw = Math.atan2(dx, dz);
      state.steps += Math.min(dist, stride) * 12;
      if (dist <= stride) {
        cat.position.x = tx;
        cat.position.z = tz;
        state.index = (state.index + 1) % CAT_ROUTE.length;
        const linger = CAT_ROUTE[state.index][2];
        if (linger) state.waitUntil = t + linger * (0.6 + Math.random() * 0.8);
      } else {
        cat.position.x += (dx / dist) * stride;
        cat.position.z += (dz / dist) * stride;
      }
    }
    const settling = sleeping && petAge > 3;
    state.rest += ((settling ? 1 : 0) - state.rest) * (1 - Math.exp(-dt * 4.6));
    const rest = state.rest;
    const step = resting ? 0 : Math.sin(state.steps);
    cat.position.y =
      surfaceY(cat.position.x, cat.position.z) +
      0.003 +
      0.199 * (1 - smooth(0.2, 0.7, Math.hypot(cat.position.x - LOUNGE.catBed.x, cat.position.z - LOUNGE.catBed.z)));
    cat.rotation.y += turn(cat.rotation.y, sleeping ? 0.35 : state.yaw) * (1 - Math.exp(-dt * 8));
    this.catBody.position.y = Math.abs(step) * 0.026;
    this.catBody.scale.y = 1 - rest * 0.19 + Math.sin(t * 2.2) * 0.016;
    this.catFeet.forEach((leg, i) => (leg.rotation.x = (i === 0 || i === 3 ? 1 : -1) * step * 0.617));
    this.catHead.rotation.set(
      0.25 * rest - (petAge < 3 ? 0.21 : 0),
      -0.75 * rest + 0.12 * Math.sin(t * 1.54),
      0.18 * rest
    );
    this.catHead.position.y = 0.47 - 0.105 * rest;
    this.catTail.rotation.set(
      0.26 - 1.57 * rest,
      Math.sin(t * (resting ? 1.6 : 4)) * (0.4 - 0.3 * rest) - rest * 1.89,
      0
    );
  }
  animateVacuum(t, dt) {
    if (this.reducedMotion) return;
    const v = this.vacuum,
      state = this.vacuumState,
      [tx, tz] = VACUUM_ROUTE[state.index + state.step] ?? VACUUM_ROUTE[state.index],
      dx = tx - v.position.x,
      dz = tz - v.position.z,
      dist = Math.hypot(dx, dz),
      stride = 0.9 * dt;
    if (dist <= stride) {
      v.position.x = tx;
      v.position.z = tz;
      state.index += state.step;
      if (state.index <= 0 || state.index >= VACUUM_ROUTE.length - 1) state.step *= -1;
    } else {
      v.position.x += (dx / dist) * stride;
      v.position.z += (dz / dist) * stride;
    }
    v.position.y = surfaceY(v.position.x, v.position.z);
    const spin = t - state.spinAt,
      heading = Math.atan2(dx, dz);
    v.rotation.y =
      spin < 1.2
        ? heading + smooth(0, 1.2, spin) * Math.PI * 4
        : v.rotation.y + turn(v.rotation.y, heading) * Math.min(1, dt * 5);
    this.vacuumLed.material.color.set(Math.floor(t * 1.5) % 2 ? '#7fd39b' : '#4f8d67');
  }
  // Stars when someone finishes a task, hearts when the cat is petted.
  burst(origin, kind) {
    if (this.reducedMotion) return;
    const glyph = kind === 'heart' ? '♥' : '★',
      colors = kind === 'heart' ? ['#e58a8f', '#f0a3a0'] : ['#e6c46a', '#f0a868', '#a9c99a', '#93b8bc'];
    const pieces = Array.from({length: kind === 'heart' ? 6 : 10}, (_, i) => {
      const color = colors[i % colors.length],
        key = glyph + color;
      if (!this.spriteMaterials.has(key)) {
        const c = document.createElement('canvas');
        c.width = c.height = 64;
        const g = c.getContext('2d');
        g.fillStyle = color;
        g.font = 'bold 52px Arial, sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        g.fillText(glyph, 32, 35);
        const tex = new THREE.CanvasTexture(c);
        tex.colorSpace = THREE.SRGBColorSpace;
        this.spriteMaterials.set(key, new THREE.SpriteMaterial({map: tex, depthWrite: false}));
      }
      const sprite = new THREE.Sprite(this.spriteMaterials.get(key));
      sprite.position.copy(origin);
      this.scene.add(sprite);
      const a = (i / (kind === 'heart' ? 6 : 10)) * Math.PI * 2 + Math.random() * 0.4;
      return {
        sprite,
        velocity:
          kind === 'heart'
            ? vec(Math.cos(a) * 0.25, 0.8 + Math.random() * 0.4, Math.sin(a) * 0.25)
            : vec(Math.cos(a) * 1.3, 1.5 + Math.random() * 0.8, Math.sin(a) * 1.3)
      };
    });
    this.bursts.push({
      pieces,
      born: this.clock.getElapsedTime(),
      origin: origin.clone(),
      gravity: kind === 'heart' ? 0 : 2.2,
      life: kind === 'heart' ? 1.8 : 1.3
    });
  }
  animateBursts(t) {
    this.bursts = this.bursts.filter(b => {
      const age = t - b.born;
      if (this.reducedMotion || age > b.life) {
        b.pieces.forEach(p => this.scene.remove(p.sprite));
        return false;
      }
      const size = 0.3 * Math.sin(Math.PI * Math.min(1, age / b.life)) + 0.05;
      b.pieces.forEach(p => {
        p.sprite.position.copy(b.origin).addScaledVector(p.velocity, age);
        p.sprite.position.y -= (b.gravity * age * age) / 2;
        p.sprite.scale.setScalar(size);
      });
      return true;
    });
  }

  drawFootShadows() {
    const shadows = this.footShadows;
    shadows.count = 0;
    const add = ({x, z}, width, depth, y = surfaceY(x, z) + 0.008) => {
      this.shadowMatrix.makeScale(width, 1, depth).setPosition(x, y, z);
      shadows.setMatrixAt(shadows.count++, this.shadowMatrix);
    };
    for (const o of this.characters.values()) if (o.pose.sit < 0.5) add(o.group.position, 0.97, 0.76);
    add(this.cat.position, 0.97, 0.85, this.cat.position.y + 0.009);
    add(this.vacuum.position, 0.86, 0.86);
    shadows.instanceMatrix.needsUpdate = true;
  }
  animate() {
    if (document.hidden || !this.onScreen || this.container.clientWidth === 0) return;
    // The office is meant to stay open all day. Idle motion is gentle, so half the display's
    // frames are plenty; every frame is drawn again while the camera is dragged or flying.
    const stamp = performance.now(),
      busy = this.dragging || this.cameraAnimation || stamp - this.lastCameraMove < 400;
    if (!busy && stamp - this.lastFrame < 30) return;
    this.lastFrame = stamp;
    const t = this.clock.getElapsedTime(),
      dt = Math.min(0.5, t - this.lastTime);
    this.lastTime = t;
    if (this.cameraAnimation) {
      const a = this.cameraAnimation;
      const p = Math.min(1, (performance.now() - a.start) / (this.reducedMotion ? 1 : 700));
      const ease = 1 - Math.pow(1 - p, 3);
      this.camera.position.lerpVectors(a.from, a.to, ease);
      this.controls.target.lerpVectors(a.targetFrom, a.targetTo, ease);
      this.camera.zoom = THREE.MathUtils.lerp(a.zoomFrom, a.zoomTo, ease);
      this.camera.updateProjectionMatrix();
      this.onZoom?.(Math.round(this.camera.zoom * 100));
      if (p === 1) this.cameraAnimation = null;
    }
    const idle = !this.reducedMotion;
    this.dispatch(t);
    for (const obj of this.characters.values()) this.animateCharacter(obj, t, dt, idle);
    this.drawWalkGuide();
    this.animatePingPong(dt, idle);
    this.links.update(this.reducedMotion ? 0 : dt, id => this.characters.get(id)?.group.position || null);
    this.animateCat(t, dt);
    this.animateVacuum(t, dt);
    this.drawFootShadows();
    this.animateBursts(t);
    for (const s of this.spaceTargets) {
      const age = t - s.pulseAt;
      const pulse = !this.reducedMotion && age >= 0 && age < 0.42 ? Math.sin((Math.PI * age) / 0.42) : 0;
      const hover = !this.reducedMotion && this.hoveredSpace === s.action ? 0.02 : 0;
      s.group.position.y = s.baseY + pulse * 0.12;
      s.group.scale.setScalar(1 + pulse * 0.045 + hover);
    }
    if (idle)
      for (const station of this.workstations.values())
        if (
          station.screen.mode !== 'off' &&
          station.screen.mode !== 'empty' &&
          t - station.screen.drawnAt > station.screen.every
        )
          this.drawScreen(station.screen, t);
    if (!this.reducedMotion) {
      this.trees.forEach((tree, i) => (tree.rotation.z = Math.sin(t * 0.6 + i * 1.3) * 0.02));
      this.swayTime.value = t;
    }
    const now = new Date(),
      minutes = now.getMinutes() + now.getSeconds() / 60;
    this.clockHands.hour.rotation.z = (-((now.getHours() % 12) + minutes / 60) / 12) * Math.PI * 2;
    this.clockHands.minute.rotation.z = (-minutes / 60) * Math.PI * 2;
    this.clockHands.second.rotation.z = (-(now.getSeconds() + now.getMilliseconds() / 1000) / 60) * Math.PI * 2;
    this.controls.update();
    this.camera.updateMatrixWorld();
    this.layoutLabels();
    const coffeeAge = t - (this.effects.coffee ?? -100),
      partyAge = t - (this.effects.celebrate ?? -100);
    this.steam.children.forEach(p => {
      const q = this.reducedMotion ? p.userData.phase : (t * 0.5 + p.userData.phase) % 1;
      p.position.set(Math.sin(q * 5) * 0.12, q * 0.85, 0);
      // A wisp of steam always rises from the coffee bar; a fresh cup sends up more.
      p.material.opacity = (1 - q) * (coffeeAge < 6 ? 0.6 : 0.14);
    });
    if (partyAge < 4.5) {
      this.confetti.children.forEach(piece => {
        const d = piece.userData;
        piece.position.set(d.x, Math.max(0.3, 6 - ((((this.reducedMotion ? 0 : partyAge) + d.phase) * 1.9) % 6)), d.z);
        if (!this.reducedMotion) piece.rotation.set(t * 2 + d.phase, t * 1.4, d.phase);
      });
    } else this.confetti.visible = false;
    this.renderer.render(this.scene, this.camera);
  }
}
