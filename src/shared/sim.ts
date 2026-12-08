// Deterministic player simulation shared by client (prediction) and server (authority).
// Both sides run the exact same code on the exact same inputs, so they agree bit for bit.

import { BOXES, type Box } from './map';

export const TICK = 1 / 60;
export const P_R = 0.35; // half-width of the player box
export const STAND_H = 1.8, CROUCH_H = 1.2; // collision height standing / crouched (also while sliding)
export const EYE = STAND_H - 0.18; // eye height when standing
export const eyeOf = (h: number) => h - 0.18;
const WALK = 5.4, SPRINT = 9.0, CROUCH = 2.9, JUMP = 7, GRAVITY = 22, STEP = 0.55, EPS = 1e-6;
const ADS_SPEED = 0.7; // movement multiplier while aiming down the sights
// Slide: a burst of speed out of a sprint that bleeds off along the ground
const SLIDE_MIN = 7.2, SLIDE_BOOST = 11.5, SLIDE_TIME = 0.85, SLIDE_FRICTION = 1.1, SLIDE_COOLDOWN = 0.7;

export interface Weapon {
  name: string;
  damage: number;
  head: number; // headshot multiplier
  interval: number; // seconds between shots
  auto: boolean;
  mag: number;
  reload: number;
  spread: number; // radians, when aiming down the sights and standing still
  hip: number; // spread multiplier when firing from the hip
  bloom: number; // extra spread (as a fraction of base) added by each shot, recovers over time
  pellets: number;
  range: number;
  recoil: number[]; // [vertical kick, horizontal wander] in radians per shot (camera, client side)
}

export const WEAPONS: Weapon[] = [
  { name: 'P9 Pistol', damage: 24, head: 2, interval: 0.2, auto: false, mag: 12, reload: 1.3, spread: 0.004, hip: 2.6, bloom: 0.9, pellets: 1, range: 120, recoil: [0.016, 0.006] },
  { name: 'AR-7 Rifle', damage: 19, head: 1.8, interval: 0.1, auto: true, mag: 30, reload: 2.0, spread: 0.004, hip: 4, bloom: 0.45, pellets: 1, range: 200, recoil: [0.0075, 0.0045] },
  { name: 'Breacher', damage: 11, head: 1.4, interval: 0.85, auto: false, mag: 6, reload: 2.2, spread: 0.045, hip: 1.45, bloom: 0.25, pellets: 8, range: 45, recoil: [0.045, 0.012] },
  { name: 'KR-91 Marksman', damage: 80, head: 2, interval: 1.15, auto: false, mag: 5, reload: 2.6, spread: 0.0008, hip: 40, bloom: 2, pellets: 1, range: 300, recoil: [0.05, 0.01] },
];

export interface PState {
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  grounded: boolean;
  slot: number; // 0 = pistol, 1 = picked-up weapon
  weapons: number[]; // weapon index per slot, -1 = empty
  ammo: number[];
  reserve: number[]; // -1 = unlimited
  cd: number; // time until next shot
  reload: number; // time left on reload, 0 = not reloading
  h: number; // current collision height (STAND_H or CROUCH_H)
  slide: number; // seconds of slide left (0 = not sliding); negative = cooling down
  bloom: number; // accumulated spread from recent shots
}

export interface Input {
  seq: number;
  f: number; // forward/back, -1..1
  s: number; // strafe, -1..1
  jump: boolean;
  sprint: boolean;
  yaw: number;
  pitch: number;
  fire: boolean;
  reload: boolean;
  slot: number;
  crouch: boolean;
  aim: boolean;
  rt?: number; // server time the shooter was seeing other players at (lag compensation)
}

export function newState(x: number, y: number, z: number): PState {
  return {
    x, y, z, vx: 0, vy: 0, vz: 0, grounded: false,
    slot: 0, weapons: [0, -1], ammo: [WEAPONS[0].mag, 0], reserve: [-1, 0], cd: 0, reload: 0,
    h: STAND_H, slide: 0, bloom: 0,
  };
}

function hits(x: number, y: number, z: number, b: Box, h: number) {
  return (
    x + P_R > b.min[0] + EPS && x - P_R < b.max[0] - EPS &&
    y + h > b.min[1] + EPS && y < b.max[1] - EPS &&
    z + P_R > b.min[2] + EPS && z - P_R < b.max[2] - EPS
  );
}

function blockedAt(x: number, y: number, z: number, h: number) {
  for (const b of BOXES) if (hits(x, y, z, b, h)) return true;
  return false;
}

function collideH(p: PState, axis: 0 | 2, canStep: boolean) {
  for (const b of BOXES) {
    if (!hits(p.x, p.y, p.z, b, p.h)) continue;
    const top = b.max[1];
    // Walk up low ledges and stairs instead of stopping dead
    if (canStep && top - p.y <= STEP && !blockedAt(p.x, top, p.z, p.h)) {
      p.y = top;
      continue;
    }
    if (axis === 0) {
      p.x = p.x < (b.min[0] + b.max[0]) / 2 ? b.min[0] - P_R : b.max[0] + P_R;
      p.vx = 0;
    } else {
      p.z = p.z < (b.min[2] + b.max[2]) / 2 ? b.min[2] - P_R : b.max[2] + P_R;
      p.vz = 0;
    }
  }
}

export function stepPlayer(p: PState, inp: Input, dt: number) {
  const sin = Math.sin(inp.yaw), cos = Math.cos(inp.yaw);
  let wx = -sin * inp.f + cos * inp.s;
  let wz = -cos * inp.f - sin * inp.s;
  const len = Math.hypot(wx, wz);
  if (len > 1) {
    wx /= len;
    wz /= len;
  }

  // Stance: crouch whenever asked; stand back up only if there's headroom
  const ground = Math.hypot(p.vx, p.vz);
  if (p.slide < 0) p.slide = Math.min(0, p.slide + dt);
  if (inp.crouch && p.grounded && p.slide === 0 && p.h === STAND_H && ground > SLIDE_MIN && inp.f > 0) {
    p.slide = SLIDE_TIME; // dropping into a crouch at a sprint starts a slide
    const k = SLIDE_BOOST / Math.max(ground, 0.001);
    p.vx *= k;
    p.vz *= k;
  }
  if (inp.crouch || p.slide > 0) p.h = CROUCH_H;
  else if (p.h !== STAND_H && !blockedAt(p.x, p.y, p.z, STAND_H)) p.h = STAND_H;

  if (p.slide > 0) {
    // sliding: momentum carries you, a little steering, friction bleeds the speed off
    p.slide -= dt;
    const f = Math.max(0, 1 - SLIDE_FRICTION * dt);
    p.vx *= f;
    p.vz *= f;
    const sp = Math.hypot(p.vx, p.vz);
    const steer = Math.min(1, 1.2 * dt);
    p.vx += (wx * sp - p.vx) * steer * (len > 0 ? 1 : 0);
    p.vz += (wz * sp - p.vz) * steer * (len > 0 ? 1 : 0);
    if (p.slide <= 0 || sp < 3.5 || !p.grounded) p.slide = -SLIDE_COOLDOWN;
  } else {
    let speed = p.h === CROUCH_H ? CROUCH : inp.sprint && inp.f > 0 && !inp.aim ? SPRINT : WALK;
    if (inp.aim) speed *= ADS_SPEED;
    const k = Math.min(1, (p.grounded ? 12 : 2.5) * dt);
    p.vx += (wx * speed - p.vx) * k;
    p.vz += (wz * speed - p.vz) * k;
  }
  if (p.grounded && inp.jump && p.h === STAND_H) {
    p.vy = JUMP;
    if (p.slide > 0) p.slide = -SLIDE_COOLDOWN; // jumping out of a slide keeps the momentum
  }
  p.vy -= GRAVITY * dt;

  const canStep = p.grounded;
  p.x += p.vx * dt;
  collideH(p, 0, canStep);
  p.z += p.vz * dt;
  collideH(p, 2, canStep);

  p.y += p.vy * dt;
  p.grounded = false;
  for (const b of BOXES) {
    if (!hits(p.x, p.y, p.z, b, p.h)) continue;
    if (p.vy <= 0) {
      p.y = b.max[1];
      p.grounded = true;
    } else {
      p.y = b.min[1] - p.h;
    }
    p.vy = 0;
  }
  if (p.y <= 0) {
    p.y = 0;
    if (p.vy < 0) p.vy = 0;
    p.grounded = true;
  }
}

/** Advances weapon timers and returns true if a shot left the barrel this tick. */
export function stepWeapon(p: PState, inp: Input, dt: number): boolean {
  if (inp.slot !== p.slot && p.weapons[inp.slot] >= 0) {
    p.slot = inp.slot;
    p.reload = 0;
    p.cd = Math.max(p.cd, 0.3);
  }
  p.cd = Math.max(0, p.cd - dt);
  p.bloom = Math.max(0, p.bloom - dt * 2.6);
  const s = p.slot;
  const w = WEAPONS[p.weapons[s]];
  if (p.reload > 0) {
    p.reload -= dt;
    if (p.reload <= 0) {
      p.reload = 0;
      const need = w.mag - p.ammo[s];
      const take = p.reserve[s] < 0 ? need : Math.min(need, p.reserve[s]);
      p.ammo[s] += take;
      if (p.reserve[s] > 0) p.reserve[s] -= take;
    }
    return false;
  }
  const canReload = p.ammo[s] < w.mag && p.reserve[s] !== 0;
  if (inp.reload && canReload) {
    p.reload = w.reload;
    return false;
  }
  if (inp.fire && p.cd <= 0) {
    if (p.ammo[s] > 0) {
      p.ammo[s]--;
      p.cd = w.interval;
      p.bloom = Math.min(3, p.bloom + w.bloom);
      return true;
    }
    if (canReload) p.reload = w.reload;
  }
  return false;
}

/** Current cone of fire in radians: tight aiming down the sights, wider from the hip, on the move, in the air and under sustained fire. */
export function spreadOf(p: PState, aim: boolean): number {
  const w = WEAPONS[p.weapons[p.slot]];
  let m = aim ? 1 : w.hip;
  const move = Math.min(1.6, Math.hypot(p.vx, p.vz) / WALK);
  m *= 1 + move * (aim ? 0.6 : 0.9);
  if (!p.grounded) m *= 2.5;
  else if (p.slide > 0) m *= 1.6;
  else if (p.h === CROUCH_H) m *= 0.7;
  return w.spread * m * (1 + p.bloom);
}

export function aimDir(yaw: number, pitch: number): number[] {
  const cp = Math.cos(pitch);
  return [-Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp];
}

/** Distance along the ray to the box, or Infinity if it misses. */
export function rayBox(o: number[], d: number[], min: number[], max: number[]): number {
  let t0 = 0, t1 = Infinity;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-9) {
      if (o[i] < min[i] || o[i] > max[i]) return Infinity;
      continue;
    }
    let a = (min[i] - o[i]) / d[i], b = (max[i] - o[i]) / d[i];
    if (a > b) [a, b] = [b, a];
    if (a > t0) t0 = a;
    if (b < t1) t1 = b;
    if (t0 > t1) return Infinity;
  }
  return t0;
}

export function rayMap(o: number[], d: number[], maxT: number): number {
  let best = maxT;
  if (d[1] < -1e-9) best = Math.min(best, -o[1] / d[1]); // ground
  for (const b of BOXES) {
    const t = rayBox(o, d, b.min, b.max);
    if (t < best) best = t;
  }
  return best;
}

/** Hit test against a player at (x, y, z) who is h tall. Returns distance and whether it was a headshot. */
export function rayPlayer(o: number[], d: number[], x: number, y: number, z: number, h = STAND_H) {
  const neck = y + h - 0.38;
  const head = rayBox(o, d, [x - 0.22, neck, z - 0.22], [x + 0.22, y + h, z + 0.22]);
  const body = rayBox(o, d, [x - P_R, y, z - P_R], [x + P_R, neck, z + P_R]);
  return head <= body ? { t: head, head: true } : { t: body, head: false };
}

// ---- Wire types ------------------------------------------------------------

export type GameState = 'lobby' | 'countdown' | 'playing' | 'roundEnd' | 'matchEnd';
export const ROUNDS = 5;
export const WINS_NEEDED = 3;
export const MAX_PLAYERS = 4;

export interface RosterEntry { id: number; name: string; wins: number; kills: number; deaths: number }

export interface Snapshot {
  t: 's';
  time: number; // server clock, ms
  st: GameState;
  end: number; // ms left in the current state (0 if untimed)
  round: number;
  win: number; // winner id for roundEnd/matchEnd, -1 = none
  zone: number[]; // [x, z, radius, msUntilShrinkStarts]
  ps: number[][]; // [id, x, y, z, yaw, pitch, hp, alive, weaponIndex, height]
  me: PState;
  ack: number;
}
