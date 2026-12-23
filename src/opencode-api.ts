import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { asString, defaultIsPidAlive, isRecord } from "./lock";
import type {
  AgentKind,
  OpenCodeSessionInfo,
  OpenCodeSessionLookup,
  ResolvedPeerIdentity,
  ServiceEndpoint,
} from "./types";

export const DEFAULT_OPENCODE_HTTP_TIMEOUT_MS = 1500;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const MAX_PARENT_DEPTH = 8;

export const DEFAULT_OPENCODE_SERVICE_INFO_PATHS = [
  path.join(os.homedir(), ".local", "state", "opencode", "service.json"),
  path.join(os.homedir(), ".config", "opencode", "service.json"),
];

function parseLoopbackBaseUrl(raw: string): string | null {
  const candidate = raw.includes("://") ? raw : `http://${raw}`;
  let url: URL;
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

function endpointFromRecord(
  raw: Record<string, unknown>,
  isPidAlive: (pid: number) => boolean,
): ServiceEndpoint | null {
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
    const baseUrl = parseLoopbackBaseUrl(rawUrl);
    if (baseUrl) {
      return { baseUrl, username: "opencode", password };
    }
  }
  const host = asString(raw.hostname).trim() || "127.0.0.1";
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const baseUrl = parseLoopbackBaseUrl(`${host}:${port}`);
  if (!baseUrl) {
    return null;
  }
  return { baseUrl, username: "opencode", password };
}

export function resolveOpenCodeEndpoint(
  env: NodeJS.ProcessEnv = process.env,
  serviceInfoPaths: string | string[] = DEFAULT_OPENCODE_SERVICE_INFO_PATHS,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): ServiceEndpoint | null {
  const envUrl = env.OPENCODE_SERVER_URL?.trim();
  const envPassword = env.OPENCODE_SERVER_PASSWORD?.trim();
  if (envUrl && envPassword) {
    const baseUrl = parseLoopbackBaseUrl(envUrl);
    if (baseUrl) {
      return { baseUrl, username: "opencode", password: envPassword };
    }
  }
  const paths = [
    ...(typeof serviceInfoPaths === "string" ? [serviceInfoPaths] : serviceInfoPaths),
    ...(env.OPENCODE_SERVICE_INFO_PATH?.trim() ? [env.OPENCODE_SERVICE_INFO_PATH.trim()] : []),
  ];
  for (const filePath of paths) {
    try {
      const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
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

function authHeaders(endpoint: ServiceEndpoint): Record<string, string> {
  const token = Buffer.from(`${endpoint.username}:${endpoint.password}`, "utf8").toString("base64");
  return { Authorization: `Basic ${token}` };
}

function extractData(raw: unknown): unknown {
  if (isRecord(raw) && "data" in raw) {
    return raw.data;
  }
  return raw;
}

function normalizeSessionInfo(
  raw: unknown,
  fallbackId: string,
  active: boolean | undefined,
): OpenCodeSessionInfo {
  const rec = isRecord(raw) ? raw : {};
  const time = isRecord(rec.time) ? rec.time : {};
  const archivedAt = Number(time.archived);
  const archived = rec.archived === true || (Number.isFinite(archivedAt) && archivedAt > 0);
  const location = isRecord(rec.location) ? rec.location : {};
  const info: OpenCodeSessionInfo = {
    id: asString(rec.id) || fallbackId,
    title: asString(rec.title) || undefined,
    runState: active === true ? "running" : active === false ? "idle" : "",
    archived,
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

export function createOpenCodeSessionLookup(
  options: {
    env?: NodeJS.ProcessEnv;
    serviceInfoPaths?: string | string[];
    daemonInfoPath?: string;
    isPidAlive?: (pid: number) => boolean;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    cacheTtlMs?: number;
  } = {},
): (sessionId: string) => Promise<OpenCodeSessionLookup> {
  const env = options.env ?? process.env;
  const serviceInfoPaths = options.serviceInfoPaths ?? DEFAULT_OPENCODE_SERVICE_INFO_PATHS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = Math.min(options.timeoutMs ?? DEFAULT_OPENCODE_HTTP_TIMEOUT_MS, 1500);
  const cacheTtlMs = options.cacheTtlMs ?? 1000;
  const sessionCache = new Map<string, { value: OpenCodeSessionLookup; expiresAtMs: number }>();
  const inFlight = new Map<string, Promise<OpenCodeSessionLookup>>();
  let activeCache: { value: Map<string, boolean> | null; expiresAtMs: number } | null = null;

  async function fetchActive(endpoint: ServiceEndpoint): Promise<Map<string, boolean> | null> {
    try {
      const response = await fetchFn(`${endpoint.baseUrl}/api/session/active`, {
        method: "GET",
        headers: authHeaders(endpoint),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      const data = extractData(await response.json());
      if (!isRecord(data)) {
        return null;
      }
      const map = new Map<string, boolean>();
      for (const [id, status] of Object.entries(data)) {
        const type = isRecord(status) ? asString(status.type) : asString(status);
        map.set(id, type === "running" || type === "busy");
      }
      return map;
    } catch {
      return null;
    }
  }

  async function getActiveMap(endpoint: ServiceEndpoint): Promise<Map<string, boolean> | null> {
    if (activeCache && activeCache.expiresAtMs > Date.now()) {
      return activeCache.value;
    }
    const value = await fetchActive(endpoint);
    activeCache = { value, expiresAtMs: Date.now() + cacheTtlMs };
    return value;
  }

  async function fetchOne(
    endpoint: ServiceEndpoint,
    activeMap: Map<string, boolean> | null,
    sessionId: string,
  ): Promise<OpenCodeSessionLookup> {
    try {
      const response = await fetchFn(
        `${endpoint.baseUrl}/api/session/${encodeURIComponent(sessionId)}`,
        {
          method: "GET",
          headers: authHeaders(endpoint),
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
        },
      );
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
        info: normalizeSessionInfo(
          data,
          sessionId,
          activeMap ? activeMap.get(sessionId) === true : undefined,
        ),
      };
    } catch {
      return { status: "unreachable" };
    }
  }

  return async (sessionId: string): Promise<OpenCodeSessionLookup> => {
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
        return { status: "unreachable" as const };
      }
      const activeMap = await getActiveMap(endpoint);
      return fetchOne(endpoint, activeMap, sessionId);
    })()
      .then((value) => {
        sessionCache.set(sessionId, { value, expiresAtMs: Date.now() + cacheTtlMs });
        return value;
      })
      .finally(() => {
        inFlight.delete(sessionId);
      });
    inFlight.set(sessionId, promise);
    return promise;
  };
}

export async function resolveOpenCodeIdentity(
  sessionId: string,
  lookup: (sessionId: string) => Promise<OpenCodeSessionLookup>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedPeerIdentity> {
  const res = await lookup(sessionId);
  if (res.status === "ok") {
    const info = res.info;
    let rootSessionId = info.id || sessionId;
    let title = info.title || rootSessionId;
    let runState = info.runState ?? "";
    let archived = info.archived === true;
    let locationDir = info.locationDir;

    const seen = new Set<string>([sessionId, rootSessionId]);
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

    const identity: ResolvedPeerIdentity = {
      agent: "opencode",
      sessionId,
      rootSessionId,
      parentSessionId: info.parentID ?? "",
      peerKey: `opencode:${rootSessionId}`,
      title,
      runState,
      archived,
      lookupStatus: "ok",
    };
    if (locationDir) {
      identity.locationDir = locationDir;
    }
    return identity;
  }

  const envSession = env.OPENCODE_SESSION_ID;
  const envRoot = sessionId === envSession ? env.OPENCODE_ROOT_SESSION_ID : undefined;
  const fallback = envRoot || sessionId;
  const identity: ResolvedPeerIdentity = {
    agent: "opencode",
    sessionId,
    rootSessionId: fallback,
    parentSessionId: "",
    peerKey: `opencode:${fallback}`,
    title: fallback,
    runState: "",
    archived: false,
    lookupStatus: res.status,
  };
  return identity;
}

export function parsePeerTarget(raw: string): {
  agent: AgentKind;
  sessionId: string;
} {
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

export async function postOpenCodePrompt(
  sessionId: string,
  text: string,
  options: {
    env?: NodeJS.ProcessEnv;
    serviceInfoPaths?: string | string[];
    isPidAlive?: (pid: number) => boolean;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  } = {},
): Promise<{ delivered: boolean; detail?: string }> {
  const env = options.env ?? process.env;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const endpoint = resolveOpenCodeEndpoint(
    env,
    options.serviceInfoPaths ?? DEFAULT_OPENCODE_SERVICE_INFO_PATHS,
    isPidAlive,
  );
  if (!endpoint) {
    return { delivered: false, detail: "OpenCode service endpoint unavailable" };
  }
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = Math.min(options.timeoutMs ?? 3000, 5000);
  try {
    const response = await fetchFn(
      `${endpoint.baseUrl}/api/session/${encodeURIComponent(sessionId)}/prompt`,
      {
        method: "POST",
        headers: {
          ...authHeaders(endpoint),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return {
        delivered: false,
        detail: `OpenCode prompt failed (${response.status}): ${body.slice(0, 200)}`,
      };
    }
    await response.body?.cancel().catch(() => {});
    return { delivered: true };
  } catch (err) {
    return {
      delivered: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
