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
import type {
  ActiveLease,
  ConversationLookup,
  EnqueueResult,
  HandoffResult,
  HookPayload,
  LeaseConfig,
  LeaseDecision,
  LeaseDeps,
  LeaseState,
  ReleaseResult,
  Reservation,
  ResolvedIdentity,
  StatusResult,
  WaiterEntry,
  YieldResult,
} from "./types";

export const DEFAULT_LEASE_TTL_SECONDS = 300;
export const DEFAULT_WAIT_MS = 8000;
export const DEFAULT_RESERVATION_GRACE_SECONDS = 45;
export const DEFAULT_WAITER_TTL_SECONDS = 900;
export const DEFAULT_POLL_INTERVAL_MS = 250;
export const MAX_WAITERS = 64;
export const MAX_NOTE_LENGTH = 500;
export const MAX_DISPLAY_TITLE_LENGTH = 100;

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

export function resolveConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<LeaseConfig> = {},
): LeaseConfig {
  return {
    ttlSeconds: validateOverrideInt(
      overrides.ttlSeconds,
      parseBoundedEnvInt(
        env.AGY_BROWSER_LEASE_TTL_SECONDS,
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
      parseBoundedEnvInt(env.AGY_BROWSER_LEASE_WAIT_MS, DEFAULT_WAIT_MS, 0, 12_000),
      "waitMs",
      0,
      12_000,
    ),
    graceSeconds: validateOverrideInt(
      overrides.graceSeconds,
      parseBoundedEnvInt(
        env.AGY_BROWSER_LEASE_GRACE_SECONDS,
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
      parseBoundedEnvInt(
        env.AGY_BROWSER_LEASE_WAITER_TTL_SECONDS,
        DEFAULT_WAITER_TTL_SECONDS,
        60,
        7200,
      ),
      "waiterTtlSeconds",
      60,
      7200,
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
  const lookup =
    deps.lookupConversation ??
    createCachedLookup((id: string) =>
      fetchConversation(id, env, daemonInfoPath, isPidAlive, effectiveHttpTimeoutMs),
    );
  return { env, config, now, monoNowMs, wallNowMs, sleep, isPidAlive, scriptPath, lookup };
}

function isArchivedOrMissing(res: ConversationLookup): boolean {
  if (res.status === "not_found") {
    return true;
  }
  if (
    res.status === "ok" &&
    isRecord(res.info.annotations) &&
    res.info.annotations.archived === true
  ) {
    return true;
  }
  return false;
}

function collectLookupIds(state: LeaseState): string[] {
  const ids = new Set<string>();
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

async function prefetchLookups(
  ids: string[],
  lookup: (id: string) => Promise<ConversationLookup>,
  budgetMs: number,
): Promise<Map<string, ConversationLookup>> {
  const results = new Map<string, ConversationLookup>();
  if (ids.length === 0) {
    return results;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, budgetMs);
  });
  const allLookups = Promise.all(
    ids.map(async (id) => {
      try {
        const res = await lookup(id);
        results.set(id, res);
      } catch {
        results.set(id, { status: "unreachable" });
      }
    }),
  ).then(() => {});
  try {
    await Promise.race([allLookups, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  return results;
}

function lookupFromMap(lookupMap: Map<string, ConversationLookup>, id: string): ConversationLookup {
  return lookupMap.get(id) ?? { status: "unreachable" };
}

function promoteNextWaiter(
  state: LeaseState,
  grantedByRootId: string,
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
    rootConversationId: next.rootConversationId,
    title: next.title,
    grantedByRootId,
    grantedAt: now,
    expiresAt: now + graceSeconds,
  };
  state.reservation = reservation;
  return reservation;
}

function sortAndDedupWaiters(waiters: WaiterEntry[]): {
  waiters: WaiterEntry[];
  changed: boolean;
} {
  const origOrder = waiters.map((w) => w.rootConversationId);
  const byRoot = new Map<string, WaiterEntry>();
  for (const w of waiters) {
    const prev = byRoot.get(w.rootConversationId);
    if (!prev) {
      byRoot.set(w.rootConversationId, { ...w });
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
    byRoot.set(w.rootConversationId, merged);
  }
  const sorted = [...byRoot.values()].sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  const changed =
    sorted.length !== origOrder.length ||
    sorted.some((w, idx) => w.rootConversationId !== origOrder[idx]);
  return { waiters: sorted, changed };
}

function snapshotLeaseMatches(
  snapshotLease: ActiveLease | null,
  currentLease: ActiveLease,
): boolean {
  return (
    snapshotLease !== null &&
    snapshotLease.conversationId === currentLease.conversationId &&
    snapshotLease.acquiredAt === currentLease.acquiredAt &&
    snapshotLease.renewedAt === currentLease.renewedAt
  );
}

export function applyPrune(
  state: LeaseState,
  now: number,
  config: LeaseConfig,
  lookupMap: Map<string, ConversationLookup>,
  options?: { snapshotLease?: ActiveLease | null },
): { state: LeaseState; changed: boolean; leaseStateLabel: string } {
  let changed = false;
  let reapedLeaseRootId: string | null = null;
  let expiredReservationRootId: string | null = null;
  let leaseStateLabel = "UNKNOWN";

  if (state.lease) {
    const lease = state.lease;
    if (lease.expiresAt <= now) {
      reapedLeaseRootId = lease.rootConversationId;
      state.lease = null;
      leaseStateLabel = "EXPIRED";
      changed = true;
    } else {
      const leaseMatchesSnapshot =
        options?.snapshotLease === undefined || snapshotLeaseMatches(options.snapshotLease, lease);
      const convRes = lookupFromMap(lookupMap, lease.conversationId);
      const rootRes =
        lease.conversationId !== lease.rootConversationId
          ? lookupFromMap(lookupMap, lease.rootConversationId)
          : convRes;
      if (leaseMatchesSnapshot && isArchivedOrMissing(convRes)) {
        reapedLeaseRootId = lease.rootConversationId;
        state.lease = null;
        leaseStateLabel = convRes.status === "not_found" ? "NOT_FOUND" : "ARCHIVED";
        changed = true;
      } else if (
        leaseMatchesSnapshot &&
        lease.conversationId !== lease.rootConversationId &&
        isArchivedOrMissing(rootRes)
      ) {
        reapedLeaseRootId = lease.rootConversationId;
        state.lease = null;
        leaseStateLabel = rootRes.status === "not_found" ? "NOT_FOUND" : "ARCHIVED";
        changed = true;
      } else if (leaseMatchesSnapshot && convRes.status === "ok") {
        const st = isRecord(convRes.info.state) ? convRes.info.state : {};
        const runState = asString(st.runState);
        // Preserve lease if runState is unexpectedly omitted on HTTP 200; daemon explicitly sends RUN_STATE_IDLE.
        if (runState && runState !== "RUN_STATE_RUNNING") {
          reapedLeaseRootId = lease.rootConversationId;
          state.lease = null;
          leaseStateLabel = runState;
          changed = true;
        } else {
          leaseStateLabel = runState || "UNKNOWN";
          const ann = isRecord(convRes.info.annotations) ? convRes.info.annotations : {};
          const freshTitle = asString(ann.title) || asString(st.summary);
          if (
            lease.conversationId === lease.rootConversationId &&
            freshTitle &&
            freshTitle !== lease.holderTitle
          ) {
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
      // Never clear a reservation on RUN_STATE_IDLE; waiters intentionally go idle while standing by.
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
  const activeWaiters: WaiterEntry[] = [];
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
    // Waiters intentionally go RUN_STATE_IDLE while awaiting a send_message ping; only prune on TTL, not_found, or archived.
    const wRes = lookupFromMap(lookupMap, waiter.rootConversationId);
    if (isArchivedOrMissing(wRes)) {
      changed = true;
      continue;
    }
    activeWaiters.push(waiter);
  }
  state.waiters = activeWaiters;

  if (
    (reapedLeaseRootId !== null || expiredReservationRootId !== null) &&
    state.lease === null &&
    state.reservation === null &&
    state.waiters.length > 0
  ) {
    promoteNextWaiter(
      state,
      reapedLeaseRootId ?? expiredReservationRootId ?? "",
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
  lookup: (id: string) => Promise<ConversationLookup>,
): Promise<{ state: LeaseState; changed: boolean; leaseStateLabel: string }> {
  const lookupMap = await prefetchLookups(collectLookupIds(state), lookup, config.httpTimeoutMs);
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
  identity: ResolvedIdentity,
  now: number,
  config: LeaseConfig,
  note?: string,
): { entry: WaiterEntry; position: number } | null {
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
    const idx = state.waiters.findIndex(
      (w) => w.rootConversationId === identity.rootConversationId,
    );
    const updated = state.waiters[idx] ?? existing;
    return { entry: updated, position: idx + 1 };
  }
  if (state.waiters.length >= MAX_WAITERS) {
    return null;
  }
  const entry: WaiterEntry = {
    rootConversationId: identity.rootConversationId,
    conversationId: identity.conversationId,
    title: identity.title,
    enqueuedAt: now,
    updatedAt: now,
    expiresAt: now + config.waiterTtlSeconds,
  };
  if (cleanNote !== undefined) {
    entry.note = cleanNote;
  }
  state.waiters.push(entry);
  state.waiters = sortAndDedupWaiters(state.waiters).waiters;
  const idx = state.waiters.findIndex((w) => w.rootConversationId === identity.rootConversationId);
  return { entry: state.waiters[idx] ?? entry, position: idx + 1 };
}

function removeRootFromWaiters(state: LeaseState, rootId: string): boolean {
  const before = state.waiters.length;
  state.waiters = state.waiters.filter((w) => w.rootConversationId !== rootId);
  return state.waiters.length !== before;
}

function formatPeersAhead(peers: WaiterEntry[]): string {
  if (peers.length === 0) {
    return "none";
  }
  return peers
    .map(
      (peer, idx) =>
        `#${idx + 1} '${sanitizeDisplayText(peer.title)}' (conversation://${peer.rootConversationId})`,
    )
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
    coordination = `Waiter queue is full (${MAX_WAITERS} peers). Call send_message to '${lease.rootConversationId}' to request a handoff ping once Chrome frees up.`;
  } else if (position === 1) {
    coordination = `You are #1 in line. Call send_message to recipient '${lease.rootConversationId}' with your task and urgency to request a handoff ping, then end your turn without polling.`;
  } else {
    coordination = `You are #${position} in line (ahead: ${formatPeersAhead(ahead)}). Call send_message to '${lastAhead?.rootConversationId ?? lease.rootConversationId}' to chain a handoff ping (only message the holder and peers ahead when urgent to negotiate priority).`;
  }

  return (
    `Shared Chrome browser session is currently leased by '${holderTitle}' ` +
    `(conversation://${lease.rootConversationId}, state=${leaseStateLabel}, ttl=${ttlLeft}s). ` +
    `${coordination} ` +
    `Helper CLI (see browser-lease skill): node ${quotedScript} <status|yield|enqueue>.`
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
  const otherAhead = ahead.filter((p) => p.rootConversationId !== reservation.rootConversationId);
  const aheadSummary =
    otherAhead.length > 0 ? ` (also ahead: ${formatPeersAhead(otherAhead)})` : "";
  let coordination: string;
  if (position === null) {
    coordination = `Waiter queue is full (${MAX_WAITERS} peers). Call send_message to '${reservation.rootConversationId}' if you need to coordinate priority${aheadSummary}.`;
  } else if (
    position === 1 ||
    (position === 2 && ahead[0]?.rootConversationId === reservation.rootConversationId)
  ) {
    coordination = `You are #${position} in line. Call send_message to '${reservation.rootConversationId}' if you need to coordinate priority${aheadSummary}, then end your turn without polling.`;
  } else {
    coordination = `You are #${position} in line. Call send_message to '${otherAhead[otherAhead.length - 1]?.rootConversationId ?? reservation.rootConversationId}' to chain a handoff ping${aheadSummary}.`;
  }

  return (
    `Shared Chrome browser session is reserved for '${resTitle}' ` +
    `(conversation://${reservation.rootConversationId}, grace=${graceLeft}s) during handoff. ` +
    `${coordination} ` +
    `Helper CLI (see browser-lease skill): node ${quotedScript} <status|yield|enqueue>.`
  );
}

function formatSiblingDenial(lease: ActiveLease, scriptPath: string): string {
  const quotedScript = shellQuotePath(scriptPath);
  return (
    `Another subagent (${lease.conversationId}) inside this same conversation ` +
    `(conversation://${lease.rootConversationId}) already holds the shared Chrome browser lease. ` +
    "Serialize browser subagents within a conversation instead of running them in parallel. " +
    `Helper CLI (see browser-lease skill): node ${quotedScript} status.`
  );
}

function matchOfflineRoot(state: LeaseState, convId: string): string | null {
  if (state.lease?.conversationId === convId) {
    return state.lease.rootConversationId;
  }
  const waiter = state.waiters.find((w) => w.conversationId === convId);
  return waiter?.rootConversationId ?? null;
}

export async function handlePre(
  payload: HookPayload,
  deps: LeaseDeps = {},
): Promise<LeaseDecision> {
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
    sleep: ctx.sleep,
  };

  while (true) {
    const snapshot = readState(leasePath);
    const lookupMap = await prefetchLookups(
      collectLookupIds(snapshot),
      ctx.lookup,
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

        const effectiveRootId =
          identity.lookupStatus === "unreachable"
            ? (matchOfflineRoot(state, convId) ?? identity.rootConversationId)
            : identity.rootConversationId;
        const effectiveIdentity: ResolvedIdentity =
          effectiveRootId === identity.rootConversationId
            ? identity
            : { ...identity, rootConversationId: effectiveRootId };

        const lease = state.lease;
        if (lease) {
          const isOwnLease = lease.conversationId === convId;
          const isParentToChild =
            lease.rootConversationId === effectiveRootId &&
            (effectiveIdentity.parentConversationId === lease.conversationId ||
              effectiveRootId === lease.conversationId);

          if (isOwnLease || isParentToChild) {
            state.lease = {
              conversationId: convId,
              rootConversationId: effectiveRootId,
              parentConversationId: effectiveIdentity.parentConversationId,
              holderTitle: effectiveIdentity.title,
              lastTool: toolName,
              acquiredAt: lease.acquiredAt,
              renewedAt: now,
              expiresAt: now + ctx.config.ttlSeconds,
            };
            removeRootFromWaiters(state, effectiveRootId);
            if (state.reservation?.rootConversationId === effectiveRootId) {
              state.reservation = null;
            }
            writeState(leasePath, state);
            return { done: true, decision: { decision: "allow" } };
          }

          const canWaitMore = ctx.monoNowMs() < deadlineMs;

          // Same-root sibling collision: never enqueue root behind itself.
          if (lease.rootConversationId === effectiveRootId) {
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

        // Lease is free. Honor active handoff reservation if held by another root.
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
            expiresAt: now + ctx.config.ttlSeconds,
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
        identity = await resolveIdentity(convId, ctx.lookup, ctx.env);
      }
    }
  }
}

export async function handleStop(
  payload: HookPayload,
  deps: LeaseDeps = {},
): Promise<LeaseDecision> {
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
  const lookupMap = await prefetchLookups(
    collectLookupIds(snapshot),
    ctx.lookup,
    Math.min(ctx.config.httpTimeoutMs, 1500),
  );

  await withFileLock(
    lockPath,
    async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state, changed } = applyPrune(rawState, now, ctx.config, lookupMap, {
        snapshotLease: snapshot.lease,
      });
      let dirty = changed;

      if (state.lease) {
        const ownsDirect = state.lease.conversationId === convId;
        const ownsRootIdle =
          convId === state.lease.rootConversationId && payload.fullyIdle === true;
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
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      corruptGraceMs: ctx.config.corruptLockGraceMs,
      isPidAlive: ctx.isPidAlive,
      nowMs: ctx.wallNowMs,
      sleep: ctx.sleep,
    },
  );
  return {};
}

export async function handleStatus(deps: LeaseDeps = {}): Promise<StatusResult> {
  const ctx = makeDepsContext(deps);
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const lookupMap = await prefetchLookups(
    collectLookupIds(snapshot),
    ctx.lookup,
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

export async function handleHandoff(
  targetId: string,
  options: { graceSeconds?: number; fromId?: string; force?: boolean } = {},
  deps: LeaseDeps = {},
): Promise<HandoffResult> {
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
    callerConvId ? resolveIdentity(callerConvId, ctx.lookup, ctx.env) : Promise.resolve(null),
    resolveIdentity(trimmedTarget, ctx.lookup, ctx.env),
    prefetchLookups(
      collectLookupIds(snapshot),
      ctx.lookup,
      Math.min(ctx.config.httpTimeoutMs, 1500),
    ),
  ]);

  if (targetIdentity.lookupStatus === "not_found" || targetIdentity.archived) {
    throw new Error(
      `Cannot hand off Chrome to missing or archived conversation '${trimmedTarget}'`,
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

      const callerRoot =
        callerIdentity && callerIdentity.lookupStatus === "unreachable"
          ? (matchOfflineRoot(state, callerConvId) ?? callerIdentity.rootConversationId)
          : (callerIdentity?.rootConversationId ?? "");

      if (!options.force) {
        if (state.lease) {
          const ownsLease =
            state.lease.conversationId === callerConvId ||
            state.lease.rootConversationId === callerRoot;
          if (!ownsLease) {
            throw new Error(
              `Cannot hand off Chrome: lease is held by '${sanitizeDisplayText(state.lease.holderTitle)}' ` +
                `(conversation://${state.lease.rootConversationId}). Pass --force to override.`,
            );
          }
        } else if (state.reservation) {
          if (state.reservation.rootConversationId !== callerRoot) {
            throw new Error(
              `Cannot hand off Chrome: reservation is held by '${sanitizeDisplayText(state.reservation.title)}' ` +
                `(conversation://${state.reservation.rootConversationId}). Pass --force to override.`,
            );
          }
        } else if (
          state.waiters.length > 0 &&
          state.waiters[0]?.rootConversationId !== callerRoot
        ) {
          throw new Error(
            `Cannot hand off Chrome: '${sanitizeDisplayText(state.waiters[0]?.title ?? "")}' ` +
              `(conversation://${state.waiters[0]?.rootConversationId ?? ""}) is ahead in queue. Pass --force to override.`,
          );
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

      const reservation: Reservation = {
        rootConversationId: targetRootId,
        title: targetTitle,
        grantedByRootId,
        grantedAt: now,
        expiresAt: now + graceSeconds,
      };
      state.reservation = reservation;

      // Place target strictly at the front of the waiter queue so FIFO order reflects handoff.
      const others = state.waiters.filter((w) => w.rootConversationId !== targetRootId);
      const existingTarget = state.waiters.find((w) => w.rootConversationId === targetRootId);
      const frontTimestamp =
        others.length > 0 ? Math.min(now, (others[0]?.enqueuedAt ?? now) - 0.001) : now;
      const frontEntry: WaiterEntry = {
        rootConversationId: targetRootId,
        conversationId: targetIdentity.conversationId,
        title: targetTitle,
        enqueuedAt: frontTimestamp,
        updatedAt: now,
        expiresAt: Math.max(now + graceSeconds, now + ctx.config.waiterTtlSeconds),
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

export async function handleYield(
  options: { conversationId?: string } = {},
  deps: LeaseDeps = {},
): Promise<YieldResult> {
  const ctx = makeDepsContext(deps);
  const convId = options.conversationId?.trim() || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId) {
    throw new Error("Unable to determine conversation ID; pass --conversation-id");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    resolveIdentity(convId, ctx.lookup, ctx.env),
    prefetchLookups(
      collectLookupIds(snapshot),
      ctx.lookup,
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
      const rootId =
        identity.lookupStatus === "unreachable"
          ? (matchOfflineRoot(state, convId) ?? identity.rootConversationId)
          : identity.rootConversationId;

      const removedWaiter = removeRootFromWaiters(state, rootId);
      let clearedReservation = false;
      let promotedReservation: Reservation | null = null;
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
  options: { conversationId?: string; force?: boolean } = {},
  deps: LeaseDeps = {},
): Promise<ReleaseResult> {
  const ctx = makeDepsContext(deps);
  const convId = options.conversationId?.trim() || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId && !options.force) {
    throw new Error("Unable to determine conversation ID; pass --conversation-id or --force");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    convId ? resolveIdentity(convId, ctx.lookup, ctx.env) : Promise.resolve(null),
    prefetchLookups(
      collectLookupIds(snapshot),
      ctx.lookup,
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

      const callerRoot =
        identity && identity.lookupStatus === "unreachable"
          ? (matchOfflineRoot(state, convId) ?? identity.rootConversationId)
          : (identity?.rootConversationId ?? "");
      const ownsLease =
        options.force ||
        state.lease.conversationId === convId ||
        state.lease.rootConversationId === callerRoot;
      if (!ownsLease) {
        throw new Error(
          `Cannot release Chrome: lease is held by '${sanitizeDisplayText(state.lease.holderTitle)}' ` +
            `(conversation://${state.lease.rootConversationId}). Pass --force to override.`,
        );
      }

      const previousLease = state.lease;
      state.lease = null;
      const reservation =
        state.reservation === null && state.waiters.length > 0
          ? promoteNextWaiter(state, previousLease.rootConversationId, now, ctx.config.graceSeconds)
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
  options: { conversationId?: string; note?: string } = {},
  deps: LeaseDeps = {},
): Promise<EnqueueResult> {
  const ctx = makeDepsContext(deps);
  const convId = options.conversationId?.trim() || ctx.env.ANTIGRAVITY_CONVERSATION_ID || "";
  if (!convId) {
    throw new Error("Unable to determine conversation ID; pass --conversation-id");
  }
  const { lockPath, leasePath } = statePaths(ctx.env);
  const snapshot = readState(leasePath);
  const [identity, lookupMap] = await Promise.all([
    resolveIdentity(convId, ctx.lookup, ctx.env),
    prefetchLookups(
      collectLookupIds(snapshot),
      ctx.lookup,
      Math.min(ctx.config.httpTimeoutMs, 1500),
    ),
  ]);

  if (identity.lookupStatus === "not_found" || identity.archived) {
    throw new Error(`Cannot enqueue missing or archived conversation '${convId}'`);
  }

  return withFileLock(
    lockPath,
    async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state } = applyPrune(rawState, now, ctx.config, lookupMap, {
        snapshotLease: snapshot.lease,
      });
      const effectiveRootId =
        identity.lookupStatus === "unreachable"
          ? (matchOfflineRoot(state, convId) ?? identity.rootConversationId)
          : identity.rootConversationId;
      const effectiveIdentity: ResolvedIdentity =
        effectiveRootId === identity.rootConversationId
          ? identity
          : { ...identity, rootConversationId: effectiveRootId };

      if (state.lease?.rootConversationId === effectiveRootId) {
        throw new Error(
          `Cannot enqueue conversation '${effectiveRootId}': it already holds the active Chrome lease.`,
        );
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
