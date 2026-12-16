import {
  BoxGeometry,
  CanvasTexture,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  PlaneGeometry,
  SRGBColorSpace,
  Vector3
} from './vendor/three.module.js';

// An indexed fillet on all 12 edges. Project a subdivided box onto a smaller
// box with rounded corners. Width, height and depth stay exact even on a thin lid.
export function roundedBox(w, h, d, r, steps = 1) {
  const n = steps * 2 + 1;
  const geo = new BoxGeometry(1, 1, 1, n, n, n);
  const {position, normal} = geo.attributes;
  const rx = Math.min(r, w * 0.49),
    ry = Math.min(r, h * 0.49),
    rz = Math.min(r, d * 0.49);
  const component = a => Math.sign(a) * Math.max(0, (Math.abs(a) * n - 0.5) / steps);
  const v = new Vector3();
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i),
      y = position.getY(i),
      z = position.getZ(i);
    v.set(component(x), component(y), component(z)).normalize();
    position.setXYZ(
      i,
      Math.sign(x) * (w / 2 - rx) + v.x * rx,
      Math.sign(y) * (h / 2 - ry) + v.y * ry,
      Math.sign(z) * (d / 2 - rz) + v.z * rz
    );
    v.set(v.x / rx, v.y / ry, v.z / rz).normalize();
    normal.setXYZ(i, v.x, v.y, v.z);
  }
  return geo;
}

// One material and draw call for the soft contact under all the furniture.
// Positions are baked once. The cards do not cast shadows or intercept clicks.
export function softSpots(spots, color, opacity, capacity = spots.length) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 96;
  const ctx = canvas.getContext('2d');
  const falloff = ctx.createRadialGradient(48, 48, 0, 48, 48, 48);
  for (const [at, alpha] of [
    [0, 1],
    [0.4, 0.72],
    [0.75, 0.2],
    [1, 0]
  ])
    falloff.addColorStop(at, 'rgba(255,255,255,' + alpha + ')');
  ctx.fillStyle = falloff;
  ctx.fillRect(0, 0, 96, 96);
  const material = new MeshBasicMaterial({
    map: new CanvasTexture(canvas),
    color,
    transparent: true,
    opacity,
    depthWrite: false,
    toneMapped: false
  });
  const planes = new InstancedMesh(new PlaneGeometry(1, 1).rotateX(-Math.PI / 2), material, capacity);
  planes.count = spots.length;
  planes.frustumCulled = capacity === spots.length;
  const matrix = new Matrix4();
  spots.forEach(([x, y, z, w, d], i) => planes.setMatrixAt(i, matrix.makeScale(w, 1, d).setPosition(x, y, z)));
  planes.raycast = () => {};
  return planes;
}

// One seamless sheet of staggered oak strips. Grain and joints use the same
// stable sequence on reload, and mipmaps keep distant seams from sparkling.
export function oakTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 2048;
  canvas.height = 1280;
  const c = canvas.getContext('2d');
  const woods = ['#e5c299', '#efcfaa', '#eac7a2', '#ebc79f', '#ebcba9', '#e6c69e'];
  c.fillStyle = '#b9916c';
  c.fillRect(0, 0, canvas.width, canvas.height);
  let seed = 437;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 32; i++) {
    const y = i * 40;
    for (let x = -Math.floor(random() * 270); x < 2048; x += 310) {
      c.fillStyle = woods[Math.floor(random() * woods.length)];
      c.fillRect(x + 1, y + 1, 309, 39);
      for (let k = 0; k < 10; k++) {
        const offset = random() * 240,
          dy = random() * 36;
        c.fillStyle = k % 2 ? '#fff6e52a' : '#96613d17';
        c.fillRect(x + 2 + offset, y + 2 + dy, random() * (295 - offset), 1);
      }
    }
  }
  const map = new CanvasTexture(canvas);
  map.colorSpace = SRGBColorSpace;
  map.anisotropy = 4;
  return map;
}
