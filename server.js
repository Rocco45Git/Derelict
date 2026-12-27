// Derelict multiplayer server. No packages needed:  node server.js
// Optional: PORT=8080  CERT=fullchain.pem KEY=privkey.pem (serves wss:// directly)
const fs = require('fs');
const crypto = require('crypto');
const { CERT, KEY, PORT = 8080 } = process.env;
const web = CERT && KEY
  ? require('https').createServer({ cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY) })
  : require('http').createServer();
web.on('request', (req, res) => res.end('Derelict server is running'));

const rooms = new Map(); // code -> { players: Map(id, player), host, started }
const MAX_PLAYERS = 8, MAX_BYTES = 16384;

function frame(data, op = 1) {
  const n = data.length;
  const head = n < 126 ? Buffer.from([128 | op, n])
    : Buffer.from([128 | op, 126, n >> 8, n & 255]);
  return Buffer.concat([head, data]);
}
const send = (p, msg) => {
  const data = Buffer.from(JSON.stringify(msg));
  if (data.length < 65536 && p.socket.writable) p.socket.write(frame(data));
};
function announce(room) {
  const players = [...room.players.values()].map(p => ({ id: p.id, name: p.name }));
  for (const p of room.players.values()) send(p, { t: 'room', you: p.id, host: room.host, players });
}

function handle(player, msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'join') {
    if (player.room) return;
    const code = String(msg.room).slice(0, 12);
    const room = rooms.get(code) || { code, players: new Map(), host: player.id, started: false };
    if (room.started) return send(player, { t: 'error', text: 'That game already started. Use another code.' });
    if (room.players.size >= MAX_PLAYERS) return send(player, { t: 'error', text: 'Room is full.' });
    player.name = String(msg.name).slice(0, 12);
    player.room = room;
    room.players.set(player.id, player);
    rooms.set(code, room);
    return announce(room);
  }
  const room = player.room;
  if (!room) return;
  if (msg.t === 'handover') { // host has finished: pass monster control on
    if (room.host !== player.id) return;
    player.done = true;
    const next = [...room.players.values()].find(p => !p.done);
    if (next) { room.host = next.id; announce(room); }
    return;
  }
  if (msg.t === 'start') {
    if (!room.started && room.host !== player.id) return; // later trips: whoever drives hosts
    room.started = true;
    room.host = player.id;
    for (const p of room.players.values()) p.done = false;
    announce(room);
  }
  msg.from = player.id;
  for (const p of room.players.values()) if (p !== player) send(p, msg);
}

function drop(player) {
  const room = player.room;
  if (!room) return;
  player.room = null;
  room.players.delete(player.id);
  if (!room.players.size) return rooms.delete(room.code);
  if (room.host === player.id) {
    const all = [...room.players.values()];
    room.host = (all.find(p => !p.done) || all[0]).id;
  }
  announce(room);
}

web.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const player = { id: crypto.randomUUID(), socket, room: null };
  let buf = Buffer.alloc(0);
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const op = buf[0] & 15;
      let len = buf[1] & 127, at = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
      if (len === 127 || len > MAX_BYTES || !(buf[1] & 128)) return socket.destroy();
      if (buf.length < at + 4 + len) return;
      const mask = buf.subarray(at, at + 4);
      const data = Buffer.from(buf.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
      buf = buf.subarray(at + 4 + len);
      if (op === 8) return socket.end();
      if (op === 9) socket.write(frame(data, 10));
      if (op === 1) { try { handle(player, JSON.parse(data)); } catch {} }
    }
  });
  socket.on('error', () => {});
  socket.on('close', () => drop(player));
});

web.listen(PORT, () => console.log(`Derelict server on port ${PORT}`));
