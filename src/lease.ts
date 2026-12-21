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
  DEFAULT_LOCK_STALE_MS,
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

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw?.trim()) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}

export function resolveConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<LeaseConfig> = {},
): LeaseConfig {
  return {
    ttlSeconds:
      overrides.ttlSeconds ??
      parseBoundedInt(
        env.AGY_BROWSER_LEASE_TTL_SECONDS,
        DEFAULT_LEASE_TTL_SECONDS,
        15,
        Number.MAX_SAFE_INTEGER,
      ),
    waitMs:
      overrides.waitMs ?? parseBoundedInt(env.AGY_BROWSER_LEASE_WAIT_MS, DEFAULT_WAIT_MS, 0, 15000),
    graceSeconds:
      overrides.graceSeconds ??
      parseBoundedInt(
        env.AGY_BROWSER_LEASE_GRACE_SECONDS,
        DEFAULT_RESERVATION_GRACE_SECONDS,
        5,
        300,
      ),
    waiterTtlSeconds:
      overrides.waiterTtlSeconds ??
      parseBoundedInt(
        env.AGY_BROWSER_LEASE_WAITER_TTL_SECONDS,
        DEFAULT_WAITER_TTL_SECONDS,
        60,
        7200,
      ),
    pollIntervalMs: overrides.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    lockTimeoutMs: overrides.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    lockStaleMs: overrides.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
    httpTimeoutMs: overrides.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
  };
}

export function defaultScriptPath(): string {
  try {
    return path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1] ?? "hooks/browser-lease.mjs");
  }
}

function makeDepsContext(deps: LeaseDeps) {
  const env = deps.env ?? process.env;
  const config = resolveConfig(env, deps.config);
  const now = deps.now ?? (() => Date.now() / 1000);
  const nowMs = deps.nowMs ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const daemonInfoPath = deps.daemonInfoPath ?? DEFAULT_DAEMON_INFO_PATH;
  const scriptPath = path.resolve(deps.scriptPath ?? defaultScriptPath());
  const lookup =
    deps.lookupConversation ??
    createCachedLookup((id: string) =>
      fetchConversation(id, env, daemonInfoPath, isPidAlive, config.httpTimeoutMs),
    );
  return { env, config, now, nowMs, sleep, isPidAlive, scriptPath, lookup };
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

function sortAndDedupWaiters(waiters: WaiterEntry[]): WaiterEntry[] {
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
    byRoot.set(w.rootConversationId, merged);
  }
  return [...byRoot.values()].sort((a, b) => a.enqueuedAt - b.enqueuedAt);
}

export async function pruneState(
  state: LeaseState,
  now: number,
  config: LeaseConfig,
  lookup: (id: string) => Promise<ConversationLookup>,
): Promise<{ state: LeaseState; changed: boolean; leaseStateLabel: string }> {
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
      // Never clear a reservation on RUN_STATE_IDLE; waiters intentionally go idle while standing by.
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
  const activeWaiters: WaiterEntry[] = [];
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
    // Waiters intentionally go RUN_STATE_IDLE while awaiting a send_message ping; only prune on TTL, not_found, or archived.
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

function upsertWaiter(
  state: LeaseState,
  identity: ResolvedIdentity,
  now: number,
  config: LeaseConfig,
  note?: string,
): { entry: WaiterEntry; position: number } {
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
    const idx = state.waiters.findIndex(
      (w) => w.rootConversationId === identity.rootConversationId,
    );
    return { entry: existing, position: idx + 1 };
  }
  const entry: WaiterEntry = {
    rootConversationId: identity.rootConversationId,
    conversationId: identity.conversationId,
    title: identity.title,
    enqueuedAt: now,
    updatedAt: now,
    expiresAt: now + config.waiterTtlSeconds,
  };
  if (note?.trim()) {
    entry.note = note.trim();
  }
  state.waiters.push(entry);
  state.waiters = sortAndDedupWaiters(state.waiters);
  const idx = state.waiters.findIndex((w) => w.rootConversationId === identity.rootConversationId);
  return { entry, position: idx + 1 };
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
    .map((peer, idx) => `#${idx + 1} '${peer.title}' (conversation://${peer.rootConversationId})`)
    .join(", ");
}

function formatLeaseDenial(
  lease: ActiveLease,
  leaseStateLabel: string,
  position: number,
  ahead: WaiterEntry[],
  callerConvId: string,
  now: number,
  scriptPath: string,
): string {
  const ttlLeft = Math.max(1, Math.trunc(lease.expiresAt - now));
  const lastAhead = ahead[ahead.length - 1];
  const coordination =
    position === 1
      ? `You are #1 in line. Call send_message to recipient '${lease.rootConversationId}' with your task and urgency to request a handoff ping, then end your turn without polling.`
      : `You are #${position} in line (ahead: ${formatPeersAhead(ahead)}). Call send_message to '${lastAhead?.rootConversationId ?? lease.rootConversationId}' to chain a handoff ping (only message the holder and peers ahead when urgent to negotiate priority).`;

  return (
    `Shared Chrome browser session is currently leased by '${lease.holderTitle}' ` +
    `(conversation://${lease.rootConversationId}, state=${leaseStateLabel}, ttl=${ttlLeft}s). ` +
    `${coordination} ` +
    `Helper CLI (see browser-lease skill): node "${scriptPath}" <status|yield|handoff ${callerConvId}|release>.`
  );
}

function formatReservationDenial(
  reservation: Reservation,
  position: number,
  ahead: WaiterEntry[],
  callerConvId: string,
  now: number,
  scriptPath: string,
): string {
  const graceLeft = Math.max(1, Math.trunc(reservation.expiresAt - now));
  const otherAhead = ahead.filter((p) => p.rootConversationId !== reservation.rootConversationId);
  const aheadSummary =
    otherAhead.length > 0 ? ` (also ahead: ${formatPeersAhead(otherAhead)})` : "";
  const coordination =
    position === 1 ||
    (position === 2 && ahead[0]?.rootConversationId === reservation.rootConversationId)
      ? `Call send_message to '${reservation.rootConversationId}' if you need to coordinate priority${aheadSummary}, then end your turn without polling.`
      : `Call send_message to '${otherAhead[otherAhead.length - 1]?.rootConversationId ?? reservation.rootConversationId}' to chain a handoff ping${aheadSummary}.`;

  return (
    `Shared Chrome browser session is reserved for '${reservation.title}' ` +
    `(conversation://${reservation.rootConversationId}, grace=${graceLeft}s) during handoff. ` +
    `You are #${position} in line. ${coordination} ` +
    `Helper CLI (see browser-lease skill): node "${scriptPath}" <status|yield|handoff ${callerConvId}|release>.`
  );
}

function formatSiblingDenial(lease: ActiveLease, scriptPath: string): string {
  return (
    `Another subagent (${lease.conversationId}) inside this same conversation ` +
    `(conversation://${lease.rootConversationId}) already holds the shared Chrome browser lease. ` +
    "Serialize browser subagents within a conversation instead of running them in parallel. " +
    `Helper CLI (see browser-lease skill): node "${scriptPath}" status.`
  );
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

  const identity = await resolveIdentity(convId, ctx.lookup, ctx.env);
  const rootId = identity.rootConversationId;
  const { lockPath, leasePath } = statePaths(ctx.env);
  const deadlineMs = ctx.nowMs() + ctx.config.waitMs;

  while (true) {
    const canWaitMore = ctx.nowMs() < deadlineMs;
    const outcome = await withFileLock(
      lockPath,
      async (): Promise<{ done: true; decision: LeaseDecision } | { done: false }> => {
        const now = ctx.now();
        const rawState = readState(leasePath);
        const { state, changed, leaseStateLabel } = await pruneState(
          rawState,
          now,
          ctx.config,
          ctx.lookup,
        );

        const lease = state.lease;
        if (lease) {
          const isOwnLease = lease.conversationId === convId;
          const isParentToChild =
            lease.rootConversationId === rootId &&
            (identity.parentConversationId === lease.conversationId ||
              rootId === lease.conversationId);

          if (isOwnLease || isParentToChild) {
            state.lease = {
              conversationId: convId,
              rootConversationId: rootId,
              parentConversationId: identity.parentConversationId,
              holderTitle: identity.title,
              lastTool: toolName,
              acquiredAt: lease.acquiredAt,
              renewedAt: now,
              expiresAt: now + ctx.config.ttlSeconds,
            };
            removeRootFromWaiters(state, rootId);
            if (state.reservation?.rootConversationId === rootId) {
              state.reservation = null;
            }
            writeState(leasePath, state);
            return { done: true, decision: { decision: "allow" } };
          }

          // Same-root sibling collision: never enqueue root behind itself.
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

          const { position } = upsertWaiter(state, identity, now, ctx.config);
          const ahead = state.waiters.slice(0, position - 1);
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
                convId,
                now,
                ctx.scriptPath,
              ),
            },
          };
        }

        // Lease is free. Honor active handoff reservation if held by another root.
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
            expiresAt: now + ctx.config.ttlSeconds,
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
            reason: formatReservationDenial(
              reservation,
              position,
              ahead,
              convId,
              now,
              ctx.scriptPath,
            ),
          },
        };
      },
      {
        timeoutMs: ctx.config.lockTimeoutMs,
        staleMs: ctx.config.lockStaleMs,
        isPidAlive: ctx.isPidAlive,
        sleep: ctx.sleep,
      },
    );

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

  await withFileLock(
    lockPath,
    async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state, changed } = await pruneState(rawState, now, ctx.config, ctx.lookup);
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
      staleMs: ctx.config.lockStaleMs,
      isPidAlive: ctx.isPidAlive,
      sleep: ctx.sleep,
    },
  );
  return {};
}

export async function handleStatus(deps: LeaseDeps = {}): Promise<StatusResult> {
  const ctx = makeDepsContext(deps);
  const { lockPath, leasePath } = statePaths(ctx.env);
  return withFileLock(
    lockPath,
    async () => {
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
        waiters: state.waiters,
      };
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      staleMs: ctx.config.lockStaleMs,
      isPidAlive: ctx.isPidAlive,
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

  const graceSeconds =
    options.graceSeconds !== undefined
      ? Math.min(300, Math.max(5, Math.trunc(options.graceSeconds)))
      : ctx.config.graceSeconds;

  const callerIdentity = callerConvId
    ? await resolveIdentity(callerConvId, ctx.lookup, ctx.env)
    : null;
  const targetIdentity = await resolveIdentity(trimmedTarget, ctx.lookup, ctx.env);
  const { lockPath, leasePath } = statePaths(ctx.env);

  return withFileLock(
    lockPath,
    async () => {
      const now = ctx.now();
      const rawState = readState(leasePath);
      const { state } = await pruneState(rawState, now, ctx.config, ctx.lookup);

      if (state.lease && !options.force) {
        const callerRoot = callerIdentity?.rootConversationId ?? "";
        const ownsLease =
          state.lease.conversationId === callerConvId ||
          state.lease.rootConversationId === callerRoot;
        if (!ownsLease) {
          throw new Error(
            `Cannot hand off Chrome: lease is held by '${state.lease.holderTitle}' ` +
              `(conversation://${state.lease.rootConversationId}). Pass --force to override.`,
          );
        }
      }

      const grantedByRootId =
        state.lease?.rootConversationId || callerIdentity?.rootConversationId || "";
      state.lease = null;

      const reservation: Reservation = {
        rootConversationId: targetIdentity.rootConversationId,
        title: targetIdentity.title,
        grantedByRootId,
        grantedAt: now,
        expiresAt: now + graceSeconds,
      };
      state.reservation = reservation;

      // Place target strictly at the front of the waiter queue so FIFO order reflects handoff.
      const others = state.waiters.filter(
        (w) => w.rootConversationId !== targetIdentity.rootConversationId,
      );
      const existingTarget = state.waiters.find(
        (w) => w.rootConversationId === targetIdentity.rootConversationId,
      );
      const frontTimestamp =
        others.length > 0 ? Math.min(now, (others[0]?.enqueuedAt ?? now) - 0.001) : now;
      const frontEntry: WaiterEntry = {
        rootConversationId: targetIdentity.rootConversationId,
        conversationId: targetIdentity.conversationId,
        title: targetIdentity.title,
        enqueuedAt: frontTimestamp,
        updatedAt: now,
        expiresAt: Math.max(now + graceSeconds, now + ctx.config.waiterTtlSeconds),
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
        waiters: state.waiters,
      };
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      staleMs: ctx.config.lockStaleMs,
      isPidAlive: ctx.isPidAlive,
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
  const identity = await resolveIdentity(convId, ctx.lookup, ctx.env);
  const rootId = identity.rootConversationId;
  const { lockPath, leasePath } = statePaths(ctx.env);

  return withFileLock(
    lockPath,
    async () => {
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
        waiters: state.waiters,
      };
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      staleMs: ctx.config.lockStaleMs,
      isPidAlive: ctx.isPidAlive,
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
  const identity = convId ? await resolveIdentity(convId, ctx.lookup, ctx.env) : null;
  const { lockPath, leasePath } = statePaths(ctx.env);

  return withFileLock(
    lockPath,
    async () => {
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
          waiters: state.waiters,
        };
      }

      const ownsLease =
        options.force ||
        state.lease.conversationId === convId ||
        state.lease.rootConversationId === (identity?.rootConversationId ?? "");
      if (!ownsLease) {
        throw new Error(
          `Cannot release Chrome: lease is held by '${state.lease.holderTitle}' ` +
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
      staleMs: ctx.config.lockStaleMs,
      isPidAlive: ctx.isPidAlive,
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
  const identity = await resolveIdentity(convId, ctx.lookup, ctx.env);
  const { lockPath, leasePath } = statePaths(ctx.env);

  return withFileLock(
    lockPath,
    async () => {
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
        waiters: state.waiters,
      };
    },
    {
      timeoutMs: ctx.config.lockTimeoutMs,
      staleMs: ctx.config.lockStaleMs,
      isPidAlive: ctx.isPidAlive,
      sleep: ctx.sleep,
    },
  );
}
