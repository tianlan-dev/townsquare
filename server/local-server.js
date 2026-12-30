const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");

const express = require("express");
const { pinyin } = require("pinyin-pro");
const WebSocket = require("ws");

const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const publicDir = path.join(rootDir, "public");
const dataDir = path.join(rootDir, "local-data");
const avatarDir = path.join(dataDir, "avatars");
const logsDir = path.join(dataDir, "logs");
const playerAccessLogPath = path.join(logsDir, "player-access.log");
const roomAccessLogPath = path.join(logsDir, "room-access.log");
// 访问日志按大小轮转：超过 LOG_MAX_BYTES 时改名为 .1、.2……，最多保留 LOG_KEEP_FILES 份旧文件。
const LOG_MAX_BYTES = envPositiveInteger("LOG_MAX_BYTES", 5 * 1024 * 1024);
const LOG_KEEP_FILES = envPositiveInteger("LOG_KEEP_FILES", 3);
if (!process.env.PORT) {
  throw new Error("PORT environment variable is required.");
}

const port = Number(process.env.PORT);
const host = process.env.HOST || "0.0.0.0";

fs.mkdirSync(avatarDir, { recursive: true });
fs.mkdirSync(logsDir, { recursive: true });
fs.closeSync(fs.openSync(playerAccessLogPath, "a"));
fs.closeSync(fs.openSync(roomAccessLogPath, "a"));

function removeAvatarFile(filePath) {
  try {
    const stats = fs.statSync(filePath);
    if (stats.isFile()) fs.unlinkSync(filePath);
  } catch (e) {
    // Ignore missing or locked files; avatar cleanup is best-effort.
  }
}

function clearAvatarDirectory() {
  try {
    fs.readdirSync(avatarDir).forEach((file) => {
      removeAvatarFile(path.join(avatarDir, file));
    });
  } catch (e) {
    // Ignore cleanup failures so the game server can still start.
  }
}

function clearPlayerAvatar(playerId) {
  const safeId = safePlayerId(playerId);
  if (!safeId) return;
  ["webp", "png", "jpg", "jpeg"].forEach((ext) => {
    removeAvatarFile(path.join(avatarDir, `${safeId}.${ext}`));
  });
}

function msUntilNextAvatarCleanup(now = new Date()) {
  const next = new Date(now);
  next.setHours(4, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

function scheduleAvatarCleanup() {
  setTimeout(() => {
    clearAvatarDirectory();
    scheduleAvatarCleanup();
  }, msUntilNextAvatarCleanup());
}

clearAvatarDirectory();
scheduleAvatarCleanup();

const app = express();
app.disable("x-powered-by");
// 应用不使用查询参数，关闭 qs 解析，减少攻击面。
app.set("query parser", false);
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  next();
});
const staticRoot = fs.existsSync(path.join(distDir, "index.html"))
  ? distDir
  : publicDir;
const publicScriptsDir = path.join(publicDir, "scripts");
const staticScriptsDir = path.join(staticRoot, "scripts");
const scriptsDir = fs.existsSync(publicScriptsDir)
  ? publicScriptsDir
  : staticScriptsDir;

function sendServiceUnavailable(res) {
  res.status(503).set("Retry-After", "5").type("html").send(`<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>城镇广场正在准备中</title>
    <style>
      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        background: #080a0d;
        color: #fff;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      main {
        max-width: 28rem;
        padding: 1.5rem;
        text-align: center;
        line-height: 1.6;
      }
    </style>
  </head>
  <body>
    <main>
      <h1>城镇广场正在准备中</h1>
      <p>应用正在启动或更新，请稍后刷新页面。</p>
    </main>
  </body>
</html>`);
}

function sendIndex(req, res, next) {
  const indexPath = path.join(staticRoot, "index.html");
  fs.access(indexPath, fs.constants.R_OK, (err) => {
    if (err) {
      sendServiceUnavailable(res);
      return;
    }
    res.set("Cache-Control", "no-cache");
    res.sendFile(indexPath, (sendErr) => {
      if (!sendErr) return;
      if (sendErr.code === "ENOENT" || sendErr.code === "EISDIR") {
        sendServiceUnavailable(res);
        return;
      }
      next(sendErr);
    });
  });
}

function scriptAssetUrl(value, scriptUrl) {
  if (!value || typeof value !== "string") return "";
  if (value.startsWith("data:") || value.startsWith("blob:")) return value;
  try {
    const parsed = new URL(value, `http://townsquare.local${scriptUrl}`);
    if (parsed.origin === "http://townsquare.local") {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
    return parsed.href;
  } catch (e) {
    return "";
  }
}

function normalizeScriptText(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function scriptNameData(name) {
  const phoneticName = normalizeScriptText(
    pinyin(name, { toneType: "none", type: "array" }).join(" "),
  );
  const initials = normalizeScriptText(
    pinyin(name, {
      pattern: "first",
      toneType: "none",
      type: "array",
    }).join(""),
  ).replace(/[^a-z]/g, "");
  const initialMatch = phoneticName.match(/[a-z]/);

  return {
    pinyin: phoneticName,
    initials,
    initial: initialMatch ? initialMatch[0].toUpperCase() : "",
  };
}

let scriptCatalogCache = null;

function listScripts() {
  if (scriptCatalogCache) return scriptCatalogCache;
  if (!fs.existsSync(scriptsDir)) return [];
  const scripts = fs
    .readdirSync(scriptsDir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => {
      try {
        const scriptFilePath = path.join(scriptsDir, file);
        const script = JSON.parse(fs.readFileSync(scriptFilePath, "utf8"));
        const meta = Array.isArray(script)
          ? script.find((item) => item && item.id === "_meta") || {}
          : {};
        if (!Array.isArray(script) || !meta.id) return null;
        const url = `/scripts/${file}`;
        const name = meta.name || file.replace(/\.json$/, "");
        return {
          name,
          url,
          logo: scriptAssetUrl(meta.logo, url),
          version: meta.version || "",
          author: meta.author || "",
          tags: Array.isArray(meta.tags) ? meta.tags : [],
          issue: meta.issue || "",
          ...scriptNameData(name),
        };
      } catch (e) {
        return null;
      }
    })
    .filter(Boolean);
  scriptCatalogCache = scripts;
  return scriptCatalogCache;
}

function setStaticCacheHeaders(res, filePath) {
  if (/\.(?:html|js|css)$/i.test(filePath)) {
    res.setHeader("Cache-Control", "no-cache");
  }
}

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

app.get("/scripts", (req, res) => {
  res.json(listScripts());
});

app.use("/avatars", express.static(avatarDir, { fallthrough: true }));
app.use(
  "/avatars",
  express.static(path.join(staticRoot, "avatars"), { fallthrough: true }),
);
app.use(
  "/backgrounds",
  express.static(path.join(staticRoot, "backgrounds"), { fallthrough: true }),
);
app.use(
  "/backgrounds",
  express.static(path.join(publicDir, "backgrounds"), { fallthrough: true }),
);
app.use("/scripts", express.static(publicScriptsDir, { fallthrough: true }));
app.use(
  express.static(staticRoot, {
    setHeaders: setStaticCacheHeaders,
  }),
);
app.get("*", sendIndex);
app.use((err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  sendServiceUnavailable(res);
});

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const RATE_LIMITED_REASON = "rateLimited";
const WS_MAX_PAYLOAD_BYTES = envPositiveInteger(
  "WS_MAX_PAYLOAD_BYTES",
  512 * 1024,
);
const LOBBY_MAX_PAYLOAD_BYTES = envPositiveInteger(
  "LOBBY_MAX_PAYLOAD_BYTES",
  16 * 1024,
);
const INVALID_MESSAGE_LIMIT = envPositiveInteger("INVALID_MESSAGE_LIMIT", 5);
const RATE_LIMIT_STRIKE_LIMIT = 3;
const MAX_SEAT_INDEX = 30;
const MAX_HOST_SNAPSHOT_BYTES = envPositiveInteger(
  "MAX_HOST_SNAPSHOT_BYTES",
  384 * 1024,
);
const MAX_PENDING_DELIVERIES_PER_PLAYER = 50;
const VALID_DELIVERY_KINDS = new Set([
  "role",
  "type",
  "evilInfo",
  "bluff",
  "grimoire",
  "avatar",
  "message",
]);
const MAX_PRONOUNS_CHARS = 40;
const MAX_PASSWORD_CHARS = 128;
const MAX_PLAYER_REPLY_CHARS = 100;
const MAX_REPLY_QUOTA = 5;
const ADMIN_TAKEOVER_CODE = String(process.env.ADMIN_TAKEOVER_CODE || "")
  .trim()
  .slice(0, 128);
const MAX_AVATAR_BYTES = envPositiveInteger("MAX_AVATAR_BYTES", 256 * 1024);
const MAX_AVATAR_DIR_BYTES = envPositiveInteger(
  "MAX_AVATAR_DIR_BYTES",
  200 * 1024 * 1024,
);
const MAX_AVATAR_BASE64_CHARS = Math.ceil(MAX_AVATAR_BYTES / 3) * 4;
const MAX_AVATAR_DATA_URL_CHARS = envPositiveInteger(
  "MAX_AVATAR_DATA_URL_CHARS",
  MAX_AVATAR_BASE64_CHARS + 64,
);
const RATE_LIMIT_WS_UPGRADE_PER_MINUTE = envPositiveInteger(
  "RATE_LIMIT_WS_UPGRADE_PER_MINUTE",
  60,
);
const RATE_LIMIT_WS_CONNECTIONS_PER_IP = envPositiveInteger(
  "RATE_LIMIT_WS_CONNECTIONS_PER_IP",
  100,
);
const RATE_LIMIT_LOBBY_MESSAGES_PER_SOCKET_PER_MINUTE = envPositiveInteger(
  "RATE_LIMIT_LOBBY_MESSAGES_PER_SOCKET_PER_MINUTE",
  120,
);
const RATE_LIMIT_LOBBY_MESSAGES_PER_IP_PER_MINUTE = envPositiveInteger(
  "RATE_LIMIT_LOBBY_MESSAGES_PER_IP_PER_MINUTE",
  600,
);
const RATE_LIMIT_SESSION_MESSAGES_PER_SOCKET_PER_MINUTE = envPositiveInteger(
  "RATE_LIMIT_SESSION_MESSAGES_PER_SOCKET_PER_MINUTE",
  240,
);
const RATE_LIMIT_HOST_SESSION_MESSAGES_PER_SOCKET_PER_MINUTE =
  envPositiveInteger(
    "RATE_LIMIT_HOST_SESSION_MESSAGES_PER_SOCKET_PER_MINUTE",
    1200,
  );
const RATE_LIMIT_SESSION_MESSAGES_PER_IP_PER_MINUTE = envPositiveInteger(
  "RATE_LIMIT_SESSION_MESSAGES_PER_IP_PER_MINUTE",
  3600,
);
const RATE_LIMIT_IDENTIFY_PLAYER_PER_HOUR = envPositiveInteger(
  "RATE_LIMIT_IDENTIFY_PLAYER_PER_HOUR",
  60,
);
const RATE_LIMIT_CREATE_ROOM_PER_MINUTE = envPositiveInteger(
  "RATE_LIMIT_CREATE_ROOM_PER_MINUTE",
  3,
);
const RATE_LIMIT_CREATE_ROOM_PER_HOUR = envPositiveInteger(
  "RATE_LIMIT_CREATE_ROOM_PER_HOUR",
  12,
);
const RATE_LIMIT_JOIN_ROOM_PER_MINUTE = envPositiveInteger(
  "RATE_LIMIT_JOIN_ROOM_PER_MINUTE",
  120,
);
const RATE_LIMIT_JOIN_PASSWORD_FAILS = envPositiveInteger(
  "RATE_LIMIT_JOIN_PASSWORD_FAILS",
  10,
);
const RATE_LIMIT_JOIN_PASSWORD_WINDOW_MS = envPositiveInteger(
  "RATE_LIMIT_JOIN_PASSWORD_WINDOW_MS",
  5 * MINUTE_MS,
);
const RATE_LIMIT_TAKEOVER_FAILS = envPositiveInteger(
  "RATE_LIMIT_TAKEOVER_FAILS",
  5,
);
const RATE_LIMIT_TAKEOVER_WINDOW_MS = envPositiveInteger(
  "RATE_LIMIT_TAKEOVER_WINDOW_MS",
  10 * MINUTE_MS,
);
const RATE_LIMIT_TAKEOVER_FAILS_PER_IP = envPositiveInteger(
  "RATE_LIMIT_TAKEOVER_FAILS_PER_IP",
  5,
);
const RATE_LIMIT_TAKEOVER_IP_WINDOW_MS = envPositiveInteger(
  "RATE_LIMIT_TAKEOVER_IP_WINDOW_MS",
  HOUR_MS,
);
const RATE_LIMIT_TAKEOVER_FAILS_PER_IP_PER_DAY = envPositiveInteger(
  "RATE_LIMIT_TAKEOVER_FAILS_PER_IP_PER_DAY",
  10,
);
const RATE_LIMIT_TAKEOVER_IP_DAY_WINDOW_MS = envPositiveInteger(
  "RATE_LIMIT_TAKEOVER_IP_DAY_WINDOW_MS",
  24 * HOUR_MS,
);
const RATE_LIMIT_ADMIN_TAKEOVER_FAILS_PER_IP = envPositiveInteger(
  "RATE_LIMIT_ADMIN_TAKEOVER_FAILS_PER_IP",
  3,
);
const RATE_LIMIT_ADMIN_TAKEOVER_IP_WINDOW_MS = envPositiveInteger(
  "RATE_LIMIT_ADMIN_TAKEOVER_IP_WINDOW_MS",
  24 * HOUR_MS,
);
const RATE_LIMIT_REFRESH_ROOMS_LIVE_PER_SOCKET_PER_MINUTE = envPositiveInteger(
  "RATE_LIMIT_REFRESH_ROOMS_LIVE_PER_SOCKET_PER_MINUTE",
  10,
);
const RATE_LIMIT_REFRESH_ROOMS_LIVE_PER_IP_PER_MINUTE = envPositiveInteger(
  "RATE_LIMIT_REFRESH_ROOMS_LIVE_PER_IP_PER_MINUTE",
  30,
);
const RATE_LIMIT_AVATAR_UPLOADS_PER_PLAYER_PER_10_MIN = envPositiveInteger(
  "RATE_LIMIT_AVATAR_UPLOADS_PER_PLAYER_PER_10_MIN",
  10,
);
const RATE_LIMIT_AVATAR_UPLOADS_PER_IP_PER_HOUR = envPositiveInteger(
  "RATE_LIMIT_AVATAR_UPLOADS_PER_IP_PER_HOUR",
  60,
);

const server = http.createServer(app);
const wss = new WebSocket.Server({
  noServer: true,
  maxPayload: WS_MAX_PAYLOAD_BYTES,
});
// 大厅连接无需登录，单独用更小的消息上限，超限由 ws 直接断开。
const lobbyWss = new WebSocket.Server({
  noServer: true,
  maxPayload: LOBBY_MAX_PAYLOAD_BYTES,
});
const players = new Map();
const rooms = new Map();
const lobbies = new Set();
const usedRoomCodes = new Map();
const rateLimitBuckets = new Map();
const activeConnectionsByIp = new Map();
let socketSequence = 0;
const ROOM_CODE_MAX = 999999;
const USED_ROOM_CODE_TTL_MS =
  Number(process.env.USED_ROOM_CODE_TTL_MS) || 24 * 60 * 60 * 1000;
const WS_HEARTBEAT_INTERVAL_MS = envPositiveInteger(
  "WS_HEARTBEAT_INTERVAL_MS",
  25 * SECOND_MS,
);
const PLAYER_HEARTBEAT_TTL_MS = envPositiveInteger(
  "PLAYER_HEARTBEAT_TTL_MS",
  8 * HOUR_MS,
);
const EMPTY_ROOM_TTL_MS = envPositiveInteger(
  "EMPTY_ROOM_TTL_MS",
  30 * MINUTE_MS,
);
const PLAYER_CLEANUP_MS = envPositiveInteger(
  "PLAYER_CLEANUP_MS",
  5 * MINUTE_MS,
);

function now() {
  return Date.now();
}

function envPositiveInteger(name, fallback) {
  const value = Number(process.env[name]);
  if (Number.isFinite(value) && value > 0) return Math.floor(value);
  return fallback;
}

function displayName(name) {
  const value = String(name || "").trim();
  return value ? value.substr(0, 40) : "玩家";
}

function displayGender(gender) {
  return String(gender || "")
    .trim()
    .substr(0, 40);
}

function safePlayerId(playerId) {
  return String(playerId || "")
    .toLocaleLowerCase()
    .replace(/[^0-9a-z]/g, "")
    .substr(0, 64);
}

function headerValue(headers, name) {
  const value = headers[name];
  if (Array.isArray(value)) return value[0] || "";
  return value || "";
}

function forwardedIp(value) {
  return String(value || "")
    .split(",")[0]
    .trim();
}

function requestIp(req, fallbackSocket) {
  return (
    forwardedIp(headerValue(req.headers, "cf-connecting-ip")) ||
    forwardedIp(headerValue(req.headers, "x-forwarded-for")) ||
    String(
      (req.socket && req.socket.remoteAddress) ||
        (fallbackSocket && fallbackSocket.remoteAddress) ||
        "",
    )
  );
}

function rateKey(scope, key) {
  return `${scope}:${String(key || "unknown")}`;
}

function rateLimitRule(scope, key, limit, windowMs) {
  return { scope, key: String(key || "unknown"), limit, windowMs };
}

function rateLimitBucket(rule, timestamp = now()) {
  const key = rateKey(rule.scope, rule.key);
  let bucket = rateLimitBuckets.get(key);
  if (!bucket || bucket.expiresAt <= timestamp) {
    bucket = {
      count: 0,
      expiresAt: timestamp + rule.windowMs,
    };
    rateLimitBuckets.set(key, bucket);
  }
  return bucket;
}

function checkRateLimit(rule, timestamp = now()) {
  if (!rule || !rule.limit || !rule.windowMs) return { ok: true };
  const bucket = rateLimitBucket(rule, timestamp);
  if (bucket.count >= rule.limit) {
    return {
      ok: false,
      reason: RATE_LIMITED_REASON,
      retryAfterMs: Math.max(0, bucket.expiresAt - timestamp),
    };
  }
  return { ok: true, bucket };
}

function consumeRateLimits(rules) {
  const timestamp = now();
  const checks = rules.map((rule) => checkRateLimit(rule, timestamp));
  const blocked = checks.find((result) => !result.ok);
  if (blocked) return blocked;
  checks.forEach((result) => {
    if (result.bucket) result.bucket.count += 1;
  });
  return { ok: true };
}

function pruneRateLimitBuckets(timestamp = now()) {
  rateLimitBuckets.forEach((bucket, key) => {
    if (bucket.expiresAt <= timestamp) rateLimitBuckets.delete(key);
  });
}

function rateLimitedPayload(result = {}) {
  return {
    ok: false,
    reason: RATE_LIMITED_REASON,
    retryAfterMs: Math.max(0, Number(result.retryAfterMs) || 0),
  };
}

function sendSocketRateLimited(socket, result = {}) {
  send(socket, "rateLimited", {
    retryAfterMs: rateLimitedPayload(result).retryAfterMs,
  });
}

function sendLobbyRateLimited(socket, command, requestId, result = {}) {
  const responseCommand = command ? `${command}Result` : "rateLimited";
  if (requestId) {
    sendLobbyResult(
      socket,
      responseCommand,
      requestId,
      rateLimitedPayload(result),
    );
    return;
  }
  sendSocketRateLimited(socket, result);
}

function activeConnectionCount(ip) {
  return activeConnectionsByIp.get(ip || "unknown") || 0;
}

function addActiveConnection(ip) {
  const key = ip || "unknown";
  activeConnectionsByIp.set(key, activeConnectionCount(key) + 1);
}

function removeActiveConnection(ip) {
  const key = ip || "unknown";
  const count = activeConnectionCount(key);
  if (count <= 1) activeConnectionsByIp.delete(key);
  else activeConnectionsByIp.set(key, count - 1);
}

function rejectUpgrade(socket, statusCode, message, retryAfterMs = 0) {
  const retryHeader =
    retryAfterMs > 0
      ? `Retry-After: ${Math.ceil(retryAfterMs / 1000)}\r\n`
      : "";
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${message}\r\n` +
        "Connection: close\r\n" +
        retryHeader +
        "\r\n",
    );
  } catch (e) {
    // Ignore broken upgrade sockets; they are closed below.
  } finally {
    socket.destroy();
  }
}

function handleSocketError(err) {
  if (err && err.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") return;
  if (err) console.error("WebSocket error:", err);
}

const logSizes = new Map();

function rotateLogIfNeeded(filePath, incomingBytes) {
  let size = logSizes.get(filePath);
  if (size === undefined) {
    try {
      size = fs.statSync(filePath).size;
    } catch (e) {
      size = 0;
    }
  }
  if (size > 0 && size + incomingBytes > LOG_MAX_BYTES) {
    try {
      fs.rmSync(`${filePath}.${LOG_KEEP_FILES}`, { force: true });
      for (let index = LOG_KEEP_FILES - 1; index >= 1; index--) {
        const source = `${filePath}.${index}`;
        if (fs.existsSync(source)) {
          fs.renameSync(source, `${filePath}.${index + 1}`);
        }
      }
      fs.renameSync(filePath, `${filePath}.1`);
    } catch (e) {
      console.error(`Failed to rotate ${path.basename(filePath)}:`, e);
    }
    size = 0;
  }
  logSizes.set(filePath, size + incomingBytes);
}

function appendJsonLine(filePath, record) {
  const line = `${JSON.stringify(record)}\n`;
  rotateLogIfNeeded(filePath, Buffer.byteLength(line));
  fs.appendFile(filePath, line, (err) => {
    if (err) console.error(`Failed to write ${path.basename(filePath)}:`, err);
  });
}

function logPlayerAccess(socket, event, player, profile = {}) {
  if (!player || !player.playerId) return;
  appendJsonLine(playerAccessLogPath, {
    timestamp: new Date().toISOString(),
    playerId: player.playerId,
    ip: socket && socket.clientIp ? socket.clientIp : "",
    name: player.name || displayName(profile.name),
    gender: player.gender || displayGender(profile.gender),
    event,
  });
}

function logRoomAccess(event, room, playerId) {
  if (!room || !room.channel) return;
  appendJsonLine(roomAccessLogPath, {
    timestamp: new Date().toISOString(),
    roomId: room.channel,
    event,
    playerId: String(playerId || ""),
    creatorPlayerId: room.storytellerId || room.hostPlayerId || "",
  });
}

function randomPlayerId() {
  let playerId = "";
  while (!playerId || players.has(playerId)) {
    playerId = crypto.randomBytes(12).toString("hex");
  }
  return playerId;
}

function randomPlayerSecret() {
  return crypto.randomBytes(32).toString("base64url");
}

const TAKEOVER_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function randomTakeoverCode() {
  let code = "";
  for (let i = 0; i < 8; i++) {
    code +=
      TAKEOVER_CODE_ALPHABET[crypto.randomInt(0, TAKEOVER_CODE_ALPHABET.length)];
  }
  return code;
}

function normalizeTakeoverCode(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .slice(0, 16);
}

function timingSafeEqualString(expected, actual) {
  const expectedValue = String(expected || "");
  const actualValue = String(actual || "");
  if (!expectedValue || !actualValue) return false;

  const expectedBuffer = Buffer.from(expectedValue);
  const actualBuffer = Buffer.from(actualValue);
  if (expectedBuffer.length !== actualBuffer.length) return false;

  return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
}

function safeRoomCode(roomCode) {
  const value = Number(roomCode);
  if (!Number.isInteger(value) || value < 1 || value > ROOM_CODE_MAX) return "";
  return String(value);
}

function pruneUsedRoomCodes() {
  const timestamp = now();
  usedRoomCodes.forEach((record, roomCode) => {
    if (record.expiresAt <= timestamp && !rooms.has(roomCode)) {
      usedRoomCodes.delete(roomCode);
    }
  });
}

function markRoomCodeUsed(roomCode) {
  usedRoomCodes.set(roomCode, {
    roomCode,
    firstUsedAt: usedRoomCodes.get(roomCode)?.firstUsedAt || now(),
    cleanedAt: null,
    expiresAt: now() + USED_ROOM_CODE_TTL_MS,
  });
}

function markRoomCodeCleaned(roomCode) {
  const record = usedRoomCodes.get(roomCode) || {
    roomCode,
    firstUsedAt: now(),
  };
  usedRoomCodes.set(roomCode, {
    ...record,
    cleanedAt: now(),
    expiresAt: now() + USED_ROOM_CODE_TTL_MS,
  });
}

function generateRoomCode() {
  pruneUsedRoomCodes();
  for (let attempt = 0; attempt < 5000; attempt++) {
    const roomCode = String(crypto.randomInt(1, ROOM_CODE_MAX + 1));
    if (!rooms.has(roomCode) && !usedRoomCodes.has(roomCode)) return roomCode;
  }
  throw new Error("Unable to allocate a room code");
}

function createPlayer(profile = {}, candidatePlayerId = "") {
  const playerId = safePlayerId(candidatePlayerId) || randomPlayerId();
  const player = {
    playerId,
    playerSecret: randomPlayerSecret(),
    name: displayName(profile.name),
    gender: displayGender(profile.gender),
    lastHeartbeat: now(),
    currentRoomId: "",
    roomRole: "none",
    seat: null,
    createdRoomId: "",
    sockets: new Set(),
  };
  players.set(playerId, player);
  return player;
}

function existingPlayer(playerId) {
  return players.get(safePlayerId(playerId));
}

function authenticatePlayer(playerId, playerSecret, profile = {}) {
  const player = existingPlayer(playerId);
  if (!player) return null;
  if (!timingSafeEqualString(player.playerSecret, playerSecret)) return null;
  if (profile.name) player.name = displayName(profile.name);
  if (profile.gender) player.gender = displayGender(profile.gender);
  player.lastHeartbeat = now();
  return player;
}

function ensurePlayer(playerId, profile = {}) {
  const player = existingPlayer(playerId);
  if (!player) return null;
  if (profile.name) player.name = displayName(profile.name);
  if (profile.gender) player.gender = displayGender(profile.gender);
  player.lastHeartbeat = now();
  return player;
}

function createRoomRecord(roomCode, storyteller, params = {}) {
  const playerCount = Number(params.playerCount);
  const room = {
    channel: roomCode,
    roomCode,
    hostPlayerId: storyteller.playerId,
    storytellerId: storyteller.playerId,
    hostName: storyteller.name || "说书人",
    hostAvatar: "",
    hasPassword: !!safePassword(params.password),
    password: safePassword(params.password),
    hostTakeoverCode: randomTakeoverCode(),
    grimoireSnapshot: null,
    host: null,
    clients: new Map(),
    members: new Map([[storyteller.playerId, storyteller.name || "说书人"]]),
    announcedMembers: new Set(),
    pendingSeatVacates: new Map(),
    pendingDeliveries: new Map(),
    replyQuota: null,
    deliverySeq: 0,
    createdAt: now(),
    lastActiveAt: now(),
    lastHostHeartbeat: now(),
    isStorytelling: false,
    playerCount:
      Number.isInteger(playerCount) && playerCount >= 0 ? playerCount : null,
  };
  rooms.set(roomCode, room);
  markRoomCodeUsed(roomCode);
  storyteller.currentRoomId = roomCode;
  storyteller.roomRole = "storyteller";
  storyteller.createdRoomId = roomCode;
  storyteller.seat = null;
  return room;
}

function isRoomExpired(room, timestamp = now()) {
  if (!room) return true;
  const storyteller = players.get(room.storytellerId);
  if (
    !storyteller ||
    timestamp - storyteller.lastHeartbeat > PLAYER_HEARTBEAT_TTL_MS
  ) {
    return true;
  }
  // 无人加入且说书人已离线的空房按更短超时清理，有玩家的房间仍保留至 PLAYER_HEARTBEAT_TTL_MS。
  if (room.members.size <= 1 && !isHostOnline(room)) {
    const lastActive = Math.max(
      room.lastActiveAt || 0,
      room.lastHostHeartbeat || 0,
      room.createdAt || 0,
    );
    if (timestamp - lastActive > EMPTY_ROOM_TTL_MS) {
      return true;
    }
  }
  return false;
}

function send(socket, command, params, feedback = false) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify([command, params, feedback]));
  }
}

const HOST_ROOM_COMMANDS = new Set([
  "bluff",
  "bootlegger",
  "clearVoteHistory",
  "edition",
  "fabled",
  "firstNight",
  "grimoire",
  "gs",
  "isNight",
  "isReview",
  "isVoteHistoryAllowed",
  "isVoteInProgress",
  "lock",
  "marked",
  "move",
  "nomination",
  "nominationMarks",
  "otherNight",
  "phaseIndex",
  "ping",
  "player",
  "pronouns",
  "remove",
  "reviewDetails",
  "reviewDetailsFingerprint",
  "secretVote",
  "setTimer",
  "stId",
  "startTimer",
  "states",
  "stopTimer",
  "storytellerName",
  "swap",
  "teamsNames",
  "useOldOrder",
  "useOldRole",
  "vote",
  "voteReadyState",
  "votes",
  "votingSpeed",
]);

const PLAYER_ROOM_COMMANDS = new Set(["ping", "pronouns", "vote"]);

const HOST_DIRECT_COMMANDS = new Set([
  "bluff",
  "claimRejected",
  "clearPlayerInfo",
  "edition",
  "firstNight",
  "grimoire",
  "gs",
  "isRole",
  "joinResult",
  "leaveSeat",
  "otherNight",
  "passwordResult",
  "player",
  "replyQuotaUpdate",
  "reviewDetails",
  "reviewDetailsFingerprint",
  "stId",
  "states",
  "storytellerMessage",
  "syncPlayersStatus",
  "teamsNames",
  "useDefaultAvatar",
  "vote",
]);

const PLAYER_DIRECT_TO_HOST_COMMANDS = new Set([
  "bye",
  "claim",
  "getGamestate",
  "getStId",
  "joinCheck",
  "passwordCheck",
  "playerMessage",
  "requestReviewDetails",
  "usingRole",
  "vote",
  "voteReady",
  "voteReadyDismissed",
]);

const INVALID_PAYLOAD = Symbol("invalidPayload");

function isAllowedRoomCommand(socket, command) {
  if (!isSocketRoomMember(socket)) return false;
  return socket.isHost
    ? HOST_ROOM_COMMANDS.has(command)
    : PLAYER_ROOM_COMMANDS.has(command);
}

function isAllowedDirectCommand(sender, target, command) {
  if (!isSocketRoomMember(sender)) return false;
  if (sender.isHost) {
    return target !== "host" && HOST_DIRECT_COMMANDS.has(command);
  }
  return target === "host" && PLAYER_DIRECT_TO_HOST_COMMANDS.has(command);
}

function safeSeatIndex(value, { allowVacate = false } = {}) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const seat = Number(value);
  if (!Number.isInteger(seat)) return null;
  if (seat === -1 && allowVacate) return seat;
  return seat >= 0 && seat <= MAX_SEAT_INDEX ? seat : null;
}

function safePronouns(value) {
  return typeof value === "string" ? value.substr(0, MAX_PRONOUNS_CHARS) : "";
}

// 投票值是票数权重（0 表示不投，部分角色可多票），也兼容旧客户端的布尔值。
function safeVoteValue(value) {
  if (typeof value === "boolean") return value;
  if (Number.isInteger(value) && value >= 0 && value <= 99) return value;
  return 0;
}

function safePassword(value) {
  return typeof value === "string" ? value.substr(0, MAX_PASSWORD_CHARS) : "";
}

function safeFeedback(value) {
  if (typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string" && value.length <= 64) return value;
  return false;
}

// 头像只接受本站资源：上传或内置头像文件名（可带 ?v=）、/avatars/ 路径、
// 剧本资源 /scripts/assets/<剧本>/<sha256>.<ext>，以及小于 2048 字符的位图 data URL。
// 绝对地址只保留路径部分，外部网址和 // 开头的地址一律丢弃。
const AVATAR_FILE_PATTERN = /^[A-Za-z0-9_-]{1,80}\.(?:webp|png|jpe?g)$/;
const AVATAR_VERSION_PATTERN = /^\?v=\d{1,16}$/;
const LOCAL_AVATAR_PATH_PATTERNS = [
  /^\/avatars\/[A-Za-z0-9_-]{1,80}\.(?:webp|png|jpe?g)$/,
  /^\/scripts\/assets\/[A-Za-z0-9._-]{1,160}\/[a-f0-9]{64}\.(?:webp|png|jpe?g|gif|avif)$/,
];
const AVATAR_DATA_URL_PATTERN =
  /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

function safeAvatarValue(value) {
  if (typeof value !== "string" || !value || value.length > 2048) return "";
  if (AVATAR_DATA_URL_PATTERN.test(value)) return value;
  const queryIndex = value.indexOf("?");
  const bareName = queryIndex >= 0 ? value.slice(0, queryIndex) : value;
  const bareQuery = queryIndex >= 0 ? value.slice(queryIndex) : "";
  if (
    AVATAR_FILE_PATTERN.test(bareName) &&
    (!bareQuery || AVATAR_VERSION_PATTERN.test(bareQuery))
  ) {
    return value;
  }
  let parsed;
  try {
    parsed = new URL(value, "http://townsquare.local");
  } catch (e) {
    return "";
  }
  if (!["http:", "https:"].includes(parsed.protocol)) return "";
  if (
    !LOCAL_AVATAR_PATH_PATTERNS.some((pattern) => pattern.test(parsed.pathname))
  ) {
    return "";
  }
  const search = AVATAR_VERSION_PATTERN.test(parsed.search)
    ? parsed.search
    : "";
  return `${parsed.pathname}${search}`;
}

function sanitizeHostPayload(command, params) {
  if (!params || typeof params !== "object") return params;
  if (command === "gs") {
    if (Array.isArray(params.gamestate)) {
      params.gamestate.forEach((playerState) => {
        if (
          playerState &&
          typeof playerState === "object" &&
          "image" in playerState
        ) {
          playerState.image = safeAvatarValue(playerState.image);
        }
      });
    }
    if ("storytellerAvatar" in params) {
      params.storytellerAvatar = safeAvatarValue(params.storytellerAvatar);
    }
  } else if (command === "player" && params.property === "image") {
    params.value = safeAvatarValue(params.value);
  } else if (command === "claimRejected") {
    const rawName = String(params.occupantName || "")
      .replace(/[\r\n\t]+/g, " ")
      .trim()
      .slice(0, 40);
    return {
      seat: Number.isInteger(params.seat) ? params.seat : -1,
      reason:
        params.reason === "occupied" || params.reason === "missing"
          ? params.reason
          : "occupied",
      occupantName: rawName,
    };
  } else if (command === "storytellerMessage") {
    const id = String(params.id || "")
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 64);
    const text = String(params.text || "")
      .trim()
      .slice(0, 500);
    const createdAt = String(params.createdAt || "").slice(0, 40);
    const index = Number.isInteger(params.index) ? params.index : -1;
    const clearInfoVersion = Number(params.clearInfoVersion);
    const grantReplies = sanitizeReplyQuotaCount(params.grantReplies);
    return {
      id,
      index,
      text,
      createdAt,
      ...(grantReplies > 0 ? { grantReplies } : {}),
      ...(Number.isInteger(clearInfoVersion) && clearInfoVersion > 0
        ? { clearInfoVersion }
        : {}),
    };
  }
  return params;
}

function roomPlayer(room, playerId) {
  const safeId = safePlayerId(playerId);
  const player = safeId ? players.get(safeId) : null;
  if (!room || !player) return null;
  if (player.currentRoomId !== room.channel || !room.members.has(safeId)) {
    return null;
  }
  return player;
}

function clearSeat(room, seat) {
  if (!room || !Number.isInteger(seat) || seat < 0) return;
  room.members.forEach((playerName, playerId) => {
    const player = players.get(playerId);
    if (
      player &&
      player.currentRoomId === room.channel &&
      player.seat === seat
    ) {
      player.seat = null;
    }
  });
}

function clearPlayerSeat(room, playerId) {
  const player = roomPlayer(room, playerId);
  if (player) player.seat = null;
}

function setPlayerSeat(room, playerId, seat) {
  const player = roomPlayer(room, playerId);
  if (!player) return false;
  clearPlayerSeat(room, player.playerId);
  if (!Number.isInteger(seat) || seat < 0) return true;
  clearSeat(room, seat);
  player.seat = seat;
  return true;
}

function syncSeatsFromGamestate(room, params) {
  const gamestate = params && params.gamestate;
  if (!Array.isArray(gamestate)) return;
  room.members.forEach((playerName, playerId) =>
    clearPlayerSeat(room, playerId),
  );
  gamestate.forEach((playerState, index) => {
    const playerId = playerState && playerState.id;
    if (playerId) setPlayerSeat(room, playerId, index);
  });
}

function syncSeatFromPlayerUpdate(room, params) {
  if (!params || params.property !== "id") return;
  const seat = safeSeatIndex(params.index);
  if (seat === null) return;
  const playerId = safePlayerId(params.value);
  if (!playerId) {
    clearSeat(room, seat);
    return;
  }
  setPlayerSeat(room, playerId, seat);
}

function syncSeatsAfterRemove(room, index) {
  const seat = safeSeatIndex(index);
  if (seat === null) return;
  room.members.forEach((playerName, playerId) => {
    const player = players.get(playerId);
    if (!player || player.currentRoomId !== room.channel) return;
    if (player.seat === seat) player.seat = null;
    else if (player.seat > seat) player.seat -= 1;
  });
}

function syncSeatsAfterSwap(room, params) {
  if (!Array.isArray(params)) return;
  const from = safeSeatIndex(params[0]);
  const to = safeSeatIndex(params[1]);
  if (from === null || to === null || from === to) return;
  room.members.forEach((playerName, playerId) => {
    const player = players.get(playerId);
    if (!player || player.currentRoomId !== room.channel) return;
    if (player.seat === from) player.seat = to;
    else if (player.seat === to) player.seat = from;
  });
}

function syncSeatsAfterMove(room, params) {
  if (!Array.isArray(params)) return;
  const from = safeSeatIndex(params[0]);
  const to = safeSeatIndex(params[1]);
  if (from === null || to === null || from === to) return;
  room.members.forEach((playerName, playerId) => {
    const player = players.get(playerId);
    if (!player || player.currentRoomId !== room.channel) return;
    if (player.seat === from) player.seat = to;
    else if (from < to && player.seat > from && player.seat <= to) {
      player.seat -= 1;
    } else if (to < from && player.seat >= to && player.seat < from) {
      player.seat += 1;
    }
  });
}

function syncSeatsFromHostCommand(room, command, params) {
  if (!room) return;
  switch (command) {
    case "gs":
      syncSeatsFromGamestate(room, params);
      break;
    case "player":
      syncSeatFromPlayerUpdate(room, params);
      break;
    case "remove":
      syncSeatsAfterRemove(room, params);
      break;
    case "swap":
      syncSeatsAfterSwap(room, params);
      break;
    case "move":
      syncSeatsAfterMove(room, params);
      break;
    default:
      break;
  }
}

function playerSeat(room, socket) {
  const player = roomPlayer(room, socket && socket.playerId);
  if (!player || !Number.isInteger(player.seat) || player.seat < 0) return null;
  return player.seat;
}

function normalizePlayerRoomPayload(room, sender, command, params) {
  if (command === "ping") {
    const latency =
      Array.isArray(params) && Number.isFinite(params[1])
        ? params[1]
        : undefined;
    return [sender.playerId, latency];
  }

  const seat = playerSeat(room, sender);
  if (seat === null || !Array.isArray(params)) return INVALID_PAYLOAD;
  const requestedSeat = safeSeatIndex(params[0]);
  if (requestedSeat !== seat) return INVALID_PAYLOAD;

  if (command === "pronouns") return [seat, safePronouns(params[1])];
  if (command === "vote") return [seat, safeVoteValue(params[1]), false];
  return INVALID_PAYLOAD;
}

function normalizePlayerDirectPayload(room, sender, command, params) {
  const player = roomPlayer(room, sender.playerId);
  if (!player) return INVALID_PAYLOAD;

  switch (command) {
    case "bye":
    case "getGamestate":
    case "getStId":
      return sender.playerId;
    case "requestReviewDetails": {
      const rawFingerprints =
        params &&
        typeof params === "object" &&
        !Array.isArray(params) &&
        Array.isArray(params.reviewFingerprints)
          ? params.reviewFingerprints
          : [];
      const reviewFingerprints = rawFingerprints
        .filter(
          (fp) => typeof fp === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(fp),
        )
        .slice(0, 20);
      return {
        playerId: sender.playerId,
        ...(reviewFingerprints.length ? { reviewFingerprints } : {}),
      };
    }
    case "joinCheck":
    case "passwordCheck": {
      const password =
        params && typeof params === "object" && !Array.isArray(params)
          ? safePassword(params.password)
          : "";
      return { playerId: sender.playerId, password };
    }
    case "claim": {
      if (!Array.isArray(params)) return INVALID_PAYLOAD;
      const seat = safeSeatIndex(params[0], { allowVacate: true });
      if (seat === null) return INVALID_PAYLOAD;
      const image = safeAvatarValue(params[3]);
      return [seat, sender.playerId, player.name || "玩家", image];
    }
    case "usingRole": {
      if (!params || typeof params !== "object" || Array.isArray(params)) {
        return INVALID_PAYLOAD;
      }
      if (
        typeof params.role !== "string" ||
        !/^[A-Za-z0-9_-]{1,40}$/.test(params.role)
      ) {
        return INVALID_PAYLOAD;
      }
      return {
        role: params.role,
        value: params.value === true,
        playerId: sender.playerId,
      };
    }
    case "vote": {
      if (!Array.isArray(params)) return INVALID_PAYLOAD;
      const seat = playerSeat(room, sender);
      if (seat === null || safeSeatIndex(params[0]) !== seat) {
        return INVALID_PAYLOAD;
      }
      return [seat, safeVoteValue(params[1]), false];
    }
    case "voteReady":
    case "voteReadyDismissed": {
      const seat = playerSeat(room, sender);
      if (seat === null) return INVALID_PAYLOAD;
      return seat;
    }
    default:
      return INVALID_PAYLOAD;
  }
}

function broadcastRoom(room, sender, command, params, feedback = false) {
  if (!room) return;
  const sockets = new Set(room.clients.values());
  if (room.host) sockets.add(room.host);
  sockets.forEach((socket) => {
    if (socket !== sender) send(socket, command, params, feedback);
  });
}

function broadcastRoomAll(room, command, params, feedback = false) {
  if (!room) return;
  const sockets = new Set(room.clients.values());
  if (room.host) sockets.add(room.host);
  sockets.forEach((socket) => send(socket, command, params, feedback));
}

function announcePresence(room, socket, action, name) {
  const playerName = displayName(name);
  if (socket) socket.displayName = playerName;
  if (!room || !isHostOnline(room) || room.host === socket) return;
  send(room.host, "presenceNotice", {
    action,
    name: playerName,
  });
}

function registerPresence(room, socket, name) {
  const playerName = displayName(name);
  const hasAnnouncedJoin = room.announcedMembers.has(socket.playerId);
  socket.hasJoinedPresence = true;
  socket.hasLeftPresence = false;
  socket.displayName = playerName;

  room.members.set(socket.playerId, playerName);
  if (hasAnnouncedJoin) return;
  room.announcedMembers.add(socket.playerId);
  announcePresence(room, socket, "join", playerName);
}

function updatePresence(room, socket, name) {
  if (!room.members.has(socket.playerId)) return;
  const playerName = displayName(name);
  socket.displayName = playerName;
  room.members.set(socket.playerId, playerName);
}

function unregisterPresence(room, socket, name) {
  const playerId = socket.playerId;
  const playerName = name
    ? displayName(name)
    : socket.displayName || room.members.get(playerId);
  if (!room.members.has(playerId)) return;
  room.members.delete(playerId);
  room.announcedMembers.delete(playerId);
  const player = players.get(playerId);
  if (player && player.currentRoomId === room.channel) {
    player.currentRoomId = "";
    player.roomRole = "none";
    player.seat = null;
  }
  if (room.pendingDeliveries && room.pendingDeliveries.delete(playerId)) {
    sendHostDeliveryStatus(room);
  }
  if (room.replyQuota && room.replyQuota.playerId === playerId) {
    room.replyQuota = null;
    sendHostReplyQuotaState(room);
  }
  if (isHostOnline(room)) {
    send(room.host, "claim", [-1, playerId, playerName, ""]);
    send(room.host, "bye", playerId);
  } else {
    room.pendingSeatVacates.set(playerId, playerName);
  }
  socket.hasJoinedPresence = false;
  socket.hasLeftPresence = true;
  announcePresence(room, socket, "leave", playerName);
}

function flushPendingSeatVacates(room) {
  if (!isHostOnline(room)) return;
  room.pendingSeatVacates.forEach((playerName, playerId) => {
    send(room.host, "claim", [-1, playerId, playerName, ""]);
    send(room.host, "bye", playerId);
  });
  room.pendingSeatVacates.clear();
}

function activeRooms() {
  return Array.from(rooms.values())
    .filter((room) => room.hostPlayerId && !isRoomExpired(room))
    .map((room) => room.channel);
}

function isHostOnline(room) {
  return !!(room.host && room.host.readyState === WebSocket.OPEN);
}

function activeRoomDetails() {
  return Array.from(rooms.values())
    .filter((room) => room.hostPlayerId && !isRoomExpired(room))
    .map((room) => {
      const hostOnline = isHostOnline(room);
      const storyteller = players.get(room.storytellerId);
      return {
        id: room.channel,
        hostName: room.hostName || "说书人",
        hostAvatar: room.hostAvatar || "",
        hostOnline,
        playerCount: room.playerCount ?? null,
        isStorytelling: !!room.isStorytelling,
        hasPassword: !!room.hasPassword,
        createdAt: room.createdAt,
        lastHostHeartbeat: storyteller
          ? storyteller.lastHeartbeat
          : room.lastHostHeartbeat,
      };
    });
}

function requestHostRoomInfo() {
  rooms.forEach((room) => {
    if (isHostOnline(room)) send(room.host, "roomInfoRequest");
  });
}

function updateHostRoomInfo(room, params = {}) {
  if (!room || typeof params !== "object" || params === null) return;
  if (params.name !== undefined) room.hostName = displayName(params.name);
  if (params.storytellerAvatar !== undefined) {
    room.hostAvatar = safeAvatarValue(params.storytellerAvatar);
  }
  const playerCount = Number(params.playerCount);
  if (Number.isInteger(playerCount) && playerCount >= 0) {
    room.playerCount = playerCount;
  }
  if (params.isStorytelling !== undefined) {
    room.isStorytelling = !!params.isStorytelling;
  }
  // hasPassword 只在建房时由服务器根据密码设置，不再信任说书人心跳上报的值。
}

function sendLobbyRooms(socket, refreshHosts = false) {
  if (refreshHosts) {
    requestHostRoomInfo();
    setTimeout(() => sendLobbyRooms(socket), 150);
    return;
  }
  send(socket, "setRooms", activeRooms());
  send(socket, "setRoomDetails", activeRoomDetails());
}

function broadcastLobby(command, params) {
  lobbies.forEach((socket) => send(socket, command, params));
}

function addRoomToLobby(channel) {
  broadcastLobby("addRoom", channel);
  broadcastLobby("setRoomDetails", activeRoomDetails());
}

function removeRoomFromLobby(channel) {
  broadcastLobby("removeRoom", channel);
  broadcastLobby("setRoomDetails", activeRoomDetails());
}

function closeRoomClients(room, reason = "房间已被说书人解散。") {
  const hostSocket = room.host;
  if (hostSocket && hostSocket.readyState === WebSocket.OPEN) {
    send(hostSocket, "roomClosed", { reason });
    setTimeout(() => {
      if (hostSocket.readyState === WebSocket.OPEN) {
        hostSocket.close(1000, "Room closed");
      }
    }, 50);
  }

  room.clients.forEach((socket) => {
    send(socket, "roomClosed", { reason });
    setTimeout(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.close(1000, "Room closed");
      }
    }, 50);
  });
}

function closeRoomAndUnbindMembers(room, reason = "房间已被说书人解散。") {
  const channel = room.channel;
  room.members.forEach((playerName, playerId) => {
    const player = players.get(playerId);
    if (!player) return;
    player.currentRoomId = "";
    player.roomRole = "none";
    player.seat = null;
    if (player.createdRoomId === channel) player.createdRoomId = "";
  });
  closeRoomClients(room, reason);
  room.members.clear();
  room.announcedMembers.clear();
  if (room.pendingDeliveries) room.pendingDeliveries.clear();
  room.replyQuota = null;
  room.host = null;
  rooms.delete(channel);
  markRoomCodeCleaned(channel);
  removeRoomFromLobby(channel);
}

function closeRoom(room, reason = "房间已被说书人解散。") {
  closeRoomAndUnbindMembers(room, reason);
}

function vacatePlayerSeat(room, player, reasonName = player.name) {
  if (!room || !player) return;
  if (isHostOnline(room)) {
    send(room.host, "claim", [-1, player.playerId, reasonName, ""]);
    send(room.host, "bye", player.playerId);
  } else {
    room.pendingSeatVacates.set(player.playerId, reasonName);
  }
  player.seat = null;
}

function removePlayerFromCurrentRoom(player, reason = "玩家已离开房间") {
  if (!player || !player.currentRoomId) return;
  const room = rooms.get(player.currentRoomId);
  if (!room) {
    player.currentRoomId = "";
    player.roomRole = "none";
    player.seat = null;
    player.createdRoomId = "";
    return;
  }
  if (room.storytellerId === player.playerId) {
    closeRoomAndUnbindMembers(room, reason);
    return;
  }
  const playerName = player.name || room.members.get(player.playerId) || "玩家";
  if (player.seat !== null) vacatePlayerSeat(room, player, playerName);
  room.members.delete(player.playerId);
  room.announcedMembers.delete(player.playerId);
  room.clients.delete(player.playerId);
  if (room.pendingDeliveries) room.pendingDeliveries.delete(player.playerId);
  if (room.replyQuota && room.replyQuota.playerId === player.playerId) {
    room.replyQuota = null;
    sendHostReplyQuotaState(room);
  }
  sendHostOnlinePlayers(room);
  sendHostDeliveryStatus(room);
  announcePresence(room, { playerId: player.playerId }, "leave", playerName);
  player.currentRoomId = "";
  player.roomRole = "none";
  player.seat = null;
}

function cleanupPlayer(playerId, reason = "玩家已因长时间无响应被移出房间。") {
  const player = players.get(playerId);
  if (!player) return;
  removePlayerFromCurrentRoom(player, reason);
  player.sockets.forEach((socket) => {
    if (socket.readyState === WebSocket.OPEN) {
      send(socket, "playerInvalid", { reason });
      socket.close(1000, reason);
    }
  });
  players.delete(playerId);
  clearPlayerAvatar(playerId);
}

function cleanupExpiredPlayers() {
  const timestamp = now();
  Array.from(players.values()).forEach((player) => {
    if (timestamp - player.lastHeartbeat > PLAYER_HEARTBEAT_TTL_MS) {
      cleanupPlayer(player.playerId);
    }
  });
  Array.from(rooms.values()).forEach((room) => {
    if (isRoomExpired(room, timestamp)) {
      closeRoom(room, "房间因长时间无人在线已被清理。");
    }
  });
  pruneUsedRoomCodes();
  pruneRateLimitBuckets(timestamp);
}

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function detectImageType(buffer) {
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return "png";
  }
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return "jpeg";
  }
  return "";
}

function playerAvatarFilenames(safeId) {
  return ["webp", "png", "jpg", "jpeg"].map((ext) => `${safeId}.${ext}`);
}

function avatarDirectoryBytes(excludedNames = []) {
  const excluded = new Set(excludedNames);
  let total = 0;
  try {
    fs.readdirSync(avatarDir).forEach((file) => {
      if (excluded.has(file)) return;
      try {
        const stats = fs.statSync(path.join(avatarDir, file));
        if (stats.isFile()) total += stats.size;
      } catch (e) {
        // File vanished between readdir and stat; ignore it.
      }
    });
  } catch (e) {
    return Infinity;
  }
  return total;
}

function handleUpload(socket, params) {
  const avatarDelete = params && params.deleteAvatar;
  if (Array.isArray(avatarDelete)) {
    const targetId = safePlayerId(avatarDelete[0]);
    if (!targetId) return;
    if (targetId !== socket.playerId) {
      // 说书人只能删除自己房间内玩家的头像。
      if (!socket.isHost || !roomPlayer(socket.room, targetId)) return;
    }
    clearPlayerAvatar(targetId);
    return;
  }

  const upload = params && params.uploadAvatar;
  if (!Array.isArray(upload)) return;
  const [playerId, dataUrl] = upload;
  const safeId = safePlayerId(playerId);
  if (!safeId || typeof dataUrl !== "string") return;
  if (safeId !== socket.playerId) return;
  if (dataUrl.length > MAX_AVATAR_DATA_URL_CHARS) {
    send(socket, "avatarRejected", {
      reason: "图片压缩后仍超过大小限制，请换一张图片重试。",
    });
    return;
  }

  const match = dataUrl.match(
    /^data:image\/(webp|png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/,
  );
  if (!match) {
    send(socket, "avatarRejected", {
      reason: "不支持的图片格式，请使用 JPG、PNG 或 WebP 图片。",
    });
    return;
  }
  if (match[2].length > MAX_AVATAR_BASE64_CHARS) {
    send(socket, "avatarRejected", {
      reason: "图片体积过大，请换一张图片重试。",
    });
    return;
  }

  const uploadRate = consumeRateLimits([
    rateLimitRule(
      "avatarUploadPlayer",
      safeId,
      RATE_LIMIT_AVATAR_UPLOADS_PER_PLAYER_PER_10_MIN,
      10 * MINUTE_MS,
    ),
    rateLimitRule(
      "avatarUploadIp",
      socket.clientIp,
      RATE_LIMIT_AVATAR_UPLOADS_PER_IP_PER_HOUR,
      HOUR_MS,
    ),
  ]);
  if (!uploadRate.ok) {
    sendSocketRateLimited(socket, uploadRate);
    return;
  }

  const buffer = Buffer.from(match[2], "base64");
  if (!buffer.length || buffer.length > MAX_AVATAR_BYTES) {
    send(socket, "avatarRejected", {
      reason: "图片体积超过 256KB 限制，请换一张图片重试。",
    });
    return;
  }
  // 按文件头校验真实格式，必须与声明的 MIME 一致。
  if (detectImageType(buffer) !== match[1]) {
    send(socket, "avatarRejected", {
      reason: "图片格式校验失败，请重新选择图片。",
    });
    return;
  }

  const ownFiles = playerAvatarFilenames(safeId);
  if (avatarDirectoryBytes(ownFiles) + buffer.length > MAX_AVATAR_DIR_BYTES) {
    console.warn("Avatar directory quota exceeded; upload rejected.");
    send(socket, "avatarRejected", {
      reason: "服务器头像空间已满，请联系管理员清理。",
    });
    return;
  }

  const ext = match[1] === "jpeg" ? "jpg" : match[1];
  const filename = `${safeId}.${ext}`;
  // 先删除该玩家其他扩展名的旧头像，每人只保留一份文件。
  clearPlayerAvatar(safeId);
  fs.writeFileSync(path.join(avatarDir, filename), buffer);
  send(socket, "avatarReceived", `${filename}?v=${Date.now()}`);
}

function onlinePlayerIdsForRoom(room) {
  if (!room) return [];
  const online = [];
  room.clients.forEach((socket, playerId) => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      online.push(playerId);
    }
  });
  return online;
}

function sendHostOnlinePlayers(room) {
  if (!isHostOnline(room)) return;
  send(room.host, "onlinePlayers", onlinePlayerIdsForRoom(room));
}

function deliveryStatusPayload(room) {
  const pending = [];
  if (!room || !room.pendingDeliveries) return { pending };
  room.pendingDeliveries.forEach((entries, playerId) => {
    if (!Array.isArray(entries) || !entries.length) return;
    const kinds = [];
    entries.forEach((entry) => {
      if (entry.kind && !kinds.includes(entry.kind)) {
        kinds.push(entry.kind);
      }
    });
    pending.push({
      playerId,
      kinds,
      count: entries.length,
    });
  });
  return { pending };
}

function sendHostDeliveryStatus(room) {
  if (!isHostOnline(room)) return;
  send(room.host, "deliveryStatus", deliveryStatusPayload(room));
}

function sanitizeReplyQuotaCount(value) {
  const count = Number(value);
  if (!Number.isInteger(count) || count <= 0) return 0;
  return Math.min(count, MAX_REPLY_QUOTA);
}

function sendHostReplyQuotaState(room) {
  if (!isHostOnline(room)) return;
  const active =
    room && room.replyQuota && room.replyQuota.remaining > 0
      ? room.replyQuota
      : null;
  send(room.host, "replyQuotaState", {
    playerId: active ? active.playerId : "",
    remaining: active ? active.remaining : 0,
  });
}

function stripPendingReplyQuotaForPlayer(room, playerId) {
  if (!room || !room.pendingDeliveries || !playerId) return false;
  const queue = room.pendingDeliveries.get(playerId);
  if (!Array.isArray(queue) || !queue.length) return false;
  let changed = false;
  const nextQueue = [];
  queue.forEach((entry) => {
    if (entry && entry.command === "replyQuotaUpdate") {
      changed = true;
      return;
    }
    if (
      entry &&
      entry.command === "storytellerMessage" &&
      entry.params &&
      entry.params.grantReplies
    ) {
      entry.params = { ...entry.params };
      delete entry.params.grantReplies;
    }
    nextQueue.push(entry);
  });
  if (changed) {
    if (nextQueue.length) {
      room.pendingDeliveries.set(playerId, nextQueue);
    } else {
      room.pendingDeliveries.delete(playerId);
    }
  }
  return changed;
}

function setRoomReplyQuota(
  room,
  targetPlayerId,
  rawQuota,
  { notifyTarget = false, clearInfoVersion = 0 } = {},
) {
  if (!room) return;
  const quota = sanitizeReplyQuotaCount(rawQuota);
  const safeTarget = safePlayerId(targetPlayerId);
  const previous =
    room.replyQuota && room.replyQuota.remaining > 0 ? room.replyQuota : null;
  let deliveryChanged = false;

  if (previous && (quota <= 0 || previous.playerId !== safeTarget)) {
    if (stripPendingReplyQuotaForPlayer(room, previous.playerId)) {
      deliveryChanged = true;
    }
    const prevSocket = room.clients.get(previous.playerId);
    if (prevSocket && prevSocket.readyState === WebSocket.OPEN) {
      send(prevSocket, "replyQuotaUpdate", { remaining: 0, revoked: true });
    }
  }

  if (quota > 0 && safeTarget && room.members.has(safeTarget)) {
    if (stripPendingReplyQuotaForPlayer(room, safeTarget)) {
      deliveryChanged = true;
    }
    room.replyQuota = {
      playerId: safeTarget,
      remaining: quota,
    };
    if (notifyTarget) {
      const normalizedVersion = Number(clearInfoVersion);
      const payload = {
        remaining: quota,
        granted: true,
        ...(Number.isInteger(normalizedVersion) && normalizedVersion > 0
          ? { clearInfoVersion: normalizedVersion }
          : {}),
      };
      const entry = enqueuePendingDelivery(
        room,
        safeTarget,
        "replyQuotaUpdate",
        payload,
        {
          kind: "message",
          clearInfoVersion:
            Number.isInteger(normalizedVersion) && normalizedVersion > 0
              ? normalizedVersion
              : 0,
        },
      );
      deliveryChanged = true;
      const targetSocket = room.clients.get(safeTarget);
      if (entry && targetSocket && targetSocket.readyState === WebSocket.OPEN) {
        send(targetSocket, "deliver", {
          deliveryId: entry.deliveryId,
          command: entry.command,
          params: entry.params,
          clearInfoVersion: entry.clearInfoVersion,
        });
      }
    }
  } else {
    room.replyQuota = null;
  }

  sendHostReplyQuotaState(room);
  if (deliveryChanged) {
    sendHostDeliveryStatus(room);
  }
}

function handleSetReplyQuota(room, socket, params = {}) {
  if (!room || !socket.isHost) return;
  if (!params || typeof params !== "object" || Array.isArray(params)) return;
  const targetPlayerId = safePlayerId(params.playerId);
  const quota = sanitizeReplyQuotaCount(params.quota);
  if (quota > 0 && (!targetPlayerId || !room.members.has(targetPlayerId))) {
    return;
  }
  setRoomReplyQuota(room, targetPlayerId, quota, {
    notifyTarget: quota > 0 && params.notify !== false,
    clearInfoVersion: params.clearInfoVersion,
  });
}

function handlePlayerMessage(room, sender, params) {
  if (!room || !sender || sender.isHost || !isSocketRoomMember(sender)) return;
  if (!isHostOnline(room)) {
    send(sender, "playerMessageRejected", { reason: "hostOffline" });
    return;
  }
  if (
    !room.replyQuota ||
    room.replyQuota.playerId !== sender.playerId ||
    room.replyQuota.remaining <= 0
  ) {
    send(sender, "playerMessageRejected", { reason: "noQuota" });
    return;
  }
  const rawText =
    params && typeof params === "object" && !Array.isArray(params)
      ? params.text
      : "";
  const text = typeof rawText === "string" ? rawText.trim() : "";
  if (!text) {
    send(sender, "playerMessageRejected", { reason: "empty" });
    return;
  }
  if ([...text].length > MAX_PLAYER_REPLY_CHARS) {
    send(sender, "playerMessageRejected", {
      reason: "tooLong",
      maxLength: MAX_PLAYER_REPLY_CHARS,
    });
    return;
  }

  const nextRemaining = room.replyQuota.remaining - 1;
  room.replyQuota =
    nextRemaining > 0
      ? { playerId: sender.playerId, remaining: nextRemaining }
      : null;

  const player = roomPlayer(room, sender.playerId);
  const seat = playerSeat(room, sender);
  const id = `plmsg-${now()}-${crypto.randomBytes(4).toString("hex")}`;
  const createdAt = new Date().toISOString();
  const displayPlayerName =
    (player && player.name) || room.members.get(sender.playerId) || "玩家";

  send(room.host, "playerMessage", {
    id,
    playerId: sender.playerId,
    seat: Number.isInteger(seat) ? seat : -1,
    name: displayPlayerName,
    text,
    createdAt,
  });
  send(sender, "playerMessageAccepted", {
    id,
    text,
    createdAt,
    remaining: nextRemaining,
  });
  sendHostReplyQuotaState(room);
}

function enqueuePendingDelivery(room, targetId, command, params, meta = {}) {
  if (!room || !room.pendingDeliveries || !targetId) return null;
  const kind = VALID_DELIVERY_KINDS.has(meta.kind) ? meta.kind : "";
  const clearInfoVersion = Number(meta.clearInfoVersion);
  const deliveryId = `d${++room.deliverySeq}`;
  const entry = {
    deliveryId,
    command,
    params,
    kind,
    clearInfoVersion:
      Number.isInteger(clearInfoVersion) && clearInfoVersion > 0
        ? clearInfoVersion
        : 0,
    createdAt: now(),
  };
  let queue = room.pendingDeliveries.get(targetId);
  if (!queue) {
    queue = [];
    room.pendingDeliveries.set(targetId, queue);
  }
  queue.push(entry);
  if (queue.length > MAX_PENDING_DELIVERIES_PER_PLAYER) {
    queue.splice(0, queue.length - MAX_PENDING_DELIVERIES_PER_PLAYER);
  }
  return entry;
}

function flushPendingDeliveries(room, playerId, socket) {
  if (!room || !room.pendingDeliveries || !playerId) return;
  const targetSocket = socket || room.clients.get(playerId);
  if (!targetSocket || targetSocket.readyState !== WebSocket.OPEN) return;
  const queue = room.pendingDeliveries.get(playerId);
  if (!Array.isArray(queue) || !queue.length) return;
  queue.forEach((entry) => {
    send(targetSocket, "deliver", {
      deliveryId: entry.deliveryId,
      command: entry.command,
      params: entry.params,
      clearInfoVersion: entry.clearInfoVersion,
    });
  });
}

function acknowledgeDeliveries(room, playerId, rawIds) {
  if (!room || !room.pendingDeliveries || !playerId) return;
  const queue = room.pendingDeliveries.get(playerId);
  if (!Array.isArray(queue) || !queue.length) return;
  const idList = Array.isArray(rawIds) ? rawIds : [rawIds];
  const ackSet = new Set(
    idList
      .slice(0, MAX_PENDING_DELIVERIES_PER_PLAYER)
      .filter((id) => typeof id === "string" && id.length > 0 && id.length <= 64),
  );
  if (!ackSet.size) return;
  const remaining = queue.filter((entry) => !ackSet.has(entry.deliveryId));
  if (remaining.length === queue.length) return;
  if (remaining.length) {
    room.pendingDeliveries.set(playerId, remaining);
  } else {
    room.pendingDeliveries.delete(playerId);
  }
  sendHostDeliveryStatus(room);
}

function routeDirect(room, sender, messages, feedback = false) {
  if (!room) return;
  if (!messages || typeof messages !== "object") return;
  let deliveryStatusChanged = false;
  Object.entries(messages).forEach(([target, payload]) => {
    if (!Array.isArray(payload)) return;
    const command = payload[0];
    if (!isAllowedDirectCommand(sender, target, command)) return;
    let params = payload[1];
    const meta =
      payload[2] && typeof payload[2] === "object" && !Array.isArray(payload[2])
        ? payload[2]
        : null;
    if (sender.isHost) {
      params = sanitizeHostPayload(command, params);
      syncSeatsFromHostCommand(room, command, params);
      if (command === "clearPlayerInfo") {
        if (room.pendingDeliveries && room.pendingDeliveries.size > 0) {
          room.pendingDeliveries.clear();
          deliveryStatusChanged = true;
        }
        if (room.replyQuota) {
          setRoomReplyQuota(room, "", 0);
        }
      }
      if (
        command === "leaveSeat" &&
        room.replyQuota &&
        room.replyQuota.playerId === target
      ) {
        setRoomReplyQuota(room, "", 0);
      }
      if (
        command === "storytellerMessage" &&
        params &&
        params.grantReplies > 0 &&
        room.members.has(target)
      ) {
        setRoomReplyQuota(room, target, params.grantReplies, {
          notifyTarget: false,
        });
      }
      if (meta && meta.reliable === true && room.members.has(target)) {
        const entry = enqueuePendingDelivery(
          room,
          target,
          command,
          params,
          meta,
        );
        deliveryStatusChanged = true;
        const socket = room.clients.get(target);
        if (entry && socket && socket.readyState === WebSocket.OPEN) {
          send(
            socket,
            "deliver",
            {
              deliveryId: entry.deliveryId,
              command: entry.command,
              params: entry.params,
              clearInfoVersion: entry.clearInfoVersion,
            },
            feedback,
          );
        }
        return;
      }
    } else {
      if (command === "playerMessage") {
        handlePlayerMessage(room, sender, params);
        return;
      }
      params = normalizePlayerDirectPayload(room, sender, command, params);
      if (params === INVALID_PAYLOAD) return;
      if (command === "getGamestate") {
        flushPendingDeliveries(room, sender.playerId, sender);
      }
    }
    const socket = target === "host" ? room.host : room.clients.get(target);
    if (socket && socket.readyState === WebSocket.OPEN) {
      send(socket, command, params, feedback);
    }
  });
  if (deliveryStatusChanged) {
    sendHostDeliveryStatus(room);
  }
}

function handleRequest(room, socket, requests) {
  if (!requests || typeof requests !== "object") return;

  if (requests.checkAllowHost) {
    if (!room) {
      send(socket, "allowHost", false);
      return;
    }
    const currentHostOpen =
      room.host && room.host.readyState === WebSocket.OPEN;
    const sameHostIdentity = room.hostPlayerId === socket.playerId;
    const allowed = !isRoomExpired(room) && sameHostIdentity;
    if (allowed) {
      const wasNewRoom = !room.hostPlayerId;
      const alreadyCurrentHost = room.host === socket && socket.isHost;
      const previousHostName = room.hostName;
      if (currentHostOpen && room.host !== socket && sameHostIdentity) {
        room.host.close(1000);
      }
      room.hostPlayerId = socket.playerId;
      const [, requestParams] = Array.isArray(requests.checkAllowHost)
        ? requests.checkAllowHost
        : [];
      room.host = socket;
      socket.isHost = true;
      updateHostRoomInfo(room, requestParams);
      room.lastHostHeartbeat = Date.now();
      room.lastActiveAt = room.lastHostHeartbeat;
      if (!alreadyCurrentHost) {
        broadcastRoom(room, socket, "storytellerOnline", true);
        broadcastRoom(room, socket, "storytellerName", room.hostName || "说书人");
        flushPendingSeatVacates(room);
      } else if (room.hostName !== previousHostName) {
        broadcastRoom(room, socket, "storytellerName", room.hostName || "说书人");
      }
      if (wasNewRoom) addRoomToLobby(room.channel);
      else broadcastLobby("setRoomDetails", activeRoomDetails());
      sendHostOnlinePlayers(room);
      sendHostDeliveryStatus(room);
      sendHostReplyQuotaState(room);
    }
    send(socket, "allowHost", allowed);
  }

  if (requests.checkAllowJoin) {
    const isMember = !!room && room.members.has(socket.playerId);
    const roomExists =
      !!room && !!room.hostPlayerId && !isRoomExpired(room) && isMember;
    const hostOnline = roomExists && isHostOnline(room);
    send(socket, "allowJoin", {
      allowed: roomExists,
      reason: roomExists ? (hostOnline ? "" : "hostOffline") : "missing",
      hostOnline,
      hasPassword: roomExists ? !!room.hasPassword : false,
    });
  }
}

function isSocketRoomMember(socket) {
  const room = socket.room;
  return !!(
    room &&
    rooms.get(room.channel) === room &&
    room.members.has(socket.playerId)
  );
}

function registerInvalidMessage(socket) {
  socket.invalidMessages = (socket.invalidMessages || 0) + 1;
  if (socket.invalidMessages >= INVALID_MESSAGE_LIMIT) {
    socket.close(1008, "Invalid messages");
  }
}

function parseSocketMessage(socket, raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch (e) {
    registerInvalidMessage(socket);
    return null;
  }
  if (!Array.isArray(message) || typeof message[0] !== "string") {
    registerInvalidMessage(socket);
    return null;
  }
  return message;
}

function recordRateLimitStrike(socket, timestamp = now()) {
  if (
    !socket.lastRateLimitStrikeAt ||
    timestamp - socket.lastRateLimitStrikeAt >= SECOND_MS
  ) {
    socket.rateLimitStrikes = (socket.rateLimitStrikes || 0) + 1;
    socket.lastRateLimitStrikeAt = timestamp;
  }
  return socket.rateLimitStrikes;
}

function handleSessionMessage(socket, raw) {
  const room = socket.room;

  // 未认证连接只接受首包 sessionAuth，不与业务消息共用 IP 限流，避免重连认证被误丢。
  if (!socket.isAuthenticated) {
    if (raw.length > 4096) {
      registerInvalidMessage(socket);
      return;
    }
    const authMessage = parseSocketMessage(socket, raw);
    if (!authMessage) return;
    if (authMessage[0] === "sessionAuth") {
      handleSessionAuth(socket, authMessage[1]);
      return;
    }
    send(socket, "sessionAuthResult", { ok: false, reason: "auth" });
    socket.close(1008, "Unauthorized");
    return;
  }

  // 先计数限流再解析 JSON，被限流或格式错误的消息都会计入，持续超限则断开。
  const perSocketLimit = socket.isHost
    ? RATE_LIMIT_HOST_SESSION_MESSAGES_PER_SOCKET_PER_MINUTE
    : RATE_LIMIT_SESSION_MESSAGES_PER_SOCKET_PER_MINUTE;
  const messageRate = consumeRateLimits([
    rateLimitRule(
      "sessionMessageSocket",
      socket.rateLimitId,
      perSocketLimit,
      MINUTE_MS,
    ),
    rateLimitRule(
      "sessionMessageIp",
      socket.clientIp,
      RATE_LIMIT_SESSION_MESSAGES_PER_IP_PER_MINUTE,
      MINUTE_MS,
    ),
  ]);
  if (!messageRate.ok) {
    const strikes = recordRateLimitStrike(socket);
    sendSocketRateLimited(socket, messageRate);
    if (strikes >= RATE_LIMIT_STRIKE_LIMIT) {
      socket.close(1013, "Rate limited");
    }
    return;
  }
  socket.rateLimitStrikes = 0;
  socket.lastRateLimitStrikeAt = 0;

  const message = parseSocketMessage(socket, raw);
  if (!message) return;
  const command = message[0];
  let params = message[1];
  const feedback = safeFeedback(message[2]);

  if (command === "sessionAuth") {
    handleSessionAuth(socket, params);
    return;
  }

  switch (command) {
    case "request":
      handleRequest(room, socket, params);
      break;
    case "playerHeartbeat": {
      const player = ensurePlayer(socket.playerId);
      if (player) {
        send(socket, "heartbeatAccepted", { playerId: player.playerId });
      } else {
        send(socket, "heartbeatRejected", { reason: "账户不存在" });
      }
      break;
    }
    case "presenceJoin":
      if (
        isSocketRoomMember(socket) &&
        !socket.isHost &&
        !socket.hasJoinedPresence
      ) {
        registerPresence(room, socket, params && params.name);
      }
      break;
    case "presenceUpdate":
      if (room && !socket.isHost && socket.hasJoinedPresence) {
        updatePresence(room, socket, params && params.name);
      }
      break;
    case "presenceLeave":
      if (
        room &&
        !socket.isHost &&
        (socket.hasJoinedPresence || room.members.has(socket.playerId))
      ) {
        unregisterPresence(room, socket, params && params.name);
      }
      break;
    case "closeRoom":
      if (room && socket.isHost) {
        closeRoom(room);
      }
      break;
    case "hostHeartbeat":
      if (room && socket.isHost) {
        const player = ensurePlayer(socket.playerId, {
          name: params && params.name,
        });
        if (!player) {
          send(socket, "heartbeatRejected", { reason: "账户不存在" });
          break;
        }
        updateHostRoomInfo(room, params);
        room.lastHostHeartbeat = now();
        room.lastActiveAt = room.lastHostHeartbeat;
        broadcastLobby("setRoomDetails", activeRoomDetails());
      }
      break;
    case "direct":
      routeDirect(room, socket, params, feedback);
      break;
    case "setReplyQuota":
      handleSetReplyQuota(room, socket, params);
      break;
    case "deliveryAck":
      if (isSocketRoomMember(socket) && !socket.isHost) {
        acknowledgeDeliveries(room, socket.playerId, params);
      }
      break;
    case "aliveCheck":
      send(socket, "aliveAck", params);
      break;
    case "hostSnapshot":
      if (
        room &&
        socket.isHost &&
        params &&
        typeof params === "object" &&
        !Array.isArray(params)
      ) {
        try {
          if (
            Buffer.byteLength(JSON.stringify(params)) <= MAX_HOST_SNAPSHOT_BYTES
          ) {
            room.grimoireSnapshot = params;
          }
        } catch (e) {
          // Ignore non-serializable snapshots.
        }
      }
      break;
    case "uploadFile":
      if (isSocketRoomMember(socket)) handleUpload(socket, params);
      break;
    default:
      if (!isSocketRoomMember(socket)) {
        send(socket, "roomClosed", { reason: "房间身份已失效。" });
        break;
      }
      if (!isAllowedRoomCommand(socket, command)) break;
      if (socket.isHost) {
        params = sanitizeHostPayload(command, params);
        syncSeatsFromHostCommand(room, command, params);
        if (command === "isReview" && params === true && room && room.replyQuota) {
          setRoomReplyQuota(room, "", 0);
        }
      } else {
        params = normalizePlayerRoomPayload(room, socket, command, params);
        if (params === INVALID_PAYLOAD) break;
      }
      if (room) broadcastRoom(room, socket, command, params, feedback);
      break;
  }

  if (feedback) send(socket, "feedback", feedback);
}

function handleSessionAuth(socket, params = {}) {
  if (socket.isAuthenticated) {
    send(socket, "sessionAuthResult", { ok: true });
    return;
  }

  const player = authenticatePlayer(
    socket.playerId,
    params && params.playerSecret,
  );
  const room = socket.pendingRoom;
  const wantsHost = !!socket.pendingWantsHost;
  if (!player || !room || rooms.get(room.channel) !== room) {
    send(socket, "sessionAuthResult", { ok: false, reason: "auth" });
    socket.close(1008, "Unauthorized");
    return;
  }

  if (isRoomExpired(room)) {
    closeRoom(room, "房间已过期。");
    send(socket, "sessionAuthResult", { ok: false, reason: "roomMissing" });
    socket.close(1008, "Invalid room");
    return;
  }

  if (
    player.currentRoomId !== room.channel ||
    !room.members.has(player.playerId) ||
    (wantsHost && room.storytellerId !== player.playerId)
  ) {
    send(socket, "sessionAuthResult", { ok: false, reason: "binding" });
    socket.close(1008, "Invalid room binding");
    return;
  }

  socket.isAuthenticated = true;
  socket.room = room;
  socket.isHost = false;
  delete socket.pendingRoom;
  delete socket.pendingWantsHost;

  player.sockets.add(socket);
  player.lastHeartbeat = now();

  if (wantsHost) {
    const currentHostOpen =
      room.host && room.host.readyState === WebSocket.OPEN;
    if (currentHostOpen && room.host !== socket) room.host.close(1000);
    room.host = socket;
    socket.isHost = true;
    room.lastHostHeartbeat = now();
    room.lastActiveAt = room.lastHostHeartbeat;
    broadcastRoom(room, socket, "storytellerOnline", true);
    broadcastRoom(room, socket, "storytellerName", room.hostName || "说书人");
    flushPendingSeatVacates(room);
    broadcastLobby("setRoomDetails", activeRoomDetails());
  } else {
    room.clients.set(player.playerId, socket);
    sendHostOnlinePlayers(room);
  }

  send(socket, "sessionAuthResult", {
    ok: true,
    role: wantsHost ? "storyteller" : "player",
    ...(wantsHost ? { hostTakeoverCode: room.hostTakeoverCode } : {}),
  });
  if (wantsHost) {
    sendHostOnlinePlayers(room);
    sendHostDeliveryStatus(room);
    sendHostReplyQuotaState(room);
  } else {
    flushPendingDeliveries(room, player.playerId, socket);
    const currentQuota =
      room.replyQuota && room.replyQuota.playerId === player.playerId
        ? room.replyQuota.remaining
        : 0;
    send(socket, "replyQuotaUpdate", {
      remaining: currentQuota,
      sync: true,
    });
  }
}

function attachSession(socket, pathname) {
  const parts = pathname.split("/").filter(Boolean);
  const channel = safeRoomCode(parts[1]);
  const playerId = safePlayerId(parts[2]);
  const wantsHost = parts[3] === "host";
  const player = players.get(playerId);
  if (!channel || !player) {
    socket.close(1008, "Invalid room");
    return;
  }

  const existingRoom = rooms.get(channel);
  if (existingRoom && isRoomExpired(existingRoom)) {
    closeRoom(existingRoom, "房间已过期。");
  }
  const room = rooms.get(channel);
  if (
    !room ||
    player.currentRoomId !== channel ||
    !room.members.has(playerId) ||
    (wantsHost && room.storytellerId !== playerId)
  ) {
    socket.close(1008, "Invalid room binding");
    return;
  }
  socket.type = "session";
  socket.channel = channel;
  socket.playerId = playerId;
  socket.room = null;
  socket.pendingRoom = room;
  socket.pendingWantsHost = wantsHost;
  socket.isAuthenticated = false;
  socket.isHost = false;
  socket.rateLimitId = `session-${++socketSequence}`;
  socket.rateLimitStrikes = 0;
  socket.hasJoinedPresence = false;
  socket.hasLeftPresence = false;
  socket.displayName = "";

  socket.on("message", (data) => handleSessionMessage(socket, data.toString()));
  socket.on("close", () => {
    if (!socket.isAuthenticated) return;
    const activePlayer = players.get(playerId);
    if (activePlayer) activePlayer.sockets.delete(socket);
    const activeRoom = socket.room;
    if (!activeRoom) return;
    const wasCurrentClient = activeRoom.clients.get(playerId) === socket;
    if (wasCurrentClient) {
      activeRoom.clients.delete(playerId);
      sendHostOnlinePlayers(activeRoom);
    }
    if (activeRoom.host === socket) {
      broadcastRoom(activeRoom, socket, "storytellerOnline", false);
      activeRoom.host = null;
      activeRoom.lastActiveAt = now();
      broadcastLobby("setRoomDetails", activeRoomDetails());
    }
  });
}

function sendLobbyResult(socket, command, requestId, payload = {}) {
  send(socket, command, { requestId, ...payload });
}

function handleIdentifyPlayer(socket, params = {}) {
  const requestId = params.requestId;
  const identifyRate = consumeRateLimits([
    rateLimitRule(
      "identifyPlayerIp",
      socket.clientIp,
      RATE_LIMIT_IDENTIFY_PLAYER_PER_HOUR,
      HOUR_MS,
    ),
  ]);
  if (!identifyRate.ok) {
    sendLobbyRateLimited(socket, "identifyPlayer", requestId, identifyRate);
    return;
  }
  const candidatePlayerId = safePlayerId(params.candidatePlayerId);
  const candidatePlayerSecret = params.candidatePlayerSecret;
  const profile = params.profile || {};
  let player = candidatePlayerId
    ? authenticatePlayer(candidatePlayerId, candidatePlayerSecret, profile)
    : null;
  if (player) {
    logPlayerAccess(socket, "identify", player, profile);
    sendLobbyResult(socket, "identifyPlayerResult", requestId, {
      status: "playerAccepted",
      playerId: player.playerId,
      playerSecret: player.playerSecret,
      name: player.name,
      currentRoomId: player.currentRoomId,
      roomRole: player.roomRole,
    });
    return;
  }
  if (!profile.name) {
    sendLobbyResult(socket, "identifyPlayerResult", requestId, {
      status: "playerMissing",
      reason: "用户已不存在，需要重新建立",
    });
    return;
  }
  player = createPlayer(profile);
  logPlayerAccess(socket, "identify", player, profile);
  sendLobbyResult(socket, "identifyPlayerResult", requestId, {
    status: "playerCreated",
    playerId: player.playerId,
    playerSecret: player.playerSecret,
    name: player.name,
    currentRoomId: "",
    roomRole: "none",
  });
}

function handleCreateRoom(socket, params = {}) {
  const requestId = params.requestId;
  const player = authenticatePlayer(
    params.playerId,
    params.playerSecret,
    params.profile || {},
  );
  if (!player) {
    sendLobbyResult(socket, "createRoomResult", requestId, {
      ok: false,
      reason: "账户不存在",
    });
    return;
  }
  const createRoomRate = consumeRateLimits([
    rateLimitRule(
      "createRoomIpMinute",
      socket.clientIp,
      RATE_LIMIT_CREATE_ROOM_PER_MINUTE,
      MINUTE_MS,
    ),
    rateLimitRule(
      "createRoomIpHour",
      socket.clientIp,
      RATE_LIMIT_CREATE_ROOM_PER_HOUR,
      HOUR_MS,
    ),
  ]);
  if (!createRoomRate.ok) {
    sendLobbyRateLimited(socket, "createRoom", requestId, createRoomRate);
    return;
  }
  removePlayerFromCurrentRoom(player, "玩家已切换房间。");
  let roomCode;
  try {
    roomCode = generateRoomCode();
  } catch (e) {
    sendLobbyResult(socket, "createRoomResult", requestId, {
      ok: false,
      reason: "暂时无法生成房间号，请稍后再试。",
    });
    return;
  }
  const room = createRoomRecord(roomCode, player, params);
  logPlayerAccess(socket, "create-room", player, params.profile || {});
  logRoomAccess("create", room, player.playerId);
  addRoomToLobby(room.channel);
  sendLobbyResult(socket, "createRoomResult", requestId, {
    ok: true,
    roomCode: room.channel,
    playerId: player.playerId,
    hostTakeoverCode: room.hostTakeoverCode,
  });
}

function handleJoinRoom(socket, params = {}) {
  const requestId = params.requestId;
  const player = authenticatePlayer(
    params.playerId,
    params.playerSecret,
    params.profile || {},
  );
  const roomCode = safeRoomCode(params.roomCode);
  const room = roomCode ? rooms.get(roomCode) : null;
  if (!player) {
    sendLobbyResult(socket, "joinRoomResult", requestId, {
      ok: false,
      reason: "账户不存在",
    });
    return;
  }
  const joinRoomRate = consumeRateLimits([
    rateLimitRule(
      "joinRoomIp",
      socket.clientIp,
      RATE_LIMIT_JOIN_ROOM_PER_MINUTE,
      MINUTE_MS,
    ),
  ]);
  if (!joinRoomRate.ok) {
    sendLobbyRateLimited(socket, "joinRoom", requestId, joinRoomRate);
    return;
  }
  if (!room || isRoomExpired(room)) {
    sendLobbyResult(socket, "joinRoomResult", requestId, {
      ok: false,
      reason: "missing",
    });
    return;
  }
  if (room.storytellerId === player.playerId) {
    player.currentRoomId = room.channel;
    player.roomRole = "storyteller";
    player.seat = null;
    room.members.set(player.playerId, player.name || "说书人");
    logPlayerAccess(socket, "join-room", player, params.profile || {});
    logRoomAccess("join", room, player.playerId);
    sendLobbyResult(socket, "joinRoomResult", requestId, {
      ok: true,
      roomCode: room.channel,
      playerId: player.playerId,
      role: "storyteller",
      hasPassword: room.hasPassword,
    });
    return;
  }
  const passwordFailureRule = rateLimitRule(
    "joinPasswordFailure",
    `${socket.clientIp}:${room.channel}`,
    RATE_LIMIT_JOIN_PASSWORD_FAILS,
    RATE_LIMIT_JOIN_PASSWORD_WINDOW_MS,
  );
  if (room.hasPassword) {
    const passwordFailureRate = checkRateLimit(passwordFailureRule);
    if (!passwordFailureRate.ok) {
      sendLobbyRateLimited(socket, "joinRoom", requestId, passwordFailureRate);
      return;
    }
  }
  if (
    room.hasPassword &&
    !timingSafeEqualString(room.password, safePassword(params.password))
  ) {
    consumeRateLimits([passwordFailureRule]);
    sendLobbyResult(socket, "joinRoomResult", requestId, {
      ok: false,
      reason: "password",
    });
    return;
  }
  removePlayerFromCurrentRoom(player, "玩家已切换房间。");
  player.currentRoomId = room.channel;
  player.roomRole = "player";
  player.seat = null;
  room.members.set(player.playerId, player.name || "玩家");
  logPlayerAccess(socket, "join-room", player, params.profile || {});
  logRoomAccess("join", room, player.playerId);
  sendLobbyResult(socket, "joinRoomResult", requestId, {
    ok: true,
    roomCode: room.channel,
    playerId: player.playerId,
    role: "player",
    hasPassword: room.hasPassword,
  });
}

function handleValidateSession(socket, params = {}) {
  const requestId = params.requestId;
  const player = authenticatePlayer(params.playerId, params.playerSecret);
  const roomCode = safeRoomCode(params.roomCode);
  const room = roomCode ? rooms.get(roomCode) : null;
  let reason = "";
  let role = "none";
  const ok = !!(
    player &&
    room &&
    !isRoomExpired(room) &&
    player.currentRoomId === room.channel &&
    room.members.has(player.playerId)
  );
  if (ok) {
    role = player.roomRole;
  } else if (!player) {
    reason = "accountMissing";
  } else if (!room || isRoomExpired(room)) {
    reason = "roomMissing";
  } else if (room.storytellerId === player.playerId) {
    reason = "storytellerMismatch";
  } else {
    reason = "notMember";
  }
  sendLobbyResult(socket, "validateSessionResult", requestId, {
    ok,
    reason,
    playerId: player ? player.playerId : "",
    roomCode: room ? room.channel : "",
    role,
    hasPassword: room ? !!room.hasPassword : false,
    ...(ok && role === "storyteller"
      ? { hostTakeoverCode: room.hostTakeoverCode }
      : {}),
  });
}

function handleTakeoverHost(socket, params = {}) {
  const requestId = params.requestId;
  const player = authenticatePlayer(
    params.playerId,
    params.playerSecret,
    params.profile || {},
  );
  if (!player) {
    sendLobbyResult(socket, "takeoverHostResult", requestId, {
      ok: false,
      reason: "账户不存在",
    });
    return;
  }
  const roomCode = safeRoomCode(params.roomCode);
  const room = roomCode ? rooms.get(roomCode) : null;
  if (!room || isRoomExpired(room)) {
    sendLobbyResult(socket, "takeoverHostResult", requestId, {
      ok: false,
      reason: "missing",
    });
    return;
  }
  const takeoverFailureRule = rateLimitRule(
    "takeoverFailure",
    `${socket.clientIp}:${room.channel}`,
    RATE_LIMIT_TAKEOVER_FAILS,
    RATE_LIMIT_TAKEOVER_WINDOW_MS,
  );
  const takeoverIpFailureRule = rateLimitRule(
    "takeoverFailureIp",
    socket.clientIp,
    RATE_LIMIT_TAKEOVER_FAILS_PER_IP,
    RATE_LIMIT_TAKEOVER_IP_WINDOW_MS,
  );
  const takeoverIpDayFailureRule = rateLimitRule(
    "takeoverFailureIpDay",
    socket.clientIp,
    RATE_LIMIT_TAKEOVER_FAILS_PER_IP_PER_DAY,
    RATE_LIMIT_TAKEOVER_IP_DAY_WINDOW_MS,
  );
  const adminTakeoverIpFailureRule = rateLimitRule(
    "adminTakeoverFailureIp",
    socket.clientIp,
    RATE_LIMIT_ADMIN_TAKEOVER_FAILS_PER_IP,
    RATE_LIMIT_ADMIN_TAKEOVER_IP_WINDOW_MS,
  );
  for (const rule of [
    takeoverFailureRule,
    takeoverIpFailureRule,
    takeoverIpDayFailureRule,
  ]) {
    const rate = checkRateLimit(rule);
    if (!rate.ok) {
      sendLobbyRateLimited(socket, "takeoverHost", requestId, rate);
      return;
    }
  }
  const rawProvidedCode = String(params.takeoverCode || "")
    .trim()
    .slice(0, 128);
  const providedCode = normalizeTakeoverCode(rawProvidedCode);
  const isRoomCodeMatch = timingSafeEqualString(
    room.hostTakeoverCode,
    providedCode,
  );
  const adminTakeoverIpRate = checkRateLimit(adminTakeoverIpFailureRule);
  const isAdminCodeMatch =
    Boolean(ADMIN_TAKEOVER_CODE) &&
    adminTakeoverIpRate.ok &&
    timingSafeEqualString(ADMIN_TAKEOVER_CODE, rawProvidedCode);
  if (!isRoomCodeMatch && !isAdminCodeMatch) {
    // 同步记账，避免并发请求绕过限流；即使某项已达上限也不影响其余桶递增。
    [
      takeoverFailureRule,
      takeoverIpFailureRule,
      takeoverIpDayFailureRule,
      adminTakeoverIpFailureRule,
    ].forEach((rule) => consumeRateLimits([rule]));
    sendLobbyResult(socket, "takeoverHostResult", requestId, {
      ok: false,
      reason: "takeoverCode",
    });
    return;
  }

  if (player.currentRoomId && player.currentRoomId !== room.channel) {
    removePlayerFromCurrentRoom(player, "玩家已切换房间。");
  }

  const previousStorytellerId = room.storytellerId;
  if (previousStorytellerId && previousStorytellerId !== player.playerId) {
    const oldHostSocket = room.host;
    if (oldHostSocket && oldHostSocket.readyState === WebSocket.OPEN) {
      send(oldHostSocket, "roomClosed", {
        reason: "说书人身份已在其他设备接管。",
      });
      setTimeout(() => {
        if (oldHostSocket.readyState === WebSocket.OPEN) {
          oldHostSocket.close(1000, "Host taken over");
        }
      }, 50);
    }
    const oldStoryteller = players.get(previousStorytellerId);
    if (oldStoryteller) {
      if (oldStoryteller.currentRoomId === room.channel) {
        oldStoryteller.currentRoomId = "";
        oldStoryteller.roomRole = "none";
        oldStoryteller.seat = null;
      }
      if (oldStoryteller.createdRoomId === room.channel) {
        oldStoryteller.createdRoomId = "";
      }
    }
    room.members.delete(previousStorytellerId);
    room.announcedMembers.delete(previousStorytellerId);
  }

  const existingClientSocket = room.clients.get(player.playerId);
  if (existingClientSocket) {
    room.clients.delete(player.playerId);
    if (existingClientSocket.readyState === WebSocket.OPEN) {
      existingClientSocket.close(1000, "Promoted to host");
    }
  }
  if (room.pendingDeliveries) room.pendingDeliveries.delete(player.playerId);
  if (room.replyQuota && room.replyQuota.playerId === player.playerId) {
    room.replyQuota = null;
  }

  room.storytellerId = player.playerId;
  room.hostPlayerId = player.playerId;
  room.host = null;
  room.hostName = player.name || "说书人";
  room.hostTakeoverCode = randomTakeoverCode();
  room.lastHostHeartbeat = now();
  room.lastActiveAt = room.lastHostHeartbeat;
  player.currentRoomId = room.channel;
  player.roomRole = "storyteller";
  player.createdRoomId = room.channel;
  player.seat = null;
  room.members.set(player.playerId, player.name || "说书人");

  logPlayerAccess(socket, "takeover-host", player, params.profile || {});
  logRoomAccess(
    isAdminCodeMatch && !isRoomCodeMatch ? "takeover-admin" : "takeover",
    room,
    player.playerId,
  );
  broadcastLobby("setRoomDetails", activeRoomDetails());

  sendLobbyResult(socket, "takeoverHostResult", requestId, {
    ok: true,
    roomCode: room.channel,
    playerId: player.playerId,
    hostTakeoverCode: room.hostTakeoverCode,
    roomPassword: room.password || "",
    snapshot: room.grimoireSnapshot || null,
  });
}

function handlePlayerHeartbeat(socket, params = {}) {
  const requestId = params.requestId;
  const player = authenticatePlayer(params.playerId, params.playerSecret);
  if (!player) {
    sendLobbyResult(socket, "playerHeartbeatResult", requestId, {
      ok: false,
      reason: "账户不存在",
    });
    return;
  }
  sendLobbyResult(socket, "playerHeartbeatResult", requestId, {
    ok: true,
    playerId: player.playerId,
  });
}

function attachLobby(socket) {
  socket.type = "lobby";
  socket.rateLimitId = `lobby-${++socketSequence}`;
  lobbies.add(socket);
  sendLobbyRooms(socket);
  socket.on("message", (data) => {
    const raw = data.toString();
    // 先计数限流再解析；消息已被 lobbyWss 限制在 LOBBY_MAX_PAYLOAD_BYTES 以内。
    const messageRate = consumeRateLimits([
      rateLimitRule(
        "lobbyMessageSocket",
        socket.rateLimitId,
        RATE_LIMIT_LOBBY_MESSAGES_PER_SOCKET_PER_MINUTE,
        MINUTE_MS,
      ),
      rateLimitRule(
        "lobbyMessageIp",
        socket.clientIp,
        RATE_LIMIT_LOBBY_MESSAGES_PER_IP_PER_MINUTE,
        MINUTE_MS,
      ),
    ]);
    const message = parseSocketMessage(socket, raw);
    if (!message) return;
    const command = message[0];
    const params = message[1];
    const requestId = params && params.requestId;
    if (!messageRate.ok) {
      socket.rateLimitStrikes = (socket.rateLimitStrikes || 0) + 1;
      sendLobbyRateLimited(socket, command, requestId, messageRate);
      if (socket.rateLimitStrikes >= RATE_LIMIT_STRIKE_LIMIT) {
        socket.close(1013, "Rate limited");
      }
      return;
    }
    socket.rateLimitStrikes = 0;
    if (command === "refreshRoomsLive") {
      const refreshRate = consumeRateLimits([
        rateLimitRule(
          "refreshRoomsLiveSocket",
          socket.rateLimitId,
          RATE_LIMIT_REFRESH_ROOMS_LIVE_PER_SOCKET_PER_MINUTE,
          MINUTE_MS,
        ),
        rateLimitRule(
          "refreshRoomsLiveIp",
          socket.clientIp,
          RATE_LIMIT_REFRESH_ROOMS_LIVE_PER_IP_PER_MINUTE,
          MINUTE_MS,
        ),
      ]);
      if (!refreshRate.ok) {
        sendLobbyRateLimited(socket, command, requestId, refreshRate);
        return;
      }
    }
    if (command === "refreshRooms") sendLobbyRooms(socket);
    if (command === "refreshRoomsLive") sendLobbyRooms(socket, true);
    if (command === "identifyPlayer") handleIdentifyPlayer(socket, params);
    if (command === "createRoom") handleCreateRoom(socket, params);
    if (command === "joinRoom") handleJoinRoom(socket, params);
    if (command === "takeoverHost") handleTakeoverHost(socket, params);
    if (command === "validateSession") handleValidateSession(socket, params);
    if (command === "playerHeartbeat") handlePlayerHeartbeat(socket, params);
  });
  socket.on("close", () => lobbies.delete(socket));
}

server.on("upgrade", (req, socket, head) => {
  const clientIp = requestIp(req, socket);
  let pathname;
  try {
    pathname = new URL(
      req.url || "",
      `http://${req.headers.host || "localhost"}`,
    ).pathname;
  } catch (e) {
    rejectUpgrade(socket, 400, "Bad Request");
    return;
  }
  if (!pathname.startsWith("/ws/") && !pathname.startsWith("/lobby/")) {
    socket.destroy();
    return;
  }

  if (activeConnectionCount(clientIp) >= RATE_LIMIT_WS_CONNECTIONS_PER_IP) {
    rejectUpgrade(socket, 429, "Too Many Requests", MINUTE_MS);
    return;
  }

  const upgradeRate = consumeRateLimits([
    rateLimitRule(
      "wsUpgradeIp",
      clientIp,
      RATE_LIMIT_WS_UPGRADE_PER_MINUTE,
      MINUTE_MS,
    ),
  ]);
  if (!upgradeRate.ok) {
    rejectUpgrade(socket, 429, "Too Many Requests", upgradeRate.retryAfterMs);
    return;
  }

  const targetWss = pathname.startsWith("/ws/") ? wss : lobbyWss;
  targetWss.handleUpgrade(req, socket, head, (ws) => {
    ws.clientIp = clientIp;
    ws.isAlive = true;
    ws.on("pong", () => {
      ws.isAlive = true;
    });
    ws.on("message", () => {
      ws.isAlive = true;
    });
    ws.on("error", handleSocketError);
    addActiveConnection(clientIp);
    ws.once("close", () => removeActiveConnection(clientIp));
    if (pathname.startsWith("/ws/")) {
      attachSession(ws, pathname);
    } else {
      attachLobby(ws);
    }
  });
});

function probeWebSocketServer(wsServer) {
  wsServer.clients.forEach((ws) => {
    if (ws.isAlive === false) {
      ws.terminate();
      return;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (e) {
      ws.terminate();
    }
  });
}

setInterval(() => {
  probeWebSocketServer(wss);
  probeWebSocketServer(lobbyWss);
}, WS_HEARTBEAT_INTERVAL_MS);

setInterval(cleanupExpiredPlayers, PLAYER_CLEANUP_MS);

server.listen(port, host, () => {
  console.log(`Townsquare local server listening on http://${host}:${port}`);
  console.log(`Serving ${staticRoot}`);
  if (ADMIN_TAKEOVER_CODE) {
    console.log("Admin takeover code: enabled");
  }
});
