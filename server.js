const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const PORT = process.env.PORT || 3000;

// ═══════════════════════════════════════════════
// ESTADO GLOBAL DEL SERVIDOR
// ═══════════════════════════════════════════════
const rooms   = new Map(); // roomId → Room
const players = new Map(); // socketId → playerData

// ─── Constantes de juego ───────────────────────
const W = 680, H = 400;
const TICK_RATE = 20; // ms por tick (50 fps server-side)

const ZOMBIE_TEMPLATES = {
  normal: { r: 13, baseHp: 1, baseSpeed: 0.7 },
  fast:   { r: 10, baseHp: 1, baseSpeed: 1.4 },
  tank:   { r: 20, baseHp: 6, baseSpeed: 0.4 },
  boss:   { r: 32, baseHp: 30,baseSpeed: 0.9 },
};

// ═══════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════
function dist(a, b) {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2);
}
function randEdge() {
  const side = Math.floor(Math.random() * 4);
  if (side === 0) return { x: Math.random() * W, y: -30 };
  if (side === 1) return { x: W + 30, y: Math.random() * H };
  if (side === 2) return { x: Math.random() * W, y: H + 30 };
  return { x: -30, y: Math.random() * H };
}
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

// ═══════════════════════════════════════════════
// FACTORY: crea una sala nueva
// ═══════════════════════════════════════════════
function createRoom(mode, hostId, hostName) {
  const roomId = uuidv4().slice(0, 6).toUpperCase();
  const room = {
    id: roomId,
    mode,           // 'coop' | 'pvp'
    hostId,
    state: 'lobby', // lobby | playing | gameover
    players: {},    // socketId → player
    zombies: [],
    bullets: [],
    drops: [],
    wave: 1,
    score: 0,
    spawnTimer: 0,
    spawnRate: 120,
    bossSpawned: false,
    bossKilled: false,
    waveClearing: false,
    waveClearTimer: 0,
    zombieIdCounter: 0,
    dropIdCounter: 0,
    tickInterval: null,
    maxPlayers: mode === 'pvp' ? 4 : 4,
    createdAt: Date.now(),
  };
  rooms.set(roomId, room);
  return room;
}

// ═══════════════════════════════════════════════
// LÓGICA DE ZOMBIES
// ═══════════════════════════════════════════════
function spawnZombie(room, type = 'normal', isBoss = false) {
  const pos = randEdge();
  const tmpl = isBoss ? ZOMBIE_TEMPLATES.boss : ZOMBIE_TEMPLATES[type];
  const hpScale = 1 + (room.wave - 1) * 0.3;
  const spdScale = 1 + (room.wave - 1) * 0.08;
  const z = {
    id: room.zombieIdCounter++,
    x: pos.x, y: pos.y,
    r: tmpl.r,
    hp: Math.ceil(tmpl.baseHp * hpScale),
    maxHp: Math.ceil(tmpl.baseHp * hpScale),
    speed: tmpl.baseSpeed * spdScale,
    isBoss,
    type: isBoss ? 'boss' : type,
    angle: 0,
  };
  room.zombies.push(z);
  return z;
}

function tickZombies(room) {
  // En co-op: zombies atacan a todos los jugadores
  // En pvp: zombies atacan a todos por igual (añade presión)
  const alivePlayers = Object.values(room.players).filter(p => p.hp > 0);
  if (!alivePlayers.length) return;

  room.zombies.forEach(z => {
    // Elige el jugador más cercano como objetivo
    let target = alivePlayers[0];
    let minD = dist(z, target);
    alivePlayers.forEach(p => {
      const d = dist(z, p);
      if (d < minD) { minD = d; target = p; }
    });

    const dx = target.x - z.x, dy = target.y - z.y;
    const d = Math.sqrt(dx * dx + dy * dy) || 1;
    z.x += (dx / d) * z.speed;
    z.y += (dy / d) * z.speed;
    z.angle = Math.atan2(dy, dx);

    // Daño al jugador
    if (minD < z.r + target.r && target.invTimer === 0) {
      const dmg = z.isBoss ? 2 : 1;
      target.hp = Math.max(0, target.hp - dmg);
      target.invTimer = 20;
      io.to(target.socketId).emit('player:damaged', { hp: target.hp, by: 'zombie' });
      if (target.hp <= 0) {
        target.alive = false;
        io.to(room.id).emit('player:died', { id: target.socketId, name: target.name });
        checkGameOver(room);
      }
    }
    if (target.invTimer > 0) target.invTimer--;
  });
}

function tickBullets(room) {
  room.bullets = room.bullets.filter(b => {
    b.x += b.vx; b.y += b.vy; b.life--;
    if (b.life <= 0 || b.x < -20 || b.x > W + 20 || b.y < -20 || b.y > H + 20) return false;

    // PvP: balas también dañan jugadores enemigos
    if (room.mode === 'pvp') {
      const shooter = room.players[b.ownerId];
      for (const p of Object.values(room.players)) {
        if (p.socketId === b.ownerId || !p.alive || p.invTimer > 0) continue;
        if (dist(b, p) < b.r + p.r) {
          p.hp = Math.max(0, p.hp - b.dmg);
          p.invTimer = 15;
          io.to(p.socketId).emit('player:damaged', { hp: p.hp, by: b.ownerId });
          if (p.hp <= 0) {
            p.alive = false;
            const kills = shooter ? ++shooter.pvpKills : 0;
            io.to(room.id).emit('player:died', { id: p.socketId, name: p.name });
            io.to(b.ownerId).emit('pvp:kill', { kills });
            checkGameOver(room);
          }
          return false;
        }
      }
    }

    // Impacto en zombies
    let hit = false;
    for (let i = room.zombies.length - 1; i >= 0; i--) {
      const z = room.zombies[i];
      if (dist(b, z) < b.r + z.r) {
        z.hp -= b.dmg;
        if (z.hp <= 0) {
          killZombie(room, z, i, b.ownerId);
        }
        if (b.type !== 'rifle') { hit = true; break; }
      }
    }
    return !hit;
  });
}

function killZombie(room, z, idx, killerId) {
  room.zombies.splice(idx, 1);
  const coinVal = z.isBoss ? 8 + room.wave * 2 : 1;
  const killer = room.players[killerId];

  if (room.mode === 'coop') {
    room.score += z.isBoss ? 10 : 1;
    io.to(room.id).emit('score:update', { score: room.score });
  } else {
    // PvP: puntos individuales
    if (killer) {
      killer.score += z.isBoss ? 10 : 1;
      io.to(killerId).emit('score:update', { score: killer.score });
    }
  }

  // Drop de monedas — visible para todos
  const drop = { id: room.dropIdCounter++, x: z.x, y: z.y, type: 'coin', val: coinVal, life: 350 };
  room.drops.push(drop);
  io.to(room.id).emit('drop:spawn', drop);

  if (z.isBoss) {
    room.bossKilled = true;
    io.to(room.id).emit('boss:killed');
  }
}

function tickSpawns(room) {
  if (room.waveClearing) {
    room.waveClearTimer--;
    if (room.waveClearTimer <= 0) startNextWave(room);
    return;
  }

  room.spawnTimer++;
  if (room.spawnTimer >= room.spawnRate) {
    const playerCount = Object.keys(room.players).length;
    // Más jugadores = más zombies (balanceo)
    const base = Math.min(1 + Math.floor(room.wave / 2), 4);
    const count = Math.min(base + playerCount - 1, 7);

    for (let i = 0; i < count; i++) {
      const roll = Math.random();
      const type = roll < 0.15 ? 'fast' : roll < 0.3 ? 'tank' : 'normal';
      spawnZombie(room, type, false);
    }
    room.spawnTimer = 0;
    room.spawnRate = Math.max(40, room.spawnRate - 2);
  }

  // Boss trigger
  const killsNeeded = room.wave * 8 * Object.keys(room.players).length;
  const currentKills = room.mode === 'coop' ? room.score : Math.max(...Object.values(room.players).map(p => p.score || 0));
  if (!room.bossSpawned && currentKills >= killsNeeded * 0.6) {
    const boss = spawnZombie(room, 'boss', true);
    room.bossSpawned = true;
    io.to(room.id).emit('boss:spawned', { id: boss.id });
  }

  // Wave clear
  if (room.bossSpawned && room.bossKilled && room.zombies.length === 0) {
    room.waveClearing = true;
    room.waveClearTimer = 150;
    io.to(room.id).emit('wave:clearing', { wave: room.wave });
  }
}

function startNextWave(room) {
  room.wave++;
  room.bossSpawned = false;
  room.bossKilled = false;
  room.waveClearing = false;
  room.spawnRate = Math.max(50, 120 - room.wave * 5);
  // Curar jugadores vivos (co-op)
  if (room.mode === 'coop') {
    Object.values(room.players).forEach(p => {
      if (p.alive) {
        p.hp = Math.min(p.maxHp, p.hp + 25);
        io.to(p.socketId).emit('player:healed', { hp: p.hp });
      }
    });
  }
  io.to(room.id).emit('wave:start', { wave: room.wave });
}

function checkGameOver(room) {
  const alivePlayers = Object.values(room.players).filter(p => p.alive);
  if (room.mode === 'coop' && alivePlayers.length === 0) {
    endGame(room, null);
  } else if (room.mode === 'pvp' && alivePlayers.length <= 1) {
    const winner = alivePlayers[0] || null;
    endGame(room, winner);
  }
}

function endGame(room, winner) {
  room.state = 'gameover';
  clearInterval(room.tickInterval);
  const scores = Object.values(room.players).map(p => ({
    id: p.socketId, name: p.name, score: p.score || 0, kills: p.pvpKills || 0
  })).sort((a, b) => b.score - a.score);
  io.to(room.id).emit('game:over', {
    winner: winner ? { id: winner.socketId, name: winner.name } : null,
    scores,
    wave: room.wave,
    coopScore: room.score,
  });
}

// ═══════════════════════════════════════════════
// GAME LOOP DEL SERVIDOR
// ═══════════════════════════════════════════════
function startGameLoop(room) {
  room.state = 'playing';
  room.tickInterval = setInterval(() => {
    if (room.state !== 'playing') return;
    tickSpawns(room);
    tickZombies(room);
    tickBullets(room);
    // Drops expirados
    room.drops = room.drops.filter(d => {
      d.life--;
      if (d.life <= 0) { io.to(room.id).emit('drop:expired', { id: d.id }); return false; }
      return true;
    });
    // Broadcast estado a todos
    io.to(room.id).emit('game:state', {
      zombies: room.zombies.map(z => ({ id:z.id, x:z.x, y:z.y, hp:z.hp, maxHp:z.maxHp, angle:z.angle, type:z.type, isBoss:z.isBoss })),
      players: Object.values(room.players).map(p => ({ id:p.socketId, x:p.x, y:p.y, angle:p.angle, hp:p.hp, maxHp:p.maxHp, alive:p.alive, name:p.name, skin:p.skin, score:p.score })),
    });
  }, TICK_RATE);
}

// ═══════════════════════════════════════════════
// SOCKET.IO — eventos del cliente
// ═══════════════════════════════════════════════
io.on('connection', (socket) => {
  console.log(`[+] Conectado: ${socket.id}`);

  // ── Crear sala ──────────────────────────────
  socket.on('room:create', ({ mode, name, skin }) => {
    const room = createRoom(mode, socket.id, name);
    const player = {
      socketId: socket.id, name, skin: skin || 'sk_default',
      x: W/2 - 40, y: H/2, r: 14,
      hp: 100, maxHp: 100, alive: true, invTimer: 0,
      score: 0, pvpKills: 0, angle: 0,
      weapon: 'pistol',
    };
    room.players[socket.id] = player;
    players.set(socket.id, { roomId: room.id });
    socket.join(room.id);
    socket.emit('room:created', { roomId: room.id, mode, playerId: socket.id });
    console.log(`[ROOM] Creada: ${room.id} modo=${mode} host=${name}`);
  });

  // ── Unirse a sala ───────────────────────────
  socket.on('room:join', ({ roomId, name, skin }) => {
    const room = rooms.get(roomId);
    if (!room) { socket.emit('room:error', { msg: 'Sala no encontrada' }); return; }
    if (room.state !== 'lobby') { socket.emit('room:error', { msg: 'La partida ya inició' }); return; }
    if (Object.keys(room.players).length >= room.maxPlayers) { socket.emit('room:error', { msg: 'Sala llena' }); return; }

    const positions = [
      {x:W/2-40,y:H/2},{x:W/2+40,y:H/2},{x:W/2,y:H/2-40},{x:W/2,y:H/2+40}
    ];
    const idx = Object.keys(room.players).length;
    const pos = positions[idx] || { x: W/2, y: H/2 };

    const player = {
      socketId: socket.id, name, skin: skin || 'sk_default',
      x: pos.x, y: pos.y, r: 14,
      hp: 100, maxHp: 100, alive: true, invTimer: 0,
      score: 0, pvpKills: 0, angle: 0,
      weapon: 'pistol',
    };
    room.players[socket.id] = player;
    players.set(socket.id, { roomId });
    socket.join(roomId);

    const playerList = Object.values(room.players).map(p => ({ id:p.socketId, name:p.name, skin:p.skin }));
    socket.emit('room:joined', { roomId, mode: room.mode, playerId: socket.id, players: playerList });
    socket.to(roomId).emit('room:playerJoined', { id: socket.id, name, skin });
    console.log(`[ROOM] ${name} se unió a ${roomId}`);
  });

  // ── Iniciar partida (solo host) ─────────────
  socket.on('room:start', ({ roomId }) => {
    const room = rooms.get(roomId);
    if (!room || room.hostId !== socket.id) return;
    if (Object.keys(room.players).length < 1) return;
    startGameLoop(room);
    io.to(roomId).emit('game:started', {
      players: Object.values(room.players).map(p => ({ id:p.socketId, name:p.name, skin:p.skin, x:p.x, y:p.y })),
      mode: room.mode,
    });
    console.log(`[GAME] Iniciada sala ${roomId}`);
  });

  // ── Movimiento del jugador ──────────────────
  socket.on('player:move', ({ x, y, angle, weapon }) => {
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomId);
    if (!room || room.state !== 'playing') return;
    const p = room.players[socket.id];
    if (!p || !p.alive) return;
    p.x = clamp(x, p.r, W - p.r);
    p.y = clamp(y, p.r, H - p.r);
    p.angle = angle;
    if (weapon) p.weapon = weapon;
  });

  // ── Disparo ─────────────────────────────────
  socket.on('player:shoot', ({ bullets: newBullets }) => {
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomId);
    if (!room || room.state !== 'playing') return;
    const p = room.players[socket.id];
    if (!p || !p.alive) return;
    newBullets.forEach(b => {
      room.bullets.push({
        x: b.x, y: b.y, vx: b.vx, vy: b.vy,
        r: b.r || 3, dmg: b.dmg || 1, type: b.type || 'pistol',
        life: 120, ownerId: socket.id,
      });
    });
    // Reenviar bala a los demás para animación local
    socket.to(meta.roomId).emit('player:shot', { id: socket.id, bullets: newBullets });
  });

  // ── Recoger drop ────────────────────────────
  socket.on('drop:collect', ({ dropId }) => {
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomId);
    if (!room) return;
    const idx = room.drops.findIndex(d => d.id === dropId);
    if (idx === -1) return;
    const drop = room.drops[idx];
    room.drops.splice(idx, 1);
    // Solo el que recoge obtiene las monedas
    socket.emit('drop:collected', { dropId, type: drop.type, val: drop.val });
    io.to(room.id).emit('drop:removed', { dropId });
  });

  // ── Chat en sala ─────────────────────────────
  socket.on('chat:message', ({ msg }) => {
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomId);
    if (!room) return;
    const p = room.players[socket.id];
    if (!p) return;
    const clean = String(msg).slice(0, 80);
    io.to(room.id).emit('chat:message', { from: p.name, msg: clean, ts: Date.now() });
  });

  // ── Desconexión ──────────────────────────────
  socket.on('disconnect', () => {
    console.log(`[-] Desconectado: ${socket.id}`);
    const meta = players.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.roomId);
    if (room) {
      const p = room.players[socket.id];
      const name = p ? p.name : 'Jugador';
      delete room.players[socket.id];
      io.to(room.id).emit('room:playerLeft', { id: socket.id, name });
      // Si no quedan jugadores, limpiar sala
      if (Object.keys(room.players).length === 0) {
        clearInterval(room.tickInterval);
        rooms.delete(room.id);
        console.log(`[ROOM] Sala ${room.id} eliminada (vacía)`);
      } else if (room.hostId === socket.id) {
        // Pasar host al siguiente jugador
        const newHostId = Object.keys(room.players)[0];
        room.hostId = newHostId;
        io.to(newHostId).emit('room:newHost');
      }
      if (room.state === 'playing') checkGameOver(room);
    }
    players.delete(socket.id);
  });
});

// ═══════════════════════════════════════════════
// API REST — estado del servidor
// ═══════════════════════════════════════════════
app.get('/health', (_, res) => res.json({ status: 'ok', rooms: rooms.size, players: players.size }));
app.get('/rooms', (_, res) => {
  const list = [...rooms.values()].map(r => ({
    id: r.id, mode: r.mode, state: r.state,
    players: Object.keys(r.players).length,
    maxPlayers: r.maxPlayers, wave: r.wave,
  }));
  res.json(list);
});

server.listen(PORT, () => console.log(`🧟 Servidor zombie corriendo en puerto ${PORT}`));
