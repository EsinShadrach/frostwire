import { performance } from 'node:perf_hooks';
import type { WebSocket } from 'ws';
import { PICKUPS, SPAWNS } from '../shared/map';
import {
  MAX_PLAYERS, ROUNDS, TICK, WEAPONS, WINS_NEEDED,
  aimDir, eyeOf, newState, rayMap, rayPlayer, spreadOf, stepPlayer, stepWeapon,
  type GameState, type Input, type PState,
} from '../shared/sim';

// FW_FAST shortens every timer (used by automated tests); leave unset for real play.
const SPEED = Number(process.env.FW_FAST) || 1;
const COUNTDOWN_MS = 4000 / SPEED;
const ROUND_END_MS = 5000 / SPEED;
const MATCH_END_MS = 12000 / SPEED;
const ZONE_DELAY_MS = 20000 / SPEED;
const ZONE_SHRINK_MS = 100000 / SPEED;
const ZONE_R0 = 90;
const SNAP_MS = 50;
const LOBBY_PICKUP_RESPAWN_MS = 8000;
const MAX_REWIND_MS = 400;
const WARMUP_RESPAWN_MS = 2500; // warm-up is live fire; the fallen come back after this

interface Player {
  id: number;
  ws: WebSocket;
  name: string;
  s: PState;
  yaw: number;
  pitch: number;
  hp: number;
  alive: boolean;
  queue: Input[];
  credit: number; // seconds of simulation this client is allowed to consume
  ack: number;
  wins: number;
  kills: number;
  deaths: number;
  hist: { t: number; x: number; y: number; z: number; h: number }[];
  respawnAt: number; // warm-up only
}

const num = (v: unknown, lo: number, hi: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : 0;

function cleanInput(r: any): Input | null {
  if (!r || typeof r !== 'object' || typeof r.seq !== 'number' || !Number.isFinite(r.seq)) return null;
  return {
    seq: r.seq,
    f: num(r.f, -1, 1),
    s: num(r.s, -1, 1),
    jump: r.jump === true,
    sprint: r.sprint === true,
    yaw: num(r.yaw, -1e4, 1e4),
    pitch: num(r.pitch, -1.55, 1.55),
    fire: r.fire === true,
    reload: r.reload === true,
    slot: r.slot === 1 ? 1 : 0,
    crouch: r.crouch === true,
    aim: r.aim === true,
    rt: typeof r.rt === 'number' && Number.isFinite(r.rt) ? r.rt : undefined,
  };
}

const r2 = (v: number) => Math.round(v * 100) / 100;

export class Room {
  players = new Map<number, Player>();
  private nextId = 1;
  private hostId = 0;
  private state: GameState = 'lobby';
  private stateEnd = 0;
  private round = 0;
  private winner = -1;
  private zone = { x: 0, z: 0, r: ZONE_R0 };
  private roundStart = 0;
  private zoneDmgAt = 0;
  private pickups = PICKUPS.map(() => true);
  private pickupBack = PICKUPS.map(() => 0);
  private last = performance.now();
  private lastSnap = 0;
  private timer: NodeJS.Timeout;

  constructor(public code: string, private onEmpty: () => void) {
    this.timer = setInterval(() => this.tick(), 1000 / 60);
  }

  // ---- Connections ---------------------------------------------------------

  join(ws: WebSocket, rawName: unknown): number | null {
    if (this.players.size >= MAX_PLAYERS) return null;
    const name = (typeof rawName === 'string' ? rawName : '').replace(/[<>&]/g, '').trim().slice(0, 16) || 'Player';
    const id = this.nextId++;
    const [x, z] = SPAWNS[Math.floor(Math.random() * SPAWNS.length)];
    const p: Player = {
      id, ws, name, s: newState(x, 0, z), yaw: 0, pitch: 0, hp: 100,
      alive: this.state === 'lobby', // mid-match joiners spectate until the next round
      queue: [], credit: 0, ack: 0, wins: 0, kills: 0, deaths: 0, hist: [], respawnAt: 0,
    };
    this.players.set(id, p);
    if (!this.hostId) this.hostId = id;
    this.send(p, { t: 'welcome', id, room: this.code });
    this.send(p, { t: 'pickups', a: this.pickups });
    this.sendRoster();
    return id;
  }

  leave(id: number) {
    if (!this.players.delete(id)) return;
    if (this.players.size === 0) {
      clearInterval(this.timer);
      this.onEmpty();
      return;
    }
    if (this.hostId === id) this.hostId = this.players.keys().next().value!;
    this.sendRoster();
    if (this.state === 'countdown' || this.state === 'playing' || this.state === 'roundEnd') {
      if (this.players.size < 2) this.endMatch(performance.now());
      else this.checkRoundEnd(performance.now());
    }
  }

  onMessage(id: number, m: any) {
    const p = this.players.get(id);
    if (!p || !m) return;
    if (m.t === 'in' && Array.isArray(m.i)) {
      for (const raw of m.i.slice(0, 8)) {
        const inp = cleanInput(raw);
        if (inp && inp.seq > p.ack) p.queue.push(inp);
      }
    } else if (m.t === 'start') {
      if (id === this.hostId && this.state === 'lobby' && this.players.size >= 2) this.startMatch();
    }
  }

  // ---- Match flow ----------------------------------------------------------

  private startMatch() {
    this.round = 0;
    for (const p of this.players.values()) p.wins = p.kills = p.deaths = 0;
    this.startRound(performance.now());
  }

  private startRound(now: number) {
    this.round++;
    this.winner = -1;
    const spawns = [...SPAWNS].sort(() => Math.random() - 0.5);
    let i = 0;
    for (const p of this.players.values()) {
      const [x, z] = spawns[i++ % spawns.length];
      this.respawn(p, x, z);
    }
    this.pickups.fill(true);
    this.broadcast({ t: 'pickups', a: this.pickups });
    this.zone = { x: (Math.random() * 2 - 1) * 15, z: (Math.random() * 2 - 1) * 15, r: ZONE_R0 };
    this.state = 'countdown';
    this.stateEnd = now + COUNTDOWN_MS;
    this.sendRoster();
  }

  private respawn(p: Player, x: number, z: number) {
    p.s = newState(x, 0, z);
    p.hp = 100;
    p.alive = true;
    p.respawnAt = 0;
    p.queue.length = 0;
    p.hist.length = 0;
  }

  private checkRoundEnd(now: number) {
    if (this.state !== 'playing') return;
    const alive = [...this.players.values()].filter((p) => p.alive);
    if (alive.length > 1) return;
    this.winner = alive[0]?.id ?? -1; // -1 = everyone died, nobody takes the round
    if (alive[0]) alive[0].wins++;
    this.state = 'roundEnd';
    this.stateEnd = now + ROUND_END_MS;
    this.sendRoster();
  }

  private endMatch(now: number) {
    // Most round wins takes it; kills break ties.
    const ranked = [...this.players.values()].sort((a, b) => b.wins - a.wins || b.kills - a.kills);
    this.winner = ranked[0]?.id ?? -1;
    this.state = 'matchEnd';
    this.stateEnd = now + MATCH_END_MS;
    this.sendRoster();
  }

  private toLobby() {
    this.state = 'lobby';
    this.stateEnd = 0;
    this.round = 0;
    this.winner = -1;
    this.zone.r = ZONE_R0;
    for (const p of this.players.values()) {
      const [x, z] = SPAWNS[Math.floor(Math.random() * SPAWNS.length)];
      this.respawn(p, x, z);
    }
    this.pickups.fill(true);
    this.broadcast({ t: 'pickups', a: this.pickups });
  }

  // ---- Simulation ----------------------------------------------------------

  private tick() {
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;

    for (const p of this.players.values()) {
      if (!p.alive && this.state === 'lobby' && p.respawnAt && now >= p.respawnAt) {
        const [x, z] = SPAWNS[Math.floor(Math.random() * SPAWNS.length)];
        this.respawn(p, x, z);
      }
      if (!p.alive) {
        if (p.queue.length) p.ack = p.queue[p.queue.length - 1].seq;
        p.queue.length = 0;
        continue;
      }
      // Each input is worth one tick of movement, and a client can only spend
      // simulation time at (roughly) real-time rate, which rules out speed hacks.
      p.credit = Math.min(0.25, p.credit + dt * 1.1);
      if (p.queue.length > 30) p.queue.splice(0, p.queue.length - 30);
      while (p.queue.length && p.credit >= TICK) {
        p.credit -= TICK;
        this.applyInput(p, p.queue.shift()!, now);
        if (!p.alive) break;
      }
      p.hist.push({ t: now, x: p.s.x, y: p.s.y, z: p.s.z, h: p.s.h });
      while (p.hist.length && p.hist[0].t < now - 1000) p.hist.shift();
    }

    this.updatePickups(now);

    if (this.state === 'countdown' && now >= this.stateEnd) {
      this.state = 'playing';
      this.stateEnd = 0;
      this.roundStart = now;
      this.zoneDmgAt = now;
    } else if (this.state === 'playing') {
      this.updateZone(now);
    } else if (this.state === 'roundEnd' && now >= this.stateEnd) {
      const top = Math.max(...[...this.players.values()].map((p) => p.wins));
      if (top >= WINS_NEEDED || this.round >= ROUNDS) this.endMatch(now);
      else this.startRound(now);
    } else if (this.state === 'matchEnd' && now >= this.stateEnd) {
      this.toLobby();
    }

    if (now - this.lastSnap >= SNAP_MS) {
      this.lastSnap = now;
      this.sendSnapshot(now);
    }
  }

  private applyInput(p: Player, inp: Input, now: number) {
    if (this.state === 'countdown') {
      inp.f = inp.s = 0;
      inp.jump = inp.fire = false;
    }
    stepPlayer(p.s, inp, TICK);
    const fired = stepWeapon(p.s, inp, TICK);
    p.yaw = inp.yaw;
    p.pitch = inp.pitch;
    p.ack = inp.seq;
    if (fired) this.shoot(p, inp, now);
  }

  /** Where player q was at server time t (so shots land on what the shooter actually saw). */
  private rewind(q: Player, t: number) {
    const h = q.hist;
    for (let i = h.length - 1; i > 0; i--) {
      const a = h[i - 1], b = h[i];
      if (a.t <= t && t <= b.t) {
        const k = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
        return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k, z: a.z + (b.z - a.z) * k, h: k < 0.5 ? a.h : b.h };
      }
    }
    return q.s;
  }

  private shoot(p: Player, inp: Input, now: number) {
    const wi = p.s.weapons[p.s.slot];
    const w = WEAPONS[wi];
    const o = [p.s.x, p.s.y + eyeOf(p.s.h), p.s.z];
    const spread = spreadOf(p.s, inp.aim);
    const rt = Math.min(now, Math.max(now - MAX_REWIND_MS, inp.rt ?? now));
    const targets = [...this.players.values()]
      .filter((q) => q !== p && q.alive)
      .map((q) => ({ q, pos: this.rewind(q, rt) }));
    const ends: number[][] = [];
    const damage = new Map<Player, { d: number; head: boolean }>();

    for (let i = 0; i < w.pellets; i++) {
      // uniform within a disc of radius `spread`, so the cone matches the crosshair the player sees
      const r = spread * Math.sqrt(Math.random()), a = Math.random() * Math.PI * 2;
      const d = aimDir(inp.yaw + Math.cos(a) * r / Math.max(0.2, Math.cos(inp.pitch)), inp.pitch + Math.sin(a) * r);
      let best = rayMap(o, d, w.range);
      let victim: Player | null = null;
      let head = false;
      for (const { q, pos } of targets) {
        const h = rayPlayer(o, d, pos.x, pos.y, pos.z, pos.h);
        if (h.t < best) {
          best = h.t;
          victim = q;
          head = h.head;
        }
      }
      ends.push([r2(o[0] + d[0] * best), r2(o[1] + d[1] * best), r2(o[2] + d[2] * best), victim ? 1 : 0]);
      if (victim && (this.state === 'playing' || this.state === 'lobby')) {
        const e = damage.get(victim) ?? { d: 0, head: false };
        e.d += w.damage * (head ? w.head : 1);
        e.head ||= head;
        damage.set(victim, e);
      }
    }
    this.broadcast({ t: 'shot', id: p.id, w: wi, e: ends });
    for (const [victim, e] of damage) this.damage(victim, Math.round(e.d), p, e.head, wi, now);
  }

  private damage(v: Player, d: number, attacker: Player | null, head: boolean, wi: number, now: number) {
    if (!v.alive) return;
    v.hp -= d;
    this.broadcast({ t: 'hit', a: attacker?.id ?? -1, v: v.id, d, h: head });
    if (v.hp > 0) return;
    v.hp = 0;
    v.alive = false;
    if (this.state === 'lobby') {
      v.respawnAt = now + WARMUP_RESPAWN_MS; // warm-up kills don't count towards the scoreboard
    } else {
      v.deaths++;
      if (attacker) attacker.kills++;
    }
    this.broadcast({ t: 'kill', a: attacker?.id ?? -1, v: v.id, w: wi, h: head });
    this.sendRoster();
    this.checkRoundEnd(now);
  }

  private updateZone(now: number) {
    const k = Math.min(1, Math.max(0, (now - this.roundStart - ZONE_DELAY_MS) / ZONE_SHRINK_MS));
    this.zone.r = ZONE_R0 * (1 - k);
    if (now - this.zoneDmgAt < 500) return;
    this.zoneDmgAt = now;
    for (const p of [...this.players.values()]) {
      if (!p.alive) continue;
      if (Math.hypot(p.s.x - this.zone.x, p.s.z - this.zone.z) > this.zone.r) {
        this.damage(p, Math.round(4 + 8 * k), null, false, -1, now); // hurts more as the ring closes
      }
    }
  }

  private updatePickups(now: number) {
    let changed = false;
    for (let i = 0; i < PICKUPS.length; i++) {
      const spot = PICKUPS[i];
      if (!this.pickups[i]) {
        if (this.state === 'lobby' && now >= this.pickupBack[i]) {
          this.pickups[i] = true;
          changed = true;
        }
        continue;
      }
      for (const p of this.players.values()) {
        if (!p.alive) continue;
        if (Math.hypot(p.s.x - spot.x, p.s.z - spot.z) > 1.3 || Math.abs(p.s.y - spot.y) > 1.5) continue;
        if (spot.kind === 'health') {
          if (p.hp >= 100) continue;
          p.hp = Math.min(100, p.hp + 50);
        } else {
          const wi = spot.kind === 'rifle' ? 1 : spot.kind === 'shotgun' ? 2 : 3;
          const w = WEAPONS[wi];
          if (p.s.weapons[1] === wi) {
            p.s.reserve[1] += w.mag * 2;
          } else {
            p.s.weapons[1] = wi;
            p.s.ammo[1] = w.mag;
            p.s.reserve[1] = w.mag * 2;
            if (p.s.slot === 1) p.s.reload = 0;
          }
        }
        this.pickups[i] = false;
        this.pickupBack[i] = now + LOBBY_PICKUP_RESPAWN_MS;
        this.send(p, { t: 'got', k: spot.kind });
        changed = true;
        break;
      }
    }
    if (changed) this.broadcast({ t: 'pickups', a: this.pickups });
  }

  // ---- Outbound ------------------------------------------------------------

  private sendSnapshot(now: number) {
    const base = JSON.stringify({
      t: 's',
      time: Math.round(now),
      st: this.state,
      end: this.stateEnd ? Math.max(0, Math.round(this.stateEnd - now)) : 0,
      round: this.round,
      win: this.winner,
      zone: [
        r2(this.zone.x), r2(this.zone.z), r2(this.zone.r),
        this.state === 'playing' ? Math.max(0, Math.round(this.roundStart + ZONE_DELAY_MS - now)) : 0,
      ],
      ps: [...this.players.values()].map((p) => [
        p.id, r2(p.s.x), r2(p.s.y), r2(p.s.z), r2(p.yaw), r2(p.pitch), p.hp, p.alive ? 1 : 0, p.s.weapons[p.s.slot], r2(p.s.h),
      ]),
    }).slice(0, -1);
    for (const p of this.players.values()) {
      if (p.ws.readyState === 1) p.ws.send(`${base},"me":${JSON.stringify(p.s)},"ack":${p.ack}}`);
    }
  }

  private sendRoster() {
    this.broadcast({
      t: 'roster',
      host: this.hostId,
      ps: [...this.players.values()].map((p) => ({ id: p.id, name: p.name, wins: p.wins, kills: p.kills, deaths: p.deaths })),
    });
  }

  private send(p: Player, msg: object) {
    if (p.ws.readyState === 1) p.ws.send(JSON.stringify(msg));
  }

  private broadcast(msg: object) {
    const s = JSON.stringify(msg);
    for (const p of this.players.values()) if (p.ws.readyState === 1) p.ws.send(s);
  }
}
