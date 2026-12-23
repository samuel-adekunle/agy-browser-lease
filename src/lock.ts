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
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ActiveLease,
  AgentKind,
  LeaseState,
  MessageKind,
  MessageLedgerEntry,
  Reservation,
  WaiterEntry,
} from "./types";

export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
export const DEFAULT_CORRUPT_LOCK_GRACE_MS = 2_000;
export const MAX_STATE_BYTES = 1_048_576;
export const MAX_LOCK_BYTES = 65_536;
const LOCK_RETRY_MS = 15;
const WIN32_RETRY_BACKOFFS_MS = [10, 20, 40, 80, 120];
const WIN32_TRANSIENT_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

interface LockFileData {
  pid: number;
  token: string;
  createdAtMs: number;
}

interface SafeStat {
  dev: number;
  ino: number;
  mtimeMs: number;
  isFile: boolean;
  isSymbolicLink: boolean;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

export function asNumber(value: unknown, fallback = 0): number {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function errorCode(err: unknown): string | undefined {
  return isRecord(err) && typeof err.code === "string" ? err.code : undefined;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withWin32Retry<T>(fn: () => T): T {
  let attempt = 0;
  while (true) {
    try {
      return fn();
    } catch (err) {
      const code = errorCode(err);
      const waitMs = WIN32_RETRY_BACKOFFS_MS[attempt];
      if (
        process.platform !== "win32" ||
        !code ||
        !WIN32_TRANSIENT_CODES.has(code) ||
        waitMs === undefined
      ) {
        throw err;
      }
      sleepSync(waitMs);
      attempt += 1;
    }
  }
}

export function defaultIsPidAlive(pid: number): boolean {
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

export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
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

function ensureSafeStateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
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
  if ((st.mode & 0o022) !== 0) {
    chmodSync(dir, 0o700);
  }
}

export function statePaths(env: NodeJS.ProcessEnv = process.env): {
  dir: string;
  lockPath: string;
  leasePath: string;
} {
  const dir = resolveStateDir(env);
  ensureSafeStateDir(dir);
  return {
    dir,
    lockPath: path.join(dir, "browser-lease.lock"),
    leasePath: path.join(dir, "browser-lease.json"),
  };
}

export function emptyState(): LeaseState {
  return {
    version: 3,
    lease: null,
    reservation: null,
    waiters: [],
    messageLog: [],
  };
}

function readRegularFileBounded(filePath: string, maxBytes: number): string {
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
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(65_536, maxBytes + 1));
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

function normalizeAgent(raw: unknown): AgentKind {
  return raw === "opencode" ? "opencode" : "agy";
}

function makePeerKey(agent: AgentKind, rootSessionId: string): string {
  return `${agent}:${rootSessionId}`;
}

function normalizeActiveLease(raw: unknown): ActiveLease | null {
  if (!isRecord(raw)) {
    return null;
  }
  const agent = normalizeAgent(raw.agent);
  const rootSessionId = asString(raw.rootSessionId) || asString(raw.rootConversationId);
  const sessionId = asString(raw.sessionId) || asString(raw.conversationId) || rootSessionId;
  if (!rootSessionId) {
    return null;
  }
  const lease: ActiveLease = {
    agent,
    sessionId,
    rootSessionId,
    parentSessionId: asString(raw.parentSessionId) || asString(raw.parentConversationId),
    peerKey: asString(raw.peerKey) || makePeerKey(agent, rootSessionId),
    holderTitle: asString(raw.holderTitle) || rootSessionId,
    lastTool: asString(raw.lastTool),
    acquiredAt: asNumber(raw.acquiredAt, 0),
    renewedAt: asNumber(raw.renewedAt, 0),
    expiresAt: asNumber(raw.expiresAt, 0),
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

function normalizeReservation(raw: unknown): Reservation | null {
  if (!isRecord(raw)) {
    return null;
  }
  const agent = normalizeAgent(raw.agent);
  const rootSessionId = asString(raw.rootSessionId) || asString(raw.rootConversationId);
  if (!rootSessionId) {
    return null;
  }
  const reservation: Reservation = {
    agent,
    rootSessionId,
    peerKey: asString(raw.peerKey) || makePeerKey(agent, rootSessionId),
    title: asString(raw.title) || rootSessionId,
    grantedByPeerKey:
      asString(raw.grantedByPeerKey) ||
      (asString(raw.grantedByRootId) ? makePeerKey("agy", asString(raw.grantedByRootId)) : ""),
    grantedAt: asNumber(raw.grantedAt, 0),
    expiresAt: asNumber(raw.expiresAt, 0),
  };
  const locationDir = asString(raw.locationDir);
  if (locationDir) {
    reservation.locationDir = locationDir;
  }
  return reservation;
}

function normalizeWaiter(raw: unknown): WaiterEntry | null {
  if (!isRecord(raw)) {
    return null;
  }
  const agent = normalizeAgent(raw.agent);
  const rootSessionId = asString(raw.rootSessionId) || asString(raw.rootConversationId);
  if (!rootSessionId) {
    return null;
  }
  const note = typeof raw.note === "string" && raw.note.trim() ? raw.note.trim() : undefined;
  const entry: WaiterEntry = {
    agent,
    sessionId: asString(raw.sessionId) || asString(raw.conversationId) || rootSessionId,
    rootSessionId,
    peerKey: asString(raw.peerKey) || makePeerKey(agent, rootSessionId),
    title: asString(raw.title) || rootSessionId,
    enqueuedAt: asNumber(raw.enqueuedAt, 0),
    updatedAt: asNumber(raw.updatedAt, 0),
    expiresAt: asNumber(raw.expiresAt, 0),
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

const MESSAGE_KINDS = new Set<MessageKind>(["request", "handoff", "reply", "notify"]);
const MAX_MESSAGE_LOG = 64;

function normalizeMessageLog(raw: unknown): MessageLedgerEntry[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const entries: MessageLedgerEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const fromPeerKey = asString(item.fromPeerKey);
    const toPeerKey = asString(item.toPeerKey);
    const kindRaw = asString(item.kind) as MessageKind;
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

export function readState(leasePath: string): LeaseState {
  let rawText: string;
  try {
    rawText = readRegularFileBounded(leasePath, MAX_STATE_BYTES);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return emptyState();
    }
    throw err;
  }

  let data: unknown;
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
    const waiters: WaiterEntry[] = [];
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
      messageLog: normalizeMessageLog(data.messageLog),
    };
  }
  if (data.version === 2) {
    const waitersRaw = Array.isArray(data.waiters) ? data.waiters : [];
    const waiters: WaiterEntry[] = [];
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
      messageLog: [],
    };
  }

  // Upgrade legacy v1 flat lease JSON in-memory so an in-flight lease survives cutover.
  if (typeof data.rootConversationId === "string" && data.rootConversationId.length > 0) {
    const legacy = normalizeActiveLease(data);
    if (legacy) {
      return {
        version: 3,
        lease: legacy,
        reservation: null,
        waiters: [],
        messageLog: [],
      };
    }
  }
  return emptyState();
}

function unlinkIfExists(filePath: string): void {
  try {
    withWin32Retry(() => unlinkSync(filePath));
  } catch (err) {
    if (errorCode(err) !== "ENOENT") {
      throw err;
    }
  }
}

export function writeState(leasePath: string, state: LeaseState): void {
  const tmpPath = `${leasePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(tmpPath, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    } finally {
      closeSync(fd);
    }
    withWin32Retry(() => renameSync(tmpPath, leasePath));
  } catch (err) {
    try {
      unlinkIfExists(tmpPath);
    } catch {
      // Preserve original write/rename error.
    }
    throw err;
  }
}

function readLockData(lockPath: string): LockFileData | null {
  let rawText: string;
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
    const raw: unknown = JSON.parse(rawText);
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

function isLockStatStale(
  st: SafeStat,
  data: LockFileData | null,
  nowMs: () => number,
  isPidAlive: (pid: number) => boolean,
  corruptGraceMs: number,
): boolean {
  if (data) {
    return !isPidAlive(data.pid);
  }
  return nowMs() - st.mtimeMs > corruptGraceMs;
}

function lstatSafe(filePath: string): SafeStat | null {
  try {
    const st = lstatSync(filePath);
    return {
      dev: st.dev,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      isFile: st.isFile(),
      isSymbolicLink: st.isSymbolicLink(),
    };
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function unlinkIfSameFile(
  filePath: string,
  expected: { dev: number; ino: number },
  expectedToken?: string,
  requireCorrupt = false,
): boolean {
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

function createLockFile(filePath: string, payload: LockFileData): { dev: number; ino: number } {
  const fd = openSync(filePath, "wx", 0o600);
  let closed = false;
  let fileId: { dev: number; ino: number } | null = null;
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
    } catch {
      // Preserve original error before cleanup.
    }
    try {
      if (fileId) {
        unlinkIfSameFile(filePath, fileId);
      } else {
        unlinkIfExists(filePath);
      }
    } catch {
      // Preserve original error.
    }
    throw err;
  }
}

function tryReapStaleLock(
  lockPath: string,
  origStat: SafeStat,
  origData: LockFileData | null,
  nowMs: () => number,
  isPidAlive: (pid: number) => boolean,
  corruptGraceMs: number,
): boolean {
  const reapPath = `${lockPath}.reap`;
  const reapToken = randomUUID();
  let reapId: { dev: number; ino: number };
  try {
    reapId = createLockFile(reapPath, {
      pid: process.pid,
      token: reapToken,
      createdAtMs: nowMs(),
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

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: {
    timeoutMs?: number;
    corruptGraceMs?: number;
    isPidAlive?: (pid: number) => boolean;
    nowMs?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const corruptGraceMs = options.corruptGraceMs ?? DEFAULT_CORRUPT_LOCK_GRACE_MS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const nowMs = options.nowMs ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const deadline = nowMs() + timeoutMs;
  const token = randomUUID();
  let acquired = false;
  let myFileId: { dev: number; ino: number } | null = null;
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
        createdAtMs: nowMs(),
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
