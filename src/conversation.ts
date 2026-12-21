import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { asString, defaultIsPidAlive, isRecord } from "./lock";
import type {
  ConversationInfo,
  ConversationLookup,
  DaemonEndpoint,
  ResolvedIdentity,
} from "./types";

export const DEFAULT_HTTP_TIMEOUT_MS = 1500;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export const DEFAULT_DAEMON_INFO_PATH = path.join(
  os.homedir(),
  ".gemini",
  "antigravity-cli",
  "daemon",
  "cli-server.json",
);

function parseLoopbackBaseUrl(rawAddr: string): string | null {
  const candidate = rawAddr.includes("://") ? rawAddr : `http://${rawAddr}`;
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

export function resolveDaemonEndpoint(
  env: NodeJS.ProcessEnv = process.env,
  daemonInfoPath: string = DEFAULT_DAEMON_INFO_PATH,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): DaemonEndpoint | null {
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
    const raw: unknown = JSON.parse(readFileSync(daemonInfoPath, "utf8"));
    if (!isRecord(raw)) {
      return null;
    }
    const pid = raw.pid;
    const port = Number(raw.port);
    const csrf = asString(raw.csrfToken).trim();
    if (
      typeof pid === "number" &&
      Number.isInteger(pid) &&
      pid > 0 &&
      Number.isInteger(port) &&
      port >= 1 &&
      port <= 65535 &&
      csrf &&
      isPidAlive(pid)
    ) {
      return { baseUrl: `http://127.0.0.1:${port}`, token: csrf };
    }
  } catch {
    return null;
  }
  return null;
}

export async function fetchConversation(
  convId: string,
  env: NodeJS.ProcessEnv = process.env,
  daemonInfoPath: string = DEFAULT_DAEMON_INFO_PATH,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
  timeoutMs: number = DEFAULT_HTTP_TIMEOUT_MS,
): Promise<ConversationLookup> {
  const endpoint = resolveDaemonEndpoint(env, daemonInfoPath, isPidAlive);
  if (!endpoint || !convId) {
    return { status: "unreachable" };
  }
  try {
    const response = await fetch(
      `${endpoint.baseUrl}/product.v1.ConversationService/GetConversation`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": endpoint.token,
        },
        body: JSON.stringify({ conversationId: convId }),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { status: "not_found" };
    }
    if (!response.ok) {
      try {
        const errBody: unknown = await response.json();
        if (isRecord(errBody) && errBody.code === "not_found") {
          return { status: "not_found" };
        }
      } catch {
        await response.body?.cancel().catch(() => {});
      }
      return { status: "unreachable" };
    }
    const data: unknown = await response.json();
    if (!isRecord(data)) {
      return { status: "unreachable" };
    }
    return { status: "ok", info: data as ConversationInfo };
  } catch {
    return { status: "unreachable" };
  }
}

export function createCachedLookup(
  inner: (convId: string) => Promise<ConversationLookup>,
  ttlMs = 1000,
): (convId: string) => Promise<ConversationLookup> {
  const cache = new Map<string, { value: ConversationLookup; expiresAtMs: number }>();
  const inFlight = new Map<string, Promise<ConversationLookup>>();
  return async (convId: string): Promise<ConversationLookup> => {
    const cached = cache.get(convId);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.value;
    }
    const pending = inFlight.get(convId);
    if (pending) {
      return pending;
    }
    const promise = inner(convId)
      .then((value) => {
        cache.set(convId, { value, expiresAtMs: Date.now() + ttlMs });
        return value;
      })
      .finally(() => {
        inFlight.delete(convId);
      });
    inFlight.set(convId, promise);
    return promise;
  };
}

export async function resolveIdentity(
  convId: string,
  lookup: (id: string) => Promise<ConversationLookup>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedIdentity> {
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
      lookupStatus: "ok",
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
    lookupStatus: res.status,
  };
}
