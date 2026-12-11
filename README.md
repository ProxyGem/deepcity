# Deep City Online — сервер

Отдельный Node.js сервер для лобби и обмена игровыми событиями. Three.js, модели,
текстуры, звук и сам сайт остаются на твоём хостинге.

## Локальный запуск

Требуется Node.js 20 или новее.

```bash
cd server
npm install
cp .env.example .env
npm run dev
```

Проверка: `http://localhost:10000/health`.

## Render

Создай **New → Web Service**, подключи GitHub-репозиторий и укажи:

- Runtime: Node
- Root Directory: `server`
- Build Command: `npm install`
- Start Command: `npm start`
- Health Check Path: `/health`
- Instance: Free для тестов; для постоянного онлайна — платный always-on тариф.

Environment:
- `NODE_ENV=production`
- `CLIENT_ORIGIN=https://АДРЕС-ТВОЕГО-САЙТА`

Не задавай `PORT`: Render передаёт его автоматически.

## События Socket.IO

Клиент подключается к `https://ТВОЙ-СЕРВИС.onrender.com`.

### Клиент → сервер
- `player:register` `{ nickname }`
- `lobby:list:request`
- `lobby:create` `{ name, isPrivate, password? }`
- `lobby:join` `{ lobbyId, joinCode?, password? }`
- `lobby:leave`
- `lobby:admin-settings` `{ ownerEnabled, allEnabled }` — только владелец
- `player:position` `{ position:{x,y,z}, rotation:{x,y,z}, inVehicle }`
- `players:list:request`
- `admin:command` `{ command, targetId?, data? }`

### Сервер → клиент
- `player:registered`
- `lobby:list`
- `lobby:joined`
- `players:list` — содержит `sessionSeconds`
- `player:joined`, `player:moved`
- `lobby:admin-settings`
- `game:admin-command`
- `server:error`

## Минимальный пример подключения в браузере

Подключи Socket.IO client (версия 4) в HTML перед своим игровым модулем:

```html
<script src="https://cdn.socket.io/4.8.1/socket.io.min.js"></script>
```

В своём клиентском JS:

```js
const socket = io("https://ТВОЙ-СЕРВИС.onrender.com", {
  transports: ["websocket", "polling"]
});

socket.on("connect", () => {
  socket.emit("player:register", { nickname: playerNickname });
});

socket.on("player:registered", (me) => {
  console.log("Online ID:", me.id);
  socket.emit("lobby:list:request");
});

socket.on("lobby:list", (lobbies) => {
  // Здесь обнови интерфейс списка лобби.
});

socket.on("lobby:joined", ({ lobby, self, isOwner }) => {
  console.log("Вошёл в лобби", lobby.name, "владелец:", isOwner);
});

socket.on("players:list", (players) => {
  // Используй players для списка по клавише Z.
  // sessionSeconds — время в текущей сессии.
});

socket.on("player:moved", (state) => {
  // Найди 3D-персонажа state.id и обнови его позицию/поворот.
});

socket.on("game:admin-command", ({ command, targetId, data }) => {
  // Здесь нужно связать команды с API твоего Three.js проекта.
  // Например: teleport/bring, NPC spawn, vehicle spawn, fly/noclip.
});

socket.on("server:error", ({ message }) => {
  console.warn(message);
});
```

Создать открытое лобби:

```js
socket.emit("lobby:create", {
  name: "Моё лобби",
  isPrivate: false
});
```

Создать закрытое:

```js
socket.emit("lobby:create", {
  name: "Закрытая сессия",
  isPrivate: true,
  password: "my-secret-password"
});
```

Владелец включает админку себе или всем:

```js
socket.emit("lobby:admin-settings", {
  ownerEnabled: true,
  allEnabled: false
});
```

Отправлять позицию примерно 10–12 раз в секунду, не каждый кадр:

```js
socket.emit("player:position", {
  position: { x: player.position.x, y: player.position.y, z: player.position.z },
  rotation: { x: player.rotation.x, y: player.rotation.y, z: player.rotation.z },
  inVehicle: false
});
```

## Важные ограничения первой версии

- Состояние лобби хранится в памяти и пропадёт после перезапуска сервиса.
- Это стартовый прототип без аккаунтов и постоянной базы данных.
- Для production нужно хешировать пароли, добавить авторизацию аккаунтов,
  лимиты запросов, проверку владения игровыми объектами и persistent storage.
- Сервер рассылает разрешённые админ-команды, но реальные эффекты в Three.js
  должны быть реализованы в клиентском коде игры.
- Для настоящей защиты от читов критические игровые действия должны проверяться
  сервером; доверять координатам от клиента без валидации нельзя.
