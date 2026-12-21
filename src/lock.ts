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
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ActiveLease, LeaseState, Reservation, WaiterEntry } from "./types";

export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
export const DEFAULT_LOCK_STALE_MS = 12_000;
const LOCK_RETRY_MS = 15;

interface LockFileData {
  pid: number;
  token: string;
  createdAtMs: number;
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

export function defaultIsPidAlive(pid: number): boolean {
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

export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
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

export function statePaths(env: NodeJS.ProcessEnv = process.env): {
  dir: string;
  lockPath: string;
  leasePath: string;
} {
  const dir = resolveStateDir(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    dir,
    lockPath: path.join(dir, "agy-browser-lease.lock"),
    leasePath: path.join(dir, "agy-browser-lease.json"),
  };
}

export function emptyState(): LeaseState {
  return {
    version: 2,
    lease: null,
    reservation: null,
    waiters: [],
  };
}

function normalizeActiveLease(raw: unknown): ActiveLease | null {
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
    expiresAt: asNumber(raw.expiresAt, 0),
  };
}

function normalizeReservation(raw: unknown): Reservation | null {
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
    expiresAt: asNumber(raw.expiresAt, 0),
  };
}

function normalizeWaiter(raw: unknown): WaiterEntry | null {
  if (!isRecord(raw)) {
    return null;
  }
  const rootConversationId = asString(raw.rootConversationId);
  if (!rootConversationId) {
    return null;
  }
  const note = typeof raw.note === "string" && raw.note.trim() ? raw.note.trim() : undefined;
  const entry: WaiterEntry = {
    rootConversationId,
    conversationId: asString(raw.conversationId) || rootConversationId,
    title: asString(raw.title) || rootConversationId,
    enqueuedAt: asNumber(raw.enqueuedAt, 0),
    updatedAt: asNumber(raw.updatedAt, 0),
    expiresAt: asNumber(raw.expiresAt, 0),
  };
  if (note !== undefined) {
    entry.note = note;
  }
  return entry;
}

export function readState(leasePath: string): LeaseState {
  if (!existsSync(leasePath)) {
    return emptyState();
  }
  try {
    const data: unknown = JSON.parse(readFileSync(leasePath, "utf8"));
    if (!isRecord(data)) {
      return emptyState();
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
        version: 2,
        lease: normalizeActiveLease(data.lease),
        reservation: normalizeReservation(data.reservation),
        waiters,
      };
    }

    // Upgrade legacy v1 flat lease JSON in-memory so an in-flight lease survives cutover.
    const legacy = normalizeActiveLease(data);
    if (legacy) {
      return {
        version: 2,
        lease: legacy,
        reservation: null,
        waiters: [],
      };
    }
    return emptyState();
  } catch {
    return emptyState();
  }
}

export function writeState(leasePath: string, state: LeaseState): void {
  const tmpPath = `${leasePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmpPath, leasePath);
}

function unlinkIfExists(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
}

function readLockData(lockPath: string): LockFileData | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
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
  mtimeMs: number,
  data: LockFileData | null,
  isPidAlive: (pid: number) => boolean,
  staleMs: number,
): boolean {
  if (data) {
    if (!isPidAlive(data.pid)) {
      return true;
    }
    return Date.now() - data.createdAtMs > staleMs;
  }
  return Date.now() - mtimeMs > staleMs;
}

function statSafe(filePath: string): { dev: number; ino: number; mtimeMs: number } | null {
  try {
    const st = statSync(filePath);
    return { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function unlinkIfSameFile(
  filePath: string,
  expected: { dev: number; ino: number },
  expectedToken?: string,
): boolean {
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

function tryReapStaleLock(
  lockPath: string,
  origStat: { dev: number; ino: number; mtimeMs: number },
  isPidAlive: (pid: number) => boolean,
  staleMs: number,
): boolean {
  const reapPath = `${lockPath}.reap`;
  const reapToken = randomUUID();
  let reapId: { dev: number; ino: number };
  try {
    const rfd = openSync(reapPath, "wx", 0o600);
    try {
      const rst = fstatSync(rfd);
      reapId = { dev: rst.dev, ino: rst.ino };
      const payload: LockFileData = {
        pid: process.pid,
        token: reapToken,
        createdAtMs: Date.now(),
      };
      writeFileSync(rfd, JSON.stringify(payload), "utf8");
    } finally {
      closeSync(rfd);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
      throw err;
    }
    const existingReap = statSafe(reapPath);
    if (
      existingReap &&
      isLockStatStale(existingReap.mtimeMs, readLockData(reapPath), isPidAlive, staleMs)
    ) {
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

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: {
    timeoutMs?: number;
    staleMs?: number;
    isPidAlive?: (pid: number) => boolean;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const deadline = Date.now() + timeoutMs;
  const token = randomUUID();
  let acquired = false;
  let myFileId: { dev: number; ino: number } | null = null;

  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        const st = fstatSync(fd);
        myFileId = { dev: st.dev, ino: st.ino };
        const payload: LockFileData = {
          pid: process.pid,
          token,
          createdAtMs: Date.now(),
        };
        writeFileSync(fd, JSON.stringify(payload), "utf8");
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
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
