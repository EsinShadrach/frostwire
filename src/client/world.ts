// Everything visual: the arena built from the shared box list, lighting, avatars,
// weapon models and short-lived effects.
//
// Asset sources (all in /public):
//   models from Poly Haven, CC0 - pistol, sniper, crates, barrier, barrel, rock, medkit, ammo box, jerrycan
//   models made in Blender by tools/build_assets.py - rifle, shotgun, container, pine
//   player character and first-person arms by tools/build_soldier.py, from the three.js example
//     model Soldier.glb (rigged and animated), re-skinned in snow camo
//   textures and sky from Poly Haven, CC0

import * as THREE from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { BOXES, HALF, PICKUPS, TREES } from '../shared/map';
import { STAND_H } from '../shared/sim';

const PLAYER_COLORS = [0xd0281e, 0x2a66e0, 0xe89a18, 0x28b450]; // matches the stripe colours baked into each skin
const skinOf = (id: number) => (id - 1) % PLAYER_COLORS.length;
const CONTAINER_TINTS = [0xa8402f, 0x2f6396, 0x3d7d57, 0xc08a2a];

const MODEL_NAMES = [
  'pistol', 'rifle', 'shotgun', 'sniper', 'soldier', 'crate_a', 'crate_b', 'container',
  'barrier', 'barrel', 'rock', 'pine', 'medkit', 'ammo_box', 'jerrycan',
  'arms_pistol', 'arms_rifle', 'arms_shotgun', 'arms_sniper',
] as const;
type ModelName = (typeof MODEL_NAMES)[number];
const MODELS = {} as Record<ModelName, THREE.Object3D>;
const GUNS: ModelName[] = ['pistol', 'rifle', 'shotgun', 'sniper'];
const MUZZLE = [-0.184, -0.612, -0.652, -0.896]; // barrel tip distance along -Z, per weapon
// Where each weapon sits in front of the camera in first person (right, up, back): from the hip, and aiming down the sights
const VIEW_POS = [[0.11, -0.12, -0.5], [0.13, -0.11, -0.36], [0.13, -0.1, -0.38], [0.13, -0.11, -0.36]];
const AIM_POS = [[0.03, -0.046, -0.55], [0, -0.078, -0.3], [0, -0.04, -0.32], [0, -0.075, -0.3]];
// The first-person weapon and arms are drawn in their own pass with this fixed field of view, so they
// don't stretch when the world FOV widens (sprint) or narrows (aim), and never clip into walls.
const VIEW_FOV = 54;
// Muzzle flash size per weapon
const FLASH_SIZE = [0.85, 1.2, 1.5, 1.4];

// The soldier's animation clips, split so legs and upper body can be driven separately
const UPPER_BODY = /mixamorig(Spine1|Spine2|Neck|Head|(Left|Right)(Shoulder|Arm|ForeArm|Hand))/;
let LOCOMOTION: Record<'Idle' | 'Run', THREE.AnimationClip>;
let HOLD: THREE.AnimationClip[]; // one upper-body pose per weapon
const SKINS: THREE.Texture[] = []; // one snow-camo skin per player colour

const TEXTURE_NAMES = ['snow_02', 'concrete_wall_008', 'container_side', 'metal_plate_02'] as const;
interface TexSet { map: THREE.Texture; normalMap: THREE.Texture; arm: THREE.Texture } // arm = AO / roughness / metalness
const TEX = {} as Record<(typeof TEXTURE_NAMES)[number], TexSet>;
let skyLight: THREE.Texture, skyImage: THREE.Texture;

/** Loads every model, texture and the sky. Call once before creating the World. */
export async function loadAssets() {
  const base = import.meta.env.BASE_URL;
  const gltf = new GLTFLoader().setDRACOLoader(new DRACOLoader().setDecoderPath(`${base}draco/`)); // props are Draco-compressed
  const tex = new THREE.TextureLoader();
  const loadTex = async (name: string, srgb: boolean) => {
    const t = await tex.loadAsync(`${base}textures/${name}.jpg`);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8;
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    return t;
  };
  const [models, skins, sets, hdr, sky] = await Promise.all([
    Promise.all(MODEL_NAMES.map((n) => gltf.loadAsync(`${base}models/${n}.glb`))),
    Promise.all(PLAYER_COLORS.map((_, i) => tex.loadAsync(`${base}textures/soldier_${i}.jpg`))),
    Promise.all(TEXTURE_NAMES.map(async (n) => {
      const [map, normalMap, arm] = await Promise.all([loadTex(`${n}_diff`, true), loadTex(`${n}_nor`, false), loadTex(`${n}_arm`, false)]);
      return { map, normalMap, arm };
    })),
    new HDRLoader().loadAsync(`${base}sky/snowy_field_1k.hdr`),
    tex.loadAsync(`${base}sky/snowy_field.jpg`),
  ]);
  MODEL_NAMES.forEach((n, i) => {
    const root = models[i].scene;
    root.traverse((o) => (o.castShadow = o.receiveShadow = true));
    root.updateMatrixWorld(true);
    MODELS[n] = root;
  });
  TEXTURE_NAMES.forEach((n, i) => (TEX[n] = sets[i]));
  for (const s of skins) {
    s.flipY = false; // glTF texture convention
    s.colorSpace = THREE.SRGBColorSpace;
    s.anisotropy = 8;
    SKINS.push(s);
  }
  const clips = models[MODEL_NAMES.indexOf('soldier')].animations;
  const clip = (name: string, upper: boolean) => {
    const c = clips.find((a) => a.name === name)!;
    return new THREE.AnimationClip(name, c.duration, c.tracks.filter((t) => UPPER_BODY.test(t.name) === upper && (!upper || t.name.endsWith('.quaternion'))));
  };
  LOCOMOTION = { Idle: clip('Idle', false), Run: clip('Run', false) };
  HOLD = GUNS.map((g) => clip(`Hold_${g}`, true));
  hdr.mapping = sky.mapping = THREE.EquirectangularReflectionMapping;
  sky.colorSpace = THREE.SRGBColorSpace;
  skyLight = hdr;
  skyImage = sky;
}

const tintCache = new Map<string, THREE.Material>();
/** Clones a model, recolouring every part that uses the named material. */
function tinted(name: ModelName, materialName: string, color: number, setup?: (m: THREE.MeshStandardMaterial) => void) {
  const copy = MODELS[name].clone();
  copy.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || (mesh.material as THREE.Material).name !== materialName) return;
    const key = `${name}/${color}`;
    let m = tintCache.get(key);
    if (!m) {
      m = (mesh.material as THREE.MeshStandardMaterial).clone();
      (m as THREE.MeshStandardMaterial).color.setHex(color);
      setup?.(m as THREE.MeshStandardMaterial);
      tintCache.set(key, m);
    }
    mesh.material = m;
  });
  return copy;
}

function canvasTex(size: number, draw: (g: CanvasRenderingContext2D, s: number) => void) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  draw(c.getContext('2d')!, size);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

/** Tiles a box's UVs by its real size so textures don't stretch. */
function tileUV(geo: THREE.BoxGeometry, w: number, h: number, d: number, metres: number) {
  const uv = geo.attributes.uv;
  for (let i = 0; i < 24; i++) {
    const face = i >> 2;
    const su = face < 2 ? d : w;
    const sv = face < 2 ? h : face < 4 ? d : h;
    uv.setXY(i, (uv.getX(i) * su) / metres, (uv.getY(i) * sv) / metres);
  }
}

/** A weapon model, used for the first-person view, other players' hands and pickups. */
export function makeGun(weapon: number) {
  const g = MODELS[GUNS[weapon] ?? 'pistol'].clone();
  g.userData.muzzle = MUZZLE[weapon] ?? MUZZLE[0];
  return g;
}

const skinMats = new Map<string, THREE.Material>();
/** Swaps a model's body material for the given player's snow-camo skin. */
function applySkin(root: THREE.Object3D, skin: number) {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    const m = mesh.material as THREE.MeshStandardMaterial;
    if (!mesh.isMesh || !m.name.startsWith('Vanguard')) return;
    const key = `${m.name}/${skin}`;
    let s = skinMats.get(key) as THREE.MeshStandardMaterial | undefined;
    if (!s) {
      s = m.clone();
      if (m.name === 'Vanguard_VisorMat') {
        s.map = null; // the visor glows in the player's colour
        s.color.set(0x0a0c10);
        s.emissive.set(PLAYER_COLORS[skin]);
        s.emissiveIntensity = 0.55;
        s.roughness = 0.2;
      } else {
        s.map = SKINS[skin];
        s.roughness = 0.78;
      }
      skinMats.set(key, s);
    }
    mesh.material = s;
  });
  return root;
}

export interface Avatar {
  group: THREE.Group;
  model: THREE.Object3D;
  mixer: THREE.AnimationMixer;
  idle: THREE.AnimationAction;
  run: THREE.AnimationAction;
  holds: THREE.AnimationAction[];
  spine?: THREE.Object3D; // upper spine: pitched to follow the aim
  chest?: THREE.Object3D; // first upper-body bone: kept square to the aim whatever the legs are doing
  chestRest: THREE.Quaternion; // its parent's rest orientation relative to the avatar
  legs: (THREE.Object3D | undefined)[][]; // [thigh, shin, foot] per side
  // The mixer only writes a bone when its animated value changes, so our pose corrections are applied
  // on top of these saved animated values each frame instead of accumulating on the bones.
  posed: THREE.Object3D[];
  base: THREE.Quaternion[] | null;
  crouch: number; // eased 0..1
  slide: number; // eased 0..1
  deadT: number; // seconds since death, -1 while alive
  sockets: (THREE.Object3D | undefined)[];
  weapon: number;
  moving: number; // 0 = standing, 1 = running (eased)
  sprint: number; // eased
  last?: { x: number; z: number; t: number };
}

const _q1 = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _q3 = new THREE.Quaternion(), _v1 = new THREE.Vector3();

interface Fx { obj: THREE.Object3D; mat: THREE.Material & { opacity: number }; life: number; max: number; grow: number; opacity?: number; rise?: boolean }

// ---- Muzzle flash ---------------------------------------------------------------
// A real flash is over in a frame or two: a hot white-yellow core, a ragged star of short orange
// jets around the bore and a tongue of flame out of the muzzle, then a wisp of smoke.

function flashTexture(kind: 'star' | 'tongue', seed: number) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  return canvasTex(128, (g, n) => {
    g.clearRect(0, 0, n, n);
    g.globalCompositeOperation = 'lighter';
    const c = n / 2;
    if (kind === 'star') {
      const spikes = 5 + Math.floor(rnd() * 3);
      for (let i = 0; i < spikes; i++) {
        const a = (i / spikes) * Math.PI * 2 + rnd() * 0.5;
        const len = c * (0.55 + rnd() * 0.45), w = 0.16 + rnd() * 0.1;
        const grad = g.createLinearGradient(c, c, c + Math.cos(a) * len, c + Math.sin(a) * len);
        grad.addColorStop(0, 'rgba(255,214,140,0.95)');
        grad.addColorStop(0.5, 'rgba(255,140,40,0.55)');
        grad.addColorStop(1, 'rgba(255,90,10,0)');
        g.fillStyle = grad;
        g.beginPath();
        g.moveTo(c + Math.cos(a - w) * c * 0.12, c + Math.sin(a - w) * c * 0.12);
        g.lineTo(c + Math.cos(a) * len, c + Math.sin(a) * len);
        g.lineTo(c + Math.cos(a + w) * c * 0.12, c + Math.sin(a + w) * c * 0.12);
        g.fill();
      }
      const core = g.createRadialGradient(c, c, 0, c, c, c * 0.42);
      core.addColorStop(0, 'rgba(255,255,245,1)');
      core.addColorStop(0.35, 'rgba(255,226,150,0.9)');
      core.addColorStop(1, 'rgba(255,140,40,0)');
      g.fillStyle = core;
      g.fillRect(0, 0, n, n);
    } else {
      // a flame tongue along +x from the left edge, made of overlapping soft blobs
      for (let i = 0; i < 26; i++) {
        const t = i / 25;
        const x = n * (0.04 + t * 0.86);
        const y = c + (rnd() - 0.5) * n * 0.1 * t;
        const r = n * (0.17 * (1 - t) ** 0.7 + 0.03);
        const grad = g.createRadialGradient(x, y, 0, x, y, r);
        const hot = 1 - t;
        grad.addColorStop(0, `rgba(255,${Math.round(170 + 80 * hot)},${Math.round(80 + 150 * hot * hot)},${0.32 * (0.4 + hot)})`);
        grad.addColorStop(1, 'rgba(255,90,10,0)');
        g.fillStyle = grad;
        g.fillRect(x - r, y - r, r * 2, r * 2);
      }
    }
  });
}

let flashTextures: { star: THREE.Texture[]; tongue: THREE.Texture[] } | undefined;
function flashMaterial(map: THREE.Texture) {
  return new THREE.MeshBasicMaterial({
    map, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false, fog: false,
  });
}

/** A flash group to place at a muzzle (bore along -Z). Fire it with fireFlash, fade with fadeFlash. */
function makeFlash() {
  flashTextures ??= {
    star: [11, 23, 37].map((s) => flashTexture('star', s)),
    tongue: [5, 17].map((s) => flashTexture('tongue', s)),
  };
  const g = new THREE.Group();
  // front-on burst: a sprite always faces the viewer
  const star = new THREE.Sprite(new THREE.SpriteMaterial({ map: flashTextures.star[0], transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false, fog: false }));
  star.name = 'star';
  g.add(star);
  // side-on flame: two crossed planes along the barrel
  const tongueGeo = new THREE.PlaneGeometry(1, 1).translate(0.5, 0, 0).rotateY(Math.PI / 2); // runs from the bore along -Z
  for (let i = 0; i < 2; i++) {
    const m = new THREE.Mesh(tongueGeo, flashMaterial(flashTextures.tongue[i]));
    m.rotation.z = i * Math.PI / 2;
    m.name = 'tongue';
    g.add(m);
  }
  g.visible = false;
  return g;
}

function fireFlash(g: THREE.Object3D, size: number) {
  const t = flashTextures!;
  g.visible = true;
  g.rotation.z = Math.random() * Math.PI * 2;
  g.userData.size = size * (0.85 + Math.random() * 0.35);
  for (const c of g.children) {
    if (c.name === 'star') {
      const m = (c as THREE.Sprite).material;
      m.map = t.star[Math.floor(Math.random() * t.star.length)];
      m.rotation = Math.random() * Math.PI * 2;
    }
  }
  fadeFlash(g, 1);
}

/** k: 1 at the shot, 0 when gone. The flame shrinks back into the muzzle as it fades. */
function fadeFlash(g: THREE.Object3D, k: number) {
  const s = g.userData.size ?? 1;
  for (const c of g.children) {
    const m = (c as THREE.Mesh).material as THREE.Material & { opacity: number };
    m.opacity = Math.min(1, k * 1.6);
    if (c.name === 'star') c.scale.setScalar(0.11 * s * (0.7 + 0.3 * k));
    else c.scale.set(0.05 * s, 0.05 * s, 0.2 * s * (0.5 + 0.5 * k));
  }
}

function makeSmokeTexture() {
  return canvasTex(64, (g, n) => {
    const grad = g.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, n / 2);
    grad.addColorStop(0, 'rgba(255,255,255,0.7)');
    grad.addColorStop(0.6, 'rgba(255,255,255,0.25)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, n, n);
  });
}

export class World {
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(75, 1, 0.05, 400);
  renderer: THREE.WebGLRenderer;
  view = new THREE.Group(); // first-person weapon, parented to the camera
  viewWeapon = -1;
  private viewGun?: THREE.Object3D;
  viewScene = new THREE.Scene();
  viewCam = new THREE.PerspectiveCamera(VIEW_FOV, 1, 0.01, 10);
  private flash = makeFlash(); // first-person muzzle flash, in view space
  private flashLight = new THREE.PointLight(0xffb060, 0, 16, 1.6);
  private flashT = 0;
  private flashMax = 0.05;
  private remoteLight = new THREE.PointLight(0xffb060, 0, 14, 1.6);
  private remoteLightT = 0;
  private smokeTex = makeSmokeTexture();
  private kick = 0;
  private stride = 0;
  private zone: THREE.Mesh;
  private pickupMeshes: THREE.Object3D[] = [];
  private snow: THREE.Points;
  private snowSeed: Float32Array;
  private fx: Fx[] = [];
  private puffGeo = new THREE.SphereGeometry(0.07, 6, 6);
  private avatars = new Map<number, Avatar>();

  constructor(canvas: HTMLCanvasElement) {
    const r = (this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' }));
    r.setPixelRatio(Math.min(devicePixelRatio, 2));
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.05;
    r.outputColorSpace = THREE.SRGBColorSpace;

    const scene = this.scene;
    // A real photographed sky lights the scene and fills the horizon
    scene.background = skyImage;
    scene.environment = skyLight;
    scene.environmentIntensity = 0.9;
    scene.fog = new THREE.FogExp2(0xdfe8f1, 0.0055);

    // The sun, lined up with the sun in the sky photo (low winter sun, long shadows)
    const sun = new THREE.DirectionalLight(0xfff1dd, 3.2);
    sun.position.set(0.746, 0.39, 0.543).multiplyScalar(120);
    sun.castShadow = true;
    sun.shadow.mapSize.set(4096, 4096);
    const sc = sun.shadow.camera;
    sc.left = sc.bottom = -80;
    sc.right = sc.top = 80;
    sc.far = 300;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.05;
    scene.add(sun);

    this.buildArena();

    // Safe-zone wall
    this.zone = new THREE.Mesh(
      new THREE.CylinderGeometry(1, 1, 50, 96, 1, true),
      new THREE.MeshBasicMaterial({
        color: 0x7fd0ff, transparent: true, opacity: 0.22, side: THREE.DoubleSide,
        depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
      }),
    );
    this.zone.position.y = 25;
    this.zone.visible = false;
    scene.add(this.zone);

    // Pickups
    for (const p of PICKUPS) {
      let obj: THREE.Object3D;
      if (p.kind === 'health') {
        const kit = MODELS.medkit.clone();
        kit.rotation.x = 1.15; // stand the flat case up so it reads from a distance
        kit.position.y = -0.15;
        obj = new THREE.Group().add(kit);
        obj.scale.setScalar(1.25);
      } else {
        obj = makeGun({ rifle: 1, shotgun: 2, sniper: 3 }[p.kind]);
        obj.scale.setScalar(p.kind === 'sniper' ? 1.2 : 1.6);
        // a couple of ammo boxes mark the spot even after the weapon is taken
        for (const [dx, dz, ry] of [[0.55, 0.2, 0.4], [-0.5, -0.35, 1.9]]) {
          const ammo = MODELS.ammo_box.clone();
          ammo.scale.setScalar(1.4);
          ammo.position.set(p.x + dx, p.y, p.z + dz);
          ammo.rotation.y = ry;
          scene.add(ammo);
        }
      }
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.42, 0.5, 32),
        new THREE.MeshBasicMaterial({ color: p.kind === 'health' ? 0x7be08f : 0x9fd8ff, transparent: true, opacity: 0.8, side: THREE.DoubleSide }),
      );
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(p.x, p.y + 0.07, p.z);
      scene.add(ring);
      obj.position.set(p.x, p.y + 0.9, p.z);
      obj.userData.ring = ring;
      scene.add(obj);
      this.pickupMeshes.push(obj);
    }

    // Falling snow, kept in a box that follows the camera
    const N = 700;
    const pos = new Float32Array(N * 3);
    for (let i = 0; i < N * 3; i++) pos[i] = Math.random() * 40 - 20;
    this.snowSeed = pos.slice();
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const flake = canvasTex(32, (g) => {
      const grad = g.createRadialGradient(16, 16, 0, 16, 16, 16);
      grad.addColorStop(0, 'rgba(255,255,255,1)');
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = grad;
      g.fillRect(0, 0, 32, 32);
    });
    this.snow = new THREE.Points(sg, new THREE.PointsMaterial({ color: 0xffffff, map: flake, size: 0.07, transparent: true, opacity: 0.75, depthWrite: false }));
    this.snow.frustumCulled = false;
    scene.add(this.snow);

    // First-person weapon: its own little scene, lit to match the world (sky light plus the sun from
    // the same direction), drawn on top after the world pass.
    this.camera.rotation.order = 'YXZ';
    scene.add(this.camera);
    const vs = this.viewScene;
    vs.environment = skyLight;
    vs.environmentIntensity = 0.9;
    const viewSun = new THREE.DirectionalLight(0xfff1dd, 2.6);
    viewSun.position.copy(sun.position).normalize();
    vs.add(viewSun, this.viewCam);
    this.viewCam.add(this.view);
    this.flash.visible = false;
    this.view.add(this.flash);
    scene.add(this.flashLight, this.remoteLight);
  }

  private buildArena() {
    const scene = this.scene;
    const pbr = (t: TexSet, o: THREE.MeshStandardMaterialParameters = {}) =>
      new THREE.MeshStandardMaterial({ map: t.map, normalMap: t.normalMap, roughnessMap: t.arm, aoMap: t.arm, ...o });

    const snowTex: TexSet = { map: TEX.snow_02.map.clone(), normalMap: TEX.snow_02.normalMap.clone(), arm: TEX.snow_02.arm.clone() };
    for (const t of Object.values(snowTex)) t.repeat.set(240, 240);
    // Fresh snow: keep the fine surface detail but not the texture's dark, dirty patches
    const groundMat = new THREE.MeshStandardMaterial({ map: snowTex.map, normalMap: snowTex.normalMap, roughnessMap: snowTex.arm });
    groundMat.color.setRGB(1.75, 1.8, 1.9);
    groundMat.normalScale.set(0.55, 0.55);
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(720, 720), groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);

    const mats = {
      wall: pbr(TEX.concrete_wall_008, { color: 0xb9bec4 }),
      concrete: pbr(TEX.concrete_wall_008),
      metal: pbr(TEX.metal_plate_02, { metalnessMap: TEX.metal_plate_02.arm, metalness: 1, color: 0x9aa0a6 }),
    };
    const TILE = { wall: 2.71, concrete: 2.71, metal: 2 }; // real-world size of one texture tile, in metres
    const snowCap = new THREE.MeshStandardMaterial({ color: 0xf4f8fc, roughness: 1 });
    const paint = (m: THREE.MeshStandardMaterial) => {
      m.map = TEX.container_side.map;
      m.normalMap = TEX.container_side.normalMap;
      m.roughnessMap = m.metalnessMap = TEX.container_side.arm;
      m.roughness = m.metalness = 1;
    };
    const place = (obj: THREE.Object3D, x: number, y: number, z: number, ry = 0) => {
      obj.position.set(x, y, z);
      obj.rotation.y = ry;
      scene.add(obj);
      return obj;
    };

    for (const b of BOXES) {
      if (b.kind === 'trunk') continue;
      const w = b.max[0] - b.min[0], h = b.max[1] - b.min[1], d = b.max[2] - b.min[2];
      const cx = (b.min[0] + b.max[0]) / 2, cz = (b.min[2] + b.max[2]) / 2, y = b.min[1];
      const turn = d > w ? Math.PI / 2 : 0; // models are built lengthwise along X
      const flip = Math.sin(cx * 91.7 + cz * 13.3) > 0 ? Math.PI : 0; // stable per-object variety
      if (b.kind === 'crate') {
        place(MODELS[b.tint ? 'crate_b' : 'crate_a'].clone(), cx, y, cz, turn + flip);
      } else if (b.kind === 'container') {
        place(tinted('container', 'ContainerPaint', CONTAINER_TINTS[b.tint], paint), cx, y, cz, turn + flip);
        if (y === 0 && b.tint % 2 === 0) place(MODELS.jerrycan.clone(), cx + (turn ? 1.5 : 2.2), 0, cz + (turn ? 2.2 : 1.5), cx);
      } else if (b.kind === 'barrier') {
        for (const s of [-0.75, 0.75]) place(MODELS.barrier.clone(), cx + (turn ? 0 : s), y, cz + (turn ? s : 0), turn + (s > 0 ? Math.PI : 0));
      } else if (b.kind === 'barrel') {
        place(MODELS.barrel.clone(), cx, y, cz, cx * 7.3 + cz * 3.1);
      } else if (b.kind === 'rock') {
        place(MODELS.rock.clone(), cx, y, cz, turn + flip).scale.setScalar(b.tint ? 0.65 : 1);
      } else {
        const geo = new THREE.BoxGeometry(w, h, d);
        tileUV(geo, w, h, d, TILE[b.kind]);
        const mesh = new THREE.Mesh(geo, mats[b.kind]);
        mesh.castShadow = mesh.receiveShadow = true;
        place(mesh, cx, (b.min[1] + b.max[1]) / 2, cz);
      }
      // A thin layer of settled snow on the big flat-topped structures
      if ((b.kind === 'container' || b.kind === 'concrete' || b.kind === 'wall') && w > 0.4 && d > 0.4) {
        const cap = new THREE.Mesh(new THREE.BoxGeometry(w * 0.97, 0.06, d * 0.97), snowCap);
        cap.receiveShadow = true;
        place(cap, cx, b.max[1] + 0.02, cz);
      }
    }

    // Pines: the arena's own trees (which have collision) plus a ring of scenery outside the walls
    const trees = TREES.map((t) => ({ ...t }));
    for (let i = 0; i < 140; i++) {
      const a = Math.random() * Math.PI * 2, r = HALF * 1.45 + 6 + Math.random() * 90;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      if (Math.abs(x) < HALF + 4 && Math.abs(z) < HALF + 4) continue;
      trees.push({ x, z, h: 7 + Math.random() * 7 });
    }
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), v = new THREE.Vector3(), sc = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    const placements = trees.map((t) => m.compose(v.set(t.x, 0, t.z), q.setFromAxisAngle(up, t.x * 12.9 + t.z * 78.2), sc.setScalar(t.h)).clone());
    MODELS.pine.traverse((o) => {
      const part = o as THREE.Mesh;
      if (!part.isMesh) return;
      const im = new THREE.InstancedMesh(part.geometry, part.material, placements.length);
      placements.forEach((p, i) => im.setMatrixAt(i, m.multiplyMatrices(p, part.matrixWorld)));
      im.castShadow = im.receiveShadow = true;
      im.frustumCulled = false;
      scene.add(im);
    });
  }

  resize() {
    const w = innerWidth, h = innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = this.viewCam.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.viewCam.updateProjectionMatrix();
  }

  // ---- Avatars -------------------------------------------------------------

  avatar(id: number, name: string): Avatar {
    let a = this.avatars.get(id);
    if (a) return a;
    const group = new THREE.Group();
    const model = applySkin(cloneSkinned(MODELS.soldier), skinOf(id));
    // the model faces -Z (Blender's +Y forward), which is the game's forward
    model.traverse((o) => (o.frustumCulled = false));
    group.add(model);
    const mixer = new THREE.AnimationMixer(model);
    const idle = mixer.clipAction(LOCOMOTION.Idle).play();
    const run = mixer.clipAction(LOCOMOTION.Run).play();
    run.setEffectiveWeight(0);
    const holds = HOLD.map((c) => {
      const act = mixer.clipAction(c).play();
      act.setEffectiveWeight(0);
      return act;
    });
    const sockets = GUNS.map((g) => model.getObjectByName(`socket_${g}`));

    const tag = canvasTex(256, () => {});
    const c = tag.image as HTMLCanvasElement;
    c.height = 64;
    const g = c.getContext('2d')!;
    g.font = '600 34px system-ui, sans-serif';
    g.textAlign = 'center';
    g.lineWidth = 6;
    g.strokeStyle = 'rgba(0,0,0,0.75)';
    g.strokeText(name, 128, 44);
    g.fillStyle = '#fff';
    g.fillText(name, 128, 44);
    tag.needsUpdate = true;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tag, depthWrite: false, fog: false }));
    sprite.scale.set(1.1, 0.275, 1);
    sprite.position.y = 2.08;
    group.add(sprite);

    this.scene.add(group);
    const chest = model.getObjectByName('mixamorigSpine1');
    group.updateMatrixWorld(true);
    const chestRest = chest?.parent ? group.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(chest.parent.getWorldQuaternion(new THREE.Quaternion())) : new THREE.Quaternion();
    const spine = model.getObjectByName('mixamorigSpine2');
    const legs = ['Left', 'Right'].map((side) => ['UpLeg', 'Leg', 'Foot'].map((b) => model.getObjectByName(`mixamorig${side}${b}`)));
    const posed = [chest, spine, ...legs.flat()].filter((b): b is THREE.Object3D => !!b);
    a = { group, model, mixer, idle, run, holds, spine, chest, chestRest, legs, posed, base: null, crouch: 0, slide: 0, deadT: -1, sockets, weapon: -1, moving: 0, sprint: 0 };
    this.avatars.set(id, a);
    return a;
  }

  setAvatarWeapon(a: Avatar, weapon: number) {
    if (a.weapon === weapon) return;
    a.sockets[a.weapon]?.clear();
    a.holds[a.weapon]?.setEffectiveWeight(0);
    a.weapon = weapon;
    a.sockets[weapon]?.add(makeGun(weapon)); // the socket rides on the right hand
    a.holds[weapon]?.setEffectiveWeight(1);
  }

  /** Places an avatar and animates it: legs run with speed, the upper body holds the weapon and follows the aim. */
  /**
   * Places an avatar and animates it: legs run with speed and bend for a crouch or slide, the upper body
   * holds the weapon and follows the aim, and a killed player falls. Returns whether to draw it.
   */
  moveAvatar(a: Avatar, x: number, y: number, z: number, yaw: number, pitch: number, alive = true, h = STAND_H): boolean {
    const now = performance.now();
    const dt = a.last ? Math.min(0.1, (now - a.last.t) / 1000) : 0;
    const dist = a.last ? Math.hypot(x - a.last.x, z - a.last.z) : 0;
    a.last = { x, z, t: now };
    const speed = dt > 0 && dist < 2 ? dist / dt : 0;
    const ease = Math.min(1, dt * 9);
    const low = h < 1.5;
    a.moving += (Math.min(1, speed / 3) - a.moving) * ease;
    a.sprint += ((speed > 7.2 && !low ? 1 : 0) - a.sprint) * ease;
    a.crouch += ((low ? 1 : 0) - a.crouch) * Math.min(1, dt * 12);
    a.slide += ((low && speed > 5.5 ? 1 : 0) - a.slide) * Math.min(1, dt * 10);
    a.idle.setEffectiveWeight(1 - a.moving);
    a.run.setEffectiveWeight(a.moving);
    a.run.timeScale = THREE.MathUtils.clamp(speed / 5.2, 0.6, 1.75) * (1 - a.slide); // the clip is a ~5 m/s run
    a.group.position.set(x, y, z);
    a.group.rotation.y = yaw;

    if (!alive) {
      // Killed: topple backwards, then fade from view
      if (a.deadT < 0) a.deadT = 0;
      a.deadT += dt;
      const k = Math.min(1, a.deadT / 0.55);
      a.model.rotation.x = k * k * 1.45;
      a.model.position.y = 0;
      return a.deadT < 2.6;
    }
    a.deadT = -1;

    if (a.base) a.posed.forEach((b, i) => b.quaternion.copy(a.base![i])); // undo last frame's corrections
    a.mixer.update(dt);
    a.base ??= a.posed.map(() => new THREE.Quaternion());
    a.posed.forEach((b, i) => a.base![i].copy(b.quaternion));

    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    // Crouch and slide: knees forward, shins back, feet flat, hips dropped to match the shorter hitbox
    const bend = 1.15 * a.crouch;
    if (bend > 0.01) {
      for (const [thigh, shin, foot] of a.legs) {
        if (thigh) this.turnInWorld(thigh, right, bend);
        if (shin) this.turnInWorld(shin, right, -2 * bend);
        if (foot) this.turnInWorld(foot, right, bend);
      }
    }
    a.model.position.y = -0.877 * (1 - Math.cos(bend));
    a.model.rotation.x = -0.16 * a.sprint + 0.45 * a.slide; // lean into a sprint, back into a slide

    // The idle and run clips turn and sway the hips; cancel most of that at the chest so the
    // weapon keeps pointing where the player is aiming.
    if (a.chest?.parent) {
      const actual = a.chest.parent.getWorldQuaternion(_q1);
      const wanted = a.group.getWorldQuaternion(_q2).multiply(a.chestRest);
      a.chest.quaternion.premultiply(_q3.identity().slerp(actual.invert().multiply(wanted), 0.9));
    }
    // Bend the upper body up or down to follow the aim (the weapon and head ride along)
    if (a.spine) this.turnInWorld(a.spine, right, pitch * 0.9 - 0.45 * a.slide);
    return true;
  }

  /** Rotates a bone by `angle` about a world-space axis, keeping its parent where it is. */
  private turnInWorld(bone: THREE.Object3D, axis: THREE.Vector3, angle: number) {
    if (!bone.parent) return;
    const parent = bone.parent.getWorldQuaternion(_q1);
    _q2.setFromAxisAngle(axis, angle);
    bone.quaternion.premultiply(_q3.copy(parent).invert().multiply(_q2).multiply(parent));
  }

  removeAvatar(id: number) {
    const a = this.avatars.get(id);
    if (!a) return;
    this.scene.remove(a.group);
    this.avatars.delete(id);
  }

  avatarIds() {
    return [...this.avatars.keys()];
  }

  // ---- First-person weapon -------------------------------------------------

  setViewWeapon(weapon: number, playerId: number) {
    if (this.viewWeapon === weapon) return;
    this.viewWeapon = weapon;
    if (this.viewGun) this.view.remove(this.viewGun);
    const arms = applySkin(MODELS[`arms_${GUNS[weapon] ?? 'pistol'}` as ModelName].clone(), skinOf(playerId));
    this.viewGun = new THREE.Group().add(makeGun(weapon), arms);
    this.view.add(this.viewGun);
    this.flash.position.set(0, 0, MUZZLE[weapon] ?? MUZZLE[0]);
    this.drawT = 0.35; // bring the new weapon up from below
  }

  private drawT = 0;
  private actionT = 0; // pump (shotgun) / bolt (marksman) cycle after a shot

  fireKick(weapon: number) {
    this.kick = [1, 0.6, 1.6, 1.8][weapon] ?? 1;
    if (weapon === 2 || weapon === 3) this.actionT = weapon === 2 ? 0.55 : 0.8;
    this.flashMax = this.flashT = weapon === 1 ? 0.04 : 0.055;
    fireFlash(this.flash, FLASH_SIZE[weapon] ?? 1);
    const at = this.muzzleWorld(new THREE.Vector3());
    this.flashLight.position.copy(at);
    this.smoke(at, weapon === 2 ? 1.6 : 1);
  }

  /**
   * Where our own muzzle appears in the world (tracers start here). The weapon is drawn with a different
   * FOV, so we find the muzzle on screen in the view pass and project that point into the world camera.
   */
  muzzleWorld(out: THREE.Vector3) {
    this.camera.updateMatrixWorld();
    this.viewCam.quaternion.copy(this.camera.quaternion);
    this.viewCam.updateMatrixWorld();
    this.flash.getWorldPosition(out).project(this.viewCam);
    out.z = 0.93; // about half a metre in front of the eye
    return out.unproject(this.camera);
  }

  /** A remote player fired: flash at their gun's muzzle. Returns the muzzle position for the tracer. */
  remoteFlash(id: number, weapon: number, out: THREE.Vector3): boolean {
    const a = this.avatars.get(id);
    const gun = a?.sockets[a.weapon]?.children[0];
    if (!a || !gun || !a.group.visible) return false;
    let f = gun.userData.flash as THREE.Group | undefined;
    if (!f) {
      f = makeFlash();
      f.position.set(0, 0, MUZZLE[weapon] ?? MUZZLE[0]);
      gun.add(f);
      gun.userData.flash = f;
    }
    fireFlash(f, (FLASH_SIZE[weapon] ?? 1) * 1.15);
    f.userData.t = 0.05;
    this.remoteFlashes.add(f);
    f.getWorldPosition(out);
    this.remoteLight.position.copy(out);
    this.remoteLightT = 0.05;
    this.smoke(out, weapon === 2 ? 1.6 : 1);
    return true;
  }

  private remoteFlashes = new Set<THREE.Object3D>();

  /** A soft wisp of gunsmoke that drifts up and fades. */
  private smoke(at: THREE.Vector3, size: number) {
    const mat = new THREE.SpriteMaterial({ map: this.smokeTex, color: 0xd8dde2, transparent: true, opacity: 0.32, depthWrite: false });
    mat.rotation = Math.random() * Math.PI * 2;
    const s = new THREE.Sprite(mat);
    s.position.copy(at);
    s.scale.setScalar(0.14 * size);
    s.userData.rise = 0.25 + Math.random() * 0.2;
    this.scene.add(s);
    this.fx.push({ obj: s, mat, life: 0.9, max: 0.9, grow: 5 * size, opacity: 0.32, rise: true });
  }

  // ---- Effects -------------------------------------------------------------

  tracer(from: THREE.Vector3, to: number[], hitPlayer: boolean) {
    const end = new THREE.Vector3(to[0], to[1], to[2]);
    const mat = new THREE.LineBasicMaterial({ color: 0xffe2a0, transparent: true, opacity: 0.85, depthWrite: false });
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([from, end]), mat);
    line.frustumCulled = false;
    this.scene.add(line);
    this.fx.push({ obj: line, mat, life: 0.09, max: 0.09, grow: 0 });

    const pm = new THREE.MeshBasicMaterial({ color: hitPlayer ? 0xff5040 : 0xe8eef4, transparent: true, opacity: 0.9, depthWrite: false });
    const puff = new THREE.Mesh(this.puffGeo, pm);
    puff.position.copy(end);
    this.scene.add(puff);
    this.fx.push({ obj: puff, mat: pm, life: 0.28, max: 0.28, grow: 5 });
  }

  setPickups(active: boolean[]) {
    this.pickupMeshes.forEach((m, i) => {
      m.visible = !!active[i];
      (m.userData.ring as THREE.Object3D).visible = !!active[i];
    });
  }

  setZone(x: number, z: number, r: number, visible: boolean) {
    this.zone.visible = visible;
    this.zone.position.set(x, 25, z);
    this.zone.scale.set(Math.max(r, 0.01), 1, Math.max(r, 0.01));
  }

  /** moving: 0..1.5 ground speed; sprint, aim, slide: 0..1 eased amounts; reload: progress 0..1, or -1. */
  update(dt: number, time: number, moving: number, sprint = 0, aim = 0, slide = 0, reload = -1) {
    // Pickups bob and spin
    this.pickupMeshes.forEach((m, i) => {
      m.rotation.y = time * 1.4 + i;
      m.position.y = PICKUPS[i].y + 0.9 + Math.sin(time * 2 + i) * 0.08;
    });

    // Snow drifts down and wraps around the camera
    // Each flake has a fixed world track; we only ever show the copy nearest the camera.
    const cam = this.camera.position;
    const pos = this.snow.geometry.attributes.position as THREE.BufferAttribute;
    const arr = pos.array as Float32Array;
    const seed = this.snowSeed;
    const wrap = (v: number, size: number) => (((v % size) + size) % size) - size / 2;
    for (let i = 0; i < arr.length; i += 3) {
      arr[i] = cam.x + wrap(seed[i] + time * 0.6 - cam.x, 40);
      arr[i + 1] = cam.y + wrap(seed[i + 1] - time * (1.6 + (i % 7) * 0.12) - cam.y, 24);
      arr[i + 2] = cam.z + wrap(seed[i + 2] - cam.z, 40);
    }
    pos.needsUpdate = true;

    // Weapon bob, recoil and muzzle flash
    this.kick = Math.max(0, this.kick - dt * 9);
    // First-person weapon: hip position, eased towards the sights when aiming, lowered and canted when sprinting
    const w = this.viewWeapon;
    const hip = VIEW_POS[w] ?? VIEW_POS[0], ads = AIM_POS[w] ?? AIM_POS[0];
    const run = sprint * (1 - aim);
    this.stride += dt * (6.5 + 6 * sprint) * Math.min(1, moving);
    const sway = (1 - aim * 0.85) * Math.min(1, moving) * (1 + 2.2 * sprint);
    const bobY = Math.abs(Math.sin(this.stride)) * -0.012 * sway;
    const bobX = Math.cos(this.stride) * 0.009 * sway;
    // Sprinting: the weapon drops and tips muzzle-down and inward, held across the body; it never swings
    // far enough sideways to show where the arms end.
    this.view.position.set(
      hip[0] + (ads[0] - hip[0]) * aim + bobX - 0.02 * run,
      hip[1] + (ads[1] - hip[1]) * aim + bobY - 0.025 * run,
      hip[2] + (ads[2] - hip[2]) * aim + this.kick * 0.035 * (1 - aim * 0.5) + 0.03 * run,
    );
    this.view.rotation.set(this.kick * 0.05 - 0.22 * run, 0.12 * run, 0.38 * run + bobX * 1.5);
    // Reload: tip the weapon down and in, with a seat-the-magazine bump near the end
    if (reload >= 0) {
      const dip = Math.sin(Math.min(1, reload / 0.85) * Math.PI);
      const bump = Math.max(0, 1 - Math.abs(reload - 0.72) / 0.06) * 0.03;
      this.view.position.y -= 0.07 * dip - bump;
      this.view.rotation.x -= 0.5 * dip;
      this.view.rotation.z += 0.55 * dip;
    }
    // Weapon draw: rises from below the screen
    this.drawT = Math.max(0, this.drawT - dt);
    const draw = (this.drawT / 0.35) ** 2;
    this.view.position.y -= 0.22 * draw;
    this.view.rotation.x -= 0.9 * draw;
    // Pump / bolt: a quick rock back and up after the shot
    this.actionT = Math.max(0, this.actionT - dt);
    if (this.actionT > 0) {
      const t = 1 - this.actionT / (w === 2 ? 0.55 : 0.8);
      const cycle = t > 0.25 && t < 0.85 ? Math.sin(((t - 0.25) / 0.6) * Math.PI) : 0;
      this.view.position.z += 0.035 * cycle;
      this.view.rotation.z -= 0.25 * cycle * (w === 3 ? 1.4 : 0.6);
      this.view.rotation.x += 0.12 * cycle;
    }
    // Sliding: the view cants with the lean
    this.view.rotation.z += 0.18 * slide;
    this.viewCam.quaternion.copy(this.camera.quaternion);

    this.flashT -= dt;
    const fk = THREE.MathUtils.clamp(this.flashT / this.flashMax, 0, 1);
    this.flash.visible = fk > 0;
    if (fk > 0) fadeFlash(this.flash, fk);
    this.flashLight.intensity = 9 * fk * fk;
    this.remoteLightT -= dt;
    this.remoteLight.intensity = THREE.MathUtils.clamp(this.remoteLightT / 0.05, 0, 1) * 7;
    for (const f of this.remoteFlashes) {
      f.userData.t -= dt;
      const k = THREE.MathUtils.clamp(f.userData.t / 0.05, 0, 1);
      f.visible = k > 0;
      if (k > 0) fadeFlash(f, k);
      else this.remoteFlashes.delete(f);
    }

    for (let i = this.fx.length - 1; i >= 0; i--) {
      const f = this.fx[i];
      f.life -= dt;
      const k = Math.max(0, f.life / f.max);
      f.mat.opacity = k * (f.opacity ?? 0.9);
      if (f.grow && f.rise) {
        f.obj.scale.multiplyScalar(1 + dt * 2.2);
        f.obj.position.y += f.obj.userData.rise * dt;
      } else if (f.grow) f.obj.scale.setScalar(1 + (1 - k) * f.grow);
      if (f.life <= 0) {
        this.scene.remove(f.obj);
        f.mat.dispose();
        if (f.obj instanceof THREE.Line) f.obj.geometry.dispose();
        this.fx.splice(i, 1);
      }
    }
  }

  render() {
    const r = this.renderer;
    r.autoClear = false;
    r.clear();
    r.render(this.scene, this.camera);
    if (this.view.visible) {
      r.clearDepth();
      r.render(this.viewScene, this.viewCam);
    }
  }
}
