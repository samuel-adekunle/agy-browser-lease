#!/usr/bin/env node

// src/lease.ts
import path3 from "node:path";
import { setTimeout as delay2 } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// src/conversation.ts
import { readFileSync as readFileSync2 } from "node:fs";
import os2 from "node:os";
import path2 from "node:path";

// src/lock.ts
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
var DEFAULT_LOCK_TIMEOUT_MS = 5000;
var DEFAULT_LOCK_STALE_MS = 12000;
var LOCK_RETRY_MS = 15;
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
function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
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
function statePaths(env = process.env) {
  const dir = resolveStateDir(env);
  mkdirSync(dir, { recursive: true, mode: 448 });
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
  if (!existsSync(leasePath)) {
    return emptyState();
  }
  try {
    const data = JSON.parse(readFileSync(leasePath, "utf8"));
    if (!isRecord(data)) {
      return emptyState();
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
    const legacy = normalizeActiveLease(data);
    if (legacy) {
      return {
        version: 2,
        lease: legacy,
        reservation: null,
        waiters: []
      };
    }
    return emptyState();
  } catch {
    return emptyState();
  }
}
function writeState(leasePath, state) {
  const tmpPath = `${leasePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}
`, {
    encoding: "utf8",
    mode: 384
  });
  renameSync(tmpPath, leasePath);
}
function unlinkIfExists(filePath) {
  try {
    unlinkSync(filePath);
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
  }
}
function readLockData(lockPath) {
  try {
    const raw = JSON.parse(readFileSync(lockPath, "utf8"));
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
function isLockStatStale(mtimeMs, data, isPidAlive, staleMs) {
  if (data) {
    if (!isPidAlive(data.pid)) {
      return true;
    }
    return Date.now() - data.createdAtMs > staleMs;
  }
  return Date.now() - mtimeMs > staleMs;
}
function statSafe(filePath) {
  try {
    const st = statSync(filePath);
    return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}
function unlinkIfSameFile(filePath, expected, expectedToken) {
  const curStat = statSafe(filePath);
  if (!curStat || curStat.dev !== expected.dev || curStat.ino !== expected.ino) {
    return false;
  }
  if (expectedToken !== undefined) {
    const curData = readLockData(filePath);
    if (!curData || curData.token !== expectedToken) {
      return false;
    }
  }
  unlinkIfExists(filePath);
  return true;
}
function tryReapStaleLock(lockPath, origStat, isPidAlive, staleMs) {
  const reapPath = `${lockPath}.reap`;
  const reapToken = randomUUID();
  let reapId;
  try {
    const rfd = openSync(reapPath, "wx", 384);
    try {
      const rst = fstatSync(rfd);
      reapId = { dev: rst.dev, ino: rst.ino };
      const payload = {
        pid: process.pid,
        token: reapToken,
        createdAtMs: Date.now()
      };
      writeFileSync(rfd, JSON.stringify(payload), "utf8");
    } finally {
      closeSync(rfd);
    }
  } catch (err) {
    if (err.code !== "EEXIST") {
      throw err;
    }
    const existingReap = statSafe(reapPath);
    if (existingReap && isLockStatStale(existingReap.mtimeMs, readLockData(reapPath), isPidAlive, staleMs)) {
      unlinkIfSameFile(reapPath, existingReap);
    }
    return false;
  }
  try {
    const curStat = statSafe(lockPath);
    if (!curStat) {
      return true;
    }
    if (curStat.dev !== origStat.dev || curStat.ino !== origStat.ino) {
      return false;
    }
    const curData = readLockData(lockPath);
    if (!isLockStatStale(curStat.mtimeMs, curData, isPidAlive, staleMs)) {
      return false;
    }
    unlinkIfExists(lockPath);
    return true;
  } finally {
    unlinkIfSameFile(reapPath, reapId, reapToken);
  }
}
async function withFileLock(lockPath, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const sleep = options.sleep ?? ((ms) => delay(ms));
  const deadline = Date.now() + timeoutMs;
  const token = randomUUID();
  let acquired = false;
  let myFileId = null;
  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx", 384);
      try {
        const st = fstatSync(fd);
        myFileId = { dev: st.dev, ino: st.ino };
        const payload = {
          pid: process.pid,
          token,
          createdAtMs: Date.now()
        };
        writeFileSync(fd, JSON.stringify(payload), "utf8");
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (err.code !== "EEXIST") {
        throw err;
      }
      const existingStat = statSafe(lockPath);
      if (existingStat) {
        const existingData = readLockData(lockPath);
        if (isLockStatStale(existingStat.mtimeMs, existingData, isPidAlive, staleMs)) {
          if (tryReapStaleLock(lockPath, existingStat, isPidAlive, staleMs)) {
            continue;
          }
        }
      } else {
        continue;
      }
      if (Date.now() >= deadline) {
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
var DEFAULT_DAEMON_INFO_PATH = path2.join(os2.homedir(), ".gemini", "antigravity-cli", "daemon", "cli-server.json");
function resolveDaemonEndpoint(env = process.env, daemonInfoPath = DEFAULT_DAEMON_INFO_PATH, isPidAlive = defaultIsPidAlive) {
  const addr = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const token = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (addr && token) {
    const baseUrl = addr.startsWith("http://") || addr.startsWith("https://") ? addr : `http://${addr}`;
    return { baseUrl, token };
  }
  try {
    const raw = JSON.parse(readFileSync2(daemonInfoPath, "utf8"));
    if (!isRecord(raw)) {
      return null;
    }
    const pid = raw.pid;
    const port = Number(raw.port);
    const csrf = asString(raw.csrfToken);
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && Number.isInteger(port) && port > 0 && csrf && isPidAlive(pid)) {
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
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (response.status === 404) {
      return { status: "not_found" };
    }
    if (!response.ok) {
      try {
        const errBody = await response.json();
        if (isRecord(errBody) && errBody.code === "not_found") {
          return { status: "not_found" };
        }
      } catch {}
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
  return async (convId) => {
    const now = Date.now();
    const cached = cache.get(convId);
    if (cached && cached.expiresAtMs > now) {
      return cached.value;
    }
    const value = await inner(convId);
    cache.set(convId, { value, expiresAtMs: now + ttlMs });
    return value;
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
      archived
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
    archived: false
  };
}

// src/lease.ts
var DEFAULT_LEASE_TTL_SECONDS = 300;
var DEFAULT_WAIT_MS = 8000;
var DEFAULT_RESERVATION_GRACE_SECONDS = 45;
var DEFAULT_WAITER_TTL_SECONDS = 900;
var DEFAULT_POLL_INTERVAL_MS = 250;
function parseBoundedInt(raw, fallback, min, max) {
  if (!raw?.trim()) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}
function resolveConfig(env = process.env, overrides = {}) {
  return {
    ttlSeconds: overrides.ttlSeconds ?? parseBoundedInt(env.AGY_BROWSER_LEASE_TTL_SECONDS, DEFAULT_LEASE_TTL_SECONDS, 15, Number.MAX_SAFE_INTEGER),
    waitMs: overrides.waitMs ?? parseBoundedInt(env.AGY_BROWSER_LEASE_WAIT_MS, DEFAULT_WAIT_MS, 0, 15000),
    graceSeconds: overrides.graceSeconds ?? parseBoundedInt(env.AGY_BROWSER_LEASE_GRACE_SECONDS, DEFAULT_RESERVATION_GRACE_SECONDS, 5, 300),
    waiterTtlSeconds: overrides.waiterTtlSeconds ?? parseBoundedInt(env.AGY_BROWSER_LEASE_WAITER_TTL_SECONDS, DEFAULT_WAITER_TTL_SECONDS, 60, 7200),
    pollIntervalMs: overrides.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    lockTimeoutMs: overrides.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    lockStaleMs: overrides.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
    httpTimeoutMs: overrides.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
  };
}
function defaultScriptPath() {
  try {
    return path3.resolve(fileURLToPath(import.meta.url));
  } catch {
    return path3.resolve(process.argv[1] ?? "hooks/browser-lease.mjs");
  }
}
function makeDepsContext(deps) {
  const env = deps.env ?? process.env;
  const config = resolveConfig(env, deps.config);
  const now = deps.now ?? (() => Date.now() / 1000);
  const nowMs = deps.nowMs ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms) => delay2(ms));
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const daemonInfoPath = deps.daemonInfoPath ?? DEFAULT_DAEMON_INFO_PATH;
  const scriptPath = path3.resolve(deps.scriptPath ?? defaultScriptPath());
  const lookup = deps.lookupConversation ?? createCachedLookup((id) => fetchConversation(id, env, daemonInfoPath, isPidAlive, config.httpTimeoutMs));
  return { env, config, now, nowMs, sleep, isPidAlive, scriptPath, lookup };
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
function promoteNextWaiter(state, grantedByRootId, now, graceSeconds) {
  const next = state.waiters[0];
  if (!next) {
    state.reservation = null;
    return null;
  }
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
    byRoot.set(w.rootConversationId, merged);
  }
  return [...byRoot.values()].sort((a, b) => a.enqueuedAt - b.enqueuedAt);
}
async function pruneState(state, now, config, lookup) {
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
      const res = await lookup(lease.conversationId);
      if (isArchivedOrMissing(res)) {
        reapedLeaseRootId = lease.rootConversationId;
        state.lease = null;
        leaseStateLabel = res.status === "not_found" ? "NOT_FOUND" : "ARCHIVED";
        changed = true;
      } else if (res.status === "ok") {
        const st = isRecord(res.info.state) ? res.info.state : {};
        const runState = asString(st.runState);
        if (runState !== "RUN_STATE_RUNNING") {
          reapedLeaseRootId = lease.rootConversationId;
          state.lease = null;
          leaseStateLabel = runState || "IDLE";
          changed = true;
        } else {
          leaseStateLabel = runState;
          const ann = isRecord(res.info.annotations) ? res.info.annotations : {};
          const freshTitle = asString(ann.title) || asString(st.summary);
          if (lease.conversationId === lease.rootConversationId && freshTitle) {
            lease.holderTitle = freshTitle;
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
      const res = await lookup(reservation.rootConversationId);
      if (isArchivedOrMissing(res)) {
        expiredReservationRootId = reservation.rootConversationId;
        state.reservation = null;
        changed = true;
      }
    }
  }
  const deduped = sortAndDedupWaiters(state.waiters);
  if (deduped.length !== state.waiters.length) {
    changed = true;
  }
  const activeWaiters = [];
  for (const waiter of deduped) {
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
    const wRes = await lookup(waiter.rootConversationId);
    if (isArchivedOrMissing(wRes)) {
      changed = true;
      continue;
    }
    activeWaiters.push(waiter);
  }
  state.waiters = activeWaiters;
  if (reapedLeaseRootId !== null && state.lease === null && state.reservation === null) {
    if (state.waiters.length > 0) {
      promoteNextWaiter(state, reapedLeaseRootId, now, config.graceSeconds);
      changed = true;
    }
  }
  return { state, changed, leaseStateLabel };
}
function upsertWaiter(state, identity, now, config, note) {
  const existing = state.waiters.find((w) => w.rootConversationId === identity.rootConversationId);
  if (existing) {
    existing.conversationId = identity.conversationId;
    existing.title = identity.title;
    existing.updatedAt = now;
    existing.expiresAt = now + config.waiterTtlSeconds;
    if (note?.trim()) {
      existing.note = note.trim();
    }
    state.waiters = sortAndDedupWaiters(state.waiters);
    const idx2 = state.waiters.findIndex((w) => w.rootConversationId === identity.rootConversationId);
    return { entry: existing, position: idx2 + 1 };
  }
  const entry = {
    rootConversationId: identity.rootConversationId,
    conversationId: identity.conversationId,
    title: identity.title,
    enqueuedAt: now,
    updatedAt: now,
    expiresAt: now + config.waiterTtlSeconds
  };
  if (note?.trim()) {
    entry.note = note.trim();
  }
  state.waiters.push(entry);
  state.waiters = sortAndDedupWaiters(state.waiters);
  const idx = state.waiters.findIndex((w) => w.rootConversationId === identity.rootConversationId);
  return { entry, position: idx + 1 };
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
  return peers.map((peer, idx) => `#${idx + 1} '${peer.title}' (conversation://${peer.rootConversationId})`).join(", ");
}
function formatLeaseDenial(lease, leaseStateLabel, position, ahead, callerConvId, now, scriptPath) {
  const ttlLeft = Math.max(1, Math.trunc(lease.expiresAt - now));
  const lastAhead = ahead[ahead.length - 1];
  const coordination = position === 1 ? `You are #1 in line. Call send_message to recipient '${lease.rootConversationId}' with your task and urgency to request a handoff ping, then end your turn without polling.` : `You are #${position} in line (ahead: ${formatPeersAhead(ahead)}). Call send_message to '${lastAhead?.rootConversationId ?? lease.rootConversationId}' to chain a handoff ping (only message the holder and peers ahead when urgent to negotiate priority).`;
  return `Shared Chrome browser session is currently leased by '${lease.holderTitle}' ` + `(conversation://${lease.rootConversationId}, state=${leaseStateLabel}, ttl=${ttlLeft}s). ` + `${coordination} ` + `Helper CLI (see browser-lease skill): node "${scriptPath}" <status|yield|handoff ${callerConvId}|release>.`;
}
function formatReservationDenial(reservation, position, ahead, callerConvId, now, scriptPath) {
  const graceLeft = Math.max(1, Math.trunc(reservation.expiresAt - now));
  const otherAhead = ahead.filter((p) => p.rootConversationId !== reservation.rootConversationId);
  const aheadSummary = otherAhead.length > 0 ? ` (also ahead: ${formatPeersAhead(otherAhead)})` : "";
  const coordination = position === 1 || position === 2 && ahead[0]?.rootConversationId === reservation.rootConversationId ? `Call send_message to '${reservation.rootConversationId}' if you need to coordinate priority${aheadSummary}, then end your turn without polling.` : `Call send_message to '${otherAhead[otherAhead.length - 1]?.rootConversationId ?? reservation.rootConversationId}' to chain a handoff ping${aheadSummary}.`;
  return `Shared Chrome browser session is reserved for '${reservation.title}' ` + `(conversation://${reservation.rootConversationId}, grace=${graceLeft}s) during handoff. ` + `You are #${position} in line. ${coordination} ` + `Helper CLI (see browser-lease skill): node "${scriptPath}" <status|yield|handoff ${callerConvId}|release>.`;
}
function formatSiblingDenial(lease, scriptPath) {
  return `Another subagent (${lease.conversationId}) inside this same conversation ` + `(conversation://${lease.rootConversationId}) already holds the shared Chrome browser lease. ` + "Serialize browser subagents within a conversation instead of running them in parallel. " + `Helper CLI (see browser-lease skill): node "${scriptPath}" status.`;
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
  const identity = await resolveIdentity(convId, ctx.lookup, ctx.env);
  const rootId = identity.rootConversationId;
  const { lockPath, leasePath } = statePaths(ctx.env);
  const deadlineMs = ctx.nowMs() + ctx.config.waitMs;
  while (true) {
    const canWaitMore = ctx.nowMs() < deadlineMs;
    const outcome = await withFileLock(lockPath, async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state, changed, leaseStateLabel } = await pruneState(rawState, now, ctx.config, ctx.lookup);
      const lease = state.lease;
      if (lease) {
        const isOwnLease = lease.conversationId === convId;
        const isParentToChild = lease.rootConversationId === rootId && (identity.parentConversationId === lease.conversationId || rootId === lease.conversationId);
        if (isOwnLease || isParentToChild) {
          state.lease = {
            conversationId: convId,
            rootConversationId: rootId,
            parentConversationId: identity.parentConversationId,
            holderTitle: identity.title,
            lastTool: toolName,
            acquiredAt: lease.acquiredAt,
            renewedAt: now,
            expiresAt: now + ctx.config.ttlSeconds
          };
          removeRootFromWaiters(state, rootId);
          if (state.reservation?.rootConversationId === rootId) {
            state.reservation = null;
          }
          writeState(leasePath, state);
          return { done: true, decision: { decision: "allow" } };
        }
        if (lease.rootConversationId === rootId) {
          if (canWaitMore) {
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
        if (canWaitMore) {
          if (changed) {
            writeState(leasePath, state);
          }
          return { done: false };
        }
        const { position: position2 } = upsertWaiter(state, identity, now, ctx.config);
        const ahead2 = state.waiters.slice(0, position2 - 1);
        writeState(leasePath, state);
        return {
          done: true,
          decision: {
            decision: "deny",
            reason: formatLeaseDenial(lease, leaseStateLabel, position2, ahead2, convId, now, ctx.scriptPath)
          }
        };
      }
      const reservation = state.reservation;
      if (!reservation || reservation.rootConversationId === rootId) {
        state.lease = {
          conversationId: convId,
          rootConversationId: rootId,
          parentConversationId: identity.parentConversationId,
          holderTitle: identity.title,
          lastTool: toolName,
          acquiredAt: now,
          renewedAt: now,
          expiresAt: now + ctx.config.ttlSeconds
        };
        if (reservation?.rootConversationId === rootId) {
          state.reservation = null;
        }
        removeRootFromWaiters(state, rootId);
        writeState(leasePath, state);
        return { done: true, decision: { decision: "allow" } };
      }
      if (canWaitMore) {
        if (changed) {
          writeState(leasePath, state);
        }
        return { done: false };
      }
      const { position } = upsertWaiter(state, identity, now, ctx.config);
      const ahead = state.waiters.slice(0, position - 1);
      writeState(leasePath, state);
      return {
        done: true,
        decision: {
          decision: "deny",
          reason: formatReservationDenial(reservation, position, ahead, convId, now, ctx.scriptPath)
        }
      };
    }, {
      timeoutMs: ctx.config.lockTimeoutMs,
      staleMs: ctx.config.lockStaleMs,
      isPidAlive: ctx.isPidAlive,
      sleep: ctx.sleep
    });
    if (outcome.done) {
      return outcome.decision;
    }
    const remainingMs = deadlineMs - ctx.nowMs();
    if (remainingMs <= 0) {
      continue;
    }
    await ctx.sleep(Math.min(ctx.config.pollIntervalMs, remainingMs));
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
  await withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state, changed } = await pruneState(rawState, now, ctx.config, ctx.lookup);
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
    staleMs: ctx.config.lockStaleMs,
    isPidAlive: ctx.isPidAlive,
    sleep: ctx.sleep
  });
  return {};
}
async function handleStatus(deps = {}) {
  const ctx = makeDepsContext(deps);
  const { lockPath, leasePath } = statePaths(ctx.env);
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state, changed } = await pruneState(rawState, now, ctx.config, ctx.lookup);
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
    staleMs: ctx.config.lockStaleMs,
    isPidAlive: ctx.isPidAlive,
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
  const graceSeconds = options.graceSeconds !== undefined ? Math.min(300, Math.max(5, Math.trunc(options.graceSeconds))) : ctx.config.graceSeconds;
  const callerIdentity = callerConvId ? await resolveIdentity(callerConvId, ctx.lookup, ctx.env) : null;
  const targetIdentity = await resolveIdentity(trimmedTarget, ctx.lookup, ctx.env);
  const { lockPath, leasePath } = statePaths(ctx.env);
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state } = await pruneState(rawState, now, ctx.config, ctx.lookup);
    if (state.lease && !options.force) {
      const callerRoot = callerIdentity?.rootConversationId ?? "";
      const ownsLease = state.lease.conversationId === callerConvId || state.lease.rootConversationId === callerRoot;
      if (!ownsLease) {
        throw new Error(`Cannot hand off Chrome: lease is held by '${state.lease.holderTitle}' ` + `(conversation://${state.lease.rootConversationId}). Pass --force to override.`);
      }
    }
    const grantedByRootId = state.lease?.rootConversationId || callerIdentity?.rootConversationId || "";
    state.lease = null;
    const reservation = {
      rootConversationId: targetIdentity.rootConversationId,
      title: targetIdentity.title,
      grantedByRootId,
      grantedAt: now,
      expiresAt: now + graceSeconds
    };
    state.reservation = reservation;
    const others = state.waiters.filter((w) => w.rootConversationId !== targetIdentity.rootConversationId);
    const existingTarget = state.waiters.find((w) => w.rootConversationId === targetIdentity.rootConversationId);
    const frontTimestamp = others.length > 0 ? Math.min(now, (others[0]?.enqueuedAt ?? now) - 0.001) : now;
    const frontEntry = {
      rootConversationId: targetIdentity.rootConversationId,
      conversationId: targetIdentity.conversationId,
      title: targetIdentity.title,
      enqueuedAt: frontTimestamp,
      updatedAt: now,
      expiresAt: Math.max(now + graceSeconds, now + ctx.config.waiterTtlSeconds)
    };
    if (existingTarget?.note !== undefined) {
      frontEntry.note = existingTarget.note;
    }
    state.waiters = [frontEntry, ...others];
    writeState(leasePath, state);
    return {
      ok: true,
      statePath: leasePath,
      reservedFor: reservation,
      expiresInSeconds: graceSeconds,
      notifyRecipient: targetIdentity.rootConversationId,
      waiters: state.waiters
    };
  }, {
    timeoutMs: ctx.config.lockTimeoutMs,
    staleMs: ctx.config.lockStaleMs,
    isPidAlive: ctx.isPidAlive,
    sleep: ctx.sleep
  });
}
async function handleYield(options = {}, deps = {}) {
  const ctx = makeDepsContext(deps);
  const convId = options.conversationId?.trim() || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId) {
    throw new Error("Unable to determine conversation ID; pass --conversation-id");
  }
  const identity = await resolveIdentity(convId, ctx.lookup, ctx.env);
  const rootId = identity.rootConversationId;
  const { lockPath, leasePath } = statePaths(ctx.env);
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state } = await pruneState(rawState, now, ctx.config, ctx.lookup);
    const removedWaiter = removeRootFromWaiters(state, rootId);
    let clearedReservation = false;
    if (state.reservation?.rootConversationId === rootId) {
      state.reservation = null;
      clearedReservation = true;
    }
    if (removedWaiter || clearedReservation || rawState.waiters.length !== state.waiters.length) {
      writeState(leasePath, state);
    }
    return {
      ok: true,
      statePath: leasePath,
      rootConversationId: rootId,
      removedWaiter,
      clearedReservation,
      waiters: state.waiters
    };
  }, {
    timeoutMs: ctx.config.lockTimeoutMs,
    staleMs: ctx.config.lockStaleMs,
    isPidAlive: ctx.isPidAlive,
    sleep: ctx.sleep
  });
}
async function handleRelease(options = {}, deps = {}) {
  const ctx = makeDepsContext(deps);
  const convId = options.conversationId?.trim() || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId && !options.force) {
    throw new Error("Unable to determine conversation ID; pass --conversation-id or --force");
  }
  const identity = convId ? await resolveIdentity(convId, ctx.lookup, ctx.env) : null;
  const { lockPath, leasePath } = statePaths(ctx.env);
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state, changed } = await pruneState(rawState, now, ctx.config, ctx.lookup);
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
    const ownsLease = options.force || state.lease.conversationId === convId || state.lease.rootConversationId === (identity?.rootConversationId ?? "");
    if (!ownsLease) {
      throw new Error(`Cannot release Chrome: lease is held by '${state.lease.holderTitle}' ` + `(conversation://${state.lease.rootConversationId}). Pass --force to override.`);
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
    staleMs: ctx.config.lockStaleMs,
    isPidAlive: ctx.isPidAlive,
    sleep: ctx.sleep
  });
}
async function handleEnqueue(options = {}, deps = {}) {
  const ctx = makeDepsContext(deps);
  const convId = options.conversationId?.trim() || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId) {
    throw new Error("Unable to determine conversation ID; pass --conversation-id");
  }
  const identity = await resolveIdentity(convId, ctx.lookup, ctx.env);
  const { lockPath, leasePath } = statePaths(ctx.env);
  return withFileLock(lockPath, async () => {
    const now = ctx.now();
    const rawState = readState(leasePath);
    const { state } = await pruneState(rawState, now, ctx.config, ctx.lookup);
    const { entry, position } = upsertWaiter(state, identity, now, ctx.config, options.note);
    writeState(leasePath, state);
    return {
      ok: true,
      statePath: leasePath,
      position,
      entry,
      lease: state.lease,
      reservation: state.reservation,
      waiters: state.waiters
    };
  }, {
    timeoutMs: ctx.config.lockTimeoutMs,
    staleMs: ctx.config.lockStaleMs,
    isPidAlive: ctx.isPidAlive,
    sleep: ctx.sleep
  });
}

// src/cli.ts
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
async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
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
  const num = Number.parseInt(raw, 10);
  if (!Number.isFinite(num)) {
    throw new Error(`Flag ${flag} expects an integer, got: ${raw}`);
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
          graceSeconds = parseIntFlag(parsed.value, "--grace");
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
  process.exit(code);
}, (err) => {
  process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}
`);
  process.exit(1);
});
