export type AgentKind = "agy" | "opencode";

export interface ActiveLease {
  agent: AgentKind;
  sessionId: string;
  rootSessionId: string;
  parentSessionId: string;
  peerKey: string;
  holderTitle: string;
  lastTool: string;
  locationDir?: string;
  pid?: number;
  acquiredAt: number;
  renewedAt: number;
  expiresAt: number;
}

export interface WaiterEntry {
  agent: AgentKind;
  sessionId: string;
  rootSessionId: string;
  peerKey: string;
  title: string;
  locationDir?: string;
  enqueuedAt: number;
  updatedAt: number;
  expiresAt: number;
  note?: string;
}

export interface Reservation {
  agent: AgentKind;
  rootSessionId: string;
  peerKey: string;
  title: string;
  locationDir?: string;
  grantedByPeerKey: string;
  grantedAt: number;
  expiresAt: number;
}

export type MessageKind = "request" | "handoff" | "reply" | "notify";

export interface MessageLedgerEntry {
  fromPeerKey: string;
  toPeerKey: string;
  kind: MessageKind;
  sentAt: number;
}

export interface LeaseState {
  version: 3;
  lease: ActiveLease | null;
  reservation: Reservation | null;
  waiters: WaiterEntry[];
  messageLog: MessageLedgerEntry[];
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

export interface OpenCodeSessionInfo {
  id: string;
  parentID?: string;
  title?: string;
  locationDir?: string;
  archived?: boolean;
  runState?: string;
}

export type OpenCodeSessionLookup =
  { status: "ok"; info: OpenCodeSessionInfo } | { status: "not_found" } | { status: "unreachable" };

export interface ResolvedPeerIdentity {
  agent: AgentKind;
  sessionId: string;
  rootSessionId: string;
  parentSessionId: string;
  peerKey: string;
  title: string;
  runState: string;
  archived: boolean;
  lookupStatus: "ok" | "not_found" | "unreachable";
  locationDir?: string;
}

export interface DaemonEndpoint {
  baseUrl: string;
  token: string;
}

export interface ServiceEndpoint {
  baseUrl: string;
  username: string;
  password: string;
}

export interface LeaseConfig {
  ttlSeconds: number;
  waitMs: number;
  graceSeconds: number;
  waiterTtlSeconds: number;
  messageCooldownSeconds: number;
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

export interface MessageDeliveryRequest {
  fromPeerKey: string;
  target: {
    agent: AgentKind;
    sessionId: string;
    peerKey: string;
    title: string;
    locationDir?: string;
  };
  kind: MessageKind;
  text: string;
  rawText: string;
}

export interface MessageDeliveryResult {
  delivered: boolean;
  transport: string;
  detail?: string;
}

export interface LeaseDeps {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  daemonInfoPath?: string;
  opencodeServiceInfoPath?: string;
  scriptPath?: string;
  config?: Partial<LeaseConfig>;
  lookupConversation?: (convId: string) => Promise<ConversationLookup>;
  lookupOpenCodeSession?: (sessionId: string) => Promise<OpenCodeSessionLookup>;
  isPidAlive?: (pid: number) => boolean;
  deliverMessage?: (request: MessageDeliveryRequest) => Promise<MessageDeliveryResult>;
  fetchFn?: typeof fetch;
}

export interface StatusResult {
  statePath: string;
  scriptPath: string;
  lease: ActiveLease | null;
  reservation: Reservation | null;
  waiters: WaiterEntry[];
  messageLog: MessageLedgerEntry[];
}

export interface HandoffResult {
  ok: true;
  statePath: string;
  reservedFor: Reservation;
  notifyRecipient: string;
  expiresInSeconds: number;
  waiters: WaiterEntry[];
}

export interface YieldResult {
  ok: true;
  statePath: string;
  peerKey: string;
  rootSessionId: string;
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

export interface MessageResult {
  ok: true;
  statePath: string;
  fromPeerKey: string;
  toPeerKey: string;
  kind: MessageKind;
  delivered: boolean;
  transport: string;
  detail?: string;
  waiters: WaiterEntry[];
}
