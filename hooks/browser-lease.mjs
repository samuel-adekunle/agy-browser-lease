#!/usr/bin/env node

// src/lease.ts
import { spawn } from "node:child_process";
import path4 from "node:path";
import { setTimeout as delay2 } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// src/conversation.ts
import { readFileSync } from "node:fs";
import os2 from "node:os";
import path2 from "node:path";

// src/lock.ts
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
var DEFAULT_LOCK_TIMEOUT_MS = 5000;
var DEFAULT_CORRUPT_LOCK_GRACE_MS = 2000;
var MAX_STATE_BYTES = 1048576;
var MAX_LOCK_BYTES = 65536;
var LOCK_RETRY_MS = 15;
var WIN32_RETRY_BACKOFFS_MS = [10, 20, 40, 80, 120];
var WIN32_TRANSIENT_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function asString(value) {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}
function asNumber(value, fallback = 0) {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}
function errorCode(err) {
  return isRecord(err) && typeof err.code === "string" ? err.code : undefined;
}
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
function withWin32Retry(fn) {
  let attempt = 0;
  while (true) {
    try {
      return fn();
    } catch (err) {
      const code = errorCode(err);
      const waitMs = WIN32_RETRY_BACKOFFS_MS[attempt];
      if (process.platform !== "win32" || !code || !WIN32_TRANSIENT_CODES.has(code) || waitMs === undefined) {
        throw err;
      }
      sleepSync(waitMs);
      attempt += 1;
    }
  }
}
function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = errorCode(err);
    if (code === "EPERM") {
      return true;
    }
    return false;
  }
}
function resolveStateDir(env = process.env) {
  const override = env.BROWSER_LEASE_DIR?.trim() || env.AGY_BROWSER_LEASE_DIR?.trim();
  if (override) {
    return override;
  }
  const xdg = env.XDG_RUNTIME_DIR?.trim();
  if (xdg) {
    return xdg;
  }
  if (process.platform === "linux" && typeof process.getuid === "function") {
    const linuxRuntime = `/run/user/${process.getuid()}`;
    if (existsSync(linuxRuntime)) {
      return linuxRuntime;
    }
  }
  return path.join(os.homedir(), ".local", "state", "browser-lease");
}
function ensureSafeStateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 448 });
  if (process.platform === "win32") {
    return;
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Unsafe browser-lease state directory (not a real directory): ${dir}`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`Unsafe browser-lease state directory (foreign owner): ${dir}`);
  }
  if ((st.mode & 18) !== 0) {
    chmodSync(dir, 448);
  }
}
function statePaths(env = process.env) {
  const dir = resolveStateDir(env);
  ensureSafeStateDir(dir);
  return {
    dir,
    lockPath: path.join(dir, "browser-lease.lock"),
    leasePath: path.join(dir, "browser-lease.json")
  };
}
function emptyState() {
  return {
    version: 3,
    lease: null,
    reservation: null,
    waiters: [],
    messageLog: []
  };
}
function readRegularFileBounded(filePath, maxBytes) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = withWin32Retry(() => openSync(filePath, flags));
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Expected regular file: ${filePath}`);
    }
    if (st.size > maxBytes) {
      throw new Error(`File exceeds maximum size (${maxBytes} bytes): ${filePath}`);
    }
    const chunks = [];
    const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
    let total = 0;
    while (true) {
      const read = readSync(fd, buf, 0, Math.min(buf.length, maxBytes + 1 - total), null);
      if (read === 0) {
        break;
      }
      total += read;
      if (total > maxBytes) {
        throw new Error(`File exceeds maximum size (${maxBytes} bytes): ${filePath}`);
      }
      chunks.push(Buffer.from(buf.subarray(0, read)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
function normalizeAgent(raw) {
  return raw === "opencode" ? "opencode" : "agy";
}
function makePeerKey(agent, rootSessionId) {
  return `${agent}:${rootSessionId}`;
}
function normalizeActiveLease(raw) {
  if (!isRecord(raw)) {
    return null;
  }
  const agent = normalizeAgent(raw.agent);
  const rootSessionId = asString(raw.rootSessionId) || asString(raw.rootConversationId);
  const sessionId = asString(raw.sessionId) || asString(raw.conversationId) || rootSessionId;
  if (!rootSessionId) {
    return null;
  }
  const lease = {
    agent,
    sessionId,
    rootSessionId,
    parentSessionId: asString(raw.parentSessionId) || asString(raw.parentConversationId),
    peerKey: asString(raw.peerKey) || makePeerKey(agent, rootSessionId),
    holderTitle: asString(raw.holderTitle) || rootSessionId,
    lastTool: asString(raw.lastTool),
    acquiredAt: asNumber(raw.acquiredAt, 0),
    renewedAt: asNumber(raw.renewedAt, 0),
    expiresAt: asNumber(raw.expiresAt, 0)
  };
  const locationDir = asString(raw.locationDir);
  if (locationDir) {
    lease.locationDir = locationDir;
  }
  const pid = asNumber(raw.pid, 0);
  if (Number.isInteger(pid) && pid > 0) {
    lease.pid = pid;
  }
  return lease;
}
function normalizeReservation(raw) {
  if (!isRecord(raw)) {
    return null;
  }
  const agent = normalizeAgent(raw.agent);
  const rootSessionId = asString(raw.rootSessionId) || asString(raw.rootConversationId);
  if (!rootSessionId) {
    return null;
  }
  const reservation = {
    agent,
    rootSessionId,
    peerKey: asString(raw.peerKey) || makePeerKey(agent, rootSessionId),
    title: asString(raw.title) || rootSessionId,
    grantedByPeerKey: asString(raw.grantedByPeerKey) || (asString(raw.grantedByRootId) ? makePeerKey("agy", asString(raw.grantedByRootId)) : ""),
    grantedAt: asNumber(raw.grantedAt, 0),
    expiresAt: asNumber(raw.expiresAt, 0)
  };
  const locationDir = asString(raw.locationDir);
  if (locationDir) {
    reservation.locationDir = locationDir;
  }
  return reservation;
}
function normalizeWaiter(raw) {
  if (!isRecord(raw)) {
    return null;
  }
  const agent = normalizeAgent(raw.agent);
  const rootSessionId = asString(raw.rootSessionId) || asString(raw.rootConversationId);
  if (!rootSessionId) {
    return null;
  }
  const note = typeof raw.note === "string" && raw.note.trim() ? raw.note.trim() : undefined;
  const entry = {
    agent,
    sessionId: asString(raw.sessionId) || asString(raw.conversationId) || rootSessionId,
    rootSessionId,
    peerKey: asString(raw.peerKey) || makePeerKey(agent, rootSessionId),
    title: asString(raw.title) || rootSessionId,
    enqueuedAt: asNumber(raw.enqueuedAt, 0),
    updatedAt: asNumber(raw.updatedAt, 0),
    expiresAt: asNumber(raw.expiresAt, 0)
  };
  const locationDir = asString(raw.locationDir);
  if (locationDir) {
    entry.locationDir = locationDir;
  }
  if (note !== undefined) {
    entry.note = note;
  }
  return entry;
}
var MESSAGE_KINDS = new Set(["request", "handoff", "reply", "notify"]);
var MAX_MESSAGE_LOG = 64;
function normalizeMessageLog(raw) {
  if (!Array.isArray(raw)) {
    return [];
  }
  const entries = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const fromPeerKey = asString(item.fromPeerKey);
    const toPeerKey = asString(item.toPeerKey);
    const kindRaw = asString(item.kind);
    const sentAt = asNumber(item.sentAt, 0);
    if (!fromPeerKey || !toPeerKey || !MESSAGE_KINDS.has(kindRaw) || !sentAt) {
      continue;
    }
    entries.push({ fromPeerKey, toPeerKey, kind: kindRaw, sentAt });
  }
  if (entries.length > MAX_MESSAGE_LOG) {
    return entries.slice(entries.length - MAX_MESSAGE_LOG);
  }
  return entries;
}
function readState(leasePath) {
  let rawText;
  try {
    rawText = readRegularFileBounded(leasePath, MAX_STATE_BYTES);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return emptyState();
    }
    throw err;
  }
  let data;
  try {
    data = JSON.parse(rawText);
  } catch (err) {
    if (err instanceof SyntaxError) {
      return emptyState();
    }
    throw err;
  }
  if (!isRecord(data)) {
    return emptyState();
  }
  if (data.version !== undefined && data.version !== 2 && data.version !== 3) {
    throw new Error(`Unsupported lease state version: ${String(data.version)}`);
  }
  if (data.version === 3) {
    const waitersRaw = Array.isArray(data.waiters) ? data.waiters : [];
    const waiters = [];
    for (const item of waitersRaw) {
      const waiter = normalizeWaiter(item);
      if (waiter) {
        waiters.push(waiter);
      }
    }
    return {
      version: 3,
      lease: normalizeActiveLease(data.lease),
      reservation: normalizeReservation(data.reservation),
      waiters,
      messageLog: normalizeMessageLog(data.messageLog)
    };
  }
  if (data.version === 2) {
    const waitersRaw = Array.isArray(data.waiters) ? data.waiters : [];
    const waiters = [];
    for (const item of waitersRaw) {
      const waiter = normalizeWaiter(item);
      if (waiter) {
        waiters.push(waiter);
      }
    }
    return {
      version: 3,
      lease: normalizeActiveLease(data.lease),
      reservation: normalizeReservation(data.reservation),
      waiters,
      messageLog: []
    };
  }
  if (typeof data.rootConversationId === "string" && data.rootConversationId.length > 0) {
    const legacy = normalizeActiveLease(data);
    if (legacy) {
      return {
        version: 3,
        lease: legacy,
        reservation: null,
        waiters: [],
        messageLog: []
      };
    }
  }
  return emptyState();
}
function unlinkIfExists(filePath) {
  try {
    withWin32Retry(() => unlinkSync(filePath));
  } catch (err) {
    if (errorCode(err) !== "ENOENT") {
      throw err;
    }
  }
}
function writeState(leasePath, state) {
  const tmpPath = `${leasePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(tmpPath, "wx", 384);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(state, null, 2)}
`, "utf8");
    } finally {
      closeSync(fd);
    }
    withWin32Retry(() => renameSync(tmpPath, leasePath));
  } catch (err) {
    try {
      unlinkIfExists(tmpPath);
    } catch {}
    throw err;
  }
}
function readLockData(lockPath) {
  let rawText;
  try {
    rawText = readRegularFileBounded(lockPath, MAX_LOCK_BYTES);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT") {
      return null;
    }
    throw err;
  }
  try {
    const raw = JSON.parse(rawText);
    if (!isRecord(raw)) {
      return null;
    }
    const { pid, token, createdAtMs } = raw;
    if (typeof pid === "number" && typeof token === "string" && typeof createdAtMs === "number") {
      return { pid, token, createdAtMs };
    }
    return null;
  } catch {
    return null;
  }
}
function isLockStatStale(st, data, nowMs, isPidAlive, corruptGraceMs) {
  if (data) {
    return !isPidAlive(data.pid);
  }
  return nowMs() - st.mtimeMs > corruptGraceMs;
}
function lstatSafe(filePath) {
  try {
    const st = lstatSync(filePath);
    return {
      dev: st.dev,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      isFile: st.isFile(),
      isSymbolicLink: st.isSymbolicLink()
    };
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return null;
    }
    throw err;
  }
}
function unlinkIfSameFile(filePath, expected, expectedToken, requireCorrupt = false) {
  const curStat = lstatSafe(filePath);
  if (!curStat?.isFile || curStat.dev !== expected.dev || curStat.ino !== expected.ino) {
    return false;
  }
  if (expectedToken !== undefined) {
    const curData = readLockData(filePath);
    if (!curData || curData.token !== expectedToken) {
      return false;
    }
  } else if (requireCorrupt) {
    const curData = readLockData(filePath);
    if (curData !== null) {
      return false;
    }
  }
  unlinkIfExists(filePath);
  return true;
}
function createLockFile(filePath, payload) {
  const fd = openSync(filePath, "wx", 384);
  let closed = false;
  let fileId = null;
  const closeOnce = () => {
    if (!closed) {
      closed = true;
      closeSync(fd);
    }
  };
  try {
    const st = fstatSync(fd);
    fileId = { dev: st.dev, ino: st.ino };
    writeFileSync(fd, JSON.stringify(payload), "utf8");
    closeOnce();
    return fileId;
  } catch (err) {
    try {
      closeOnce();
    } catch {}
    try {
      if (fileId) {
        unlinkIfSameFile(filePath, fileId);
      } else {
        unlinkIfExists(filePath);
      }
    } catch {}
    throw err;
  }
}
function tryReapStaleLock(lockPath, origStat, origData, nowMs, isPidAlive, corruptGraceMs) {
  const reapPath = `${lockPath}.reap`;
  const reapToken = randomUUID();
  let reapId;
  try {
    reapId = createLockFile(reapPath, {
      pid: process.pid,
      token: reapToken,
      createdAtMs: nowMs()
    });
  } catch (err) {
    if (errorCode(err) !== "EEXIST") {
      throw err;
    }
    const existingReap = lstatSafe(reapPath);
    if (!existingReap) {
      return false;
    }
    if (!existingReap.isFile) {
      throw new Error(`Unsafe lock reaper path (not a regular file): ${reapPath}`);
    }
    const existingReapData = readLockData(reapPath);
    if (isLockStatStale(existingReap, existingReapData, nowMs, isPidAlive, corruptGraceMs)) {
      unlinkIfSameFile(reapPath, existingReap, existingReapData?.token, existingReapData === null);
    }
    return false;
  }
  try {
    const curStat = lstatSafe(lockPath);
    if (!curStat) {
      return true;
    }
    if (!curStat.isFile) {
      throw new Error(`Unsafe lock path (not a regular file): ${lockPath}`);
    }
    if (curStat.dev !== origStat.dev || curStat.ino !== origStat.ino) {
      return false;
    }
    const curData = readLockData(lockPath);
    if (!isLockStatStale(curStat, curData, nowMs, isPidAlive, corruptGraceMs)) {
      return false;
    }
    return unlinkIfSameFile(lockPath, origStat, origData?.token, origData === null);
  } finally {
    unlinkIfSameFile(reapPath, reapId, reapToken);
  }
}
async function withFileLock(lockPath, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const corruptGraceMs = options.corruptGraceMs ?? DEFAULT_CORRUPT_LOCK_GRACE_MS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const nowMs = options.nowMs ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms) => delay(ms));
  const deadline = nowMs() + timeoutMs;
  const token = randomUUID();
  let acquired = false;
  let myFileId = null;
  let attempts = 0;
  while (!acquired) {
    if (attempts > 0 && nowMs() >= deadline) {
      throw new Error(`Timed out acquiring lock: ${lockPath}`);
    }
    attempts += 1;
    try {
      myFileId = createLockFile(lockPath, {
        pid: process.pid,
        token,
        createdAtMs: nowMs()
      });
      acquired = true;
    } catch (err) {
      if (errorCode(err) !== "EEXIST") {
        throw err;
      }
      const existingStat = lstatSafe(lockPath);
      if (existingStat) {
        if (!existingStat.isFile) {
          throw new Error(`Unsafe lock path (not a regular file): ${lockPath}`);
        }
        const existingData = readLockData(lockPath);
        if (isLockStatStale(existingStat, existingData, nowMs, isPidAlive, corruptGraceMs)) {
          tryReapStaleLock(lockPath, existingStat, existingData, nowMs, isPidAlive, corruptGraceMs);
        }
      }
      if (nowMs() >= deadline) {
        throw new Error(`Timed out acquiring lock: ${lockPath}`);
      }
      await sleep(LOCK_RETRY_MS);
    }
  }
  try {
    return await fn();
  } finally {
    if (myFileId) {
      unlinkIfSameFile(lockPath, myFileId, token);
    }
  }
}

// src/conversation.ts
var DEFAULT_HTTP_TIMEOUT_MS = 1500;
var LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
var DEFAULT_DAEMON_INFO_PATH = path2.join(os2.homedir(), ".gemini", "antigravity-cli", "daemon", "cli-server.json");
function parseLoopbackBaseUrl(rawAddr) {
  const candidate = rawAddr.includes("://") ? rawAddr : `http://${rawAddr}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  if (!LOOPBACK_HOSTNAMES.has(url.hostname)) {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) {
    return null;
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    return null;
  }
  if (url.port) {
    if (!/^\d+$/.test(url.port)) {
      return null;
    }
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
  }
  return url.origin;
}
function resolveDaemonEndpoint(env = process.env, daemonInfoPath = DEFAULT_DAEMON_INFO_PATH, isPidAlive = defaultIsPidAlive) {
  const addr = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const token = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (addr || token) {
    if (!addr || !token) {
      return null;
    }
    const baseUrl = parseLoopbackBaseUrl(addr);
    if (!baseUrl) {
      return null;
    }
    return { baseUrl, token };
  }
  try {
    const raw = JSON.parse(readFileSync(daemonInfoPath, "utf8"));
    if (!isRecord(raw)) {
      return null;
    }
    const pid = raw.pid;
    const port = Number(raw.port);
    const csrf = asString(raw.csrfToken).trim();
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && Number.isInteger(port) && port >= 1 && port <= 65535 && csrf && isPidAlive(pid)) {
      return { baseUrl: `http://127.0.0.1:${port}`, token: csrf };
    }
  } catch {
    return null;
  }
  return null;
}
async function fetchConversation(convId, env = process.env, daemonInfoPath = DEFAULT_DAEMON_INFO_PATH, isPidAlive = defaultIsPidAlive, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
  const endpoint = resolveDaemonEndpoint(env, daemonInfoPath, isPidAlive);
  if (!endpoint || !convId) {
    return { status: "unreachable" };
  }
  try {
    const response = await fetch(`${endpoint.baseUrl}/product.v1.ConversationService/GetConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": endpoint.token
      },
      body: JSON.stringify({ conversationId: convId }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { status: "not_found" };
    }
    if (!response.ok) {
      try {
        const errBody = await response.json();
        if (isRecord(errBody) && errBody.code === "not_found") {
          return { status: "not_found" };
        }
      } catch {
        await response.body?.cancel().catch(() => {});
      }
      return { status: "unreachable" };
    }
    const data = await response.json();
    if (!isRecord(data)) {
      return { status: "unreachable" };
    }
    return { status: "ok", info: data };
  } catch {
    return { status: "unreachable" };
  }
}
function createCachedLookup(inner, ttlMs = 1000) {
  const cache = new Map;
  const inFlight = new Map;
  return async (convId) => {
    const cached = cache.get(convId);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.value;
    }
    const pending = inFlight.get(convId);
    if (pending) {
      return pending;
    }
    const promise = inner(convId).then((value) => {
      cache.set(convId, { value, expiresAtMs: Date.now() + ttlMs });
      return value;
    }).finally(() => {
      inFlight.delete(convId);
    });
    inFlight.set(convId, promise);
    return promise;
  };
}
async function resolveIdentity(convId, lookup, env = process.env) {
  const res = await lookup(convId);
  if (res.status === "ok") {
    const info = res.info;
    const meta = isRecord(info.metadata) ? info.metadata : {};
    const ann = isRecord(info.annotations) ? info.annotations : {};
    const state = isRecord(info.state) ? info.state : {};
    const rootId = asString(meta.rootConversationId) || convId;
    const parentId = asString(meta.parentConversationId);
    let title = asString(ann.title) || asString(state.summary) || rootId;
    let runState = asString(state.runState);
    let archived = ann.archived === true;
    if (rootId !== convId) {
      const rootRes = await lookup(rootId);
      if (rootRes.status === "ok") {
        const rInfo = rootRes.info;
        const rAnn = isRecord(rInfo.annotations) ? rInfo.annotations : {};
        const rState = isRecord(rInfo.state) ? rInfo.state : {};
        title = asString(rAnn.title) || asString(rState.summary) || title;
        runState = asString(rState.runState) || runState;
        archived = rAnn.archived === true || archived;
      }
    }
    return {
      conversationId: convId,
      rootConversationId: rootId,
      parentConversationId: parentId,
      title,
      runState,
      archived,
      lookupStatus: "ok"
    };
  }
  const envConv = env.ANTIGRAVITY_CONVERSATION_ID;
  const envRoot = convId === envConv ? env.ANTIGRAVITY_ROOT_CONVERSATION_ID : undefined;
  const fallback = envRoot || convId;
  return {
    conversationId: convId,
    rootConversationId: fallback,
    parentConversationId: "",
    title: fallback,
    runState: "",
    archived: false,
    lookupStatus: res.status
  };
}

// src/opencode-api.ts
import { readFileSync as readFileSync2 } from "node:fs";
import os3 from "node:os";
import path3 from "node:path";
var DEFAULT_OPENCODE_HTTP_TIMEOUT_MS = 1500;
var LOOPBACK_HOSTNAMES2 = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
var MAX_PARENT_DEPTH = 8;
var DEFAULT_OPENCODE_SERVICE_INFO_PATHS = [
  path3.join(os3.homedir(), ".local", "state", "opencode", "service.json"),
  path3.join(os3.homedir(), ".config", "opencode", "service.json")
];
function parseLoopbackBaseUrl2(raw) {
  const candidate = raw.includes("://") ? raw : `http://${raw}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  if (!LOOPBACK_HOSTNAMES2.has(url.hostname)) {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) {
    return null;
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    return null;
  }
  if (url.port) {
    if (!/^\d+$/.test(url.port)) {
      return null;
    }
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
  }
  return url.origin;
}
function endpointFromRecord(raw, isPidAlive) {
  const password = asString(raw.password).trim();
  if (!password) {
    return null;
  }
  const pid = typeof raw.pid === "number" ? raw.pid : Number(raw.pid);
  if (Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
    return null;
  }
  const rawUrl = asString(raw.url).trim();
  if (rawUrl) {
    const baseUrl2 = parseLoopbackBaseUrl2(rawUrl);
    if (baseUrl2) {
      return { baseUrl: baseUrl2, username: "opencode", password };
    }
  }
  const host = asString(raw.hostname).trim() || "127.0.0.1";
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const baseUrl = parseLoopbackBaseUrl2(`${host}:${port}`);
  if (!baseUrl) {
    return null;
  }
  return { baseUrl, username: "opencode", password };
}
function resolveOpenCodeEndpoint(env = process.env, serviceInfoPaths = DEFAULT_OPENCODE_SERVICE_INFO_PATHS, isPidAlive = defaultIsPidAlive) {
  const envUrl = env.OPENCODE_SERVER_URL?.trim();
  const envPassword = env.OPENCODE_SERVER_PASSWORD?.trim();
  if (envUrl && envPassword) {
    const baseUrl = parseLoopbackBaseUrl2(envUrl);
    if (baseUrl) {
      return { baseUrl, username: "opencode", password: envPassword };
    }
  }
  const paths = [
    ...typeof serviceInfoPaths === "string" ? [serviceInfoPaths] : serviceInfoPaths,
    ...env.OPENCODE_SERVICE_INFO_PATH?.trim() ? [env.OPENCODE_SERVICE_INFO_PATH.trim()] : []
  ];
  for (const filePath of paths) {
    try {
      const raw = JSON.parse(readFileSync2(filePath, "utf8"));
      if (!isRecord(raw)) {
        continue;
      }
      const endpoint = endpointFromRecord(raw, isPidAlive);
      if (endpoint) {
        return endpoint;
      }
    } catch {}
  }
  return null;
}
function authHeaders(endpoint) {
  const token = Buffer.from(`${endpoint.username}:${endpoint.password}`, "utf8").toString("base64");
  return { Authorization: `Basic ${token}` };
}
function extractData(raw) {
  if (isRecord(raw) && "data" in raw) {
    return raw.data;
  }
  return raw;
}
function normalizeSessionInfo(raw, fallbackId, active) {
  const rec = isRecord(raw) ? raw : {};
  const time = isRecord(rec.time) ? rec.time : {};
  const archivedAt = Number(time.archived);
  const archived = rec.archived === true || Number.isFinite(archivedAt) && archivedAt > 0;
  const location = isRecord(rec.location) ? rec.location : {};
  const info = {
    id: asString(rec.id) || fallbackId,
    title: asString(rec.title) || undefined,
    runState: active === true ? "running" : active === false ? "idle" : "",
    archived
  };
  const parentID = asString(rec.parentID);
  if (parentID) {
    info.parentID = parentID;
  }
  const locationDir = asString(location.directory);
  if (locationDir) {
    info.locationDir = locationDir;
  }
  return info;
}
function createOpenCodeSessionLookup(options = {}) {
  const env = options.env ?? process.env;
  const serviceInfoPaths = options.serviceInfoPaths ?? DEFAULT_OPENCODE_SERVICE_INFO_PATHS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_OPENCODE_HTTP_TIMEOUT_MS, 1500);
  const cacheTtlMs = options.cacheTtlMs ?? 1000;
  const sessionCache = new Map;
  const inFlight = new Map;
  let activeCache = null;
  async function fetchActive(endpoint) {
    try {
      const response = await fetchFn(`${endpoint.baseUrl}/api/session/active`, {
        method: "GET",
        headers: authHeaders(endpoint),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      const data = extractData(await response.json());
      if (!isRecord(data)) {
        return null;
      }
      const map = new Map;
      for (const [id, status] of Object.entries(data)) {
        const type = isRecord(status) ? asString(status.type) : asString(status);
        map.set(id, type === "running" || type === "busy");
      }
      return map;
    } catch {
      return null;
    }
  }
  async function getActiveMap(endpoint) {
    if (activeCache && activeCache.expiresAtMs > Date.now()) {
      return activeCache.value;
    }
    const value = await fetchActive(endpoint);
    activeCache = { value, expiresAtMs: Date.now() + cacheTtlMs };
    return value;
  }
  async function fetchOne(endpoint, activeMap, sessionId) {
    try {
      const response = await fetchFn(`${endpoint.baseUrl}/api/session/${encodeURIComponent(sessionId)}`, {
        method: "GET",
        headers: authHeaders(endpoint),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (response.status === 404) {
        await response.body?.cancel().catch(() => {});
        return { status: "not_found" };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { status: "unreachable" };
      }
      const data = extractData(await response.json());
      if (!isRecord(data)) {
        return { status: "unreachable" };
      }
      return {
        status: "ok",
        info: normalizeSessionInfo(data, sessionId, activeMap ? activeMap.get(sessionId) === true : undefined)
      };
    } catch {
      return { status: "unreachable" };
    }
  }
  return async (sessionId) => {
    if (!sessionId) {
      return { status: "unreachable" };
    }
    const cached = sessionCache.get(sessionId);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.value;
    }
    const pending = inFlight.get(sessionId);
    if (pending) {
      return pending;
    }
    const promise = (async () => {
      const endpoint = resolveOpenCodeEndpoint(env, serviceInfoPaths, isPidAlive);
      if (!endpoint) {
        return { status: "unreachable" };
      }
      const activeMap = await getActiveMap(endpoint);
      return fetchOne(endpoint, activeMap, sessionId);
    })().then((value) => {
      sessionCache.set(sessionId, { value, expiresAtMs: Date.now() + cacheTtlMs });
      return value;
    }).finally(() => {
      inFlight.delete(sessionId);
    });
    inFlight.set(sessionId, promise);
    return promise;
  };
}
async function resolveOpenCodeIdentity(sessionId, lookup, env = process.env) {
  const res = await lookup(sessionId);
  if (res.status === "ok") {
    const info = res.info;
    let rootSessionId = info.id || sessionId;
    let title = info.title || rootSessionId;
    let runState = info.runState ?? "";
    let archived = info.archived === true;
    let locationDir = info.locationDir;
    const seen = new Set([sessionId, rootSessionId]);
    let cursor = info.parentID;
    let depth = 0;
    while (cursor && depth < MAX_PARENT_DEPTH && !seen.has(cursor)) {
      seen.add(cursor);
      depth += 1;
      const parentRes = await lookup(cursor);
      if (parentRes.status !== "ok") {
        break;
      }
      const parent = parentRes.info;
      rootSessionId = parent.id || cursor;
      if (parent.runState === "running" || runState === "running") {
        runState = "running";
      } else {
        runState = parent.runState || runState;
      }
      title = parent.title || title;
      archived = archived || parent.archived === true;
      if (!locationDir && parent.locationDir) {
        locationDir = parent.locationDir;
      }
      cursor = parent.parentID;
    }
    const identity2 = {
      agent: "opencode",
      sessionId,
      rootSessionId,
      parentSessionId: info.parentID ?? "",
      peerKey: `opencode:${rootSessionId}`,
      title,
      runState,
      archived,
      lookupStatus: "ok"
    };
    if (locationDir) {
      identity2.locationDir = locationDir;
    }
    return identity2;
  }
  const envSession = env.OPENCODE_SESSION_ID;
  const envRoot = sessionId === envSession ? env.OPENCODE_ROOT_SESSION_ID : undefined;
  const fallback = envRoot || sessionId;
  const identity = {
    agent: "opencode",
    sessionId,
    rootSessionId: fallback,
    parentSessionId: "",
    peerKey: `opencode:${fallback}`,
    title: fallback,
    runState: "",
    archived: false,
    lookupStatus: res.status
  };
  return identity;
}
function parsePeerTarget(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("agy:")) {
    return { agent: "agy", sessionId: trimmed.slice(4).trim() };
  }
  if (trimmed.startsWith("opencode:")) {
    return { agent: "opencode", sessionId: trimmed.slice(9).trim() };
  }
  if (trimmed.startsWith("ses_")) {
    return { agent: "opencode", sessionId: trimmed };
  }
  return { agent: "agy", sessionId: trimmed };
}
async function postOpenCodePrompt(sessionId, text, options = {}) {
  const env = options.env ?? process.env;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const endpoint = resolveOpenCodeEndpoint(env, options.serviceInfoPaths ?? DEFAULT_OPENCODE_SERVICE_INFO_PATHS, isPidAlive);
  if (!endpoint) {
    return { delivered: false, detail: "OpenCode service endpoint unavailable" };
  }
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = Math.min(options.timeoutMs ?? 3000, 5000);
  try {
    const response = await fetchFn(`${endpoint.baseUrl}/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: "POST",
      headers: {
        ...authHeaders(endpoint),
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ text }),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return {
        delivered: false,
        detail: `OpenCode prompt failed (${response.status}): ${body.slice(0, 200)}`
      };
    }
    await response.body?.cancel().catch(() => {});
    return { delivered: true };
  } catch (err) {
    return {
      delivered: false,
      detail: err instanceof Error ? err.message : String(err)
    };
  }
}

// src/lease.ts
var DEFAULT_LEASE_TTL_SECONDS = 300;
var DEFAULT_WAIT_MS = 8000;
var DEFAULT_RESERVATION_GRACE_SECONDS = 45;
var DEFAULT_WAITER_TTL_SECONDS = 900;
var DEFAULT_MESSAGE_COOLDOWN_SECONDS = 15;
var DEFAULT_POLL_INTERVAL_MS = 250;
var MAX_WAITERS = 64;
var MAX_NOTE_LENGTH = 500;
var MAX_DISPLAY_TITLE_LENGTH = 100;
var MAX_MESSAGE_LENGTH = 400;
var MESSAGE_LOG_TTL_MS = 300000;
var BROWSER_PREFIX = "mcp_chrome_devtools_";
function parseStrictInt(raw) {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    return null;
  }
  return parsed;
}
function parseBoundedEnvInt(raw, fallback, min, max) {
  if (!raw?.trim()) {
    return fallback;
  }
  const parsed = parseStrictInt(raw);
  if (parsed === null) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}
function validateOverrideInt(value, fallback, name, min, max) {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid config ${name}: expected integer in [${min}, ${max}], got ${value}`);
  }
  return value;
}
function envInt(env, primary, legacy, fallback, min, max) {
  const raw = env[primary]?.trim() ? env[primary] : env[legacy];
  return parseBoundedEnvInt(raw, fallback, min, max);
}
function resolveConfig(env = process.env, overrides = {}) {
  return {
    ttlSeconds: validateOverrideInt(overrides.ttlSeconds, envInt(env, "BROWSER_LEASE_TTL_SECONDS", "AGY_BROWSER_LEASE_TTL_SECONDS", DEFAULT_LEASE_TTL_SECONDS, 15, Number.MAX_SAFE_INTEGER), "ttlSeconds", 15, Number.MAX_SAFE_INTEGER),
    waitMs: validateOverrideInt(overrides.waitMs, envInt(env, "BROWSER_LEASE_WAIT_MS", "AGY_BROWSER_LEASE_WAIT_MS", DEFAULT_WAIT_MS, 0, 12000), "waitMs", 0, 12000),
    graceSeconds: validateOverrideInt(overrides.graceSeconds, envInt(env, "BROWSER_LEASE_GRACE_SECONDS", "AGY_BROWSER_LEASE_GRACE_SECONDS", DEFAULT_RESERVATION_GRACE_SECONDS, 5, 300), "graceSeconds", 5, 300),
    waiterTtlSeconds: validateOverrideInt(overrides.waiterTtlSeconds, envInt(env, "BROWSER_LEASE_WAITER_TTL_SECONDS", "AGY_BROWSER_LEASE_WAITER_TTL_SECONDS", DEFAULT_WAITER_TTL_SECONDS, 60, 7200), "waiterTtlSeconds", 60, 7200),
    messageCooldownSeconds: validateOverrideInt(overrides.messageCooldownSeconds, envInt(env, "BROWSER_LEASE_MESSAGE_COOLDOWN_SECONDS", "AGY_BROWSER_LEASE_MESSAGE_COOLDOWN_SECONDS", DEFAULT_MESSAGE_COOLDOWN_SECONDS, 0, 300), "messageCooldownSeconds", 0, 300),
    pollIntervalMs: validateOverrideInt(overrides.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, "pollIntervalMs", 10, 5000),
    lockTimeoutMs: validateOverrideInt(overrides.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS, "lockTimeoutMs", 100, 60000),
    corruptLockGraceMs: validateOverrideInt(overrides.corruptLockGraceMs, DEFAULT_CORRUPT_LOCK_GRACE_MS, "corruptLockGraceMs", 100, 60000),
    httpTimeoutMs: validateOverrideInt(overrides.httpTimeoutMs, DEFAULT_HTTP_TIMEOUT_MS, "httpTimeoutMs", 100, 15000)
  };
}
function defaultScriptPath() {
  try {
    return path4.resolve(fileURLToPath(import.meta.url));
  } catch {
    return path4.resolve(process.argv[1] ?? "hooks/browser-lease.mjs");
  }
}
function sanitizeDisplayText(text, maxLen = MAX_DISPLAY_TITLE_LENGTH) {
  let cleaned = "";
  for (let i = 0;i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 31 || code === 127) {
      cleaned += " ";
    } else if (text[i] === "'") {
      cleaned += "`";
    } else {
      cleaned += text[i];
    }
  }
  const normalized = cleaned.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLen - 3))}...`;
}
function shellQuotePath(filePath) {
  if (process.platform === "win32") {
    return `"${filePath.replaceAll('"', "\\\"")}"`;
  }
  return `'${filePath.replaceAll("'", "'\\''")}'`;
}
function makeDepsContext(deps) {
  const env = deps.env ?? process.env;
  const config = resolveConfig(env, deps.config);
  const now = deps.now ?? (() => Date.now() / 1000);
  const monoNowMs = deps.nowMs ?? (() => performance.now());
  const wallNowMs = deps.nowMs ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms) => delay2(ms));
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const daemonInfoPath = deps.daemonInfoPath ?? DEFAULT_DAEMON_INFO_PATH;
  const scriptPath = path4.resolve(deps.scriptPath ?? defaultScriptPath());
  const effectiveHttpTimeoutMs = Math.min(config.httpTimeoutMs, 1500);
  const lookupConversation = deps.lookupConversation ?? createCachedLookup((id) => fetchConversation(id, env, daemonInfoPath, isPidAlive, effectiveHttpTimeoutMs));
  const lookupOpenCodeSession = deps.lookupOpenCodeSession ?? createOpenCodeSessionLookup({
    env,
    daemonInfoPath,
    isPidAlive,
    fetchFn: deps.fetchFn,
    timeoutMs: effectiveHttpTimeoutMs
  });
  return {
    env,
    config,
    now,
    monoNowMs,
    wallNowMs,
    sleep,
    isPidAlive,
    scriptPath,
    lookupConversation,
    lookupOpenCodeSession,
    fetchFn: deps.fetchFn,
    deliverMessage: deps.deliverMessage
  };
}
function makePeerKey2(agent, rootSessionId) {
  return `${agent}:${rootSessionId}`;
}
async function resolvePeerIdentity(agent, sessionId, ctx) {
  if (agent === "opencode") {
    return resolveOpenCodeIdentity(sessionId, ctx.lookupOpenCodeSession, ctx.env);
  }
  const identity = await resolveIdentity(sessionId, ctx.lookupConversation, ctx.env);
  return {
    agent: "agy",
    sessionId: identity.conversationId,
    rootSessionId: identity.rootConversationId,
    parentSessionId: identity.parentConversationId,
    peerKey: makePeerKey2("agy", identity.rootConversationId),
    title: identity.title,
    runState: identity.runState,
    archived: identity.archived,
    lookupStatus: identity.lookupStatus
  };
}
function isRunningState(agent, runState) {
  if (!runState) {
    return true;
  }
  if (agent === "agy") {
    return runState === "RUN_STATE_RUNNING";
  }
  return runState === "running" || runState === "RUN_STATE_RUNNING";
}
function lookupMapKey(agent, sessionId) {
  return `${agent}:${sessionId}`;
}
function collectLookupKeys(state) {
  const keys = new Map;
  const add = (agent, sessionId) => {
    if (!sessionId) {
      return;
    }
    keys.set(lookupMapKey(agent, sessionId), { agent, sessionId });
  };
  if (state.lease) {
    add(state.lease.agent, state.lease.sessionId);
    add(state.lease.agent, state.lease.rootSessionId);
  }
  if (state.reservation) {
    add(state.reservation.agent, state.reservation.rootSessionId);
  }
  for (const w of state.waiters) {
    add(w.agent, w.rootSessionId);
  }
  return [...keys.values()];
}
async function prefetchPeerIdentities(keys, ctx, budgetMs) {
  const results = new Map;
  if (keys.length === 0) {
    return results;
  }
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(resolve, budgetMs);
  });
  const all = Promise.all(keys.map(async (key) => {
    try {
      const identity = key.agent === "opencode" ? await resolveOpenCodeIdentity(key.sessionId, ctx.lookupOpenCodeSession, ctx.env) : await resolvePeerIdentity("agy", key.sessionId, ctx);
      results.set(lookupMapKey(key.agent, key.sessionId), identity);
    } catch {}
  })).then(() => {});
  try {
    await Promise.race([all, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  return results;
}
function lookupPeerFromMap(lookupMap, agent, sessionId) {
  return lookupMap.get(lookupMapKey(agent, sessionId)) ?? null;
}
function isArchivedOrMissingPeer(identity) {
  if (!identity) {
    return false;
  }
  return identity.lookupStatus === "not_found" || identity.archived;
}
function peerRef(agent, rootSessionId) {
  return agent === "agy" ? `conversation://${rootSessionId}` : `opencode://${rootSessionId}`;
}
function promoteNextWaiter(state, grantedByPeerKey, now, graceSeconds) {
  const next = state.waiters[0];
  if (!next) {
    state.reservation = null;
    return null;
  }
  next.expiresAt = Math.max(next.expiresAt, now + graceSeconds);
  const reservation = {
    agent: next.agent,
    rootSessionId: next.rootSessionId,
    peerKey: next.peerKey,
    title: next.title,
    grantedByPeerKey,
    grantedAt: now,
    expiresAt: now + graceSeconds
  };
  if (next.locationDir) {
    reservation.locationDir = next.locationDir;
  }
  state.reservation = reservation;
  return reservation;
}
function sortAndDedupWaiters(waiters) {
  const origOrder = waiters.map((w) => w.peerKey);
  const byPeer = new Map;
  for (const w of waiters) {
    const prev = byPeer.get(w.peerKey);
    if (!prev) {
      byPeer.set(w.peerKey, { ...w });
      continue;
    }
    const earliest = Math.min(prev.enqueuedAt, w.enqueuedAt);
    const keepNew = w.updatedAt >= prev.updatedAt;
    const merged = keepNew ? { ...w, enqueuedAt: earliest } : { ...prev, enqueuedAt: earliest };
    if (merged.note === undefined) {
      const fallbackNote = prev.note ?? w.note;
      if (fallbackNote !== undefined) {
        merged.note = fallbackNote;
      }
    }
    if (!merged.locationDir) {
      const fallbackDir = prev.locationDir ?? w.locationDir;
      if (fallbackDir) {
        merged.locationDir = fallbackDir;
      }
    }
    byPeer.set(w.peerKey, merged);
  }
  const sorted = [...byPeer.values()].sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  const changed = sorted.length !== origOrder.length || sorted.some((w, idx) => w.peerKey !== origOrder[idx]);
  return { waiters: sorted, changed };
}
function snapshotLeaseMatches(snapshotLease, currentLease) {
  return snapshotLease !== null && snapshotLease.agent === currentLease.agent && snapshotLease.sessionId === currentLease.sessionId && snapshotLease.acquiredAt === currentLease.acquiredAt && snapshotLease.renewedAt === currentLease.renewedAt;
}
function applyPrune(state, now, config, lookupMap, options) {
  let changed = false;
  let reapedLeasePeerKey = null;
  let expiredReservationPeerKey = null;
  let leaseStateLabel = "UNKNOWN";
  if (state.lease) {
    const lease = state.lease;
    if (lease.expiresAt <= now) {
      reapedLeasePeerKey = lease.peerKey;
      state.lease = null;
      leaseStateLabel = "EXPIRED";
      changed = true;
    } else {
      const leaseMatchesSnapshot = options?.snapshotLease === undefined || snapshotLeaseMatches(options.snapshotLease, lease);
      const convRes = lookupPeerFromMap(lookupMap, lease.agent, lease.sessionId);
      const rootRes = lease.sessionId !== lease.rootSessionId ? lookupPeerFromMap(lookupMap, lease.agent, lease.rootSessionId) : convRes;
      if (leaseMatchesSnapshot && isArchivedOrMissingPeer(convRes)) {
        reapedLeasePeerKey = lease.peerKey;
        state.lease = null;
        leaseStateLabel = convRes?.lookupStatus === "not_found" ? "NOT_FOUND" : "ARCHIVED";
        changed = true;
      } else if (leaseMatchesSnapshot && lease.sessionId !== lease.rootSessionId && isArchivedOrMissingPeer(rootRes)) {
        reapedLeasePeerKey = lease.peerKey;
        state.lease = null;
        leaseStateLabel = rootRes?.lookupStatus === "not_found" ? "NOT_FOUND" : "ARCHIVED";
        changed = true;
      } else if (leaseMatchesSnapshot && convRes && convRes.lookupStatus === "ok") {
        const runState = convRes.runState;
        if (runState && !isRunningState(lease.agent, runState)) {
          reapedLeasePeerKey = lease.peerKey;
          state.lease = null;
          leaseStateLabel = runState;
          changed = true;
        } else {
          leaseStateLabel = runState || "UNKNOWN";
          if (lease.sessionId === lease.rootSessionId && convRes.title && convRes.title !== lease.holderTitle) {
            lease.holderTitle = convRes.title;
            changed = true;
          }
          if (convRes.locationDir && lease.locationDir !== convRes.locationDir) {
            lease.locationDir = convRes.locationDir;
            changed = true;
          }
        }
      } else {
        leaseStateLabel = "UNKNOWN";
      }
    }
  }
  if (state.reservation) {
    const reservation = state.reservation;
    if (reservation.expiresAt <= now) {
      expiredReservationPeerKey = reservation.peerKey;
      state.reservation = null;
      changed = true;
    } else {
      const res = lookupPeerFromMap(lookupMap, reservation.agent, reservation.rootSessionId);
      if (isArchivedOrMissingPeer(res)) {
        expiredReservationPeerKey = reservation.peerKey;
        state.reservation = null;
        changed = true;
      }
    }
  }
  const dedup = sortAndDedupWaiters(state.waiters);
  if (dedup.changed) {
    changed = true;
  }
  const activeWaiters = [];
  for (const waiter of dedup.waiters) {
    if (waiter.expiresAt <= now) {
      changed = true;
      continue;
    }
    if (state.lease && waiter.peerKey === state.lease.peerKey) {
      changed = true;
      continue;
    }
    if (expiredReservationPeerKey && waiter.peerKey === expiredReservationPeerKey) {
      changed = true;
      continue;
    }
    const wRes = lookupPeerFromMap(lookupMap, waiter.agent, waiter.rootSessionId);
    if (isArchivedOrMissingPeer(wRes)) {
      changed = true;
      continue;
    }
    activeWaiters.push(waiter);
  }
  state.waiters = activeWaiters;
  const prunedLog = state.messageLog.filter((entry) => now - entry.sentAt <= MESSAGE_LOG_TTL_MS / 1000);
  if (prunedLog.length !== state.messageLog.length) {
    state.messageLog = prunedLog;
    changed = true;
  }
  if ((reapedLeasePeerKey !== null || expiredReservationPeerKey !== null) && state.lease === null && state.reservation === null && state.waiters.length > 0) {
    promoteNextWaiter(state, reapedLeasePeerKey ?? expiredReservationPeerKey ?? "", now, config.graceSeconds);
    changed = true;
  }
  return { state, changed, leaseStateLabel };
}
function sanitizeNote(note) {
  if (!note?.trim()) {
    return;
  }
  const cleaned = sanitizeDisplayText(note, MAX_NOTE_LENGTH);
  return cleaned || undefined;
}
function upsertWaiter(state, identity, now, config, note) {
  const cleanNote = sanitizeNote(note);
  const existing = state.waiters.find((w) => w.peerKey === identity.peerKey);
  if (existing) {
    existing.agent = identity.agent;
    existing.sessionId = identity.sessionId;
    existing.rootSessionId = identity.rootSessionId;
    existing.title = identity.title;
    existing.updatedAt = now;
    existing.expiresAt = now + config.waiterTtlSeconds;
    if (identity.locationDir) {
      existing.locationDir = identity.locationDir;
    }
    if (cleanNote !== undefined) {
      existing.note = cleanNote;
    }
    state.waiters = sortAndDedupWaiters(state.waiters).waiters;
    const idx2 = state.waiters.findIndex((w) => w.peerKey === identity.peerKey);
    const updated = state.waiters[idx2] ?? existing;
    return { entry: updated, position: idx2 + 1 };
  }
  if (state.waiters.length >= MAX_WAITERS) {
    return null;
  }
  const entry = {
    agent: identity.agent,
    sessionId: identity.sessionId,
    rootSessionId: identity.rootSessionId,
    peerKey: identity.peerKey,
    title: identity.title,
    enqueuedAt: now,
    updatedAt: now,
    expiresAt: now + config.waiterTtlSeconds
  };
  if (identity.locationDir) {
    entry.locationDir = identity.locationDir;
  }
  if (cleanNote !== undefined) {
    entry.note = cleanNote;
  }
  state.waiters.push(entry);
  state.waiters = sortAndDedupWaiters(state.waiters).waiters;
  const idx = state.waiters.findIndex((w) => w.peerKey === identity.peerKey);
  return { entry: state.waiters[idx] ?? entry, position: idx + 1 };
}
function removePeerFromWaiters(state, peerKey) {
  const before = state.waiters.length;
  state.waiters = state.waiters.filter((w) => w.peerKey !== peerKey);
  return state.waiters.length !== before;
}
function formatPeersAhead(peers) {
  if (peers.length === 0) {
    return "none";
  }
  return peers.map((peer, idx) => `#${idx + 1} '${sanitizeDisplayText(peer.title)}' (${peer.peerKey})`).join(", ");
}
function formatLeaseDenial(lease, leaseStateLabel, position, ahead, now, scriptPath) {
  const ttlLeft = Math.max(1, Math.trunc(lease.expiresAt - now));
  const holderTitle = sanitizeDisplayText(lease.holderTitle);
  const quotedScript = shellQuotePath(scriptPath);
  const lastAhead = ahead[ahead.length - 1];
  let coordination;
  if (position === null) {
    coordination = `Waiter queue is full (${MAX_WAITERS} peers). Message the holder '${lease.peerKey}' with the browser_lease_message tool or CLI 'message' to request a handoff ping once Chrome frees up.`;
  } else if (position === 1) {
    coordination = `You are #1 in line. Message the holder '${lease.peerKey}' with your task and urgency to request a handoff ping, then end your turn without polling.`;
  } else {
    coordination = `You are #${position} in line (ahead: ${formatPeersAhead(ahead)}). Message '${lastAhead?.peerKey ?? lease.peerKey}' to chain a handoff ping (only message the holder and peers ahead when urgent to negotiate priority).`;
  }
  return `Shared Chrome browser session is currently leased by '${holderTitle}' ` + `(${peerRef(lease.agent, lease.rootSessionId)}, peer=${lease.peerKey}, state=${leaseStateLabel}, ttl=${ttlLeft}s). ` + `${coordination} ` + `Helper CLI (see browser-lease skill): node ${quotedScript} <status|yield|enqueue|message>.`;
}
function formatReservationDenial(reservation, position, ahead, now, scriptPath) {
  const graceLeft = Math.max(1, Math.trunc(reservation.expiresAt - now));
  const resTitle = sanitizeDisplayText(reservation.title);
  const quotedScript = shellQuotePath(scriptPath);
  const otherAhead = ahead.filter((p) => p.peerKey !== reservation.peerKey);
  const aheadSummary = otherAhead.length > 0 ? ` (also ahead: ${formatPeersAhead(otherAhead)})` : "";
  let coordination;
  if (position === null) {
    coordination = `Waiter queue is full (${MAX_WAITERS} peers). Message '${reservation.peerKey}' if you need to coordinate priority${aheadSummary}.`;
  } else if (position === 1 || position === 2 && ahead[0]?.peerKey === reservation.peerKey) {
    coordination = `You are #${position} in line. Message '${reservation.peerKey}' if you need to coordinate priority${aheadSummary}, then end your turn without polling.`;
  } else {
    coordination = `You are #${position} in line. Message '${otherAhead[otherAhead.length - 1]?.peerKey ?? reservation.peerKey}' to chain a handoff ping${aheadSummary}.`;
  }
  return `Shared Chrome browser session is reserved for '${resTitle}' ` + `(${peerRef(reservation.agent, reservation.rootSessionId)}, peer=${reservation.peerKey}, grace=${graceLeft}s) during handoff. ` + `${coordination} ` + `Helper CLI (see browser-lease skill): node ${quotedScript} <status|yield|enqueue|message>.`;
}
function formatSiblingDenial(lease, scriptPath) {
  const quotedScript = shellQuotePath(scriptPath);
  return `Another subagent (${lease.sessionId}) inside this same conversation ` + `(${peerRef(lease.agent, lease.rootSessionId)}, peer=${lease.peerKey}) already holds the shared Chrome browser lease. ` + "Serialize browser subagents within a conversation instead of running them in parallel. " + `Helper CLI (see browser-lease skill): node ${quotedScript} status.`;
}
function matchOfflineIdentity(state, identity) {
  if (identity.lookupStatus !== "unreachable") {
    return identity;
  }
  if (state.lease?.sessionId === identity.sessionId && state.lease.agent === identity.agent) {
    return {
      ...identity,
      rootSessionId: state.lease.rootSessionId,
      peerKey: state.lease.peerKey,
      locationDir: identity.locationDir ?? state.lease.locationDir
    };
  }
  const waiter = state.waiters.find((w) => w.agent === identity.agent && w.sessionId === identity.sessionId);
  if (waiter) {
    return {
      ...identity,
      rootSessionId: waiter.rootSessionId,
      peerKey: waiter.peerKey,
      title: waiter.title,
      locationDir: identity.locationDir ?? waiter.locationDir
    };
  }
  const reservation = state.reservation;
  if (reservation && reservation.agent === identity.agent && reservation.rootSessionId === identity.rootSessionId) {
    return {
      ...identity,
      rootSessionId: reservation.rootSessionId,
      peerKey: reservation.peerKey,
      locationDir: identity.locationDir ?? reservation.locationDir
    };
  }
  return identity;
}
async function acquireLease(request, deps = {}) {
  const ctx = makeDepsContext(deps);
  const { lockPath, leasePath } = statePaths(ctx.env);
  const lockOpts = {
    timeoutMs: ctx.config.lockTimeoutMs,
    corruptGraceMs: ctx.config.corruptLockGraceMs,
    isPidAlive: ctx.isPidAlive,
    nowMs: ctx.wallNowMs,
    sleep: ctx.sleep
  };
  const deadlineMs = ctx.monoNowMs() + ctx.config.waitMs;
  let identity = await resolvePeerIdentity(request.agent, request.sessionId, ctx);
  while (true) {
    const snapshot = readState(leasePath);
    const lookupMap = await prefetchPeerIdentities(collectLookupKeys(snapshot), ctx, Math.min(ctx.config.httpTimeoutMs, 1500));
    const outcome = await withFileLock(lockPath, async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state, changed, leaseStateLabel } = applyPrune(rawState, now, ctx.config, lookupMap, { snapshotLease: snapshot.lease });
      const effectiveIdentity = matchOfflineIdentity(state, identity);
      const locationDir = request.locationDir ?? effectiveIdentity.locationDir;
      const makeLease = (acquiredAt) => {
        const next = {
          agent: request.agent,
          sessionId: request.sessionId,
          rootSessionId: effectiveIdentity.rootSessionId,
          parentSessionId: effectiveIdentity.parentSessionId,
          peerKey: effectiveIdentity.peerKey,
          holderTitle: effectiveIdentity.title,
          lastTool: request.toolName,
          acquiredAt,
          renewedAt: now,
          expiresAt: now + ctx.config.ttlSeconds
        };
        if (locationDir) {
          next.locationDir = locationDir;
        }
        if (request.pid !== undefined) {
          next.pid = request.pid;
        }
        return next;
      };
      const lease = state.lease;
      if (lease) {
        const isOwnLease = lease.agent === request.agent && lease.sessionId === request.sessionId;
        const isParentToChild = lease.peerKey === effectiveIdentity.peerKey && (effectiveIdentity.parentSessionId === lease.sessionId || effectiveIdentity.rootSessionId === lease.sessionId);
        if (isOwnLease || isParentToChild) {
          state.lease = makeLease(lease.acquiredAt);
          removePeerFromWaiters(state, effectiveIdentity.peerKey);
          if (state.reservation?.peerKey === effectiveIdentity.peerKey) {
            state.reservation = null;
          }
          writeState(leasePath, state);
          return { done: true, decision: { decision: "allow" } };
        }
        const canWaitMore2 = ctx.monoNowMs() < deadlineMs;
        if (lease.peerKey === effectiveIdentity.peerKey) {
          if (canWaitMore2) {
            if (changed) {
              writeState(leasePath, state);
            }
            return { done: false };
          }
          if (changed) {
            writeState(leasePath, state);
          }
          return {
            done: true,
            decision: {
              decision: "deny",
              reason: formatSiblingDenial(lease, ctx.scriptPath)
            }
          };
        }
        if (canWaitMore2) {
          if (changed) {
            writeState(leasePath, state);
          }
          return { done: false };
        }
        const enqueued2 = upsertWaiter(state, effectiveIdentity, now, ctx.config);
        const position2 = enqueued2 ? enqueued2.position : null;
        const ahead2 = position2 !== null ? state.waiters.slice(0, position2 - 1) : state.waiters;
        writeState(leasePath, state);
        return {
          done: true,
          decision: {
            decision: "deny",
            reason: formatLeaseDenial(lease, leaseStateLabel, position2, ahead2, now, ctx.scriptPath)
          }
        };
      }
      const reservation = state.reservation;
      if (!reservation || reservation.peerKey === effectiveIdentity.peerKey) {
        state.lease = makeLease(now);
        if (reservation?.peerKey === effectiveIdentity.peerKey) {
          state.reservation = null;
        }
        removePeerFromWaiters(state, effectiveIdentity.peerKey);
        writeState(leasePath, state);
        return { done: true, decision: { decision: "allow" } };
      }
      const canWaitMore = ctx.monoNowMs() < deadlineMs;
      if (canWaitMore) {
        if (changed) {
          writeState(leasePath, state);
        }
        return { done: false };
      }
      const enqueued = upsertWaiter(state, effectiveIdentity, now, ctx.config);
      const position = enqueued ? enqueued.position : null;
      const ahead = position !== null ? state.waiters.slice(0, position - 1) : state.waiters;
      writeState(leasePath, state);
      return {
        done: true,
        decision: {
          decision: "deny",
          reason: formatReservationDenial(reservation, position, ahead, now, ctx.scriptPath)
        }
      };
    }, lockOpts);
    if (outcome.done) {
      return outcome.decision;
    }
    const remainingMs = deadlineMs - ctx.monoNowMs();
    if (remainingMs > 0) {
      await ctx.sleep(Math.min(ctx.config.pollIntervalMs, remainingMs));
      if (identity.lookupStatus === "unreachable") {
        identity = await resolvePeerIdentity(request.agent, request.sessionId, ctx);
      }
    }
  }
}
async function handlePre(payload, deps = {}) {
  const toolCall = isRecord(payload.toolCall) ? payload.toolCall : {};
  const toolName = asString(toolCall.name);
  if (!toolName.startsWith(BROWSER_PREFIX)) {
    return {};
  }
  const env = deps.env ?? process.env;
  const convId = asString(payload.conversationId) || env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId) {
    return {};
  }
  return acquireLease({ agent: "agy", sessionId: convId, toolName }, deps);
}
async function releaseBySession(request, deps = {}) {
  const ctx = makeDepsContext(deps);
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const lookupMap = await prefetchPeerIdentities(collectLookupKeys(snapshot), ctx, Math.min(ctx.config.httpTimeoutMs, 1500));
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state, changed } = applyPrune(rawState, now, ctx.config, lookupMap, {
      snapshotLease: snapshot.lease
    });
    let dirty = changed;
    let released = false;
    if (state.lease) {
      const ownsDirect = state.lease.agent === request.agent && state.lease.sessionId === request.sessionId;
      const ownsRootIdle = request.fullyIdle === true && state.lease.agent === request.agent && state.lease.rootSessionId === request.sessionId;
      if (ownsDirect || ownsRootIdle) {
        const releasedPeerKey = state.lease.peerKey;
        state.lease = null;
        dirty = true;
        released = true;
        if (state.reservation === null && state.waiters.length > 0) {
          promoteNextWaiter(state, releasedPeerKey, now, ctx.config.graceSeconds);
        }
      }
    }
    if (dirty) {
      writeState(leasePath, state);
    }
    return { released };
  }, {
    timeoutMs: ctx.config.lockTimeoutMs,
    corruptGraceMs: ctx.config.corruptLockGraceMs,
    isPidAlive: ctx.isPidAlive,
    nowMs: ctx.wallNowMs,
    sleep: ctx.sleep
  });
}
async function handleStop(payload, deps = {}) {
  if (payload.fullyIdle === false) {
    return {};
  }
  const env = deps.env ?? process.env;
  const convId = asString(payload.conversationId) || env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId) {
    return {};
  }
  await releaseBySession({ agent: "agy", sessionId: convId, fullyIdle: payload.fullyIdle === true }, deps);
  return {};
}
async function handleStatus(deps = {}) {
  const ctx = makeDepsContext(deps);
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const lookupMap = await prefetchPeerIdentities(collectLookupKeys(snapshot), ctx, Math.min(ctx.config.httpTimeoutMs, 1500));
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state, changed } = applyPrune(rawState, now, ctx.config, lookupMap, {
      snapshotLease: snapshot.lease
    });
    if (changed) {
      writeState(leasePath, state);
    }
    return {
      statePath: leasePath,
      scriptPath: ctx.scriptPath,
      lease: state.lease,
      reservation: state.reservation,
      waiters: state.waiters,
      messageLog: state.messageLog
    };
  }, {
    timeoutMs: ctx.config.lockTimeoutMs,
    corruptGraceMs: ctx.config.corruptLockGraceMs,
    isPidAlive: ctx.isPidAlive,
    nowMs: ctx.wallNowMs,
    sleep: ctx.sleep
  });
}
function resolveCallerRef(options) {
  if (options.agent && options.sessionId) {
    return { agent: options.agent, sessionId: options.sessionId };
  }
  const raw = options.from ?? options.peer ?? options.conversationId;
  if (raw?.trim()) {
    const parsed = parsePeerTarget(raw);
    if (parsed.sessionId) {
      return parsed;
    }
  }
  if (options.sessionId?.trim()) {
    const parsed = parsePeerTarget(options.sessionId);
    return parsed;
  }
  const agyId = options.env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  if (agyId) {
    return { agent: "agy", sessionId: agyId };
  }
  const ocId = options.env.OPENCODE_SESSION_ID?.trim();
  if (ocId) {
    return { agent: "opencode", sessionId: ocId };
  }
  if (options.force) {
    return null;
  }
  return null;
}
async function handleHandoff(target, options = {}, deps = {}) {
  const trimmedTarget = target.trim();
  if (!trimmedTarget) {
    throw new Error("handoff requires a <target>");
  }
  const ctx = makeDepsContext(deps);
  const targetRef = parsePeerTarget(trimmedTarget);
  if (!targetRef.sessionId) {
    throw new Error("handoff requires a non-empty target peer");
  }
  const callerRef = resolveCallerRef({
    from: options.from ?? options.fromId,
    env: ctx.env,
    force: options.force
  });
  if (!callerRef && !options.force) {
    throw new Error("Unable to determine caller peer; pass --from <agent:id> or --force");
  }
  let graceSeconds = ctx.config.graceSeconds;
  if (options.graceSeconds !== undefined) {
    if (!Number.isInteger(options.graceSeconds) || options.graceSeconds < 5 || options.graceSeconds > 300) {
      throw new Error(`Invalid graceSeconds: expected integer in [5, 300], got ${options.graceSeconds}`);
    }
    graceSeconds = options.graceSeconds;
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [callerIdentity, targetIdentity, lookupMap] = await Promise.all([
    callerRef ? resolvePeerIdentity(callerRef.agent, callerRef.sessionId, ctx) : Promise.resolve(null),
    resolvePeerIdentity(targetRef.agent, targetRef.sessionId, ctx),
    prefetchPeerIdentities(collectLookupKeys(snapshot), ctx, Math.min(ctx.config.httpTimeoutMs, 1500))
  ]);
  if (targetIdentity.lookupStatus === "not_found" || targetIdentity.archived) {
    throw new Error(`Cannot hand off Chrome to missing or archived peer '${trimmedTarget}'`);
  }
  const result = await withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state } = applyPrune(rawState, now, ctx.config, lookupMap, {
      snapshotLease: snapshot.lease
    });
    const effectiveCaller = callerIdentity ? matchOfflineIdentity(state, callerIdentity) : null;
    const callerPeerKey = effectiveCaller?.peerKey ?? "";
    if (!options.force) {
      if (state.lease) {
        const ownsLease = callerPeerKey !== "" && (state.lease.peerKey === callerPeerKey || effectiveCaller !== null && state.lease.agent === effectiveCaller.agent && state.lease.sessionId === effectiveCaller.sessionId);
        if (!ownsLease) {
          throw new Error(`Cannot hand off Chrome: lease is held by '${sanitizeDisplayText(state.lease.holderTitle)}' ` + `(${state.lease.peerKey}). Pass --force to override.`);
        }
      } else if (state.reservation) {
        if (state.reservation.peerKey !== callerPeerKey) {
          throw new Error(`Cannot hand off Chrome: reservation is held by '${sanitizeDisplayText(state.reservation.title)}' ` + `(${state.reservation.peerKey}). Pass --force to override.`);
        }
      } else if (state.waiters.length > 0 && state.waiters[0]?.peerKey !== callerPeerKey) {
        throw new Error(`Cannot hand off Chrome: '${sanitizeDisplayText(state.waiters[0]?.title ?? "")}' ` + `(${state.waiters[0]?.peerKey ?? ""}) is ahead in queue. Pass --force to override.`);
      }
    }
    const effectiveTarget = matchOfflineIdentity(state, targetIdentity);
    let targetRootId = effectiveTarget.rootSessionId;
    let targetPeerKey = effectiveTarget.peerKey;
    let targetTitle = effectiveTarget.title;
    let targetLocationDir = effectiveTarget.locationDir;
    if (effectiveTarget.lookupStatus === "unreachable") {
      const knownWaiter = state.waiters.find((w) => w.peerKey === targetPeerKey || w.agent === targetRef.agent && w.sessionId === targetRef.sessionId);
      if (knownWaiter) {
        targetRootId = knownWaiter.rootSessionId;
        targetPeerKey = knownWaiter.peerKey;
        targetTitle = knownWaiter.title;
        targetLocationDir = targetLocationDir ?? knownWaiter.locationDir;
      } else if (state.lease?.agent === targetRef.agent && state.lease.sessionId === targetRef.sessionId) {
        targetRootId = state.lease.rootSessionId;
        targetPeerKey = state.lease.peerKey;
        targetTitle = state.lease.holderTitle;
        targetLocationDir = targetLocationDir ?? state.lease.locationDir;
      }
    }
    const grantedByPeerKey = state.lease?.peerKey || callerPeerKey || "";
    state.lease = null;
    const reservation = {
      agent: targetRef.agent,
      rootSessionId: targetRootId,
      peerKey: targetPeerKey,
      title: targetTitle,
      grantedByPeerKey,
      grantedAt: now,
      expiresAt: now + graceSeconds
    };
    if (targetLocationDir) {
      reservation.locationDir = targetLocationDir;
    }
    state.reservation = reservation;
    const others = state.waiters.filter((w) => w.peerKey !== targetPeerKey);
    const existingTarget = state.waiters.find((w) => w.peerKey === targetPeerKey);
    const frontTimestamp = others.length > 0 ? Math.min(now, (others[0]?.enqueuedAt ?? now) - 0.001) : now;
    const frontEntry = {
      agent: targetRef.agent,
      sessionId: targetRef.sessionId,
      rootSessionId: targetRootId,
      peerKey: targetPeerKey,
      title: targetTitle,
      enqueuedAt: frontTimestamp,
      updatedAt: now,
      expiresAt: Math.max(now + graceSeconds, now + ctx.config.waiterTtlSeconds)
    };
    if (targetLocationDir) {
      frontEntry.locationDir = targetLocationDir;
    }
    if (existingTarget?.note !== undefined) {
      frontEntry.note = existingTarget.note;
    }
    state.waiters = [frontEntry, ...others.slice(0, MAX_WAITERS - 1)];
    writeState(leasePath, state);
    return {
      ok: true,
      statePath: leasePath,
      reservedFor: reservation,
      notifyRecipient: targetPeerKey,
      expiresInSeconds: graceSeconds,
      waiters: state.waiters
    };
  }, {
    timeoutMs: ctx.config.lockTimeoutMs,
    corruptGraceMs: ctx.config.corruptLockGraceMs,
    isPidAlive: ctx.isPidAlive,
    nowMs: ctx.wallNowMs,
    sleep: ctx.sleep
  });
  if (options.notify && callerRef) {
    try {
      await handleMessage({
        target: `${targetRef.agent}:${targetRef.sessionId}`,
        from: `${callerRef.agent}:${callerRef.sessionId}`,
        kind: "handoff",
        text: `Chrome is reserved for you for ${graceSeconds}s. Start your browser task now.`
      }, deps);
    } catch {}
  }
  return result;
}
async function handleYield(options = {}, deps = {}) {
  const ctx = makeDepsContext(deps);
  const callerRef = resolveCallerRef({
    peer: options.peer,
    conversationId: options.conversationId,
    agent: options.agent,
    sessionId: options.sessionId,
    env: ctx.env
  });
  if (!callerRef) {
    throw new Error("Unable to determine peer; pass --peer <agent:id> or --conversation-id");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    resolvePeerIdentity(callerRef.agent, callerRef.sessionId, ctx),
    prefetchPeerIdentities(collectLookupKeys(snapshot), ctx, Math.min(ctx.config.httpTimeoutMs, 1500))
  ]);
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state, changed } = applyPrune(rawState, now, ctx.config, lookupMap, {
      snapshotLease: snapshot.lease
    });
    const effective = matchOfflineIdentity(state, identity);
    const peerKey = effective.peerKey;
    const removedWaiter = removePeerFromWaiters(state, peerKey);
    let clearedReservation = false;
    let promotedReservation = null;
    if (state.reservation?.peerKey === peerKey) {
      state.reservation = null;
      clearedReservation = true;
      if (state.lease === null && state.waiters.length > 0) {
        promotedReservation = promoteNextWaiter(state, peerKey, now, ctx.config.graceSeconds);
      }
    }
    if (changed || removedWaiter || clearedReservation) {
      writeState(leasePath, state);
    }
    return {
      ok: true,
      statePath: leasePath,
      peerKey,
      rootSessionId: effective.rootSessionId,
      removedWaiter,
      clearedReservation,
      promotedReservation,
      nextWaiter: state.waiters[0] ?? null,
      waiters: state.waiters
    };
  }, {
    timeoutMs: ctx.config.lockTimeoutMs,
    corruptGraceMs: ctx.config.corruptLockGraceMs,
    isPidAlive: ctx.isPidAlive,
    nowMs: ctx.wallNowMs,
    sleep: ctx.sleep
  });
}
async function handleRelease(options = {}, deps = {}) {
  const ctx = makeDepsContext(deps);
  const callerRef = resolveCallerRef({
    peer: options.peer,
    conversationId: options.conversationId,
    agent: options.agent,
    sessionId: options.sessionId,
    env: ctx.env,
    force: options.force
  });
  if (!callerRef && !options.force) {
    throw new Error("Unable to determine peer; pass --peer <agent:id> or --force");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    callerRef ? resolvePeerIdentity(callerRef.agent, callerRef.sessionId, ctx) : Promise.resolve(null),
    prefetchPeerIdentities(collectLookupKeys(snapshot), ctx, Math.min(ctx.config.httpTimeoutMs, 1500))
  ]);
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state, changed } = applyPrune(rawState, now, ctx.config, lookupMap, {
      snapshotLease: snapshot.lease
    });
    if (!state.lease) {
      if (changed) {
        writeState(leasePath, state);
      }
      return {
        ok: true,
        statePath: leasePath,
        released: false,
        previousLease: null,
        reservation: state.reservation,
        nextWaiter: state.waiters[0] ?? null,
        waiters: state.waiters
      };
    }
    const effective = identity ? matchOfflineIdentity(state, identity) : null;
    const ownsLease = options.force || effective !== null && state.lease.agent === effective.agent && (state.lease.sessionId === effective.sessionId || state.lease.peerKey === effective.peerKey);
    if (!ownsLease) {
      throw new Error(`Cannot release Chrome: lease is held by '${sanitizeDisplayText(state.lease.holderTitle)}' ` + `(${state.lease.peerKey}). Pass --force to override.`);
    }
    const previousLease = state.lease;
    state.lease = null;
    const reservation = state.reservation === null && state.waiters.length > 0 ? promoteNextWaiter(state, previousLease.peerKey, now, ctx.config.graceSeconds) : state.reservation;
    writeState(leasePath, state);
    return {
      ok: true,
      statePath: leasePath,
      released: true,
      previousLease,
      reservation,
      nextWaiter: state.waiters[0] ?? null,
      waiters: state.waiters
    };
  }, {
    timeoutMs: ctx.config.lockTimeoutMs,
    corruptGraceMs: ctx.config.corruptLockGraceMs,
    isPidAlive: ctx.isPidAlive,
    nowMs: ctx.wallNowMs,
    sleep: ctx.sleep
  });
}
async function handleEnqueue(options = {}, deps = {}) {
  const ctx = makeDepsContext(deps);
  const callerRef = resolveCallerRef({
    peer: options.peer,
    conversationId: options.conversationId,
    agent: options.agent,
    sessionId: options.sessionId,
    env: ctx.env
  });
  if (!callerRef) {
    throw new Error("Unable to determine peer; pass --peer <agent:id> or --conversation-id");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    resolvePeerIdentity(callerRef.agent, callerRef.sessionId, ctx),
    prefetchPeerIdentities(collectLookupKeys(snapshot), ctx, Math.min(ctx.config.httpTimeoutMs, 1500))
  ]);
  if (identity.lookupStatus === "not_found" || identity.archived) {
    throw new Error(`Cannot enqueue missing or archived peer '${callerRef.agent}:${callerRef.sessionId}'`);
  }
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state } = applyPrune(rawState, now, ctx.config, lookupMap, {
      snapshotLease: snapshot.lease
    });
    const effective = matchOfflineIdentity(state, identity);
    if (state.lease?.peerKey === effective.peerKey) {
      throw new Error(`Cannot enqueue peer '${effective.peerKey}': it already holds the active Chrome lease.`);
    }
    const upserted = upsertWaiter(state, effective, now, ctx.config, options.note);
    if (!upserted) {
      throw new Error(`Cannot enqueue: waiter queue is full (max ${MAX_WAITERS})`);
    }
    writeState(leasePath, state);
    return {
      ok: true,
      statePath: leasePath,
      position: upserted.position,
      entry: upserted.entry,
      lease: state.lease,
      reservation: state.reservation,
      waiters: state.waiters
    };
  }, {
    timeoutMs: ctx.config.lockTimeoutMs,
    corruptGraceMs: ctx.config.corruptLockGraceMs,
    isPidAlive: ctx.isPidAlive,
    nowMs: ctx.wallNowMs,
    sleep: ctx.sleep
  });
}
function sanitizeMessageBody(raw) {
  let out = "";
  for (let i = 0;i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 10 || code === 9) {
      out += raw[i];
    } else if (code <= 31 || code === 127) {
      out += " ";
    } else {
      out += raw[i];
    }
  }
  return out.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, `

`).trim();
}
function spawnDetached(command, args, cwd) {
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      cwd,
      env: process.env
    });
    child.on("error", () => {});
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}
async function defaultDeliverMessage(request, ctx) {
  if (request.target.agent === "opencode") {
    const posted = await postOpenCodePrompt(request.target.sessionId, request.text, {
      env: ctx.env,
      isPidAlive: ctx.isPidAlive,
      fetchFn: ctx.fetchFn,
      timeoutMs: 3000
    });
    if (posted.delivered) {
      return { delivered: true, transport: "opencode-api" };
    }
    const spawned2 = spawnDetached("opencode", ["run", "--session", request.target.sessionId, request.text], request.target.locationDir);
    if (spawned2.ok) {
      return { delivered: true, transport: "opencode-cli-detached", detail: posted.detail };
    }
    return { delivered: false, transport: "opencode", detail: posted.detail ?? spawned2.detail };
  }
  const spawned = spawnDetached("agy", [
    "--server",
    "--conversation",
    request.target.sessionId,
    "--disable-slash-commands",
    "--print-timeout",
    "60",
    "-p",
    request.text
  ]);
  if (spawned.ok) {
    return { delivered: true, transport: "agy-cli-detached" };
  }
  return { delivered: false, transport: "agy-cli", detail: spawned.detail };
}
async function handleMessage(options, deps = {}) {
  const ctx = makeDepsContext(deps);
  const targetRef = parsePeerTarget(options.target);
  if (!targetRef.sessionId) {
    throw new Error("message requires a non-empty <target>");
  }
  const callerRef = resolveCallerRef({
    from: options.from,
    agent: options.agent,
    sessionId: options.sessionId,
    env: ctx.env
  });
  if (!callerRef) {
    throw new Error("Unable to determine caller peer; pass --from <agent:id>");
  }
  const kind = options.kind ?? "request";
  if (kind !== "request" && kind !== "handoff" && kind !== "reply" && kind !== "notify") {
    throw new Error(`Invalid message kind: ${String(kind)}`);
  }
  const body = sanitizeMessageBody(options.text);
  if (!body) {
    throw new Error("message text must not be empty");
  }
  if (body.length > MAX_MESSAGE_LENGTH) {
    throw new Error(`message text exceeds ${MAX_MESSAGE_LENGTH} characters (got ${body.length}); summarize instead`);
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [resolvedCaller, resolvedTarget, lookupMap] = await Promise.all([
    resolvePeerIdentity(callerRef.agent, callerRef.sessionId, ctx),
    resolvePeerIdentity(targetRef.agent, targetRef.sessionId, ctx),
    prefetchPeerIdentities(collectLookupKeys(snapshot), ctx, Math.min(ctx.config.httpTimeoutMs, 1500))
  ]);
  const planned = await withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state } = applyPrune(rawState, now, ctx.config, lookupMap, {
      snapshotLease: snapshot.lease
    });
    const caller = matchOfflineIdentity(state, resolvedCaller);
    const target = matchOfflineIdentity(state, resolvedTarget);
    if (target.lookupStatus === "not_found" || target.archived) {
      throw new Error(`Cannot message missing or archived peer '${options.target}'`);
    }
    if (target.peerKey === caller.peerKey) {
      throw new Error("Cannot message your own peer key");
    }
    const allowed = new Set;
    if (state.lease) {
      allowed.add(state.lease.peerKey);
    }
    if (state.reservation) {
      allowed.add(state.reservation.peerKey);
    }
    for (const waiter of state.waiters) {
      allowed.add(waiter.peerKey);
    }
    if (!allowed.has(target.peerKey)) {
      throw new Error(`Cannot message '${target.peerKey}': target is not the current lease holder, reservation owner, or a queued peer.`);
    }
    const cooldown = ctx.config.messageCooldownSeconds;
    if (cooldown > 0) {
      const recent = state.messageLog.find((entry) => entry.fromPeerKey === caller.peerKey && entry.toPeerKey === target.peerKey && now - entry.sentAt < cooldown);
      if (recent) {
        const waitSec = Math.max(1, Math.ceil(cooldown - (now - recent.sentAt)));
        throw new Error(`Message rate limit: wait ${waitSec}s before messaging '${target.peerKey}' again.`);
      }
    }
    const pairLog = state.messageLog.filter((entry) => entry.fromPeerKey === caller.peerKey && entry.toPeerKey === target.peerKey || entry.fromPeerKey === target.peerKey && entry.toPeerKey === caller.peerKey);
    const latest = pairLog[pairLog.length - 1];
    if (kind === "reply") {
      if (!latest || latest.fromPeerKey !== target.peerKey || latest.kind === "reply") {
        throw new Error(`Reply loop guard: no unanswered request or handoff from '${target.peerKey}' to reply to.`);
      }
    }
    if (!target.locationDir) {
      const known = state.lease?.peerKey === target.peerKey ? state.lease : state.reservation?.peerKey === target.peerKey ? state.reservation : state.waiters.find((w) => w.peerKey === target.peerKey);
      if (known?.locationDir) {
        target.locationDir = known.locationDir;
      }
    }
    const text = `[browser-lease from=${caller.peerKey} kind=${kind}] ${body}`;
    state.messageLog.push({
      fromPeerKey: caller.peerKey,
      toPeerKey: target.peerKey,
      kind,
      sentAt: now
    });
    if (state.messageLog.length > 64) {
      state.messageLog = state.messageLog.slice(state.messageLog.length - 64);
    }
    writeState(leasePath, state);
    const deliveryRequest = {
      fromPeerKey: caller.peerKey,
      target: {
        agent: target.agent,
        sessionId: target.sessionId,
        peerKey: target.peerKey,
        title: target.title
      },
      kind,
      text,
      rawText: body
    };
    if (target.locationDir) {
      deliveryRequest.target.locationDir = target.locationDir;
    }
    return { deliveryRequest, sentAt: now, waiters: state.waiters };
  }, {
    timeoutMs: ctx.config.lockTimeoutMs,
    corruptGraceMs: ctx.config.corruptLockGraceMs,
    isPidAlive: ctx.isPidAlive,
    nowMs: ctx.wallNowMs,
    sleep: ctx.sleep
  });
  let delivery;
  try {
    delivery = ctx.deliverMessage ? await ctx.deliverMessage(planned.deliveryRequest) : await defaultDeliverMessage(planned.deliveryRequest, ctx);
  } catch (err) {
    delivery = {
      delivered: false,
      transport: "unknown",
      detail: err instanceof Error ? err.message : String(err)
    };
  }
  if (!delivery.delivered) {
    await withFileLock(lockPath, async () => {
      const state = readState(leasePath);
      for (let i = state.messageLog.length - 1;i >= 0; i--) {
        const entry = state.messageLog[i];
        if (entry && entry.fromPeerKey === planned.deliveryRequest.fromPeerKey && entry.toPeerKey === planned.deliveryRequest.target.peerKey && entry.kind === kind && entry.sentAt === planned.sentAt) {
          state.messageLog.splice(i, 1);
          break;
        }
      }
      writeState(leasePath, state);
    }, {
      timeoutMs: ctx.config.lockTimeoutMs,
      corruptGraceMs: ctx.config.corruptLockGraceMs,
      isPidAlive: ctx.isPidAlive,
      nowMs: ctx.wallNowMs,
      sleep: ctx.sleep
    });
  }
  return {
    ok: true,
    statePath: leasePath,
    fromPeerKey: planned.deliveryRequest.fromPeerKey,
    toPeerKey: planned.deliveryRequest.target.peerKey,
    kind,
    delivered: delivery.delivered,
    transport: delivery.transport,
    ...delivery.detail ? { detail: delivery.detail } : {},
    waiters: planned.waiters
  };
}

// src/cli.ts
var MAX_STDIN_BYTES = 16 * 1024 * 1024;
var USAGE = `Usage: browser-lease.mjs <command> [options]

Hook commands (read JSON payload from stdin, fail open):
  pre                                   PreToolUse guard for mcp_chrome_devtools_*
  stop                                  Stop hook to release active lease and promote waiter

CLI commands (print JSON to stdout):
  status                                Show pruned lease, reservation, waiters, and message log
  handoff <agent:id> [--grace <sec>] [--from <agent:id>] [--force] [--notify]
                                        Release lease and reserve Chrome for target peer
  yield [--peer <agent:id>] [--conversation-id <id>]
                                        Remove your peer from queue/reservation
  release [--peer <agent:id>] [--conversation-id <id>] [--force]
                                        Release active lease and promote waiters[0]
  enqueue [--note <text>] [--peer <agent:id>] [--conversation-id <id>]
                                        Add or update your peer in waiter queue
  message <agent:id> <text...> [--from <agent:id>] [--kind <request|handoff|reply|notify>] [--reply]
                                        Send a tagged browser-lease coordination message
  --help, -h                            Show this help text
`;
async function readStdinText(maxBytes = MAX_STDIN_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    total += buf.byteLength;
    if (total > maxBytes) {
      process.stdin.destroy();
      throw new Error(`stdin exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}
function takeFlagValue(args, index, flag) {
  const arg = args[index] ?? "";
  if (arg.startsWith(`${flag}=`)) {
    const val2 = arg.slice(flag.length + 1);
    if (!val2) {
      throw new Error(`Flag ${flag} requires a value`);
    }
    return { value: val2, next: index };
  }
  const val = args[index + 1];
  if (val === undefined || val === "") {
    throw new Error(`Flag ${flag} requires a value`);
  }
  return { value: val, next: index + 1 };
}
function parseIntFlag(raw, flag) {
  const num = parseStrictInt(raw);
  if (num === null) {
    throw new Error(`Flag ${flag} expects a base-10 integer, got: ${raw}`);
  }
  return num;
}
async function runHook(mode) {
  let result = {};
  try {
    const raw = await readStdinText();
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    const payload = isRecord(parsed) ? parsed : {};
    result = mode === "pre" ? await handlePre(payload) : await handleStop(payload);
  } catch {
    result = {};
  }
  process.stdout.write(JSON.stringify(result));
  return 0;
}
function takePeerOrConversationFlag(args, index, state) {
  const arg = args[index] ?? "";
  if (arg === "--from" || arg.startsWith("--from=")) {
    const parsed = takeFlagValue(args, index, "--from");
    state.from = parsed.value;
    return parsed.next;
  }
  if (arg === "--peer" || arg.startsWith("--peer=")) {
    const parsed = takeFlagValue(args, index, "--peer");
    state.peer = parsed.value;
    return parsed.next;
  }
  if (arg === "--conversation-id" || arg.startsWith("--conversation-id=")) {
    const parsed = takeFlagValue(args, index, "--conversation-id");
    state.conversationId = parsed.value;
    return parsed.next;
  }
  throw new Error(`Unknown argument: ${arg}`);
}
async function runCli(argv) {
  const cmd = argv[0] ?? "--help";
  const rest = argv.slice(1);
  if (cmd === "pre" || cmd === "stop") {
    return runHook(cmd);
  }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(USAGE);
    return 0;
  }
  try {
    if (cmd === "status") {
      if (rest.length > 0) {
        throw new Error(`Unexpected arguments for status: ${rest.join(" ")}`);
      }
      const res = await handleStatus();
      process.stdout.write(`${JSON.stringify(res, null, 2)}
`);
      return 0;
    }
    if (cmd === "handoff") {
      let target = "";
      let graceSeconds;
      let from;
      let force = false;
      let notify = false;
      for (let i = 0;i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--force") {
          force = true;
        } else if (arg === "--notify") {
          notify = true;
        } else if (arg === "--grace" || arg.startsWith("--grace=")) {
          const parsed = takeFlagValue(rest, i, "--grace");
          const grace = parseIntFlag(parsed.value, "--grace");
          if (grace < 5 || grace > 300) {
            throw new Error(`Flag --grace must be between 5 and 300 seconds, got: ${grace}`);
          }
          graceSeconds = grace;
          i = parsed.next;
        } else if (arg === "--from" || arg.startsWith("--from=")) {
          const parsed = takeFlagValue(rest, i, "--from");
          from = parsed.value;
          i = parsed.next;
        } else if (arg.startsWith("-")) {
          throw new Error(`Unknown flag for handoff: ${arg}`);
        } else if (!target) {
          target = arg;
        } else {
          throw new Error(`Unexpected positional argument for handoff: ${arg}`);
        }
      }
      if (!target) {
        throw new Error("handoff requires <agent:id>");
      }
      const res = await handleHandoff(target, { graceSeconds, from, force, notify });
      process.stdout.write(`${JSON.stringify(res, null, 2)}
`);
      return 0;
    }
    if (cmd === "yield") {
      const state = {};
      for (let i = 0;i < rest.length; ) {
        i = takePeerOrConversationFlag(rest, i, state) + 1;
      }
      const res = await handleYield({
        peer: state.from ?? state.peer,
        conversationId: state.conversationId
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}
`);
      return 0;
    }
    if (cmd === "release") {
      const state = {};
      let force = false;
      for (let i = 0;i < rest.length; ) {
        const arg = rest[i] ?? "";
        if (arg === "--force") {
          force = true;
          i += 1;
          continue;
        }
        i = takePeerOrConversationFlag(rest, i, state) + 1;
      }
      const res = await handleRelease({
        peer: state.from ?? state.peer,
        conversationId: state.conversationId,
        force
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}
`);
      return 0;
    }
    if (cmd === "enqueue") {
      const state = {};
      let note;
      for (let i = 0;i < rest.length; ) {
        const arg = rest[i] ?? "";
        if (arg === "--note" || arg.startsWith("--note=")) {
          const parsed = takeFlagValue(rest, i, "--note");
          note = parsed.value;
          i = parsed.next + 1;
          continue;
        }
        i = takePeerOrConversationFlag(rest, i, state) + 1;
      }
      const res = await handleEnqueue({
        peer: state.from ?? state.peer,
        conversationId: state.conversationId,
        note
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}
`);
      return 0;
    }
    if (cmd === "message") {
      let target = "";
      let from;
      let kind;
      const textParts = [];
      for (let i = 0;i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--from" || arg.startsWith("--from=")) {
          const parsed = takeFlagValue(rest, i, "--from");
          from = parsed.value;
          i = parsed.next;
        } else if (arg === "--kind" || arg.startsWith("--kind=")) {
          const parsed = takeFlagValue(rest, i, "--kind");
          if (parsed.value !== "request" && parsed.value !== "handoff" && parsed.value !== "reply" && parsed.value !== "notify") {
            throw new Error(`Flag --kind must be request, handoff, reply, or notify`);
          }
          kind = parsed.value;
          i = parsed.next;
        } else if (arg === "--reply") {
          kind = "reply";
        } else if (arg.startsWith("-") && arg !== "-") {
          throw new Error(`Unknown flag for message: ${arg}`);
        } else if (!target) {
          target = arg;
        } else {
          textParts.push(arg);
        }
      }
      if (!target) {
        throw new Error("message requires <agent:id> <text...>");
      }
      const text = textParts.join(" ");
      const res = await handleMessage({ target, text, from, kind });
      process.stdout.write(`${JSON.stringify(res, null, 2)}
`);
      return 0;
    }
    throw new Error(`Unknown command: ${cmd}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}
`);
    return 1;
  }
}
runCli(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}, (err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}
`);
  process.exitCode = 1;
});
