export interface ActiveLease {
  conversationId: string;
  rootConversationId: string;
  parentConversationId: string;
  holderTitle: string;
  lastTool: string;
  acquiredAt: number;
  renewedAt: number;
  expiresAt: number;
}

export interface WaiterEntry {
  rootConversationId: string;
  conversationId: string;
  title: string;
  enqueuedAt: number;
  updatedAt: number;
  expiresAt: number;
  note?: string;
}

export interface Reservation {
  rootConversationId: string;
  title: string;
  grantedByRootId: string;
  grantedAt: number;
  expiresAt: number;
}

export interface LeaseState {
  version: 2;
  lease: ActiveLease | null;
  reservation: Reservation | null;
  waiters: WaiterEntry[];
}

export interface ConversationInfo {
  metadata?: {
    rootConversationId?: unknown;
    parentConversationId?: unknown;
  };
  annotations?: {
    title?: unknown;
    archived?: unknown;
  };
  state?: {
    summary?: unknown;
    runState?: unknown;
  };
}

export type ConversationLookup =
  { status: "ok"; info: ConversationInfo } | { status: "not_found" } | { status: "unreachable" };

export interface ResolvedIdentity {
  conversationId: string;
  rootConversationId: string;
  parentConversationId: string;
  title: string;
  runState: string;
  archived: boolean;
  lookupStatus: "ok" | "not_found" | "unreachable";
}

export interface DaemonEndpoint {
  baseUrl: string;
  token: string;
}

export interface LeaseConfig {
  ttlSeconds: number;
  waitMs: number;
  graceSeconds: number;
  waiterTtlSeconds: number;
  pollIntervalMs: number;
  lockTimeoutMs: number;
  corruptLockGraceMs: number;
  httpTimeoutMs: number;
}

export interface HookPayload {
  toolCall?: {
    name?: unknown;
    args?: unknown;
  };
  conversationId?: unknown;
  fullyIdle?: unknown;
}

export interface LeaseDecision {
  decision?: "allow" | "deny";
  reason?: string;
}

export interface LeaseDeps {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  daemonInfoPath?: string;
  scriptPath?: string;
  config?: Partial<LeaseConfig>;
  lookupConversation?: (convId: string) => Promise<ConversationLookup>;
  isPidAlive?: (pid: number) => boolean;
}

export interface StatusResult {
  statePath: string;
  scriptPath: string;
  lease: ActiveLease | null;
  reservation: Reservation | null;
  waiters: WaiterEntry[];
}

export interface HandoffResult {
  ok: true;
  statePath: string;
  reservedFor: Reservation;
  expiresInSeconds: number;
  notifyRecipient: string;
  waiters: WaiterEntry[];
}

export interface YieldResult {
  ok: true;
  statePath: string;
  rootConversationId: string;
  removedWaiter: boolean;
  clearedReservation: boolean;
  promotedReservation: Reservation | null;
  nextWaiter: WaiterEntry | null;
  waiters: WaiterEntry[];
}

export interface ReleaseResult {
  ok: true;
  statePath: string;
  released: boolean;
  previousLease: ActiveLease | null;
  reservation: Reservation | null;
  nextWaiter: WaiterEntry | null;
  waiters: WaiterEntry[];
}

export interface EnqueueResult {
  ok: true;
  statePath: string;
  position: number;
  entry: WaiterEntry;
  lease: ActiveLease | null;
  reservation: Reservation | null;
  waiters: WaiterEntry[];
}
