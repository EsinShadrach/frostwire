// The arena, described as axis-aligned boxes. Client and server both import this,
// so what you see is exactly what the server collides and raycasts against.

export type Kind = 'wall' | 'concrete' | 'container' | 'crate' | 'trunk' | 'barrier' | 'metal' | 'barrel' | 'rock';
export interface Box {
  min: number[];
  max: number[];
  kind: Kind;
  tint: number;
}
export interface PickupSpot {
  kind: 'rifle' | 'shotgun' | 'sniper' | 'health';
  x: number;
  y: number;
  z: number;
}

export const HALF = 50; // arena is 100 m x 100 m
export const BOXES: Box[] = [];
export const TREES: { x: number; z: number; h: number }[] = [];

export const SPAWNS: number[][] = [
  [40, 40], [-40, 40], [40, -40], [-40, -40],
  [0, 42], [0, -42], [42, 0], [-42, 0],
];

export const PICKUPS: PickupSpot[] = [
  { kind: 'rifle', x: 0, y: 1.0, z: 0 },
  { kind: 'sniper', x: 30, y: 3.2, z: -28 },
  { kind: 'sniper', x: -30, y: 3.2, z: 28 },
  { kind: 'shotgun', x: 20, y: 0, z: -8 },
  { kind: 'shotgun', x: -22, y: 0, z: -12.5 },
  { kind: 'rifle', x: 16, y: 0, z: 20 },
  { kind: 'health', x: -14, y: 0, z: -14 },
  { kind: 'health', x: 14, y: 0, z: 14 },
  { kind: 'health', x: -34, y: 0, z: -30 },
  { kind: 'health', x: 34, y: 0, z: 30 },
];

// Model footprints (length, width, height in metres), matching public/models/manifest.json.
// A box's `tint` picks the variant; crates and rocks lie along X unless the box is deeper than wide.
const CRATE = [[2.57, 1.16, 1.02], [2.48, 1.04, 0.93]];
const ROCK = [[2.45, 1.3, 1.1], [1.6, 0.85, 0.72]];

function addCrate(x: number, z: number, variant: number, alongX: boolean, y0 = 0) {
  const [l, w, h] = CRATE[variant];
  add(x, z, alongX ? l : w, alongX ? w : l, h, 'crate', y0, variant);
}
function addBarrel(x: number, z: number) {
  add(x, z, 0.6, 0.6, 1.0, 'barrel');
}

function add(cx: number, cz: number, w: number, d: number, h: number, kind: Kind, y0 = 0, tint = 0) {
  BOXES.push({ min: [cx - w / 2, y0, cz - d / 2], max: [cx + w / 2, y0 + h, cz + d / 2], kind, tint });
}

// Perimeter
add(0, -HALF - 0.5, 2 * HALF + 2, 1, 6, 'wall');
add(0, HALF + 0.5, 2 * HALF + 2, 1, 6, 'wall');
add(-HALF - 0.5, 0, 1, 2 * HALF + 2, 6, 'wall');
add(HALF + 0.5, 0, 1, 2 * HALF + 2, 6, 'wall');

// Central compound: four walls with a doorway in each, raised platform in the middle
for (const s of [-1, 1]) {
  add(-5.75, s * 9, 6.5, 0.5, 3.5, 'concrete');
  add(5.75, s * 9, 6.5, 0.5, 3.5, 'concrete');
  add(s * 9, -5.75, 0.5, 6.5, 3.5, 'concrete');
  add(s * 9, 5.75, 0.5, 6.5, 3.5, 'concrete');
  add(0, s * 3.1, 2.4, 1.2, 0.5, 'concrete'); // steps up to the platform
}
add(0, 0, 5, 5, 1.0, 'concrete');
addCrate(-6.5, -7.4, 0, true);
addCrate(6.5, 7.4, 1, true);
addCrate(6.5, 7.4, 1, true, CRATE[1][2]);
addBarrel(7.6, -7.2);
addBarrel(6.85, -7.5);
addBarrel(-7.6, 7.2);

// Watchtowers: platform on legs, stairs on one side, low railing on the other three
function tower(px: number, pz: number, dir: number) {
  const top = 3.2;
  add(px, pz, 5, 5, 0.3, 'metal', top - 0.3);
  for (const sx of [-2.3, 2.3]) for (const sz of [-2.3, 2.3]) add(px + sx, pz + sz, 0.3, 0.3, top - 0.3, 'metal');
  for (let i = 1; i <= 8; i++) add(px - dir * (2.85 + (8 - i) * 0.7), pz, 0.7, 1.8, i * 0.4, 'metal');
  add(px + dir * 2.42, pz, 0.15, 5, 1.0, 'metal', top);
  add(px, pz - 2.42, 5, 0.15, 1.0, 'metal', top);
  add(px, pz + 2.42, 5, 0.15, 1.0, 'metal', top);
}
tower(30, -28, 1);
tower(-30, 28, -1);

// Shipping containers: [x, z, alongX, y0, tint]
const CONTAINERS: number[][] = [
  [-22, -18, 1, 0, 0], [-22, -15.4, 1, 0, 1], [-22, -16.7, 1, 2.6, 2],
  [20, 20, 0, 0, 1], [23, 20, 0, 0, 3], [26, 14, 1, 0, 0],
  [-28, 5, 0, 0, 2], [30, 2, 0, 0, 3], [5, -30, 1, 0, 1],
  [-6, 32, 1, 0, 0], [12, -22, 0, 0, 2], [-14, 22, 0, 0, 3],
];
for (const [x, z, alongX, y0, tint] of CONTAINERS) {
  add(x, z, alongX ? 6.1 : 2.44, alongX ? 2.44 : 6.1, 2.6, 'container', y0, tint);
}

// Concrete barriers: [x, z, alongX]
const BARRIERS: number[][] = [
  [0, -18, 1], [0, 18, 1], [-18, 0, 0], [18, 0, 0], [-12, -34, 1],
  [14, 34, 1], [36, 12, 0], [-36, -10, 0], [25, -12, 1], [-25, 12, 1],
];
for (const [x, z, alongX] of BARRIERS) add(x, z, alongX ? 3 : 0.5, alongX ? 0.5 : 3, 1.1, 'barrier');

// Seeded scatter of crates and pine trees, so every client and the server get the same layout
function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(1337);

function isClear(x: number, z: number, r: number) {
  if (Math.abs(x) < 12 && Math.abs(z) < 12) return false;
  for (const [sx, sz] of SPAWNS) if (Math.hypot(x - sx, z - sz) < r + 3) return false;
  for (const p of PICKUPS) if (Math.hypot(x - p.x, z - p.z) < r + 2.5) return false;
  for (const b of BOXES) {
    if (x > b.min[0] - r && x < b.max[0] + r && z > b.min[2] - r && z < b.max[2] + r) return false;
  }
  return true;
}

for (let i = 0, placed = 0; i < 400 && placed < 30; i++) {
  const x = (rnd() * 2 - 1) * 46, z = (rnd() * 2 - 1) * 46, h = 5 + rnd() * 3.5;
  if (!isClear(x, z, 2.2)) continue;
  add(x, z, 0.5, 0.5, h, 'trunk');
  TREES.push({ x, z, h });
  placed++;
}
for (let i = 0, placed = 0; i < 400 && placed < 18; i++) {
  const x = (rnd() * 2 - 1) * 44, z = (rnd() * 2 - 1) * 44;
  const variant = rnd() < 0.5 ? 0 : 1, alongX = rnd() < 0.5, stack = rnd() < 0.35;
  if (!isClear(x, z, 2.4)) continue;
  addCrate(x, z, variant, alongX);
  if (stack) addCrate(x, z, variant, alongX, CRATE[variant][2]);
  placed++;
}
for (let i = 0, placed = 0; i < 400 && placed < 9; i++) {
  const x = (rnd() * 2 - 1) * 44, z = (rnd() * 2 - 1) * 44, variant = rnd() < 0.6 ? 0 : 1, alongX = rnd() < 0.5;
  if (!isClear(x, z, 2.6)) continue;
  const [l, w, h] = ROCK[variant];
  add(x, z, alongX ? l : w, alongX ? w : l, h, 'rock', 0, variant);
  placed++;
}
for (let i = 0, placed = 0; i < 400 && placed < 8; i++) {
  const x = (rnd() * 2 - 1) * 44, z = (rnd() * 2 - 1) * 44, n = 1 + Math.floor(rnd() * 3);
  if (!isClear(x, z, 1.8)) continue;
  addBarrel(x, z);
  if (n > 1) addBarrel(x + 0.72, z + 0.1);
  if (n > 2) addBarrel(x + 0.3, z + 0.74);
  placed++;
}
