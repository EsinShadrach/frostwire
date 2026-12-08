import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { Room } from './room';

const PORT = Number(process.env.PORT) || 2567;
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 25;
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

// Serves the built client (after `npm run build`). In dev, Vite serves it instead.
const server = http.createServer((req, res) => {
  const url = decodeURIComponent((req.url ?? '/').split('?')[0]);
  let file = path.join(DIST, url);
  if (!file.startsWith(DIST)) {
    res.writeHead(403).end();
    return;
  }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html');
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Client not built. Run `npm run build`, or use `npm run dev`.');
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' }).end(data);
  });
});

const rooms = new Map<string, Room>();
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 5; i++) c += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    if (!rooms.has(c)) return c;
  }
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8192 });

wss.on('connection', (ws) => {
  let room: Room | undefined;
  let id = 0;
  const fail = (msg: string) => {
    ws.send(JSON.stringify({ t: 'error', msg }));
    ws.close();
  };

  ws.on('message', (raw) => {
    let m: any;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (room) {
      room.onMessage(id, m);
      return;
    }
    if (m?.t !== 'join') return;
    let target: Room | undefined;
    if (typeof m.room === 'string' && m.room) {
      target = rooms.get(m.room.toUpperCase());
      if (!target) return fail('That room no longer exists. Create a new one.');
    } else {
      if (rooms.size >= MAX_ROOMS) return fail('Servers are full right now. Try again in a bit.');
      const code = newCode();
      target = new Room(code, () => rooms.delete(code));
      rooms.set(code, target);
    }
    const pid = target.join(ws, m.name);
    if (pid === null) return fail('That room is full (4 players max).');
    room = target;
    id = pid;
  });

  ws.on('close', () => room?.leave(id));
  ws.on('error', () => ws.close());
});

server.listen(PORT, () => console.log(`Frostwire server listening on http://localhost:${PORT}`));
