import { spawn } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createCachedLookup,
  DEFAULT_DAEMON_INFO_PATH,
  DEFAULT_HTTP_TIMEOUT_MS,
  fetchConversation,
  resolveIdentity,
} from "./conversation";
import {
  asString,
  DEFAULT_CORRUPT_LOCK_GRACE_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  defaultIsPidAlive,
  isRecord,
  readState,
  statePaths,
  withFileLock,
  writeState,
} from "./lock";
import {
  createOpenCodeSessionLookup,
  parsePeerTarget,
  postOpenCodePrompt,
  resolveOpenCodeIdentity,
} from "./opencode-api";
import type {
  ActiveLease,
  AgentKind,
  EnqueueResult,
  HandoffResult,
  HookPayload,
  LeaseConfig,
  LeaseDecision,
  LeaseDeps,
  LeaseState,
  MessageDeliveryRequest,
  MessageDeliveryResult,
  MessageKind,
  MessageResult,
  ReleaseResult,
  Reservation,
  ResolvedPeerIdentity,
  StatusResult,
  WaiterEntry,
  YieldResult,
} from "./types";

export const DEFAULT_LEASE_TTL_SECONDS = 300;
export const DEFAULT_WAIT_MS = 8000;
export const DEFAULT_RESERVATION_GRACE_SECONDS = 45;
export const DEFAULT_WAITER_TTL_SECONDS = 900;
export const DEFAULT_MESSAGE_COOLDOWN_SECONDS = 15;
export const DEFAULT_POLL_INTERVAL_MS = 250;
export const MAX_WAITERS = 64;
export const MAX_NOTE_LENGTH = 500;
export const MAX_DISPLAY_TITLE_LENGTH = 100;
export const MAX_MESSAGE_LENGTH = 400;
export const MESSAGE_LOG_TTL_MS = 300_000;

const BROWSER_PREFIX = "mcp_chrome_devtools_";

export function parseStrictInt(raw: string): number | null {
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

function parseBoundedEnvInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw?.trim()) {
    return fallback;
  }
  const parsed = parseStrictInt(raw);
  if (parsed === null) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}

function validateOverrideInt(
  value: number | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid config ${name}: expected integer in [${min}, ${max}], got ${value}`);
  }
  return value;
}

function envInt(
  env: NodeJS.ProcessEnv,
  primary: string,
  legacy: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[primary]?.trim() ? env[primary] : env[legacy];
  return parseBoundedEnvInt(raw, fallback, min, max);
}

export function resolveConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<LeaseConfig> = {},
): LeaseConfig {
  return {
    ttlSeconds: validateOverrideInt(
      overrides.ttlSeconds,
      envInt(
        env,
        "BROWSER_LEASE_TTL_SECONDS",
        "AGY_BROWSER_LEASE_TTL_SECONDS",
        DEFAULT_LEASE_TTL_SECONDS,
        15,
        Number.MAX_SAFE_INTEGER,
      ),
      "ttlSeconds",
      15,
      Number.MAX_SAFE_INTEGER,
    ),
    waitMs: validateOverrideInt(
      overrides.waitMs,
      envInt(env, "BROWSER_LEASE_WAIT_MS", "AGY_BROWSER_LEASE_WAIT_MS", DEFAULT_WAIT_MS, 0, 12_000),
      "waitMs",
      0,
      12_000,
    ),
    graceSeconds: validateOverrideInt(
      overrides.graceSeconds,
      envInt(
        env,
        "BROWSER_LEASE_GRACE_SECONDS",
        "AGY_BROWSER_LEASE_GRACE_SECONDS",
        DEFAULT_RESERVATION_GRACE_SECONDS,
        5,
        300,
      ),
      "graceSeconds",
      5,
      300,
    ),
    waiterTtlSeconds: validateOverrideInt(
      overrides.waiterTtlSeconds,
      envInt(
        env,
        "BROWSER_LEASE_WAITER_TTL_SECONDS",
        "AGY_BROWSER_LEASE_WAITER_TTL_SECONDS",
        DEFAULT_WAITER_TTL_SECONDS,
        60,
        7200,
      ),
      "waiterTtlSeconds",
      60,
      7200,
    ),
    messageCooldownSeconds: validateOverrideInt(
      overrides.messageCooldownSeconds,
      envInt(
        env,
        "BROWSER_LEASE_MESSAGE_COOLDOWN_SECONDS",
        "AGY_BROWSER_LEASE_MESSAGE_COOLDOWN_SECONDS",
        DEFAULT_MESSAGE_COOLDOWN_SECONDS,
        0,
        300,
      ),
      "messageCooldownSeconds",
      0,
      300,
    ),
    pollIntervalMs: validateOverrideInt(
      overrides.pollIntervalMs,
      DEFAULT_POLL_INTERVAL_MS,
      "pollIntervalMs",
      10,
      5000,
    ),
    lockTimeoutMs: validateOverrideInt(
      overrides.lockTimeoutMs,
      DEFAULT_LOCK_TIMEOUT_MS,
      "lockTimeoutMs",
      100,
      60_000,
    ),
    corruptLockGraceMs: validateOverrideInt(
      overrides.corruptLockGraceMs,
      DEFAULT_CORRUPT_LOCK_GRACE_MS,
      "corruptLockGraceMs",
      100,
      60_000,
    ),
    httpTimeoutMs: validateOverrideInt(
      overrides.httpTimeoutMs,
      DEFAULT_HTTP_TIMEOUT_MS,
      "httpTimeoutMs",
      100,
      15_000,
    ),
  };
}

export function defaultScriptPath(): string {
  try {
    return path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1] ?? "hooks/browser-lease.mjs");
  }
}

export function sanitizeDisplayText(text: string, maxLen = MAX_DISPLAY_TITLE_LENGTH): string {
  let cleaned = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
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

export function shellQuotePath(filePath: string): string {
  if (process.platform === "win32") {
    return `"${filePath.replaceAll('"', '\\"')}"`;
  }
  return `'${filePath.replaceAll("'", "'\\''")}'`;
}

function makeDepsContext(deps: LeaseDeps) {
  const env = deps.env ?? process.env;
  const config = resolveConfig(env, deps.config);
  const now = deps.now ?? (() => Date.now() / 1000);
  const monoNowMs = deps.nowMs ?? (() => performance.now());
  const wallNowMs = deps.nowMs ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const daemonInfoPath = deps.daemonInfoPath ?? DEFAULT_DAEMON_INFO_PATH;
  const scriptPath = path.resolve(deps.scriptPath ?? defaultScriptPath());
  const effectiveHttpTimeoutMs = Math.min(config.httpTimeoutMs, 1500);
  const lookupConversation =
    deps.lookupConversation ??
    createCachedLookup((id: string) =>
      fetchConversation(id, env, daemonInfoPath, isPidAlive, effectiveHttpTimeoutMs),
    );
  const lookupOpenCodeSession =
    deps.lookupOpenCodeSession ??
    createOpenCodeSessionLookup({
      env,
      daemonInfoPath,
      isPidAlive,
      fetchFn: deps.fetchFn,
      timeoutMs: effectiveHttpTimeoutMs,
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
    deliverMessage: deps.deliverMessage,
  };
}

type DepsContext = ReturnType<typeof makeDepsContext>;

function makePeerKey(agent: AgentKind, rootSessionId: string): string {
  return `${agent}:${rootSessionId}`;
}

export async function resolvePeerIdentity(
  agent: AgentKind,
  sessionId: string,
  ctx: Pick<DepsContext, "lookupConversation" | "lookupOpenCodeSession" | "env">,
): Promise<ResolvedPeerIdentity> {
  if (agent === "opencode") {
    return resolveOpenCodeIdentity(sessionId, ctx.lookupOpenCodeSession, ctx.env);
  }
  const identity = await resolveIdentity(sessionId, ctx.lookupConversation, ctx.env);
  return {
    agent: "agy",
    sessionId: identity.conversationId,
    rootSessionId: identity.rootConversationId,
    parentSessionId: identity.parentConversationId,
    peerKey: makePeerKey("agy", identity.rootConversationId),
    title: identity.title,
    runState: identity.runState,
    archived: identity.archived,
    lookupStatus: identity.lookupStatus,
  };
}

function isRunningState(agent: AgentKind, runState: string): boolean {
  if (!runState) {
    return true;
  }
  if (agent === "agy") {
    return runState === "RUN_STATE_RUNNING";
  }
  return runState === "running" || runState === "RUN_STATE_RUNNING";
}

type LookupKey = { agent: AgentKind; sessionId: string };
type PeerLookupMap = Map<string, ResolvedPeerIdentity>;

function lookupMapKey(agent: AgentKind, sessionId: string): string {
  return `${agent}:${sessionId}`;
}

function collectLookupKeys(state: LeaseState): LookupKey[] {
  const keys = new Map<string, LookupKey>();
  const add = (agent: AgentKind, sessionId: string) => {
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

async function prefetchPeerIdentities(
  keys: LookupKey[],
  ctx: Pick<DepsContext, "lookupConversation" | "lookupOpenCodeSession" | "env">,
  budgetMs: number,
): Promise<PeerLookupMap> {
  const results: PeerLookupMap = new Map();
  if (keys.length === 0) {
    return results;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, budgetMs);
  });
  const all = Promise.all(
    keys.map(async (key) => {
      try {
        const identity =
          key.agent === "opencode"
            ? await resolveOpenCodeIdentity(key.sessionId, ctx.lookupOpenCodeSession, ctx.env)
            : await resolvePeerIdentity("agy", key.sessionId, ctx);
        results.set(lookupMapKey(key.agent, key.sessionId), identity);
      } catch {
        // Leave missing; treated as unreachable below.
      }
    }),
  ).then(() => {});
  try {
    await Promise.race([all, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  return results;
}

function lookupPeerFromMap(
  lookupMap: PeerLookupMap,
  agent: AgentKind,
  sessionId: string,
): ResolvedPeerIdentity | null {
  return lookupMap.get(lookupMapKey(agent, sessionId)) ?? null;
}

function isArchivedOrMissingPeer(identity: ResolvedPeerIdentity | null): boolean {
  if (!identity) {
    return false;
  }
  return identity.lookupStatus === "not_found" || identity.archived;
}

function peerRef(agent: AgentKind, rootSessionId: string): string {
  return agent === "agy" ? `conversation://${rootSessionId}` : `opencode://${rootSessionId}`;
}

function promoteNextWaiter(
  state: LeaseState,
  grantedByPeerKey: string,
  now: number,
  graceSeconds: number,
): Reservation | null {
  const next = state.waiters[0];
  if (!next) {
    state.reservation = null;
    return null;
  }
  next.expiresAt = Math.max(next.expiresAt, now + graceSeconds);
  const reservation: Reservation = {
    agent: next.agent,
    rootSessionId: next.rootSessionId,
    peerKey: next.peerKey,
    title: next.title,
    grantedByPeerKey,
    grantedAt: now,
    expiresAt: now + graceSeconds,
  };
  if (next.locationDir) {
    reservation.locationDir = next.locationDir;
  }
  state.reservation = reservation;
  return reservation;
}

function sortAndDedupWaiters(waiters: WaiterEntry[]): {
  waiters: WaiterEntry[];
  changed: boolean;
} {
  const origOrder = waiters.map((w) => w.peerKey);
  const byPeer = new Map<string, WaiterEntry>();
  for (const w of waiters) {
    const prev = byPeer.get(w.peerKey);
    if (!prev) {
      byPeer.set(w.peerKey, { ...w });
      continue;
    }
    const earliest = Math.min(prev.enqueuedAt, w.enqueuedAt);
    const keepNew = w.updatedAt >= prev.updatedAt;
    const merged: WaiterEntry = keepNew
      ? { ...w, enqueuedAt: earliest }
      : { ...prev, enqueuedAt: earliest };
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
  const changed =
    sorted.length !== origOrder.length || sorted.some((w, idx) => w.peerKey !== origOrder[idx]);
  return { waiters: sorted, changed };
}

function snapshotLeaseMatches(
  snapshotLease: ActiveLease | null,
  currentLease: ActiveLease,
): boolean {
  return (
    snapshotLease !== null &&
    snapshotLease.agent === currentLease.agent &&
    snapshotLease.sessionId === currentLease.sessionId &&
    snapshotLease.acquiredAt === currentLease.acquiredAt &&
    snapshotLease.renewedAt === currentLease.renewedAt
  );
}

export function applyPrune(
  state: LeaseState,
  now: number,
  config: LeaseConfig,
  lookupMap: PeerLookupMap,
  options?: { snapshotLease?: ActiveLease | null },
): { state: LeaseState; changed: boolean; leaseStateLabel: string } {
  let changed = false;
  let reapedLeasePeerKey: string | null = null;
  let expiredReservationPeerKey: string | null = null;
  let leaseStateLabel = "UNKNOWN";

  if (state.lease) {
    const lease = state.lease;
    if (lease.expiresAt <= now) {
      reapedLeasePeerKey = lease.peerKey;
      state.lease = null;
      leaseStateLabel = "EXPIRED";
      changed = true;
    } else {
      const leaseMatchesSnapshot =
        options?.snapshotLease === undefined || snapshotLeaseMatches(options.snapshotLease, lease);
      const convRes = lookupPeerFromMap(lookupMap, lease.agent, lease.sessionId);
      const rootRes =
        lease.sessionId !== lease.rootSessionId
          ? lookupPeerFromMap(lookupMap, lease.agent, lease.rootSessionId)
          : convRes;
      if (leaseMatchesSnapshot && isArchivedOrMissingPeer(convRes)) {
        reapedLeasePeerKey = lease.peerKey;
        state.lease = null;
        leaseStateLabel = convRes?.lookupStatus === "not_found" ? "NOT_FOUND" : "ARCHIVED";
        changed = true;
      } else if (
        leaseMatchesSnapshot &&
        lease.sessionId !== lease.rootSessionId &&
        isArchivedOrMissingPeer(rootRes)
      ) {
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
          if (
            lease.sessionId === lease.rootSessionId &&
            convRes.title &&
            convRes.title !== lease.holderTitle
          ) {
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
  const activeWaiters: WaiterEntry[] = [];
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

  const prunedLog = state.messageLog.filter(
    (entry) => now - entry.sentAt <= MESSAGE_LOG_TTL_MS / 1000,
  );
  if (prunedLog.length !== state.messageLog.length) {
    state.messageLog = prunedLog;
    changed = true;
  }

  if (
    (reapedLeasePeerKey !== null || expiredReservationPeerKey !== null) &&
    state.lease === null &&
    state.reservation === null &&
    state.waiters.length > 0
  ) {
    promoteNextWaiter(
      state,
      reapedLeasePeerKey ?? expiredReservationPeerKey ?? "",
      now,
      config.graceSeconds,
    );
    changed = true;
  }

  return { state, changed, leaseStateLabel };
}

export async function pruneState(
  state: LeaseState,
  now: number,
  config: LeaseConfig,
  lookup: (agent: AgentKind, sessionId: string) => Promise<ResolvedPeerIdentity>,
): Promise<{ state: LeaseState; changed: boolean; leaseStateLabel: string }> {
  const keys = collectLookupKeys(state);
  const lookupMap: PeerLookupMap = new Map();
  for (const key of keys) {
    try {
      lookupMap.set(lookupMapKey(key.agent, key.sessionId), await lookup(key.agent, key.sessionId));
    } catch {
      // Treat as unreachable.
    }
  }
  return applyPrune(state, now, config, lookupMap);
}

function sanitizeNote(note: string | undefined): string | undefined {
  if (!note?.trim()) {
    return undefined;
  }
  const cleaned = sanitizeDisplayText(note, MAX_NOTE_LENGTH);
  return cleaned || undefined;
}

function upsertWaiter(
  state: LeaseState,
  identity: ResolvedPeerIdentity,
  now: number,
  config: LeaseConfig,
  note?: string,
): { entry: WaiterEntry; position: number } | null {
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
    const idx = state.waiters.findIndex((w) => w.peerKey === identity.peerKey);
    const updated = state.waiters[idx] ?? existing;
    return { entry: updated, position: idx + 1 };
  }
  if (state.waiters.length >= MAX_WAITERS) {
    return null;
  }
  const entry: WaiterEntry = {
    agent: identity.agent,
    sessionId: identity.sessionId,
    rootSessionId: identity.rootSessionId,
    peerKey: identity.peerKey,
    title: identity.title,
    enqueuedAt: now,
    updatedAt: now,
    expiresAt: now + config.waiterTtlSeconds,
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

function removePeerFromWaiters(state: LeaseState, peerKey: string): boolean {
  const before = state.waiters.length;
  state.waiters = state.waiters.filter((w) => w.peerKey !== peerKey);
  return state.waiters.length !== before;
}

function formatPeersAhead(peers: WaiterEntry[]): string {
  if (peers.length === 0) {
    return "none";
  }
  return peers
    .map((peer, idx) => `#${idx + 1} '${sanitizeDisplayText(peer.title)}' (${peer.peerKey})`)
    .join(", ");
}

function formatLeaseDenial(
  lease: ActiveLease,
  leaseStateLabel: string,
  position: number | null,
  ahead: WaiterEntry[],
  now: number,
  scriptPath: string,
): string {
  const ttlLeft = Math.max(1, Math.trunc(lease.expiresAt - now));
  const holderTitle = sanitizeDisplayText(lease.holderTitle);
  const quotedScript = shellQuotePath(scriptPath);
  const lastAhead = ahead[ahead.length - 1];
  let coordination: string;
  if (position === null) {
    coordination = `Waiter queue is full (${MAX_WAITERS} peers). Message the holder '${lease.peerKey}' with the browser_lease_message tool or CLI 'message' to request a handoff ping once Chrome frees up.`;
  } else if (position === 1) {
    coordination = `You are #1 in line. Message the holder '${lease.peerKey}' with your task and urgency to request a handoff ping, then end your turn without polling.`;
  } else {
    coordination = `You are #${position} in line (ahead: ${formatPeersAhead(ahead)}). Message '${lastAhead?.peerKey ?? lease.peerKey}' to chain a handoff ping (only message the holder and peers ahead when urgent to negotiate priority).`;
  }

  return (
    `Shared Chrome browser session is currently leased by '${holderTitle}' ` +
    `(${peerRef(lease.agent, lease.rootSessionId)}, peer=${lease.peerKey}, state=${leaseStateLabel}, ttl=${ttlLeft}s). ` +
    `${coordination} ` +
    `Helper CLI (see browser-lease skill): node ${quotedScript} <status|yield|enqueue|message>.`
  );
}

function formatReservationDenial(
  reservation: Reservation,
  position: number | null,
  ahead: WaiterEntry[],
  now: number,
  scriptPath: string,
): string {
  const graceLeft = Math.max(1, Math.trunc(reservation.expiresAt - now));
  const resTitle = sanitizeDisplayText(reservation.title);
  const quotedScript = shellQuotePath(scriptPath);
  const otherAhead = ahead.filter((p) => p.peerKey !== reservation.peerKey);
  const aheadSummary =
    otherAhead.length > 0 ? ` (also ahead: ${formatPeersAhead(otherAhead)})` : "";
  let coordination: string;
  if (position === null) {
    coordination = `Waiter queue is full (${MAX_WAITERS} peers). Message '${reservation.peerKey}' if you need to coordinate priority${aheadSummary}.`;
  } else if (position === 1 || (position === 2 && ahead[0]?.peerKey === reservation.peerKey)) {
    coordination = `You are #${position} in line. Message '${reservation.peerKey}' if you need to coordinate priority${aheadSummary}, then end your turn without polling.`;
  } else {
    coordination = `You are #${position} in line. Message '${otherAhead[otherAhead.length - 1]?.peerKey ?? reservation.peerKey}' to chain a handoff ping${aheadSummary}.`;
  }

  return (
    `Shared Chrome browser session is reserved for '${resTitle}' ` +
    `(${peerRef(reservation.agent, reservation.rootSessionId)}, peer=${reservation.peerKey}, grace=${graceLeft}s) during handoff. ` +
    `${coordination} ` +
    `Helper CLI (see browser-lease skill): node ${quotedScript} <status|yield|enqueue|message>.`
  );
}

function formatSiblingDenial(lease: ActiveLease, scriptPath: string): string {
  const quotedScript = shellQuotePath(scriptPath);
  return (
    `Another subagent (${lease.sessionId}) inside this same conversation ` +
    `(${peerRef(lease.agent, lease.rootSessionId)}, peer=${lease.peerKey}) already holds the shared Chrome browser lease. ` +
    "Serialize browser subagents within a conversation instead of running them in parallel. " +
    `Helper CLI (see browser-lease skill): node ${quotedScript} status.`
  );
}

function matchOfflineIdentity(
  state: LeaseState,
  identity: ResolvedPeerIdentity,
): ResolvedPeerIdentity {
  if (identity.lookupStatus !== "unreachable") {
    return identity;
  }
  if (state.lease?.sessionId === identity.sessionId && state.lease.agent === identity.agent) {
    return {
      ...identity,
      rootSessionId: state.lease.rootSessionId,
      peerKey: state.lease.peerKey,
      locationDir: identity.locationDir ?? state.lease.locationDir,
    };
  }
  const waiter = state.waiters.find(
    (w) => w.agent === identity.agent && w.sessionId === identity.sessionId,
  );
  if (waiter) {
    return {
      ...identity,
      rootSessionId: waiter.rootSessionId,
      peerKey: waiter.peerKey,
      title: waiter.title,
      locationDir: identity.locationDir ?? waiter.locationDir,
    };
  }
  const reservation = state.reservation;
  if (
    reservation &&
    reservation.agent === identity.agent &&
    reservation.rootSessionId === identity.rootSessionId
  ) {
    return {
      ...identity,
      rootSessionId: reservation.rootSessionId,
      peerKey: reservation.peerKey,
      locationDir: identity.locationDir ?? reservation.locationDir,
    };
  }
  return identity;
}

export interface AcquireRequest {
  agent: AgentKind;
  sessionId: string;
  toolName: string;
  locationDir?: string;
  pid?: number;
}

export async function acquireLease(
  request: AcquireRequest,
  deps: LeaseDeps = {},
): Promise<LeaseDecision> {
  const ctx = makeDepsContext(deps);
  const { lockPath, leasePath } = statePaths(ctx.env);
  const lockOpts = {
    timeoutMs: ctx.config.lockTimeoutMs,
    corruptGraceMs: ctx.config.corruptLockGraceMs,
    isPidAlive: ctx.isPidAlive,
    nowMs: ctx.wallNowMs,
    sleep: ctx.sleep,
  };

  const deadlineMs = ctx.monoNowMs() + ctx.config.waitMs;
  let identity = await resolvePeerIdentity(request.agent, request.sessionId, ctx);

  while (true) {
    const snapshot = readState(leasePath);
    const lookupMap = await prefetchPeerIdentities(
      collectLookupKeys(snapshot),
      ctx,
      Math.min(ctx.config.httpTimeoutMs, 1500),
    );

    const outcome = await withFileLock(
      lockPath,
      async (): Promise<{ done: true; decision: LeaseDecision } | { done: false }> => {
        const now = ctx.now();
        const rawState = readState(leasePath);
        const { state, changed, leaseStateLabel } = applyPrune(
          rawState,
          now,
          ctx.config,
          lookupMap,
          { snapshotLease: snapshot.lease },
        );
        const effectiveIdentity = matchOfflineIdentity(state, identity);
        const locationDir = request.locationDir ?? effectiveIdentity.locationDir;

        const makeLease = (acquiredAt: number): ActiveLease => {
          const next: ActiveLease = {
            agent: request.agent,
            sessionId: request.sessionId,
            rootSessionId: effectiveIdentity.rootSessionId,
            parentSessionId: effectiveIdentity.parentSessionId,
            peerKey: effectiveIdentity.peerKey,
            holderTitle: effectiveIdentity.title,
            lastTool: request.toolName,
            acquiredAt,
            renewedAt: now,
            expiresAt: now + ctx.config.ttlSeconds,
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
          const isParentToChild =
            lease.peerKey === effectiveIdentity.peerKey &&
            (effectiveIdentity.parentSessionId === lease.sessionId ||
              effectiveIdentity.rootSessionId === lease.sessionId);

          if (isOwnLease || isParentToChild) {
            state.lease = makeLease(lease.acquiredAt);
            removePeerFromWaiters(state, effectiveIdentity.peerKey);
            if (state.reservation?.peerKey === effectiveIdentity.peerKey) {
              state.reservation = null;
            }
            writeState(leasePath, state);
            return { done: true, decision: { decision: "allow" } };
          }

          const canWaitMore = ctx.monoNowMs() < deadlineMs;

          if (lease.peerKey === effectiveIdentity.peerKey) {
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
                reason: formatSiblingDenial(lease, ctx.scriptPath),
              },
            };
          }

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
              reason: formatLeaseDenial(
                lease,
                leaseStateLabel,
                position,
                ahead,
                now,
                ctx.scriptPath,
              ),
            },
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
            reason: formatReservationDenial(reservation, position, ahead, now, ctx.scriptPath),
          },
        };
      },
      lockOpts,
    );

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

export async function handlePre(
  payload: HookPayload,
  deps: LeaseDeps = {},
): Promise<LeaseDecision> {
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

export async function handleRenew(
  request: { agent: AgentKind; sessionId: string; toolName: string },
  deps: LeaseDeps = {},
): Promise<{ renewed: boolean }> {
  const ctx = makeDepsContext(deps);
  const { lockPath, leasePath } = statePaths(ctx.env);
  return withFileLock(
    lockPath,
    async () => {
      const now = ctx.now();
      const state = readState(leasePath);
      const lease = state.lease;
      if (!lease || lease.agent !== request.agent || lease.sessionId !== request.sessionId) {
        return { renewed: false };
      }
      lease.renewedAt = now;
      lease.expiresAt = now + ctx.config.ttlSeconds;
      lease.lastTool = request.toolName;
      writeState(leasePath, state);
      return { renewed: true };
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      corruptGraceMs: ctx.config.corruptLockGraceMs,
      isPidAlive: ctx.isPidAlive,
      nowMs: ctx.wallNowMs,
      sleep: ctx.sleep,
    },
  );
}

export async function releaseBySession(
  request: { agent: AgentKind; sessionId: string; fullyIdle?: boolean },
  deps: LeaseDeps = {},
): Promise<{ released: boolean }> {
  const ctx = makeDepsContext(deps);
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const lookupMap = await prefetchPeerIdentities(
    collectLookupKeys(snapshot),
    ctx,
    Math.min(ctx.config.httpTimeoutMs, 1500),
  );

  return withFileLock(
    lockPath,
    async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state, changed } = applyPrune(rawState, now, ctx.config, lookupMap, {
        snapshotLease: snapshot.lease,
      });
      let dirty = changed;
      let released = false;

      if (state.lease) {
        const ownsDirect =
          state.lease.agent === request.agent && state.lease.sessionId === request.sessionId;
        const ownsRootIdle =
          request.fullyIdle === true &&
          state.lease.agent === request.agent &&
          state.lease.rootSessionId === request.sessionId;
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
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      corruptGraceMs: ctx.config.corruptLockGraceMs,
      isPidAlive: ctx.isPidAlive,
      nowMs: ctx.wallNowMs,
      sleep: ctx.sleep,
    },
  );
}

export async function handleStop(
  payload: HookPayload,
  deps: LeaseDeps = {},
): Promise<LeaseDecision> {
  if (payload.fullyIdle === false) {
    return {};
  }
  const env = deps.env ?? process.env;
  const convId = asString(payload.conversationId) || env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId) {
    return {};
  }
  await releaseBySession(
    { agent: "agy", sessionId: convId, fullyIdle: payload.fullyIdle === true },
    deps,
  );
  return {};
}

export async function handleStatus(deps: LeaseDeps = {}): Promise<StatusResult> {
  const ctx = makeDepsContext(deps);
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const lookupMap = await prefetchPeerIdentities(
    collectLookupKeys(snapshot),
    ctx,
    Math.min(ctx.config.httpTimeoutMs, 1500),
  );

  return withFileLock(
    lockPath,
    async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state, changed } = applyPrune(rawState, now, ctx.config, lookupMap, {
        snapshotLease: snapshot.lease,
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
        messageLog: state.messageLog,
      };
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      corruptGraceMs: ctx.config.corruptLockGraceMs,
      isPidAlive: ctx.isPidAlive,
      nowMs: ctx.wallNowMs,
      sleep: ctx.sleep,
    },
  );
}

interface CallerRef {
  agent: AgentKind;
  sessionId: string;
}

function resolveCallerRef(options: {
  from?: string;
  peer?: string;
  conversationId?: string;
  agent?: AgentKind;
  sessionId?: string;
  env: NodeJS.ProcessEnv;
  force?: boolean;
}): CallerRef | null {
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

export async function handleHandoff(
  target: string,
  options: {
    graceSeconds?: number;
    from?: string;
    fromId?: string;
    force?: boolean;
    notify?: boolean;
  } = {},
  deps: LeaseDeps = {},
): Promise<HandoffResult> {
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
    force: options.force,
  });
  if (!callerRef && !options.force) {
    throw new Error("Unable to determine caller peer; pass --from <agent:id> or --force");
  }

  let graceSeconds = ctx.config.graceSeconds;
  if (options.graceSeconds !== undefined) {
    if (
      !Number.isInteger(options.graceSeconds) ||
      options.graceSeconds < 5 ||
      options.graceSeconds > 300
    ) {
      throw new Error(
        `Invalid graceSeconds: expected integer in [5, 300], got ${options.graceSeconds}`,
      );
    }
    graceSeconds = options.graceSeconds;
  }

  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [callerIdentity, targetIdentity, lookupMap] = await Promise.all([
    callerRef
      ? resolvePeerIdentity(callerRef.agent, callerRef.sessionId, ctx)
      : Promise.resolve(null),
    resolvePeerIdentity(targetRef.agent, targetRef.sessionId, ctx),
    prefetchPeerIdentities(
      collectLookupKeys(snapshot),
      ctx,
      Math.min(ctx.config.httpTimeoutMs, 1500),
    ),
  ]);

  if (targetIdentity.lookupStatus === "not_found" || targetIdentity.archived) {
    throw new Error(`Cannot hand off Chrome to missing or archived peer '${trimmedTarget}'`);
  }

  const result = await withFileLock(
    lockPath,
    async (): Promise<HandoffResult> => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state } = applyPrune(rawState, now, ctx.config, lookupMap, {
        snapshotLease: snapshot.lease,
      });
      const effectiveCaller = callerIdentity ? matchOfflineIdentity(state, callerIdentity) : null;
      const callerPeerKey = effectiveCaller?.peerKey ?? "";

      if (!options.force) {
        if (state.lease) {
          const ownsLease =
            callerPeerKey !== "" &&
            (state.lease.peerKey === callerPeerKey ||
              (effectiveCaller !== null &&
                state.lease.agent === effectiveCaller.agent &&
                state.lease.sessionId === effectiveCaller.sessionId));
          if (!ownsLease) {
            throw new Error(
              `Cannot hand off Chrome: lease is held by '${sanitizeDisplayText(state.lease.holderTitle)}' ` +
                `(${state.lease.peerKey}). Pass --force to override.`,
            );
          }
        } else if (state.reservation) {
          if (state.reservation.peerKey !== callerPeerKey) {
            throw new Error(
              `Cannot hand off Chrome: reservation is held by '${sanitizeDisplayText(state.reservation.title)}' ` +
                `(${state.reservation.peerKey}). Pass --force to override.`,
            );
          }
        } else if (state.waiters.length > 0 && state.waiters[0]?.peerKey !== callerPeerKey) {
          throw new Error(
            `Cannot hand off Chrome: '${sanitizeDisplayText(state.waiters[0]?.title ?? "")}' ` +
              `(${state.waiters[0]?.peerKey ?? ""}) is ahead in queue. Pass --force to override.`,
          );
        }
      }

      const effectiveTarget = matchOfflineIdentity(state, targetIdentity);
      let targetRootId = effectiveTarget.rootSessionId;
      let targetPeerKey = effectiveTarget.peerKey;
      let targetTitle = effectiveTarget.title;
      let targetLocationDir = effectiveTarget.locationDir;
      if (effectiveTarget.lookupStatus === "unreachable") {
        const knownWaiter = state.waiters.find(
          (w) =>
            w.peerKey === targetPeerKey ||
            (w.agent === targetRef.agent && w.sessionId === targetRef.sessionId),
        );
        if (knownWaiter) {
          targetRootId = knownWaiter.rootSessionId;
          targetPeerKey = knownWaiter.peerKey;
          targetTitle = knownWaiter.title;
          targetLocationDir = targetLocationDir ?? knownWaiter.locationDir;
        } else if (
          state.lease?.agent === targetRef.agent &&
          state.lease.sessionId === targetRef.sessionId
        ) {
          targetRootId = state.lease.rootSessionId;
          targetPeerKey = state.lease.peerKey;
          targetTitle = state.lease.holderTitle;
          targetLocationDir = targetLocationDir ?? state.lease.locationDir;
        }
      }

      const grantedByPeerKey = state.lease?.peerKey || callerPeerKey || "";
      state.lease = null;
      const reservation: Reservation = {
        agent: targetRef.agent,
        rootSessionId: targetRootId,
        peerKey: targetPeerKey,
        title: targetTitle,
        grantedByPeerKey,
        grantedAt: now,
        expiresAt: now + graceSeconds,
      };
      if (targetLocationDir) {
        reservation.locationDir = targetLocationDir;
      }
      state.reservation = reservation;

      const others = state.waiters.filter((w) => w.peerKey !== targetPeerKey);
      const existingTarget = state.waiters.find((w) => w.peerKey === targetPeerKey);
      const frontTimestamp =
        others.length > 0 ? Math.min(now, (others[0]?.enqueuedAt ?? now) - 0.001) : now;
      const frontEntry: WaiterEntry = {
        agent: targetRef.agent,
        sessionId: targetRef.sessionId,
        rootSessionId: targetRootId,
        peerKey: targetPeerKey,
        title: targetTitle,
        enqueuedAt: frontTimestamp,
        updatedAt: now,
        expiresAt: Math.max(now + graceSeconds, now + ctx.config.waiterTtlSeconds),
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
        waiters: state.waiters,
      };
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      corruptGraceMs: ctx.config.corruptLockGraceMs,
      isPidAlive: ctx.isPidAlive,
      nowMs: ctx.wallNowMs,
      sleep: ctx.sleep,
    },
  );

  if (options.notify && callerRef) {
    try {
      await handleMessage(
        {
          target: `${targetRef.agent}:${targetRef.sessionId}`,
          from: `${callerRef.agent}:${callerRef.sessionId}`,
          kind: "handoff",
          text: `Chrome is reserved for you for ${graceSeconds}s. Start your browser task now.`,
        },
        deps,
      );
    } catch {
      // Handoff succeeded; notification failure is non-fatal.
    }
  }
  return result;
}

export async function handleYield(
  options: {
    peer?: string;
    conversationId?: string;
    agent?: AgentKind;
    sessionId?: string;
  } = {},
  deps: LeaseDeps = {},
): Promise<YieldResult> {
  const ctx = makeDepsContext(deps);
  const callerRef = resolveCallerRef({
    peer: options.peer,
    conversationId: options.conversationId,
    agent: options.agent,
    sessionId: options.sessionId,
    env: ctx.env,
  });
  if (!callerRef) {
    throw new Error("Unable to determine peer; pass --peer <agent:id> or --conversation-id");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    resolvePeerIdentity(callerRef.agent, callerRef.sessionId, ctx),
    prefetchPeerIdentities(
      collectLookupKeys(snapshot),
      ctx,
      Math.min(ctx.config.httpTimeoutMs, 1500),
    ),
  ]);

  return withFileLock(
    lockPath,
    async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state, changed } = applyPrune(rawState, now, ctx.config, lookupMap, {
        snapshotLease: snapshot.lease,
      });
      const effective = matchOfflineIdentity(state, identity);
      const peerKey = effective.peerKey;

      const removedWaiter = removePeerFromWaiters(state, peerKey);
      let clearedReservation = false;
      let promotedReservation: Reservation | null = null;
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
        waiters: state.waiters,
      };
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      corruptGraceMs: ctx.config.corruptLockGraceMs,
      isPidAlive: ctx.isPidAlive,
      nowMs: ctx.wallNowMs,
      sleep: ctx.sleep,
    },
  );
}

export async function handleRelease(
  options: {
    peer?: string;
    conversationId?: string;
    agent?: AgentKind;
    sessionId?: string;
    force?: boolean;
  } = {},
  deps: LeaseDeps = {},
): Promise<ReleaseResult> {
  const ctx = makeDepsContext(deps);
  const callerRef = resolveCallerRef({
    peer: options.peer,
    conversationId: options.conversationId,
    agent: options.agent,
    sessionId: options.sessionId,
    env: ctx.env,
    force: options.force,
  });
  if (!callerRef && !options.force) {
    throw new Error("Unable to determine peer; pass --peer <agent:id> or --force");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    callerRef
      ? resolvePeerIdentity(callerRef.agent, callerRef.sessionId, ctx)
      : Promise.resolve(null),
    prefetchPeerIdentities(
      collectLookupKeys(snapshot),
      ctx,
      Math.min(ctx.config.httpTimeoutMs, 1500),
    ),
  ]);

  return withFileLock(
    lockPath,
    async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state, changed } = applyPrune(rawState, now, ctx.config, lookupMap, {
        snapshotLease: snapshot.lease,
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
          waiters: state.waiters,
        };
      }

      const effective = identity ? matchOfflineIdentity(state, identity) : null;
      const ownsLease =
        options.force ||
        (effective !== null &&
          state.lease.agent === effective.agent &&
          (state.lease.sessionId === effective.sessionId ||
            state.lease.peerKey === effective.peerKey));
      if (!ownsLease) {
        throw new Error(
          `Cannot release Chrome: lease is held by '${sanitizeDisplayText(state.lease.holderTitle)}' ` +
            `(${state.lease.peerKey}). Pass --force to override.`,
        );
      }

      const previousLease = state.lease;
      state.lease = null;
      const reservation =
        state.reservation === null && state.waiters.length > 0
          ? promoteNextWaiter(state, previousLease.peerKey, now, ctx.config.graceSeconds)
          : state.reservation;
      writeState(leasePath, state);

      return {
        ok: true,
        statePath: leasePath,
        released: true,
        previousLease,
        reservation,
        nextWaiter: state.waiters[0] ?? null,
        waiters: state.waiters,
      };
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      corruptGraceMs: ctx.config.corruptLockGraceMs,
      isPidAlive: ctx.isPidAlive,
      nowMs: ctx.wallNowMs,
      sleep: ctx.sleep,
    },
  );
}

export async function handleEnqueue(
  options: {
    peer?: string;
    conversationId?: string;
    agent?: AgentKind;
    sessionId?: string;
    note?: string;
  } = {},
  deps: LeaseDeps = {},
): Promise<EnqueueResult> {
  const ctx = makeDepsContext(deps);
  const callerRef = resolveCallerRef({
    peer: options.peer,
    conversationId: options.conversationId,
    agent: options.agent,
    sessionId: options.sessionId,
    env: ctx.env,
  });
  if (!callerRef) {
    throw new Error("Unable to determine peer; pass --peer <agent:id> or --conversation-id");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    resolvePeerIdentity(callerRef.agent, callerRef.sessionId, ctx),
    prefetchPeerIdentities(
      collectLookupKeys(snapshot),
      ctx,
      Math.min(ctx.config.httpTimeoutMs, 1500),
    ),
  ]);

  if (identity.lookupStatus === "not_found" || identity.archived) {
    throw new Error(
      `Cannot enqueue missing or archived peer '${callerRef.agent}:${callerRef.sessionId}'`,
    );
  }

  return withFileLock(
    lockPath,
    async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state } = applyPrune(rawState, now, ctx.config, lookupMap, {
        snapshotLease: snapshot.lease,
      });
      const effective = matchOfflineIdentity(state, identity);
      if (state.lease?.peerKey === effective.peerKey) {
        throw new Error(
          `Cannot enqueue peer '${effective.peerKey}': it already holds the active Chrome lease.`,
        );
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
        waiters: state.waiters,
      };
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      corruptGraceMs: ctx.config.corruptLockGraceMs,
      isPidAlive: ctx.isPidAlive,
      nowMs: ctx.wallNowMs,
      sleep: ctx.sleep,
    },
  );
}

function sanitizeMessageBody(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0x0a || code === 0x09) {
      out += raw[i];
    } else if (code <= 0x1f || code === 0x7f) {
      out += " ";
    } else {
      out += raw[i];
    }
  }
  return out
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function spawnDetached(
  command: string,
  args: string[],
  cwd?: string,
): { ok: boolean; detail?: string } {
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      cwd,
      env: process.env,
    });
    child.on("error", () => {});
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

async function defaultDeliverMessage(
  request: MessageDeliveryRequest,
  ctx: DepsContext,
): Promise<MessageDeliveryResult> {
  if (request.target.agent === "opencode") {
    const posted = await postOpenCodePrompt(request.target.sessionId, request.text, {
      env: ctx.env,
      isPidAlive: ctx.isPidAlive,
      fetchFn: ctx.fetchFn,
      timeoutMs: 3000,
    });
    if (posted.delivered) {
      return { delivered: true, transport: "opencode-api" };
    }
    const spawned = spawnDetached(
      "opencode",
      ["run", "--session", request.target.sessionId, request.text],
      request.target.locationDir,
    );
    if (spawned.ok) {
      return { delivered: true, transport: "opencode-cli-detached", detail: posted.detail };
    }
    return { delivered: false, transport: "opencode", detail: posted.detail ?? spawned.detail };
  }
  const spawned = spawnDetached("agy", [
    "--server",
    "--conversation",
    request.target.sessionId,
    "--disable-slash-commands",
    "--print-timeout",
    "60",
    "-p",
    request.text,
  ]);
  if (spawned.ok) {
    return { delivered: true, transport: "agy-cli-detached" };
  }
  return { delivered: false, transport: "agy-cli", detail: spawned.detail };
}

export async function deliverMessageRequest(
  request: MessageDeliveryRequest,
  deps: LeaseDeps = {},
): Promise<MessageDeliveryResult> {
  const ctx = makeDepsContext(deps);
  if (ctx.deliverMessage) {
    return ctx.deliverMessage(request);
  }
  return defaultDeliverMessage(request, ctx);
}

export async function handleMessage(
  options: {
    target: string;
    text: string;
    from?: string;
    agent?: AgentKind;
    sessionId?: string;
    kind?: MessageKind;
  },
  deps: LeaseDeps = {},
): Promise<MessageResult> {
  const ctx = makeDepsContext(deps);
  const targetRef = parsePeerTarget(options.target);
  if (!targetRef.sessionId) {
    throw new Error("message requires a non-empty <target>");
  }
  const callerRef = resolveCallerRef({
    from: options.from,
    agent: options.agent,
    sessionId: options.sessionId,
    env: ctx.env,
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
    throw new Error(
      `message text exceeds ${MAX_MESSAGE_LENGTH} characters (got ${body.length}); summarize instead`,
    );
  }

  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [resolvedCaller, resolvedTarget, lookupMap] = await Promise.all([
    resolvePeerIdentity(callerRef.agent, callerRef.sessionId, ctx),
    resolvePeerIdentity(targetRef.agent, targetRef.sessionId, ctx),
    prefetchPeerIdentities(
      collectLookupKeys(snapshot),
      ctx,
      Math.min(ctx.config.httpTimeoutMs, 1500),
    ),
  ]);

  const planned = await withFileLock(
    lockPath,
    async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state } = applyPrune(rawState, now, ctx.config, lookupMap, {
        snapshotLease: snapshot.lease,
      });
      const caller = matchOfflineIdentity(state, resolvedCaller);
      const target = matchOfflineIdentity(state, resolvedTarget);
      if (target.lookupStatus === "not_found" || target.archived) {
        throw new Error(`Cannot message missing or archived peer '${options.target}'`);
      }
      if (target.peerKey === caller.peerKey) {
        throw new Error("Cannot message your own peer key");
      }
      const allowed = new Set<string>();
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
        throw new Error(
          `Cannot message '${target.peerKey}': target is not the current lease holder, reservation owner, or a queued peer.`,
        );
      }

      const cooldown = ctx.config.messageCooldownSeconds;
      if (cooldown > 0) {
        const recent = state.messageLog.find(
          (entry) =>
            entry.fromPeerKey === caller.peerKey &&
            entry.toPeerKey === target.peerKey &&
            now - entry.sentAt < cooldown,
        );
        if (recent) {
          const waitSec = Math.max(1, Math.ceil(cooldown - (now - recent.sentAt)));
          throw new Error(
            `Message rate limit: wait ${waitSec}s before messaging '${target.peerKey}' again.`,
          );
        }
      }

      const pairLog = state.messageLog.filter(
        (entry) =>
          (entry.fromPeerKey === caller.peerKey && entry.toPeerKey === target.peerKey) ||
          (entry.fromPeerKey === target.peerKey && entry.toPeerKey === caller.peerKey),
      );
      const latest = pairLog[pairLog.length - 1];
      if (kind === "reply") {
        if (!latest || latest.fromPeerKey !== target.peerKey || latest.kind === "reply") {
          throw new Error(
            `Reply loop guard: no unanswered request or handoff from '${target.peerKey}' to reply to.`,
          );
        }
      }

      if (!target.locationDir) {
        const known =
          state.lease?.peerKey === target.peerKey
            ? state.lease
            : state.reservation?.peerKey === target.peerKey
              ? state.reservation
              : state.waiters.find((w) => w.peerKey === target.peerKey);
        if (known?.locationDir) {
          target.locationDir = known.locationDir;
        }
      }

      const text = `[browser-lease from=${caller.peerKey} kind=${kind}] ${body}`;
      state.messageLog.push({
        fromPeerKey: caller.peerKey,
        toPeerKey: target.peerKey,
        kind,
        sentAt: now,
      });
      if (state.messageLog.length > 64) {
        state.messageLog = state.messageLog.slice(state.messageLog.length - 64);
      }
      writeState(leasePath, state);

      const deliveryRequest: MessageDeliveryRequest = {
        fromPeerKey: caller.peerKey,
        target: {
          agent: target.agent,
          sessionId: target.sessionId,
          peerKey: target.peerKey,
          title: target.title,
        },
        kind,
        text,
        rawText: body,
      };
      if (target.locationDir) {
        deliveryRequest.target.locationDir = target.locationDir;
      }
      return { deliveryRequest, sentAt: now, waiters: state.waiters };
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      corruptGraceMs: ctx.config.corruptLockGraceMs,
      isPidAlive: ctx.isPidAlive,
      nowMs: ctx.wallNowMs,
      sleep: ctx.sleep,
    },
  );

  let delivery: MessageDeliveryResult;
  try {
    delivery = ctx.deliverMessage
      ? await ctx.deliverMessage(planned.deliveryRequest)
      : await defaultDeliverMessage(planned.deliveryRequest, ctx);
  } catch (err) {
    delivery = {
      delivered: false,
      transport: "unknown",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  if (!delivery.delivered) {
    await withFileLock(
      lockPath,
      async () => {
        const state = readState(leasePath);
        for (let i = state.messageLog.length - 1; i >= 0; i--) {
          const entry = state.messageLog[i];
          if (
            entry &&
            entry.fromPeerKey === planned.deliveryRequest.fromPeerKey &&
            entry.toPeerKey === planned.deliveryRequest.target.peerKey &&
            entry.kind === kind &&
            entry.sentAt === planned.sentAt
          ) {
            state.messageLog.splice(i, 1);
            break;
          }
        }
        writeState(leasePath, state);
      },
      {
        timeoutMs: ctx.config.lockTimeoutMs,
        corruptGraceMs: ctx.config.corruptLockGraceMs,
        isPidAlive: ctx.isPidAlive,
        nowMs: ctx.wallNowMs,
        sleep: ctx.sleep,
      },
    );
  }

  return {
    ok: true,
    statePath: leasePath,
    fromPeerKey: planned.deliveryRequest.fromPeerKey,
    toPeerKey: planned.deliveryRequest.target.peerKey,
    kind,
    delivered: delivery.delivered,
    transport: delivery.transport,
    ...(delivery.detail ? { detail: delivery.detail } : {}),
    waiters: planned.waiters,
  };
}
