import express from "express";
import http from "node:http";
import { Server } from "socket.io";
import { randomBytes, randomInt } from "node:crypto";

const PORT = Number(process.env.PORT || 10000);
const app = express();
app.use(express.json({ limit: "64kb" }));

const server = http.createServer(app);
const io = new Server(server, {
  // Игра подключается напрямую; список CLIENT_ORIGIN не требуется.
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  },
  transports: ["websocket", "polling"]
});

// Prototype state is kept in memory. It is cleared when this Render service restarts.
const lobbies = new Map();
const socketToLobby = new Map();
const MAX_PLAYERS_PER_LOBBY = 32;
const POSITION_RATE_MS = 80; // max ~12.5 updates/sec per player
const MAX_NAME_LENGTH = 24;

const now = () => Date.now();
const cleanText = (value, max = 40) =>
  String(value ?? "").replace(/[<>]/g, "").trim().slice(0, max);
const makeId = (bytes = 9) => randomBytes(bytes).toString("base64url");
const makeJoinCode = () => String(randomInt(100000, 1000000));

function publicLobby(lobby) {
  return {
    id: lobby.id,
    name: lobby.name,
    isPrivate: lobby.isPrivate,
    joinCode: lobby.joinCode,
    playerCount: lobby.players.size,
    maxPlayers: MAX_PLAYERS_PER_LOBBY,
    createdAt: lobby.createdAt,
    adminForAll: lobby.adminForAll
  };
}

function publicPlayer(player) {
  return {
    id: player.id,
    nickname: player.nickname,
    joinedAt: player.joinedAt,
    sessionSeconds: Math.max(0, Math.floor((now() - player.joinedAt) / 1000)),
    position: player.position,
    rotation: player.rotation,
    inVehicle: player.inVehicle,
    vehicleId: player.vehicleId || null,
    vehicleInstanceId: player.vehicleInstanceId || null,
    vehicleRole: player.vehicleRole || null,
    vehicleDriverId: player.vehicleDriverId || null,
    moving: Boolean(player.moving),
    isAdmin: Boolean(player.isOwner || player.admin)
  };
}

function emitLobbyList() {
  const list = [...lobbies.values()]
    .map(publicLobby)
    .sort((a, b) => b.playerCount - a.playerCount);
  io.emit("lobby:list", list);
}

function emitPlayerList(lobby) {
  io.to(lobby.id).emit("players:list", [...lobby.players.values()].map(publicPlayer));
}

function emitWorldPlayers(lobby) {
  if (!lobby?.ownerSocketId) return;
  const players = [...lobby.players.values()].map(player => ({
    id: player.id,
    position: player.position,
    inVehicle: Boolean(player.inVehicle),
    vehicleId: player.vehicleId || null,
    vehicleInstanceId: player.vehicleInstanceId || null,
    vehicleRole: player.vehicleRole || null,
    vehicleDriverId: player.vehicleDriverId || null
  }));
  io.to(lobby.ownerSocketId).emit("world:players", players);
}

function getMembership(socket) {
  const lobbyId = socketToLobby.get(socket.id);
  if (!lobbyId) return null;
  const lobby = lobbies.get(lobbyId);
  if (!lobby) return null;
  const player = lobby.players.get(socket.id);
  if (!player) return null;
  return { lobby, player };
}

function canUseAdmin(lobby, player) {
  if (player.isOwner) return lobby.ownerAdminEnabled || lobby.adminForAll;
  return lobby.adminForAll || lobby.adminIds.has(player.id);
}

function leaveLobby(socket) {
  const membership = getMembership(socket);
  if (!membership) return;

  const { lobby, player } = membership;
  lobby.players.delete(socket.id);
  socketToLobby.delete(socket.id);
  socket.leave(lobby.id);

  if (lobby.players.size === 0) {
    lobbies.delete(lobby.id);
  } else {
    if (player.isOwner) {
      // Transfer ownership to the earliest connected remaining player.
      const nextOwner = [...lobby.players.values()]
        .sort((a, b) => a.joinedAt - b.joinedAt)[0];
      nextOwner.isOwner = true;
      lobby.ownerSocketId = nextOwner.id;
      lobby.ownerAdminEnabled = false;
      lobby.adminForAll = false;
      lobby.adminIds.clear();
      io.to(lobby.id).emit("lobby:owner-changed", {
        ownerId: nextOwner.id,
        nickname: nextOwner.nickname
      });
      io.to(nextOwner.id).emit("world:snapshot", lobby.worldSnapshot || { npcs: [], traffic: [] });
      emitWorldPlayers(lobby);
    }
    emitPlayerList(lobby);
  }
  emitLobbyList();
}

function safeVector(value, maxAbs = 100000) {
  if (!value || typeof value !== "object") return null;
  const x = Number(value.x), y = Number(value.y), z = Number(value.z);
  if (![x, y, z].every(Number.isFinite)) return null;
  if ([x, y, z].some((n) => Math.abs(n) > maxAbs)) return null;
  return { x, y, z };
}

function sendError(socket, message) {
  socket.emit("server:error", { message });
}

app.get("/", (_req, res) => {
  res.json({
    name: "Deep City Online Server",
    status: "online",
    endpoints: ["/health", "/api/lobbies"],
    realtime: "Socket.IO"
  });
});

app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true, service: "deep-city-online", time: new Date().toISOString() });
});

app.get("/api/lobbies", (_req, res) => {
  res.json([...lobbies.values()].map(publicLobby));
});

io.on("connection", (socket) => {
  socket.emit("lobby:list", [...lobbies.values()].map(publicLobby));

  socket.on("player:register", (payload = {}) => {
    const nickname = cleanText(payload.nickname, MAX_NAME_LENGTH);
    if (nickname.length < 2) {
      return sendError(socket, "Ник должен содержать минимум 2 символа.");
    }
    socket.data.nickname = nickname;
    socket.data.playerToken = makeId(18);
    socket.emit("player:registered", {
      id: socket.id,
      nickname,
      playerToken: socket.data.playerToken
    });
  });

  socket.on("lobby:list:request", () => {
    socket.emit("lobby:list", [...lobbies.values()].map(publicLobby));
  });

  socket.on("lobby:create", (payload = {}) => {
    if (!socket.data.nickname) return sendError(socket, "Сначала зарегистрируй ник.");
    if (getMembership(socket)) leaveLobby(socket);

    const name = cleanText(payload.name, 40);
    const password = String(payload.password ?? "");
    const isPrivate = Boolean(payload.isPrivate);

    if (name.length < 3) return sendError(socket, "Название лобби должно быть не короче 3 символов.");
    if (isPrivate && password.length < 4) {
      return sendError(socket, "Для закрытого лобби задай пароль минимум из 4 символов.");
    }

    const id = makeId(12);
    const joinCode = makeJoinCode();
    const lobby = {
      id, name, joinCode, isPrivate,
      // Prototype only: use a password hash + persistent database for production.
      password: isPrivate ? password : null,
      createdAt: now(),
      players: new Map(),
      ownerSocketId: socket.id,
      ownerAdminEnabled: false,
      adminForAll: false,
      adminIds: new Set(),
      trafficOverrides: new Map(),
      worldSnapshot: { npcs: [], traffic: [] },
      lastWorldPublishAt: 0
    };
    lobbies.set(id, lobby);

    const player = {
      id: socket.id,
      nickname: socket.data.nickname,
      joinedAt: now(),
      isOwner: true,
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      inVehicle: false,
      vehicleId: null,
      vehicleInstanceId: null,
      vehicleRole: null,
      vehicleDriverId: null,
      moving: false,
      admin: false,
      lastPositionUpdate: 0
    };
    lobby.players.set(socket.id, player);
    socketToLobby.set(socket.id, id);
    socket.join(id);

    socket.emit("lobby:joined", {
      lobby: publicLobby(lobby),
      self: publicPlayer(player),
      isOwner: true,
      adminSettings: { ownerEnabled: lobby.ownerAdminEnabled, allEnabled: lobby.adminForAll }
    });
    emitPlayerList(lobby);
    emitWorldPlayers(lobby);
    emitLobbyList();
  });

  socket.on("lobby:join", (payload = {}) => {
    if (!socket.data.nickname) return sendError(socket, "Сначала зарегистрируй ник.");
    if (getMembership(socket)) leaveLobby(socket);

    const lobby = lobbies.get(String(payload.lobbyId ?? ""));
    if (!lobby) return sendError(socket, "Лобби не найдено.");
    if (lobby.players.size >= MAX_PLAYERS_PER_LOBBY) {
      return sendError(socket, "В лобби нет свободных мест.");
    }
    if (lobby.isPrivate) {
      const codeOk = String(payload.joinCode ?? "") === lobby.joinCode;
      const passwordOk = String(payload.password ?? "") === lobby.password;
      if (!codeOk || !passwordOk) return sendError(socket, "Неверный код или пароль лобби.");
    }

    const player = {
      id: socket.id,
      nickname: socket.data.nickname,
      joinedAt: now(),
      isOwner: false,
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      inVehicle: false,
      vehicleId: null,
      vehicleInstanceId: null,
      vehicleRole: null,
      vehicleDriverId: null,
      moving: false,
      admin: false,
      lastPositionUpdate: 0
    };
    lobby.players.set(socket.id, player);
    socketToLobby.set(socket.id, lobby.id);
    socket.join(lobby.id);

    socket.emit("lobby:joined", {
      lobby: publicLobby(lobby),
      self: publicPlayer(player),
      isOwner: false,
      adminSettings: { ownerEnabled: lobby.ownerAdminEnabled, allEnabled: lobby.adminForAll }
    });
    emitPlayerList(lobby);
    emitWorldPlayers(lobby);
    socket.emit("world:snapshot", lobby.worldSnapshot || { npcs: [], traffic: [] });
    emitLobbyList();
    socket.to(lobby.id).emit("player:joined", publicPlayer(player));
  });

  socket.on("lobby:leave", () => leaveLobby(socket));

  socket.on("lobby:admin-settings", (payload = {}) => {
    const membership = getMembership(socket);
    if (!membership || !membership.player.isOwner) {
      return sendError(socket, "Только владелец лобби может менять настройки админки.");
    }
    membership.lobby.ownerAdminEnabled = Boolean(payload.ownerEnabled);
    membership.lobby.adminForAll = Boolean(payload.allEnabled);
    io.to(membership.lobby.id).emit("lobby:admin-settings", {
      ownerEnabled: membership.lobby.ownerAdminEnabled,
      allEnabled: membership.lobby.adminForAll
    });
    emitLobbyList();
  });

  socket.on("vehicle:request-eject", (payload = {}) => {
    const membership = getMembership(socket);
    if (!membership) return sendError(socket, "Ты не находишься в лобби.");
    const targetId = String(payload.targetId ?? "");
    const target = membership.lobby.players.get(targetId);
    if (!target || target.id === membership.player.id || !target.inVehicle) {
      return sendError(socket, "Водитель не найден или уже вышел из машины.");
    }
    // The target client performs the actual local vehicle exit; it remains authoritative
    // for its vehicle physics and then broadcasts its updated on-foot state.
    io.to(target.id).emit("game:vehicle-eject", { requestedBy: membership.player.id });
    socket.emit("vehicle:eject-requested", { targetId });
  });

  socket.on("world:publish", (payload = {}) => {
    const membership = getMembership(socket);
    if (!membership) return;
    const { lobby, player } = membership;
    if (!player.isOwner) return;
    if (now() - lobby.lastWorldPublishAt < 150) return;
    const npcs = Array.isArray(payload.npcs) ? payload.npcs.slice(0, 80) : [];
    const cleanNpcs = [];
    for (const npc of npcs) {
      const position = safeVector(npc?.position, 100000);
      if (!position || typeof npc?.id !== "string") continue;
      cleanNpcs.push({
        id: npc.id.slice(0, 80),
        definitionId: cleanText(npc.definitionId, 80) || null,
        position,
        yaw: Number.isFinite(Number(npc.yaw)) ? Number(npc.yaw) : 0,
        animation: ["idle", "walk", "run"].includes(npc.animation) ? npc.animation : "idle",
        dead: Boolean(npc.dead)
      });
    }
    const rawTraffic = Array.isArray(payload.traffic) ? payload.traffic.slice(0, 100) : [];
    const cleanTraffic = [];
    for (const vehicle of rawTraffic) {
      const position = safeVector(vehicle?.position, 100000);
      const id = typeof vehicle?.id === "string" ? vehicle.id.slice(0, 80) : "";
      const definitionId = cleanText(vehicle?.definitionId, 100);
      if (!id || !definitionId || !position) continue;
      const yaw = Number(vehicle.yaw);
      const speed = Number(vehicle.speed);
      const paintColor = Number(vehicle.paintColor);
      cleanTraffic.push({
        id,
        definitionId,
        laneId: cleanText(vehicle.laneId, 100) || null,
        position,
        yaw: Number.isFinite(yaw) ? Math.max(-1000, Math.min(1000, yaw)) : 0,
        speed: Number.isFinite(speed) ? Math.max(0, Math.min(100, speed)) : 0,
        state: ["traffic", "crashed", "resisting", "player", "abandoned"].includes(vehicle.state) ? vehicle.state : "traffic",
        paintColor: Number.isFinite(paintColor) ? Math.max(0, Math.min(0xffffff, Math.floor(paintColor))) : 0xffffff,
        driverDefinitionId: cleanText(vehicle.driverDefinitionId, 100) || null,
        passengerDefinitionId: cleanText(vehicle.passengerDefinitionId, 100) || null
      });
    }
    lobby.worldSnapshot = { npcs: cleanNpcs, traffic: cleanTraffic, updatedAt: now() };
    lobby.lastWorldPublishAt = now();
    socket.to(lobby.id).emit("world:snapshot", lobby.worldSnapshot);
  });

  socket.on("player:position", (payload = {}) => {
    const membership = getMembership(socket);
    if (!membership) return;
    const { lobby, player } = membership;
    if (now() - player.lastPositionUpdate < POSITION_RATE_MS) return;

    const wasDriverInVehicle = player.inVehicle && player.vehicleRole === "driver";
    const position = safeVector(payload.position);
    const rotation = safeVector(payload.rotation, Math.PI * 1000);
    if (!position || !rotation) return;

    player.position = position;
    player.rotation = rotation;
    player.inVehicle = Boolean(payload.inVehicle);
    player.vehicleId = player.inVehicle ? (cleanText(payload.vehicleId, 120) || null) : null;
    player.vehicleInstanceId = player.inVehicle ? (cleanText(payload.vehicleInstanceId, 160) || null) : null;
    const requestedRole = String(payload.vehicleRole || '');
    player.vehicleRole = player.inVehicle && (requestedRole === 'driver' || requestedRole === 'passenger') ? requestedRole : null;
    const requestedDriver = player.inVehicle ? String(payload.vehicleDriverId || '') : '';
    player.vehicleDriverId = requestedDriver && lobby.players.has(requestedDriver) ? requestedDriver : (player.vehicleRole === 'driver' ? player.id : null);
    // A passenger must reference a live driver who is currently marked as driving.
    if (player.vehicleRole === 'passenger') {
      const driver = lobby.players.get(player.vehicleDriverId);
      if (!driver || !driver.inVehicle || driver.vehicleRole === 'passenger') {
        player.inVehicle = false;
        player.vehicleId = null;
        player.vehicleInstanceId = null;
        player.vehicleRole = null;
        player.vehicleDriverId = null;
      } else {
        player.vehicleId = driver.vehicleId;
        player.vehicleInstanceId = driver.vehicleInstanceId;
        player.position = { ...driver.position };
        player.rotation = { ...driver.rotation };
      }
    }
    player.moving = Boolean(payload.moving);
    player.lastPositionUpdate = now();

    if (wasDriverInVehicle && !player.inVehicle) {
      for (const passenger of lobby.players.values()) {
        if (passenger.vehicleRole !== "passenger" || passenger.vehicleDriverId !== player.id) continue;
        passenger.inVehicle = false;
        passenger.vehicleId = null;
        passenger.vehicleInstanceId = null;
        passenger.vehicleRole = null;
        passenger.vehicleDriverId = null;
        passenger.position = { x: player.position.x + 0.06, y: player.position.y, z: player.position.z + 0.06 };
        passenger.rotation = { ...player.rotation };
        io.to(passenger.id).emit("player:moved", {
          id: passenger.id, position: passenger.position, rotation: passenger.rotation,
          inVehicle: false, vehicleId: null, vehicleInstanceId: null,
          vehicleRole: null, vehicleDriverId: null, moving: false
        });
      }
    }

    emitWorldPlayers(lobby);
    socket.to(lobby.id).emit("player:moved", {
      id: player.id,
      position,
      rotation,
      inVehicle: player.inVehicle,
      vehicleId: player.vehicleId,
      vehicleInstanceId: player.vehicleInstanceId,
      vehicleRole: player.vehicleRole,
      vehicleDriverId: player.vehicleDriverId,
      moving: player.moving,
      isAdmin: Boolean(player.isOwner || player.admin)
    });
  });

  socket.on("player:collision-check", () => {
    const membership = getMembership(socket);
    if (!membership || !membership.player.inVehicle) return;
    const { lobby, player } = membership;
    if (now() - (player.lastCollisionAt || 0) < 220) return;
    player.lastCollisionAt = now();
    for (const other of lobby.players.values()) {
      if (other.id === player.id || other.inVehicle) continue;
      const dx = other.position.x - player.position.x;
      const dz = other.position.z - player.position.z;
      const distance = Math.hypot(dx, dz);
      if (distance > 0.34) continue;
      const length = Math.max(distance, 0.001);
      io.to(other.id).emit("game:player-knockback", {
        x: dx / length, z: dz / length, strength: 0.22
      });
    }
  });

  socket.on("vehicle:request-eject", (payload = {}) => {
    const membership = getMembership(socket);
    if (!membership) return;
    const target = membership.lobby.players.get(String(payload.targetId || ""));
    if (!target || target.id === socket.id || !target.inVehicle) return;
    io.to(target.id).emit("game:vehicle-eject", { requesterId: socket.id });
  });

  socket.on("players:list:request", () => {
    const membership = getMembership(socket);
    if (membership) emitPlayerList(membership.lobby);
  });

  socket.on("admin:command", (payload = {}) => {
    const membership = getMembership(socket);
    if (!membership) return sendError(socket, "Ты не находишься в лобби.");
    const { lobby, player } = membership;
    if (!canUseAdmin(lobby, player)) return sendError(socket, "Админ-панель выключена или у тебя нет прав.");

    const allowed = new Set([
      "teleport", "bring", "kick", "kill", "respawn", "fly", "noclip",
      "reload", "resetall", "spawnNPC", "spawnVehicle", "traffic:update", "addadmin"
    ]);
    const command = String(payload.command ?? "");
    if (!allowed.has(command)) return sendError(socket, "Неизвестная админ-команда.");
    const targetId = String(payload.targetId ?? "");
    const target = targetId ? lobby.players.get(targetId) : null;
    if (["teleport", "bring", "kick", "kill", "respawn", "addadmin"].includes(command) && !target)
      return sendError(socket, "Игрок-цель не найден.");
    if (command === "kick" && target?.isOwner) return sendError(socket, "Нельзя исключить владельца лобби.");
    const data = payload.data && typeof payload.data === "object" ? payload.data : {};

    if (command === "addadmin") {
      if (!player.isOwner) return sendError(socket, "Выдавать админку может только создатель лобби.");
      if (target.isOwner) return sendError(socket, "Создатель уже имеет права администратора.");
      target.admin = true;
      lobby.adminIds.add(target.id);
      io.to(target.id).emit("game:admin-command", { command, from: { id: player.id, nickname: player.nickname }, targetId: target.id, data: {} });
      emitPlayerList(lobby);
      socket.emit("admin:command:accepted", { command, targetId: target.id });
      return;
    }

    const event = { command, from: { id: player.id, nickname: player.nickname },
      targetId: target?.id ?? null, data };
    if (command === "kick") {
      io.to(target.id).emit("game:admin-command", event);
      const targetSocket = io.sockets.sockets.get(target.id);
      if (targetSocket) {
        targetSocket.emit("server:error", { message: "Тебя исключили из лобби." });
        leaveLobby(targetSocket);
      }
      return;
    }
    if (command === "teleport") {
      socket.emit("game:admin-command", { ...event, data: { ...data, position: target.position } });
    } else if (command === "bring") {
      io.to(target.id).emit("game:admin-command", { ...event, data: { ...data, position: player.position } });
    } else if (["kill", "respawn"].includes(command)) {
      io.to(target.id).emit("game:admin-command", event);
    } else if (["fly", "noclip", "reload", "resetall"].includes(command)) {
      socket.emit("game:admin-command", event);
    } else {
      io.to(lobby.id).emit("game:admin-command", event);
    }
    socket.emit("admin:command:accepted", { command, targetId: target?.id ?? null });
  });
  socket.on("disconnect", () => leaveLobby(socket));
});

setInterval(() => {
  // Refresh session durations on connected clients.
  for (const lobby of lobbies.values()) emitPlayerList(lobby);
}, 15000).unref();

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Deep City Online listening on port ${PORT}`);
});
