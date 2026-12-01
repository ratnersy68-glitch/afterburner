// Developer page: every aircraft from top, side, rear and underside, with its
// attachment points drawn on top. /viewer.html?id=f22&gear=1&lod=1
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { AircraftModel, loadManifest } from './aircraft/model';

const q = new URLSearchParams(location.search);
const canvas = document.getElementById('view') as HTMLCanvasElement;
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
renderer.setSize(innerWidth, innerHeight);
renderer.setScissorTest(true);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x56718f);
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment()).texture;
const sun = new THREE.DirectionalLight(0xffffff, 2);
sun.position.set(1, 2, 1);
scene.add(sun);

const dot = (p: number[], color: number) => {
  const m = new THREE.Mesh(
    new THREE.SphereGeometry(0.22, 8, 6),
    new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true }),
  );
  m.position.fromArray(p);
  m.renderOrder = 10;
  return m;
};

async function show(id: string) {
  const manifest = await loadManifest();
  const model = await AircraftModel.load(id, { lod: q.get('lod') === '1', paint: q.get('paint') ?? 'ghost' });
  model.setGear(q.get('gear') === '1');
  const spec = model.spec;
  const markers = new THREE.Group();
  if (q.get('markers') !== '0') {
    spec.engines.forEach((p) => markers.add(dot(p, 0xff7a00)));
    spec.wingtips.forEach((p) => markers.add(dot(p, 0x00ff88)));
    markers.add(dot(spec.cockpit, 0xff00ff), dot(spec.gun, 0xffff00), ...spec.pylons.map((p) => dot(p, 0x00c8ff)));
  }
  scene.add(model.root, markers);

  const box = new THREE.Box3().setFromObject(model.root);
  document.getElementById('info')!.textContent =
    `${manifest.aircraft.map((a) => a.id).join(' ')}\n${id} "${spec.name}"  tris ${spec.tris}\n` +
    `size ${box.getSize(new THREE.Vector3()).toArray().map((v) => v.toFixed(1))}  ` +
    `centre ${box.getCenter(new THREE.Vector3()).toArray().map((v) => v.toFixed(2))}`;

  // Aft-most surface around each nozzle rim: the z where the flame should start.
  model.root.updateMatrixWorld(true);
  const ray = new THREE.Raycaster();
  const aft = spec.engines.map(([x, y]) => {
    let z = -Infinity;
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      ray.set(new THREE.Vector3(x + Math.cos(a) * spec.nozzleRadius, y + Math.sin(a) * spec.nozzleRadius, 50), new THREE.Vector3(0, 0, -1));
      const hit = ray.intersectObject(model.root, true).find((h) => h.object.visible);
      if (hit) z = Math.max(z, hit.point.z);
    }
    return z.toFixed(2);
  });
  document.getElementById('info')!.textContent += `\nnozzle aft z: ${aft}`;

  // ?view=rear : one large rear view with a 1 m grid, for placing nozzles.
  if (q.get('view') === 'rear') {
    const hh = 3.6;
    const cam = new THREE.OrthographicCamera((-hh * innerWidth) / innerHeight, (hh * innerWidth) / innerHeight, hh, -hh, 1, 200);
    cam.position.set(0, 0, 60);
    const grid = new THREE.GridHelper(20, 40, 0xffff00, 0x2a3a52).rotateX(Math.PI / 2);
    grid.position.z = -30;
    scene.add(grid);
    renderer.setViewport(0, 0, innerWidth, innerHeight);
    renderer.setScissor(0, 0, innerWidth, innerHeight);
    renderer.render(scene, cam);
    document.title = `ready ${id}`;
    return;
  }

  const views: [string, number[], number[]][] = [
    ['top (nose up)', [0, 60, 0], [0, 0, -1]],
    ['left side', [-60, 0, 0], [0, 1, 0]],
    ['rear', [0, 0, 60], [0, 1, 0]],
    ['front quarter below', [30, -22, -38], [0, 1, 0]],
  ];
  const w = innerWidth / 2;
  const h = innerHeight / 2;
  const half = 12;
  views.forEach(([, from, up], i) => {
    const cam = new THREE.OrthographicCamera((-half * w) / h, (half * w) / h, half, -half, 1, 200);
    cam.position.fromArray(from);
    cam.up.fromArray(up);
    cam.lookAt(0, 0, 0);
    const x = (i % 2) * w;
    const y = (1 - Math.floor(i / 2)) * h;
    renderer.setViewport(x, y, w, h);
    renderer.setScissor(x, y, w, h);
    renderer.render(scene, cam);
  });
  document.title = `ready ${id}`;
}

show(q.get('id') ?? 'f22').catch((e) => {
  document.getElementById('info')!.textContent = String(e);
  console.error(e);
});
