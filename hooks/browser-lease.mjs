#!/usr/bin/env node

// src/lease.ts
import path3 from "node:path";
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
  const override = env.AGY_BROWSER_LEASE_DIR?.trim();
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
  return path.join(os.homedir(), ".gemini", "runtime");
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
    lockPath: path.join(dir, "agy-browser-lease.lock"),
    leasePath: path.join(dir, "agy-browser-lease.json")
  };
}
function emptyState() {
  return {
    version: 2,
    lease: null,
    reservation: null,
    waiters: []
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
function normalizeActiveLease(raw) {
  if (!isRecord(raw)) {
    return null;
  }
  const rootConversationId = asString(raw.rootConversationId);
  const conversationId = asString(raw.conversationId) || rootConversationId;
  if (!rootConversationId) {
    return null;
  }
  return {
    conversationId,
    rootConversationId,
    parentConversationId: asString(raw.parentConversationId),
    holderTitle: asString(raw.holderTitle) || rootConversationId,
    lastTool: asString(raw.lastTool),
    acquiredAt: asNumber(raw.acquiredAt, 0),
    renewedAt: asNumber(raw.renewedAt, 0),
    expiresAt: asNumber(raw.expiresAt, 0)
  };
}
function normalizeReservation(raw) {
  if (!isRecord(raw)) {
    return null;
  }
  const rootConversationId = asString(raw.rootConversationId);
  if (!rootConversationId) {
    return null;
  }
  return {
    rootConversationId,
    title: asString(raw.title) || rootConversationId,
    grantedByRootId: asString(raw.grantedByRootId),
    grantedAt: asNumber(raw.grantedAt, 0),
    expiresAt: asNumber(raw.expiresAt, 0)
  };
}
function normalizeWaiter(raw) {
  if (!isRecord(raw)) {
    return null;
  }
  const rootConversationId = asString(raw.rootConversationId);
  if (!rootConversationId) {
    return null;
  }
  const note = typeof raw.note === "string" && raw.note.trim() ? raw.note.trim() : undefined;
  const entry = {
    rootConversationId,
    conversationId: asString(raw.conversationId) || rootConversationId,
    title: asString(raw.title) || rootConversationId,
    enqueuedAt: asNumber(raw.enqueuedAt, 0),
    updatedAt: asNumber(raw.updatedAt, 0),
    expiresAt: asNumber(raw.expiresAt, 0)
  };
  if (note !== undefined) {
    entry.note = note;
  }
  return entry;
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
  if (data.version !== undefined && data.version !== 2) {
    throw new Error(`Unsupported lease state version: ${String(data.version)}`);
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
      version: 2,
      lease: normalizeActiveLease(data.lease),
      reservation: normalizeReservation(data.reservation),
      waiters
    };
  }
  if (typeof data.rootConversationId === "string" && data.rootConversationId.length > 0) {
    const legacy = normalizeActiveLease(data);
    if (legacy) {
      return {
        version: 2,
        lease: legacy,
        reservation: null,
        waiters: []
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

// src/lease.ts
var DEFAULT_LEASE_TTL_SECONDS = 300;
var DEFAULT_WAIT_MS = 8000;
var DEFAULT_RESERVATION_GRACE_SECONDS = 45;
var DEFAULT_WAITER_TTL_SECONDS = 900;
var DEFAULT_POLL_INTERVAL_MS = 250;
var MAX_WAITERS = 64;
var MAX_NOTE_LENGTH = 500;
var MAX_DISPLAY_TITLE_LENGTH = 100;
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
function resolveConfig(env = process.env, overrides = {}) {
  return {
    ttlSeconds: validateOverrideInt(overrides.ttlSeconds, parseBoundedEnvInt(env.AGY_BROWSER_LEASE_TTL_SECONDS, DEFAULT_LEASE_TTL_SECONDS, 15, Number.MAX_SAFE_INTEGER), "ttlSeconds", 15, Number.MAX_SAFE_INTEGER),
    waitMs: validateOverrideInt(overrides.waitMs, parseBoundedEnvInt(env.AGY_BROWSER_LEASE_WAIT_MS, DEFAULT_WAIT_MS, 0, 12000), "waitMs", 0, 12000),
    graceSeconds: validateOverrideInt(overrides.graceSeconds, parseBoundedEnvInt(env.AGY_BROWSER_LEASE_GRACE_SECONDS, DEFAULT_RESERVATION_GRACE_SECONDS, 5, 300), "graceSeconds", 5, 300),
    waiterTtlSeconds: validateOverrideInt(overrides.waiterTtlSeconds, parseBoundedEnvInt(env.AGY_BROWSER_LEASE_WAITER_TTL_SECONDS, DEFAULT_WAITER_TTL_SECONDS, 60, 7200), "waiterTtlSeconds", 60, 7200),
    pollIntervalMs: validateOverrideInt(overrides.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, "pollIntervalMs", 10, 5000),
    lockTimeoutMs: validateOverrideInt(overrides.lockTimeoutMs, DEFAULT_LOCK_TIMEOUT_MS, "lockTimeoutMs", 100, 60000),
    corruptLockGraceMs: validateOverrideInt(overrides.corruptLockGraceMs, DEFAULT_CORRUPT_LOCK_GRACE_MS, "corruptLockGraceMs", 100, 60000),
    httpTimeoutMs: validateOverrideInt(overrides.httpTimeoutMs, DEFAULT_HTTP_TIMEOUT_MS, "httpTimeoutMs", 100, 15000)
  };
}
function defaultScriptPath() {
  try {
    return path3.resolve(fileURLToPath(import.meta.url));
  } catch {
    return path3.resolve(process.argv[1] ?? "hooks/browser-lease.mjs");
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
  const scriptPath = path3.resolve(deps.scriptPath ?? defaultScriptPath());
  const effectiveHttpTimeoutMs = Math.min(config.httpTimeoutMs, 1500);
  const lookup = deps.lookupConversation ?? createCachedLookup((id) => fetchConversation(id, env, daemonInfoPath, isPidAlive, effectiveHttpTimeoutMs));
  return { env, config, now, monoNowMs, wallNowMs, sleep, isPidAlive, scriptPath, lookup };
}
function isArchivedOrMissing(res) {
  if (res.status === "not_found") {
    return true;
  }
  if (res.status === "ok" && isRecord(res.info.annotations) && res.info.annotations.archived === true) {
    return true;
  }
  return false;
}
function collectLookupIds(state) {
  const ids = new Set;
  if (state.lease) {
    if (state.lease.conversationId) {
      ids.add(state.lease.conversationId);
    }
    if (state.lease.rootConversationId) {
      ids.add(state.lease.rootConversationId);
    }
  }
  if (state.reservation?.rootConversationId) {
    ids.add(state.reservation.rootConversationId);
  }
  for (const w of state.waiters) {
    if (w.rootConversationId) {
      ids.add(w.rootConversationId);
    }
  }
  return [...ids];
}
async function prefetchLookups(ids, lookup, budgetMs) {
  const results = new Map;
  if (ids.length === 0) {
    return results;
  }
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(resolve, budgetMs);
  });
  const allLookups = Promise.all(ids.map(async (id) => {
    try {
      const res = await lookup(id);
      results.set(id, res);
    } catch {
      results.set(id, { status: "unreachable" });
    }
  })).then(() => {});
  try {
    await Promise.race([allLookups, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  return results;
}
function lookupFromMap(lookupMap, id) {
  return lookupMap.get(id) ?? { status: "unreachable" };
}
function promoteNextWaiter(state, grantedByRootId, now, graceSeconds) {
  const next = state.waiters[0];
  if (!next) {
    state.reservation = null;
    return null;
  }
  next.expiresAt = Math.max(next.expiresAt, now + graceSeconds);
  const reservation = {
    rootConversationId: next.rootConversationId,
    title: next.title,
    grantedByRootId,
    grantedAt: now,
    expiresAt: now + graceSeconds
  };
  state.reservation = reservation;
  return reservation;
}
function sortAndDedupWaiters(waiters) {
  const origOrder = waiters.map((w) => w.rootConversationId);
  const byRoot = new Map;
  for (const w of waiters) {
    const prev = byRoot.get(w.rootConversationId);
    if (!prev) {
      byRoot.set(w.rootConversationId, { ...w });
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
    byRoot.set(w.rootConversationId, merged);
  }
  const sorted = [...byRoot.values()].sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  const changed = sorted.length !== origOrder.length || sorted.some((w, idx) => w.rootConversationId !== origOrder[idx]);
  return { waiters: sorted, changed };
}
function snapshotLeaseMatches(snapshotLease, currentLease) {
  return snapshotLease !== null && snapshotLease.conversationId === currentLease.conversationId && snapshotLease.acquiredAt === currentLease.acquiredAt && snapshotLease.renewedAt === currentLease.renewedAt;
}
function applyPrune(state, now, config, lookupMap, options) {
  let changed = false;
  let reapedLeaseRootId = null;
  let expiredReservationRootId = null;
  let leaseStateLabel = "UNKNOWN";
  if (state.lease) {
    const lease = state.lease;
    if (lease.expiresAt <= now) {
      reapedLeaseRootId = lease.rootConversationId;
      state.lease = null;
      leaseStateLabel = "EXPIRED";
      changed = true;
    } else {
      const leaseMatchesSnapshot = options?.snapshotLease === undefined || snapshotLeaseMatches(options.snapshotLease, lease);
      const convRes = lookupFromMap(lookupMap, lease.conversationId);
      const rootRes = lease.conversationId !== lease.rootConversationId ? lookupFromMap(lookupMap, lease.rootConversationId) : convRes;
      if (leaseMatchesSnapshot && isArchivedOrMissing(convRes)) {
        reapedLeaseRootId = lease.rootConversationId;
        state.lease = null;
        leaseStateLabel = convRes.status === "not_found" ? "NOT_FOUND" : "ARCHIVED";
        changed = true;
      } else if (leaseMatchesSnapshot && lease.conversationId !== lease.rootConversationId && isArchivedOrMissing(rootRes)) {
        reapedLeaseRootId = lease.rootConversationId;
        state.lease = null;
        leaseStateLabel = rootRes.status === "not_found" ? "NOT_FOUND" : "ARCHIVED";
        changed = true;
      } else if (leaseMatchesSnapshot && convRes.status === "ok") {
        const st = isRecord(convRes.info.state) ? convRes.info.state : {};
        const runState = asString(st.runState);
        if (runState && runState !== "RUN_STATE_RUNNING") {
          reapedLeaseRootId = lease.rootConversationId;
          state.lease = null;
          leaseStateLabel = runState;
          changed = true;
        } else {
          leaseStateLabel = runState || "UNKNOWN";
          const ann = isRecord(convRes.info.annotations) ? convRes.info.annotations : {};
          const freshTitle = asString(ann.title) || asString(st.summary);
          if (lease.conversationId === lease.rootConversationId && freshTitle && freshTitle !== lease.holderTitle) {
            lease.holderTitle = freshTitle;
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
      expiredReservationRootId = reservation.rootConversationId;
      state.reservation = null;
      changed = true;
    } else {
      const res = lookupFromMap(lookupMap, reservation.rootConversationId);
      if (isArchivedOrMissing(res)) {
        expiredReservationRootId = reservation.rootConversationId;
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
    if (state.lease && waiter.rootConversationId === state.lease.rootConversationId) {
      changed = true;
      continue;
    }
    if (expiredReservationRootId && waiter.rootConversationId === expiredReservationRootId) {
      changed = true;
      continue;
    }
    const wRes = lookupFromMap(lookupMap, waiter.rootConversationId);
    if (isArchivedOrMissing(wRes)) {
      changed = true;
      continue;
    }
    activeWaiters.push(waiter);
  }
  state.waiters = activeWaiters;
  if ((reapedLeaseRootId !== null || expiredReservationRootId !== null) && state.lease === null && state.reservation === null && state.waiters.length > 0) {
    promoteNextWaiter(state, reapedLeaseRootId ?? expiredReservationRootId ?? "", now, config.graceSeconds);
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
  const existing = state.waiters.find((w) => w.rootConversationId === identity.rootConversationId);
  if (existing) {
    existing.conversationId = identity.conversationId;
    existing.title = identity.title;
    existing.updatedAt = now;
    existing.expiresAt = now + config.waiterTtlSeconds;
    if (cleanNote !== undefined) {
      existing.note = cleanNote;
    }
    state.waiters = sortAndDedupWaiters(state.waiters).waiters;
    const idx2 = state.waiters.findIndex((w) => w.rootConversationId === identity.rootConversationId);
    const updated = state.waiters[idx2] ?? existing;
    return { entry: updated, position: idx2 + 1 };
  }
  if (state.waiters.length >= MAX_WAITERS) {
    return null;
  }
  const entry = {
    rootConversationId: identity.rootConversationId,
    conversationId: identity.conversationId,
    title: identity.title,
    enqueuedAt: now,
    updatedAt: now,
    expiresAt: now + config.waiterTtlSeconds
  };
  if (cleanNote !== undefined) {
    entry.note = cleanNote;
  }
  state.waiters.push(entry);
  state.waiters = sortAndDedupWaiters(state.waiters).waiters;
  const idx = state.waiters.findIndex((w) => w.rootConversationId === identity.rootConversationId);
  return { entry: state.waiters[idx] ?? entry, position: idx + 1 };
}
function removeRootFromWaiters(state, rootId) {
  const before = state.waiters.length;
  state.waiters = state.waiters.filter((w) => w.rootConversationId !== rootId);
  return state.waiters.length !== before;
}
function formatPeersAhead(peers) {
  if (peers.length === 0) {
    return "none";
  }
  return peers.map((peer, idx) => `#${idx + 1} '${sanitizeDisplayText(peer.title)}' (conversation://${peer.rootConversationId})`).join(", ");
}
function formatLeaseDenial(lease, leaseStateLabel, position, ahead, now, scriptPath) {
  const ttlLeft = Math.max(1, Math.trunc(lease.expiresAt - now));
  const holderTitle = sanitizeDisplayText(lease.holderTitle);
  const quotedScript = shellQuotePath(scriptPath);
  const lastAhead = ahead[ahead.length - 1];
  let coordination;
  if (position === null) {
    coordination = `Waiter queue is full (${MAX_WAITERS} peers). Call send_message to '${lease.rootConversationId}' to request a handoff ping once Chrome frees up.`;
  } else if (position === 1) {
    coordination = `You are #1 in line. Call send_message to recipient '${lease.rootConversationId}' with your task and urgency to request a handoff ping, then end your turn without polling.`;
  } else {
    coordination = `You are #${position} in line (ahead: ${formatPeersAhead(ahead)}). Call send_message to '${lastAhead?.rootConversationId ?? lease.rootConversationId}' to chain a handoff ping (only message the holder and peers ahead when urgent to negotiate priority).`;
  }
  return `Shared Chrome browser session is currently leased by '${holderTitle}' ` + `(conversation://${lease.rootConversationId}, state=${leaseStateLabel}, ttl=${ttlLeft}s). ` + `${coordination} ` + `Helper CLI (see browser-lease skill): node ${quotedScript} <status|yield|enqueue>.`;
}
function formatReservationDenial(reservation, position, ahead, now, scriptPath) {
  const graceLeft = Math.max(1, Math.trunc(reservation.expiresAt - now));
  const resTitle = sanitizeDisplayText(reservation.title);
  const quotedScript = shellQuotePath(scriptPath);
  const otherAhead = ahead.filter((p) => p.rootConversationId !== reservation.rootConversationId);
  const aheadSummary = otherAhead.length > 0 ? ` (also ahead: ${formatPeersAhead(otherAhead)})` : "";
  let coordination;
  if (position === null) {
    coordination = `Waiter queue is full (${MAX_WAITERS} peers). Call send_message to '${reservation.rootConversationId}' if you need to coordinate priority${aheadSummary}.`;
  } else if (position === 1 || position === 2 && ahead[0]?.rootConversationId === reservation.rootConversationId) {
    coordination = `You are #${position} in line. Call send_message to '${reservation.rootConversationId}' if you need to coordinate priority${aheadSummary}, then end your turn without polling.`;
  } else {
    coordination = `You are #${position} in line. Call send_message to '${otherAhead[otherAhead.length - 1]?.rootConversationId ?? reservation.rootConversationId}' to chain a handoff ping${aheadSummary}.`;
  }
  return `Shared Chrome browser session is reserved for '${resTitle}' ` + `(conversation://${reservation.rootConversationId}, grace=${graceLeft}s) during handoff. ` + `${coordination} ` + `Helper CLI (see browser-lease skill): node ${quotedScript} <status|yield|enqueue>.`;
}
function formatSiblingDenial(lease, scriptPath) {
  const quotedScript = shellQuotePath(scriptPath);
  return `Another subagent (${lease.conversationId}) inside this same conversation ` + `(conversation://${lease.rootConversationId}) already holds the shared Chrome browser lease. ` + "Serialize browser subagents within a conversation instead of running them in parallel. " + `Helper CLI (see browser-lease skill): node ${quotedScript} status.`;
}
function matchOfflineRoot(state, convId) {
  if (state.lease?.conversationId === convId) {
    return state.lease.rootConversationId;
  }
  const waiter = state.waiters.find((w) => w.conversationId === convId);
  return waiter?.rootConversationId ?? null;
}
async function handlePre(payload, deps = {}) {
  const toolCall = isRecord(payload.toolCall) ? payload.toolCall : {};
  const toolName = asString(toolCall.name);
  if (!toolName.startsWith("mcp_chrome_devtools_")) {
    return {};
  }
  const ctx = makeDepsContext(deps);
  const convId = asString(payload.conversationId) || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId) {
    return {};
  }
  const deadlineMs = ctx.monoNowMs() + ctx.config.waitMs;
  let identity = await resolveIdentity(convId, ctx.lookup, ctx.env);
  const { lockPath, leasePath } = statePaths(ctx.env);
  const lockOpts = {
    timeoutMs: ctx.config.lockTimeoutMs,
    corruptGraceMs: ctx.config.corruptLockGraceMs,
    isPidAlive: ctx.isPidAlive,
    nowMs: ctx.wallNowMs,
    sleep: ctx.sleep
  };
  while (true) {
    const snapshot = readState(leasePath);
    const lookupMap = await prefetchLookups(collectLookupIds(snapshot), ctx.lookup, Math.min(ctx.config.httpTimeoutMs, 1500));
    const outcome = await withFileLock(lockPath, async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state, changed, leaseStateLabel } = applyPrune(rawState, now, ctx.config, lookupMap, { snapshotLease: snapshot.lease });
      const effectiveRootId = identity.lookupStatus === "unreachable" ? matchOfflineRoot(state, convId) ?? identity.rootConversationId : identity.rootConversationId;
      const effectiveIdentity = effectiveRootId === identity.rootConversationId ? identity : { ...identity, rootConversationId: effectiveRootId };
      const lease = state.lease;
      if (lease) {
        const isOwnLease = lease.conversationId === convId;
        const isParentToChild = lease.rootConversationId === effectiveRootId && (effectiveIdentity.parentConversationId === lease.conversationId || effectiveRootId === lease.conversationId);
        if (isOwnLease || isParentToChild) {
          state.lease = {
            conversationId: convId,
            rootConversationId: effectiveRootId,
            parentConversationId: effectiveIdentity.parentConversationId,
            holderTitle: effectiveIdentity.title,
            lastTool: toolName,
            acquiredAt: lease.acquiredAt,
            renewedAt: now,
            expiresAt: now + ctx.config.ttlSeconds
          };
          removeRootFromWaiters(state, effectiveRootId);
          if (state.reservation?.rootConversationId === effectiveRootId) {
            state.reservation = null;
          }
          writeState(leasePath, state);
          return { done: true, decision: { decision: "allow" } };
        }
        const canWaitMore2 = ctx.monoNowMs() < deadlineMs;
        if (lease.rootConversationId === effectiveRootId) {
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
      if (!reservation || reservation.rootConversationId === effectiveRootId) {
        state.lease = {
          conversationId: convId,
          rootConversationId: effectiveRootId,
          parentConversationId: effectiveIdentity.parentConversationId,
          holderTitle: effectiveIdentity.title,
          lastTool: toolName,
          acquiredAt: now,
          renewedAt: now,
          expiresAt: now + ctx.config.ttlSeconds
        };
        if (reservation?.rootConversationId === effectiveRootId) {
          state.reservation = null;
        }
        removeRootFromWaiters(state, effectiveRootId);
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
        identity = await resolveIdentity(convId, ctx.lookup, ctx.env);
      }
    }
  }
}
async function handleStop(payload, deps = {}) {
  if (payload.fullyIdle === false) {
    return {};
  }
  const ctx = makeDepsContext(deps);
  const convId = asString(payload.conversationId) || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId) {
    return {};
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const lookupMap = await prefetchLookups(collectLookupIds(snapshot), ctx.lookup, Math.min(ctx.config.httpTimeoutMs, 1500));
  await withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state, changed } = applyPrune(rawState, now, ctx.config, lookupMap, {
      snapshotLease: snapshot.lease
    });
    let dirty = changed;
    if (state.lease) {
      const ownsDirect = state.lease.conversationId === convId;
      const ownsRootIdle = convId === state.lease.rootConversationId && payload.fullyIdle === true;
      if (ownsDirect || ownsRootIdle) {
        const releasedRoot = state.lease.rootConversationId;
        state.lease = null;
        dirty = true;
        if (state.reservation === null && state.waiters.length > 0) {
          promoteNextWaiter(state, releasedRoot, now, ctx.config.graceSeconds);
        }
      }
    }
    if (dirty) {
      writeState(leasePath, state);
    }
  }, {
    timeoutMs: ctx.config.lockTimeoutMs,
    corruptGraceMs: ctx.config.corruptLockGraceMs,
    isPidAlive: ctx.isPidAlive,
    nowMs: ctx.wallNowMs,
    sleep: ctx.sleep
  });
  return {};
}
async function handleStatus(deps = {}) {
  const ctx = makeDepsContext(deps);
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const lookupMap = await prefetchLookups(collectLookupIds(snapshot), ctx.lookup, Math.min(ctx.config.httpTimeoutMs, 1500));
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
async function handleHandoff(targetId, options = {}, deps = {}) {
  const trimmedTarget = targetId.trim();
  if (!trimmedTarget) {
    throw new Error("handoff requires a <targetConversationId>");
  }
  const ctx = makeDepsContext(deps);
  const callerConvId = options.fromId?.trim() || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!callerConvId && !options.force) {
    throw new Error("Unable to determine caller conversation ID; pass --from or --force");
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
    callerConvId ? resolveIdentity(callerConvId, ctx.lookup, ctx.env) : Promise.resolve(null),
    resolveIdentity(trimmedTarget, ctx.lookup, ctx.env),
    prefetchLookups(collectLookupIds(snapshot), ctx.lookup, Math.min(ctx.config.httpTimeoutMs, 1500))
  ]);
  if (targetIdentity.lookupStatus === "not_found" || targetIdentity.archived) {
    throw new Error(`Cannot hand off Chrome to missing or archived conversation '${trimmedTarget}'`);
  }
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state } = applyPrune(rawState, now, ctx.config, lookupMap, {
      snapshotLease: snapshot.lease
    });
    const callerRoot = callerIdentity && callerIdentity.lookupStatus === "unreachable" ? matchOfflineRoot(state, callerConvId) ?? callerIdentity.rootConversationId : callerIdentity?.rootConversationId ?? "";
    if (!options.force) {
      if (state.lease) {
        const ownsLease = state.lease.conversationId === callerConvId || state.lease.rootConversationId === callerRoot;
        if (!ownsLease) {
          throw new Error(`Cannot hand off Chrome: lease is held by '${sanitizeDisplayText(state.lease.holderTitle)}' ` + `(conversation://${state.lease.rootConversationId}). Pass --force to override.`);
        }
      } else if (state.reservation) {
        if (state.reservation.rootConversationId !== callerRoot) {
          throw new Error(`Cannot hand off Chrome: reservation is held by '${sanitizeDisplayText(state.reservation.title)}' ` + `(conversation://${state.reservation.rootConversationId}). Pass --force to override.`);
        }
      } else if (state.waiters.length > 0 && state.waiters[0]?.rootConversationId !== callerRoot) {
        throw new Error(`Cannot hand off Chrome: '${sanitizeDisplayText(state.waiters[0]?.title ?? "")}' ` + `(conversation://${state.waiters[0]?.rootConversationId ?? ""}) is ahead in queue. Pass --force to override.`);
      }
    }
    let targetRootId = targetIdentity.rootConversationId;
    let targetTitle = targetIdentity.title;
    if (targetIdentity.lookupStatus === "unreachable") {
      const knownWaiter = state.waiters.find((w) => w.conversationId === trimmedTarget);
      if (knownWaiter) {
        targetRootId = knownWaiter.rootConversationId;
        targetTitle = knownWaiter.title;
      } else if (state.lease?.conversationId === trimmedTarget) {
        targetRootId = state.lease.rootConversationId;
        targetTitle = state.lease.holderTitle;
      }
    }
    const grantedByRootId = state.lease?.rootConversationId || callerRoot || "";
    state.lease = null;
    const reservation = {
      rootConversationId: targetRootId,
      title: targetTitle,
      grantedByRootId,
      grantedAt: now,
      expiresAt: now + graceSeconds
    };
    state.reservation = reservation;
    const others = state.waiters.filter((w) => w.rootConversationId !== targetRootId);
    const existingTarget = state.waiters.find((w) => w.rootConversationId === targetRootId);
    const frontTimestamp = others.length > 0 ? Math.min(now, (others[0]?.enqueuedAt ?? now) - 0.001) : now;
    const frontEntry = {
      rootConversationId: targetRootId,
      conversationId: targetIdentity.conversationId,
      title: targetTitle,
      enqueuedAt: frontTimestamp,
      updatedAt: now,
      expiresAt: Math.max(now + graceSeconds, now + ctx.config.waiterTtlSeconds)
    };
    if (existingTarget?.note !== undefined) {
      frontEntry.note = existingTarget.note;
    }
    state.waiters = [frontEntry, ...others.slice(0, MAX_WAITERS - 1)];
    writeState(leasePath, state);
    return {
      ok: true,
      statePath: leasePath,
      reservedFor: reservation,
      expiresInSeconds: graceSeconds,
      notifyRecipient: targetRootId,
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
async function handleYield(options = {}, deps = {}) {
  const ctx = makeDepsContext(deps);
  const convId = options.conversationId?.trim() || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId) {
    throw new Error("Unable to determine conversation ID; pass --conversation-id");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    resolveIdentity(convId, ctx.lookup, ctx.env),
    prefetchLookups(collectLookupIds(snapshot), ctx.lookup, Math.min(ctx.config.httpTimeoutMs, 1500))
  ]);
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state, changed } = applyPrune(rawState, now, ctx.config, lookupMap, {
      snapshotLease: snapshot.lease
    });
    const rootId = identity.lookupStatus === "unreachable" ? matchOfflineRoot(state, convId) ?? identity.rootConversationId : identity.rootConversationId;
    const removedWaiter = removeRootFromWaiters(state, rootId);
    let clearedReservation = false;
    let promotedReservation = null;
    if (state.reservation?.rootConversationId === rootId) {
      state.reservation = null;
      clearedReservation = true;
      if (state.lease === null && state.waiters.length > 0) {
        promotedReservation = promoteNextWaiter(state, rootId, now, ctx.config.graceSeconds);
      }
    }
    if (changed || removedWaiter || clearedReservation) {
      writeState(leasePath, state);
    }
    return {
      ok: true,
      statePath: leasePath,
      rootConversationId: rootId,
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
  const convId = options.conversationId?.trim() || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId && !options.force) {
    throw new Error("Unable to determine conversation ID; pass --conversation-id or --force");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    convId ? resolveIdentity(convId, ctx.lookup, ctx.env) : Promise.resolve(null),
    prefetchLookups(collectLookupIds(snapshot), ctx.lookup, Math.min(ctx.config.httpTimeoutMs, 1500))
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
    const callerRoot = identity && identity.lookupStatus === "unreachable" ? matchOfflineRoot(state, convId) ?? identity.rootConversationId : identity?.rootConversationId ?? "";
    const ownsLease = options.force || state.lease.conversationId === convId || state.lease.rootConversationId === callerRoot;
    if (!ownsLease) {
      throw new Error(`Cannot release Chrome: lease is held by '${sanitizeDisplayText(state.lease.holderTitle)}' ` + `(conversation://${state.lease.rootConversationId}). Pass --force to override.`);
    }
    const previousLease = state.lease;
    state.lease = null;
    const reservation = state.reservation === null && state.waiters.length > 0 ? promoteNextWaiter(state, previousLease.rootConversationId, now, ctx.config.graceSeconds) : state.reservation;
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
  const convId = options.conversationId?.trim() || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId) {
    throw new Error("Unable to determine conversation ID; pass --conversation-id");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    resolveIdentity(convId, ctx.lookup, ctx.env),
    prefetchLookups(collectLookupIds(snapshot), ctx.lookup, Math.min(ctx.config.httpTimeoutMs, 1500))
  ]);
  if (identity.lookupStatus === "not_found" || identity.archived) {
    throw new Error(`Cannot enqueue missing or archived conversation '${convId}'`);
  }
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state } = applyPrune(rawState, now, ctx.config, lookupMap, {
      snapshotLease: snapshot.lease
    });
    const effectiveRootId = identity.lookupStatus === "unreachable" ? matchOfflineRoot(state, convId) ?? identity.rootConversationId : identity.rootConversationId;
    const effectiveIdentity = effectiveRootId === identity.rootConversationId ? identity : { ...identity, rootConversationId: effectiveRootId };
    if (state.lease?.rootConversationId === effectiveRootId) {
      throw new Error(`Cannot enqueue conversation '${effectiveRootId}': it already holds the active Chrome lease.`);
    }
    const upserted = upsertWaiter(state, effectiveIdentity, now, ctx.config, options.note);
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

// src/cli.ts
var MAX_STDIN_BYTES = 16 * 1024 * 1024;
var USAGE = `Usage: browser-lease.mjs <command> [options]

Hook commands (read JSON payload from stdin, fail open):
  pre                                   PreToolUse guard for mcp_chrome_devtools_*
  stop                                  Stop hook to release active lease and promote waiter

CLI commands (print JSON to stdout):
  status                                Show pruned lease, reservation, and waiter queue
  handoff <targetConversationId> [--grace <sec>] [--from <id>] [--force]
                                        Release lease and reserve Chrome for target root
  yield [--conversation-id <id>]        Remove your root conversation from queue/reservation
  release [--conversation-id <id>] [--force]
                                        Release active lease and promote waiters[0]
  enqueue [--note <text>] [--conversation-id <id>]
                                        Add or update your root conversation in waiter queue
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
      let targetId = "";
      let graceSeconds;
      let fromId;
      let force = false;
      for (let i = 0;i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--force") {
          force = true;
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
          fromId = parsed.value;
          i = parsed.next;
        } else if (arg.startsWith("-")) {
          throw new Error(`Unknown flag for handoff: ${arg}`);
        } else if (!targetId) {
          targetId = arg;
        } else {
          throw new Error(`Unexpected positional argument for handoff: ${arg}`);
        }
      }
      if (!targetId) {
        throw new Error("handoff requires <targetConversationId>");
      }
      const res = await handleHandoff(targetId, { graceSeconds, fromId, force });
      process.stdout.write(`${JSON.stringify(res, null, 2)}
`);
      return 0;
    }
    if (cmd === "yield") {
      let conversationId;
      for (let i = 0;i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--conversation-id" || arg.startsWith("--conversation-id=")) {
          const parsed = takeFlagValue(rest, i, "--conversation-id");
          conversationId = parsed.value;
          i = parsed.next;
        } else {
          throw new Error(`Unknown argument for yield: ${arg}`);
        }
      }
      const res = await handleYield({ conversationId });
      process.stdout.write(`${JSON.stringify(res, null, 2)}
`);
      return 0;
    }
    if (cmd === "release") {
      let conversationId;
      let force = false;
      for (let i = 0;i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--force") {
          force = true;
        } else if (arg === "--conversation-id" || arg.startsWith("--conversation-id=")) {
          const parsed = takeFlagValue(rest, i, "--conversation-id");
          conversationId = parsed.value;
          i = parsed.next;
        } else {
          throw new Error(`Unknown argument for release: ${arg}`);
        }
      }
      const res = await handleRelease({ conversationId, force });
      process.stdout.write(`${JSON.stringify(res, null, 2)}
`);
      return 0;
    }
    if (cmd === "enqueue") {
      let conversationId;
      let note;
      for (let i = 0;i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--note" || arg.startsWith("--note=")) {
          const parsed = takeFlagValue(rest, i, "--note");
          note = parsed.value;
          i = parsed.next;
        } else if (arg === "--conversation-id" || arg.startsWith("--conversation-id=")) {
          const parsed = takeFlagValue(rest, i, "--conversation-id");
          conversationId = parsed.value;
          i = parsed.next;
        } else {
          throw new Error(`Unknown argument for enqueue: ${arg}`);
        }
      }
      const res = await handleEnqueue({ conversationId, note });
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
