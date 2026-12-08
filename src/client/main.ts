import './style.css';
import * as THREE from 'three';
import {
  CROUCH_H, EYE, MAX_PLAYERS, ROUNDS, STAND_H, TICK, WEAPONS, eyeOf, newState, spreadOf, stepPlayer, stepWeapon,
  type GameState, type Input, type PState, type RosterEntry, type Snapshot,
} from '../shared/sim';
import { blip, hitSound, hurtSound, initAudio, killSound, shotSound, stepSound } from './audio';
import { World, loadAssets } from './world';

const INTERP_MS = 100; // other players are drawn this far in the past so their motion is smooth
const SENS = 0.0022;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>('game');
const loadingText = document.getElementById('menu-error')!;
loadingText.textContent = 'Loading assets…';
THREE.DefaultLoadingManager.onProgress = (_url, loaded, total) => {
  loadingText.textContent = `Loading assets… ${Math.round((loaded / total) * 100)}% (${loaded} of ${total} files)`;
};
for (const b of document.querySelectorAll<HTMLButtonElement>('#menu button')) b.disabled = true;
await loadAssets();
for (const b of document.querySelectorAll<HTMLButtonElement>('#menu button')) b.disabled = false;
document.getElementById('menu-error')!.textContent = '';
const world = new World(canvas);
world.resize();
addEventListener('resize', () => world.resize());

// ---- State -----------------------------------------------------------------

let ws: WebSocket | undefined;
let inGame = false;
let serverError = '';
let myId = 0, hostId = 0;
let roster: RosterEntry[] = [];
let snaps: Snapshot[] = [];
let snap: Snapshot | undefined;
let lastState: GameState | undefined;
let timeOff = -Infinity; // server clock minus local clock

let me: PState = newState(0, 0, 0);
let alive = false, hp = 100;
let pending: Input[] = [];
let seq = 0, acc = 0;
let yaw = 0, pitch = 0, wantSlot = 0;
const prev = new THREE.Vector3(), cur = new THREE.Vector3(), err = new THREE.Vector3();
let stepOff = 0;

const keys = new Set<string>();
let aiming = false; // right mouse button: aim down the sights
let sprintT = 0, aimT = 0, stridePhase = 0; // eased 0..1 amounts driving the camera and weapon
// Dev-only: lets automated checks force view states without pointer lock (stripped from production builds)
const debug = { sprint: -1, aim: -1, yaw: NaN, pitch: NaN, weapon: -1, keys: new Set<string>() };
if (import.meta.env.DEV) (window as any).fwDebug = { debug, kick: (w: number) => world.fireKick(w), world };
let locked = false, mouseDown = false, fireEdge = -1e9, showScores = false;
let spectateIdx = 0, spectating = 0;
let hitT = 0, dmgT = 0;
let camEye = EYE, slideT = 0;

// Recoil: each shot kicks the view up and wanders it sideways along a per-weapon pattern; most of the
// climb drifts back down once you stop firing (pulling the mouse down counts towards that).
const recoil = { pitch: 0, yaw: 0, debt: 0, shot: 0, last: -1e9 };

// After you die, the camera hangs above where you fell and watches whoever got you.
let deathCam: { killer: number; t: number; x: number; y: number; z: number } | null = null;

// Hit-direction markers: one per attacker, fading out
const hitDirs = new Map<number, { el: HTMLElement; t: number }>();

interface Remote { x: number; y: number; z: number; yaw: number; pitch: number; alive: boolean; h: number }
const remotes = new Map<number, Remote>();
const nameOf = (id: number) => roster.find((r) => r.id === id)?.name ?? 'Player';
const tmp = new THREE.Vector3();

// ---- Menu and connection ---------------------------------------------------

const nameInput = $<HTMLInputElement>('name');
const joinBtn = $<HTMLButtonElement>('join');
const createBtn = $<HTMLButtonElement>('create');
const menuError = $('menu-error');
const urlRoom = new URLSearchParams(location.search).get('room')?.toUpperCase() ?? '';

try {
  nameInput.value = localStorage.getItem('fw-name') ?? '';
} catch { /* storage unavailable */ }
if (urlRoom) {
  joinBtn.hidden = false;
  joinBtn.textContent = `Join room ${urlRoom}`;
  createBtn.textContent = 'Create a new room instead';
}
joinBtn.onclick = () => connect(urlRoom);
createBtn.onclick = () => connect();
nameInput.onkeydown = (e) => {
  if (e.key === 'Enter') connect(urlRoom || undefined);
};

function connect(room?: string) {
  if (ws) return;
  const name = nameInput.value.trim() || 'Player';
  try {
    localStorage.setItem('fw-name', name);
  } catch { /* storage unavailable */ }
  initAudio();
  serverError = '';
  menuError.textContent = 'Connecting…';
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws = sock;
  sock.onopen = () => sock.send(JSON.stringify({ t: 'join', name, room }));
  sock.onmessage = (e) => onMessage(JSON.parse(e.data));
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = undefined;
    backToMenu(serverError || (inGame ? 'Disconnected from the server.' : 'Could not reach the game server.'));
  };
}

function backToMenu(msg: string) {
  inGame = false;
  if (document.pointerLockElement) document.exitPointerLock();
  $('hud').hidden = true;
  $('pause').hidden = true;
  $('menu').hidden = false;
  menuError.textContent = msg;
  for (const id of world.avatarIds()) world.removeAvatar(id);
  remotes.clear();
  snaps = [];
  snap = undefined;
  lastState = undefined;
  alive = false;
  pending = [];
}

function onMessage(m: any) {
  switch (m.t) {
    case 'welcome':
      myId = m.id;
      inGame = true;
      timeOff = -Infinity;
      menuError.textContent = '';
      history.replaceState(null, '', `?room=${m.room}`);
      $<HTMLInputElement>('link').value = location.href;
      $('menu').hidden = true;
      $('hud').hidden = false;
      $('pause').hidden = false;
      break;
    case 'error':
      serverError = m.msg;
      break;
    case 'roster':
      roster = m.ps;
      hostId = m.host;
      for (const id of world.avatarIds()) {
        if (!roster.some((r) => r.id === id)) {
          world.removeAvatar(id);
          remotes.delete(id);
        }
      }
      renderPanel();
      break;
    case 'pickups':
      world.setPickups(m.a);
      break;
    case 's':
      onSnapshot(m);
      break;
    case 'shot':
      onShot(m);
      break;
    case 'got':
      blip(m.k === 'health' ? 660 : 440, 0.12, 0.2, 'triangle');
      break;
    case 'hit':
      if (m.a === myId) {
        hitT = 0.2;
        $('hitmarker').classList.toggle('head', !!m.h);
        hitSound(!!m.h);
      }
      if (m.v === myId) {
        dmgT = Math.min(1.2, dmgT + 0.35 + m.d / 60);
        hurtSound(m.d >= 40);
        if (m.a >= 0 && m.a !== myId) showHitDir(m.a);
      }
      break;
    case 'kill':
      addFeed(m.a, m.v, m.w, m.h);
      if (m.a === myId && m.v !== myId) killSound();
      if (m.v === myId) {
        const c = world.camera.position;
        deathCam = { killer: m.a, t: snap?.st === 'lobby' ? 2.4 : 3.2, x: c.x, y: c.y, z: c.z };
      }
      break;
  }
}

function send(msg: object) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(msg));
}

// ---- Prediction and reconciliation -----------------------------------------

/** Movement and firing are locked during the pre-round countdown (the server does the same). */
function effective(i: Input): Input {
  return snap?.st === 'countdown' ? { ...i, f: 0, s: 0, jump: false, fire: false } : i;
}

function onSnapshot(m: Snapshot) {
  const stateChanged = m.st !== lastState;
  snap = m;
  snaps.push(m);
  if (snaps.length > 40) snaps.shift();
  timeOff = Math.max(m.time - performance.now(), timeOff - 0.05);

  const mine = m.ps.find((p) => p[0] === myId);
  const nowAlive = !!mine && mine[7] === 1;
  hp = mine ? mine[6] : 0;

  if (stateChanged) {
    if (lastState === undefined || lastState === 'matchEnd') yaw = Math.atan2(m.me.x, m.me.z); // spawn facing the middle
    if (m.st === 'countdown') {
      // Fresh round: face the middle of the map with the pistol out
      yaw = Math.atan2(m.me.x, m.me.z);
      pitch = 0;
      wantSlot = 0;
      pending = [];
      err.set(0, 0, 0);
      $('feed').replaceChildren();
      blip(440, 0.15, 0.15, 'triangle');
    } else if (m.st === 'playing') {
      blip(880, 0.3, 0.18, 'triangle');
    }
    lastState = m.st;
    renderPanel();
  }

  if (nowAlive) {
    // Take the server's word for where we are, then replay the inputs it hasn't seen yet.
    const hadWeapon = me.weapons[1];
    const bx = cur.x, by = cur.y, bz = cur.z;
    me = m.me;
    pending = alive ? pending.filter((i) => i.seq > m.ack) : [];
    prev.set(me.x, me.y, me.z);
    for (const i of pending) {
      prev.set(me.x, me.y, me.z);
      const e = effective(i);
      stepPlayer(me, e, TICK);
      stepWeapon(me, e, TICK);
    }
    cur.set(me.x, me.y, me.z);
    if (alive) {
      // If the server disagreed, blend the correction in instead of snapping the camera
      const d = Math.hypot(bx - cur.x, by - cur.y, bz - cur.z);
      if (d > 2.5) err.set(0, 0, 0);
      else if (d > 1e-4) err.add(tmp.set(bx - cur.x, by - cur.y, bz - cur.z));
    } else {
      err.set(0, 0, 0);
      stepOff = 0;
    }
    if (me.weapons[1] !== hadWeapon) wantSlot = me.weapons[1] >= 0 ? 1 : 0;
  }
  alive = nowAlive;
}

function tickLocal(now: number): Input {
  if (me.weapons[wantSlot] < 0) wantSlot = 0;
  const wi = me.weapons[me.slot];
  const w = WEAPONS[wi];
  const k = (c: string) => ((locked && keys.has(c)) || debug.keys.has(c) ? 1 : 0);
  const fire = (locked && (w.auto ? mouseDown : now - fireEdge < 150)) || (debug.keys.has('Mouse0') && (w.auto || seq % 12 === 0));
  const inp: Input = {
    seq: ++seq,
    f: k('KeyW') - k('KeyS'),
    s: k('KeyD') - k('KeyA'),
    jump: !!k('Space'),
    sprint: !!(k('ShiftLeft') || k('ShiftRight')) && !fire && !aiming, // shooting or aiming drops you out of a sprint
    yaw, pitch, fire,
    reload: !!k('KeyR'),
    slot: wantSlot,
    crouch: !!k('KeyC'),
    aim: aiming && locked,
  };
  if (fire) inp.rt = now + timeOff - INTERP_MS;

  const e = effective(inp);
  const y0 = me.y, g0 = me.grounded;
  prev.set(me.x, me.y, me.z);
  stepPlayer(me, e, TICK);
  const fired = stepWeapon(me, e, TICK);
  cur.set(me.x, me.y, me.z);
  if (g0 && me.grounded && me.y - y0 > 0.05) stepOff -= me.y - y0; // smooth the camera over stairs

  if (fired) {
    fireEdge = -1e9;
    world.fireKick(wi);
    shotSound(wi);
    addRecoil(w, now);
  }
  pending.push(inp);
  return inp;
}

function addRecoil(w: (typeof WEAPONS)[number], now: number) {
  recoil.shot = now - recoil.last < w.interval * 1000 + 160 ? recoil.shot + 1 : 0;
  recoil.last = now;
  const m = (aiming ? 0.65 : 1) * (me.h === CROUCH_H && me.slide <= 0 ? 0.75 : 1);
  const n = recoil.shot;
  recoil.pitch += w.recoil[0] * m * (1 + Math.min(n, 10) * 0.05);
  // sustained fire wanders right then left in a lazy S, with a little randomness on top
  recoil.yaw += w.recoil[1] * m * (Math.sin(n * 0.55 + 0.6) * 1.1 + (Math.random() - 0.5) * 0.8);
}

function updateRecoil(dt: number, now: number) {
  const k = Math.min(1, dt * 28);
  const dp = recoil.pitch * k, dy = recoil.yaw * k;
  pitch = Math.min(1.55, pitch + dp);
  yaw -= dy;
  recoil.pitch -= dp;
  recoil.yaw -= dy;
  recoil.debt += dp * 0.75;
  const w = WEAPONS[me.weapons[me.slot]];
  if (now - recoil.last > Math.max(130, (w?.interval ?? 0.1) * 1000 + 60)) {
    const back = recoil.debt * Math.min(1, dt * 7);
    pitch -= back;
    recoil.debt -= back;
  }
}

function showHitDir(attacker: number) {
  let d = hitDirs.get(attacker);
  if (!d) {
    const el = document.createElement('div');
    $('dmgdir').append(el);
    d = { el, t: 0 };
    hitDirs.set(attacker, d);
  }
  d.t = 1.4;
}

function updateHitDirs(dt: number) {
  for (const [id, d] of hitDirs) {
    d.t -= dt;
    const r = remotes.get(id);
    if (d.t <= 0 || !r) {
      d.el.remove();
      hitDirs.delete(id);
      continue;
    }
    const dx = r.x - me.x, dz = r.z - me.z;
    const side = dx * Math.cos(yaw) - dz * Math.sin(yaw);
    const ahead = -dx * Math.sin(yaw) - dz * Math.cos(yaw);
    d.el.style.transform = `rotate(${Math.atan2(side, ahead)}rad)`;
    d.el.style.opacity = String(Math.min(1, d.t / 0.6));
  }
}

// ---- Other players ---------------------------------------------------------

function updateRemotes() {
  if (!snap) return;
  const rt = performance.now() + timeOff - INTERP_MS;
  let a = snaps[snaps.length - 1], b = a;
  for (let i = snaps.length - 1; i > 0; i--) {
    if (snaps[i - 1].time <= rt && rt <= snaps[i].time) {
      a = snaps[i - 1];
      b = snaps[i];
      break;
    }
  }
  const k = b.time === a.time ? 1 : Math.min(1, Math.max(0, (rt - a.time) / (b.time - a.time)));
  for (const pb of b.ps) {
    const id = pb[0];
    if (id === myId) continue;
    const pa = a.ps.find((p) => p[0] === id) ?? pb;
    const jumped = Math.hypot(pb[1] - pa[1], pb[3] - pa[3]) > 6; // respawn: don't slide across the map
    const l = (i: number) => (jumped ? pb[i] : pa[i] + (pb[i] - pa[i]) * k);
    const dyaw = ((((pb[4] - pa[4] + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)) - Math.PI;
    const r: Remote = { x: l(1), y: l(2), z: l(3), yaw: pa[4] + dyaw * k, pitch: l(5), alive: pb[7] === 1, h: pb[9] ?? STAND_H };
    remotes.set(id, r);
    const av = world.avatar(id, nameOf(id));
    world.setAvatarWeapon(av, pb[8]);
    av.group.visible = world.moveAvatar(av, r.x, r.y, r.z, r.yaw, r.pitch, r.alive, r.h) && id !== spectating;
  }
}

function onShot(m: { id: number; w: number; e: number[][] }) {
  const from = new THREE.Vector3();
  if (m.id === myId && alive) {
    world.muzzleWorld(from);
  } else {
    const r = remotes.get(m.id);
    if (!r) return;
    if (!world.remoteFlash(m.id, m.w, from)) {
      from.set(r.x - Math.sin(r.yaw) * 0.9 + Math.cos(r.yaw) * 0.1, r.y + 1.3, r.z - Math.cos(r.yaw) * 0.9 - Math.sin(r.yaw) * 0.1);
    }
    const cam = world.camera.position;
    const dx = r.x - cam.x, dz = r.z - cam.z, dist = Math.hypot(dx, dz);
    const camYaw = world.camera.rotation.y;
    const pan = dist > 0.5 ? (dx * Math.cos(camYaw) - dz * Math.sin(camYaw)) / dist : 0;
    shotSound(m.w, dist, pan);
  }
  for (const e of m.e) world.tracer(from.clone(), e, e[3] === 1);
}

// ---- HUD -------------------------------------------------------------------

const cache = new Map<HTMLElement, string>();
function setText(el: HTMLElement, s: string) {
  if (cache.get(el) === s) return;
  cache.set(el, s);
  el.textContent = s;
}

function addFeed(a: number, v: number, w: number, head: boolean) {
  const row = document.createElement('div');
  const b1 = document.createElement('b');
  const b2 = document.createElement('b');
  b2.textContent = nameOf(v);
  if (a < 0) {
    row.append(b2, ' was caught outside the zone');
  } else {
    b1.textContent = nameOf(a);
    row.append(b1, ` ${head ? '⌖ ' : ''}[${WEAPONS[w]?.name ?? '?'}] `, b2);
  }
  $('feed').append(row);
  setTimeout(() => row.remove(), 6000);
}

function renderPanel() {
  const list = $('players');
  list.replaceChildren(
    ...roster.map((r) => {
      const d = document.createElement('div');
      const tag = document.createElement('span');
      tag.textContent = [r.id === hostId ? 'host' : '', r.id === myId ? 'you' : ''].filter(Boolean).join(' · ');
      d.append(r.name, tag);
      return d;
    }),
  );
  const st = snap?.st ?? 'lobby';
  const start = $<HTMLButtonElement>('start');
  start.hidden = !(myId === hostId && st === 'lobby');
  start.disabled = roster.length < 2;
  start.textContent = roster.length < 2 ? 'Start match (needs 2+ players)' : 'Start match';
  setText(
    $('pause-state'),
    st === 'lobby'
      ? `Warm-up · ${roster.length}/${MAX_PLAYERS} players. ${myId === hostId ? 'Share the link, then start the match.' : 'Waiting for the host to start.'}`
      : `Match in progress · round ${snap?.round ?? 1} of ${ROUNDS}`,
  );
}

function renderScores() {
  const table = document.createElement('table');
  const head = table.insertRow();
  for (const h of ['Player', 'Rounds', 'Kills', 'Deaths']) {
    const th = document.createElement('th');
    th.textContent = h;
    head.append(th);
  }
  for (const r of [...roster].sort((x, y) => y.wins - x.wins || y.kills - x.kills)) {
    const row = table.insertRow();
    const isAlive = snap?.ps.find((p) => p[0] === r.id)?.[7] === 1;
    row.className = `${r.id === myId ? 'me' : ''} ${isAlive ? '' : 'dead'}`;
    for (const c of [r.name, r.wins, r.kills, r.deaths]) row.insertCell().textContent = String(c);
  }
  $('scoreboard').replaceChildren(table);
}

let scoresAt = 0;
function updateHud(now: number, dt: number) {
  const s = snap!;
  const secs = Math.ceil(s.end / 1000);
  const aliveCount = s.ps.filter((p) => p[7] === 1).length;

  let status = '';
  let main = '', sub = '';
  if (s.st === 'lobby') {
    status = `WARM-UP · ${roster.length}/${MAX_PLAYERS} PLAYERS · ${myId === hostId ? 'ESC TO START THE MATCH' : 'WAITING FOR HOST'}`;
  } else if (s.st === 'matchEnd') {
    status = 'MATCH OVER';
    main = s.win === myId ? 'You win the match' : `${nameOf(s.win)} wins the match`;
    sub = `Back to the lobby in ${secs}`;
  } else {
    status = `ROUND ${s.round}/${ROUNDS} · ${aliveCount} ALIVE`;
    if (s.st === 'playing') status += s.zone[3] > 0 ? ` · ZONE CLOSES IN ${Math.ceil(s.zone[3] / 1000)}s` : ' · ZONE CLOSING';
    if (s.st === 'countdown') {
      main = `Round ${s.round}`;
      sub = String(secs);
    } else if (s.st === 'roundEnd') {
      main = s.win < 0 ? 'Nobody survived' : s.win === myId ? 'You take the round' : `${nameOf(s.win)} takes the round`;
      sub = `Next up in ${secs}`;
    }
  }
  setText($('status'), status);
  setText($('banner-main'), main);
  setText($('banner-sub'), sub);

  const killedBy = deathCam ? (deathCam.killer < 0 ? 'Caught outside the zone' : `Killed by ${nameOf(deathCam.killer)}`) : '';
  const respawning = s.st === 'lobby' ? ' · respawning' : '';
  const sp = !alive && deathCam ? killedBy + respawning : !alive && spectating ? `Spectating ${nameOf(spectating)} · click to switch` : !alive ? 'Eliminated' : '';
  setText($('spectate'), s.st === 'matchEnd' ? '' : sp);

  $('vitals').style.visibility = $('weapon').style.visibility = $('crosshair').style.visibility = alive ? 'visible' : 'hidden';
  if (alive) {
    setText($('hp-text'), String(hp));
    $('hp-fill').style.width = `${hp}%`;
    $('hp-fill').style.background = hp > 50 ? '#7be08f' : hp > 25 ? '#e8c14a' : '#e8604a';
    const wi = me.weapons[me.slot];
    const res = me.reserve[me.slot];
    setText($('ammo'), me.reload > 0 ? 'RELOADING' : `${me.ammo[me.slot]} / ${res < 0 ? '∞' : res}`);
    setText($('weapon-name'), `${WEAPONS[wi].name}${me.weapons[1] >= 0 ? `  ·  [${me.slot === 0 ? 2 : 1}] ${WEAPONS[me.weapons[1 - me.slot]].name}` : ''}`);
  }

  const outside = alive && s.st === 'playing' && Math.hypot(me.x - s.zone[0], me.z - s.zone[1]) > s.zone[2];
  $('zonewarn').style.display = outside ? 'block' : 'none';

  hitT = Math.max(0, hitT - dt);
  dmgT = Math.max(0, dmgT - dt);
  $('hitmarker').style.opacity = String(Math.min(1, hitT * 8));
  $('vignette').style.opacity = String(Math.min(1, dmgT * 1.6) * 0.95 + (outside ? 0.25 : 0) + (alive && hp <= 25 ? 0.25 + 0.15 * Math.sin(now / 180) : 0));
  updateHitDirs(dt);
  if (alive) {
    // Crosshair gap follows the real cone of fire, converted to screen pixels
    const spread = spreadOf(me, aiming && locked);
    const px = (Math.tan(spread) / Math.tan(THREE.MathUtils.degToRad(world.camera.fov / 2))) * (innerHeight / 2);
    $('crosshair').style.setProperty('--gap', `${Math.round(4 + px)}px`);
  }
  $('crouchtag').style.opacity = alive && me.h === CROUCH_H ? '1' : '0';

  const scores = showScores || s.st === 'roundEnd' || s.st === 'matchEnd';
  $('scoreboard').hidden = !scores;
  if (scores && now - scoresAt > 250) {
    scoresAt = now;
    renderScores();
  }
}

// ---- Input -----------------------------------------------------------------

function lockPointer() {
  initAudio();
  try {
    const p = canvas.requestPointerLock() as unknown as Promise<void> | undefined;
    p?.catch?.(() => {});
  } catch { /* browser refused; the player can click again */ }
}
canvas.addEventListener('click', () => {
  if (inGame && !locked) lockPointer();
});
$('resume').onclick = lockPointer;
$('start').onclick = () => {
  send({ t: 'start' });
  lockPointer();
};
$('copy').onclick = () => {
  const link = $<HTMLInputElement>('link');
  link.select();
  navigator.clipboard?.writeText(link.value).then(() => {
    $('copy').textContent = 'Copied';
    setTimeout(() => ($('copy').textContent = 'Copy'), 1500);
  }, () => {});
};

document.addEventListener('pointerlockchange', () => {
  locked = document.pointerLockElement === canvas;
  if (!locked) {
    keys.clear();
    mouseDown = false;
    aiming = false;
    showScores = false;
  }
  $('pause').hidden = locked || !inGame;
});
document.addEventListener('mousemove', (e) => {
  if (!locked) return;
  const sens = SENS * (world.camera.fov / 75); // slower while zoomed
  yaw -= e.movementX * sens;
  pitch = Math.max(-1.55, Math.min(1.55, pitch - e.movementY * sens));
  if (e.movementY > 0) recoil.debt = Math.max(0, recoil.debt - e.movementY * sens);
});
document.addEventListener('mousedown', (e) => {
  if (locked && e.button === 2) aiming = true;
  if (!locked || e.button !== 0) return;
  if (alive) {
    mouseDown = true;
    fireEdge = performance.now();
  } else {
    spectateIdx++;
  }
});
document.addEventListener('mouseup', (e) => {
  if (e.button === 0) mouseDown = false;
  if (e.button === 2) aiming = false;
});
document.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('keydown', (e) => {
  if (!locked) return;
  if (e.code === 'Tab') {
    e.preventDefault();
    showScores = true;
  }
  if (e.code === 'Digit1') wantSlot = 0;
  if (e.code === 'Digit2') wantSlot = 1;
  keys.add(e.code);
});
document.addEventListener('keyup', (e) => {
  if (e.code === 'Tab') showScores = false;
  keys.delete(e.code);
});
document.addEventListener('wheel', () => {
  if (locked) wantSlot = 1 - wantSlot;
});

// ---- Main loop -------------------------------------------------------------

let lastT = performance.now();
function frame(now: number) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, (now - lastT) / 1000);
  lastT = now;
  if (!inGame || !snap) return;

  if (alive) {
    acc += dt;
    const batch: Input[] = [];
    while (acc >= TICK && batch.length < 8) {
      acc -= TICK;
      batch.push(tickLocal(now));
    }
    if (acc >= TICK) acc = 0;
    if (batch.length) send({ t: 'in', i: batch });
  } else {
    acc = 0;
  }
  err.multiplyScalar(Math.exp(-14 * dt));
  stepOff *= Math.exp(-16 * dt);

  if (alive) {
    updateRecoil(dt, now);
    deathCam = null;
  } else if (deathCam) {
    deathCam.t -= dt;
    if (deathCam.t <= 0) deathCam = null;
  }
  // Pick who to watch when we're out of the round
  spectating = 0;
  if (!alive && !deathCam) {
    const living = [...remotes.entries()].filter(([, r]) => r.alive);
    if (living.length) spectating = living[spectateIdx % living.length][0];
  }
  updateRemotes();

  const cam = world.camera;
  camEye += (eyeOf(alive ? me.h : STAND_H) - camEye) * Math.min(1, dt * 14);
  slideT += ((alive && me.slide > 0 ? 1 : 0) - slideT) * Math.min(1, dt * 10);
  if (alive) {
    cam.position.lerpVectors(prev, cur, acc / TICK).add(err);
    cam.position.y += camEye + stepOff;
    cam.rotation.set(pitch, yaw, -0.06 * slideT);
  } else if (deathCam) {
    // rise and pull back from where you fell, looking at your killer (or down at yourself)
    const k = 1 - Math.max(0, deathCam.t - 1.6) / 1.6;
    const r = remotes.get(deathCam.killer);
    const target = r ? tmp.set(r.x, r.y + eyeOf(r.h) - 0.2, r.z) : tmp.set(deathCam.x, 0, deathCam.z);
    const ax = deathCam.x - target.x, az = deathCam.z - target.z, len = Math.hypot(ax, az) || 1;
    const ease = 1 - (1 - Math.min(1, k * 1.4)) ** 3;
    cam.position.set(deathCam.x + (ax / len) * 2.2 * ease, deathCam.y + 1.6 * ease, deathCam.z + (az / len) * 2.2 * ease);
    cam.lookAt(target);
  } else if (spectating) {
    const r = remotes.get(spectating)!;
    cam.position.set(r.x, r.y + eyeOf(r.h), r.z);
    cam.rotation.set(r.pitch, r.yaw, 0);
  } else {
    cam.position.set(0, 42, 58);
    cam.rotation.set(-0.62, 0, 0);
  }
  // Sprinting widens the view and lowers the weapon; right-click brings the sights up
  // (a real scope on the marksman rifle).
  const speed = alive ? Math.hypot(me.vx, me.vz) : 0;
  const moving = alive && me.grounded ? Math.min(1.5, speed / 5.4) : 0;
  const scoped = alive && aiming && locked;
  const sniper = alive && me.weapons[me.slot] === 3;
  const sprinting = alive && locked && !scoped && me.grounded && me.h === STAND_H && speed > 6.5 && (keys.has('ShiftLeft') || keys.has('ShiftRight'));
  sprintT += ((sprinting ? 1 : 0) - sprintT) * Math.min(1, dt * 7);
  aimT += ((scoped ? 1 : 0) - aimT) * Math.min(1, dt * 12);
  if (debug.sprint >= 0) sprintT = debug.sprint;
  if (debug.aim >= 0) aimT = debug.aim;
  if (!Number.isNaN(debug.yaw)) { yaw = debug.yaw; pitch = debug.pitch; }
  const hipFov = 75 + 11 * sprintT + 7 * slideT;
  const fov = hipFov + ((sniper ? 16 : 50) - hipFov) * aimT;
  if (Math.abs(cam.fov - fov) > 0.02) {
    cam.fov = fov;
    cam.updateProjectionMatrix();
  }
  const inScope = sniper && aimT > 0.7;
  world.view.visible = alive && !inScope;
  $('scope').style.opacity = inScope ? '1' : '0';
  $('crosshair').style.opacity = aimT > 0.4 || sprintT > 0.5 ? '0' : '1';

  // Head bob and footsteps, in step with the stride
  if (moving > 0.1 && slideT < 0.5) {
    const before = Math.floor(stridePhase / Math.PI);
    stridePhase += dt * (6.5 + 6 * sprintT) * Math.min(1, moving);
    if (Math.floor(stridePhase / Math.PI) !== before) stepSound(0.5 + 0.5 * sprintT);
    const amount = (0.012 + 0.026 * sprintT) * Math.min(1, moving) * (1 - aimT * 0.8);
    cam.position.y -= Math.abs(Math.sin(stridePhase)) * amount;
    cam.rotation.z = Math.cos(stridePhase) * amount * 0.35;
  }
  if (alive) world.setViewWeapon(debug.weapon >= 0 ? debug.weapon : me.weapons[me.slot], myId);

  const s = snap;
  world.setZone(s.zone[0], s.zone[1], s.zone[2], s.st === 'playing' || s.st === 'roundEnd');
  const rw = alive ? WEAPONS[me.weapons[me.slot]] : undefined;
  const reloadP = rw && me.reload > 0 ? 1 - me.reload / rw.reload : -1;
  world.update(dt, now / 1000, moving * (1 - slideT), sprintT, aimT, slideT, reloadP);
  updateHud(now, dt);
  world.render();
}
requestAnimationFrame(frame);
