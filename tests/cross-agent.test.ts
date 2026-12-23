import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  acquireLease,
  handleHandoff,
  handleMessage,
  handleRenew,
  handleStatus,
  handleStop,
  releaseBySession,
} from "../src/lease";
import { readState, statePaths } from "../src/lock";
import {
  createOpenCodeSessionLookup,
  parsePeerTarget,
  postOpenCodePrompt,
  resolveOpenCodeEndpoint,
  resolveOpenCodeIdentity,
} from "../src/opencode-api";
import type {
  ConversationLookup,
  LeaseDeps,
  MessageDeliveryRequest,
  OpenCodeSessionLookup,
} from "../src/types";

function agyConv(opts: {
  rootId?: string;
  parentId?: string;
  title?: string;
  runState?: string;
  archived?: boolean;
  omitState?: boolean;
}): ConversationLookup {
  const info: {
    metadata: Record<string, unknown>;
    annotations: Record<string, unknown>;
    state?: Record<string, unknown>;
  } = {
    metadata: { rootConversationId: opts.rootId, parentConversationId: opts.parentId },
    annotations: { title: opts.title, archived: opts.archived },
  };
  if (!opts.omitState) {
    info.state = { runState: opts.runState ?? "RUN_STATE_RUNNING" };
  }
  return { status: "ok", info };
}

function ocSession(opts: {
  id: string;
  parentID?: string;
  title?: string;
  locationDir?: string;
  runState?: string;
  archived?: boolean;
}): OpenCodeSessionLookup {
  return {
    status: "ok",
    info: {
      id: opts.id,
      parentID: opts.parentID,
      title: opts.title ?? opts.id,
      locationDir: opts.locationDir,
      runState: opts.runState ?? "running",
      archived: opts.archived === true,
    },
  };
}

function makeLookup<T extends { status: string }>(
  map: Record<string, T>,
  fallback: T,
): (id: string) => Promise<T> {
  return async (id: string) => map[id] ?? fallback;
}

async function startServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
}

describe("opencode API client", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "browser-lease-oc-api-"));
    chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("resolveOpenCodeEndpoint validates loopback service files and dead PIDs", () => {
    const filePath = path.join(tmpDir, "service.json");
    writeFileSync(
      filePath,
      JSON.stringify({ hostname: "127.0.0.1", port: 49374, password: " pw " }),
    );
    expect(resolveOpenCodeEndpoint({}, filePath, () => true)).toEqual({
      baseUrl: "http://127.0.0.1:49374",
      username: "opencode",
      password: "pw",
    });

    // Non-loopback host rejected
    writeFileSync(
      filePath,
      JSON.stringify({ hostname: "evil.example.com", port: 49374, password: "pw" }),
    );
    expect(resolveOpenCodeEndpoint({}, filePath, () => true)).toBeNull();

    // State file with dead pid skipped
    writeFileSync(
      filePath,
      JSON.stringify({ pid: 999999, url: "http://127.0.0.1:49374", password: "pw" }),
    );
    expect(resolveOpenCodeEndpoint({}, filePath, () => false)).toBeNull();

    // Env override works
    expect(
      resolveOpenCodeEndpoint(
        { OPENCODE_SERVER_URL: "http://localhost:5555", OPENCODE_SERVER_PASSWORD: "secret" },
        path.join(tmpDir, "missing.json"),
        () => true,
      ),
    ).toEqual({ baseUrl: "http://localhost:5555", username: "opencode", password: "secret" });
  });

  test("createOpenCodeSessionLookup authenticates, follows active state, and reaps 404", async () => {
    let authHeader = "";
    let sessionHits = 0;
    const server = await startServer((req, res) => {
      authHeader = String(req.headers.authorization ?? "");
      const url = req.url ?? "";
      if (url === "/api/session/active") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ data: { ses_root: { type: "running" } } }));
        return;
      }
      if (url === "/api/session/ses_root") {
        sessionHits += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              id: "ses_root",
              title: "Root Task",
              location: { directory: "/work/root" },
              time: { created: 1, updated: 2, archived: 0 },
            },
          }),
        );
        return;
      }
      if (url === "/api/session/ses_child") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: { id: "ses_child", parentID: "ses_root", title: "Child" },
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ _tag: "SessionNotFoundError" }));
    });

    try {
      const endpoint = resolveOpenCodeEndpoint(
        { OPENCODE_SERVER_URL: server.baseUrl, OPENCODE_SERVER_PASSWORD: "pw" },
        path.join(tmpDir, "none.json"),
        () => true,
      );
      expect(endpoint).not.toBeNull();
      const lookup = createOpenCodeSessionLookup({
        env: { OPENCODE_SERVER_URL: server.baseUrl, OPENCODE_SERVER_PASSWORD: "pw" },
        serviceInfoPaths: path.join(tmpDir, "none.json"),
        isPidAlive: () => true,
      });
      const root = await lookup("ses_root");
      expect(root).toEqual({
        status: "ok",
        info: {
          id: "ses_root",
          title: "Root Task",
          locationDir: "/work/root",
          runState: "running",
          archived: false,
        },
      });
      expect(authHeader).toBe(`Basic ${Buffer.from("opencode:pw").toString("base64")}`);
      expect((await lookup("ses_missing")).status).toBe("not_found");
      expect(sessionHits).toBe(1);
      // Cached within TTL
      await lookup("ses_root");
      expect(sessionHits).toBe(1);

      const identity = await resolveOpenCodeIdentity(
        "ses_child",
        async (id) => {
          if (id === "ses_child")
            return ocSession({ id: "ses_child", parentID: "ses_root", title: "Child" });
          if (id === "ses_root")
            return ocSession({ id: "ses_root", title: "Root Task", locationDir: "/work/root" });
          return { status: "not_found" };
        },
        {},
      );
      expect(identity.peerKey).toBe("opencode:ses_root");
      expect(identity.rootSessionId).toBe("ses_root");
      expect(identity.parentSessionId).toBe("ses_root");
      expect(identity.title).toBe("Root Task");
      expect(identity.locationDir).toBe("/work/root");
    } finally {
      await closeServer(server.server);
    }
  });

  test("postOpenCodePrompt posts tagged text and parsePeerTarget handles prefixes", async () => {
    let posted: { text?: string; auth?: string; path?: string } = {};
    const server = await startServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { text?: string };
      posted = {
        text: body.text,
        auth: String(req.headers.authorization ?? ""),
        path: req.url,
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true } }));
    });

    try {
      const res = await postOpenCodePrompt("ses_target", "[browser-lease] hi", {
        env: { OPENCODE_SERVER_URL: server.baseUrl, OPENCODE_SERVER_PASSWORD: "pw" },
        serviceInfoPaths: path.join(tmpDir, "none.json"),
        isPidAlive: () => true,
      });
      expect(res.delivered).toBe(true);
      expect(posted.path).toBe("/api/session/ses_target/prompt");
      expect(posted.text).toBe("[browser-lease] hi");
      expect(posted.auth).toBe(`Basic ${Buffer.from("opencode:pw").toString("base64")}`);
    } finally {
      await closeServer(server.server);
    }

    expect(parsePeerTarget("agy:root-a")).toEqual({ agent: "agy", sessionId: "root-a" });
    expect(parsePeerTarget("opencode:ses_123")).toEqual({
      agent: "opencode",
      sessionId: "ses_123",
    });
    expect(parsePeerTarget("ses_abc")).toEqual({ agent: "opencode", sessionId: "ses_abc" });
    expect(parsePeerTarget("root-uuid")).toEqual({ agent: "agy", sessionId: "root-uuid" });
  });
});

describe("cross-agent lease core", () => {
  let tmpDir: string;
  let env: NodeJS.ProcessEnv;
  let nowSec: number;
  let nowMs: number;
  const scriptPath = "/opt/plugins/browser-lease/hooks/browser-lease.mjs";

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "browser-lease-cross-"));
    chmodSync(tmpDir, 0o700);
    env = { BROWSER_LEASE_DIR: tmpDir };
    nowSec = 1_700_000_000;
    nowMs = nowSec * 1000;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function deps(
    options: {
      agy?: Record<string, ConversationLookup>;
      oc?: Record<string, OpenCodeSessionLookup>;
      waitMs?: number;
      deliverMessage?: (request: MessageDeliveryRequest) => Promise<{
        delivered: boolean;
        transport: string;
        detail?: string;
      }>;
      fetchFn?: typeof fetch;
    } = {},
  ): LeaseDeps {
    return {
      env,
      now: () => nowSec,
      nowMs: () => nowMs,
      sleep: async (ms: number) => {
        nowMs += ms;
        nowSec += ms / 1000;
      },
      scriptPath,
      config: { waitMs: options.waitMs ?? 0 },
      lookupConversation: makeLookup(options.agy ?? {}, { status: "unreachable" }),
      lookupOpenCodeSession: makeLookup(options.oc ?? {}, { status: "unreachable" }),
      isPidAlive: () => true,
      deliverMessage: options.deliverMessage,
      fetchFn: options.fetchFn,
    };
  }

  test("agy and opencode exclude each other and handoff promotion carries locationDir", async () => {
    const agy = { "root-a": agyConv({ title: "Antigravity A", runState: "RUN_STATE_RUNNING" }) };
    const oc: Record<string, OpenCodeSessionLookup> = {
      ses_root: ocSession({
        id: "ses_root",
        title: "OpenCode Task",
        locationDir: "/work/oc",
        runState: "running",
      }),
    };

    expect(
      (
        await acquireLease(
          { agent: "agy", sessionId: "root-a", toolName: "mcp_chrome_devtools_list_pages" },
          deps({ agy, oc }),
        )
      ).decision,
    ).toBe("allow");

    const ocDeny = await acquireLease(
      { agent: "opencode", sessionId: "ses_root", toolName: "chrome_list_pages" },
      deps({ agy, oc }),
    );
    expect(ocDeny.decision).toBe("deny");
    expect(ocDeny.reason).toContain("'Antigravity A'");
    expect(ocDeny.reason).toContain("agy:root-a");
    expect(ocDeny.reason).toContain("#1 in line");

    const st = readState(statePaths(env).leasePath);
    expect(st.waiters.length).toBe(1);
    expect(st.waiters[0]?.peerKey).toBe("opencode:ses_root");
    expect(st.waiters[0]?.locationDir).toBe("/work/oc");

    await releaseBySession(
      { agent: "agy", sessionId: "root-a", fullyIdle: true },
      deps({ agy, oc }),
    );
    const afterRelease = readState(statePaths(env).leasePath);
    expect(afterRelease.lease).toBeNull();
    expect(afterRelease.reservation?.peerKey).toBe("opencode:ses_root");
    expect(afterRelease.reservation?.locationDir).toBe("/work/oc");
    expect(afterRelease.reservation?.grantedByPeerKey).toBe("agy:root-a");

    const ocAllow = await acquireLease(
      { agent: "opencode", sessionId: "ses_root", toolName: "chrome_list_pages" },
      deps({ agy, oc }),
    );
    expect(ocAllow).toEqual({ decision: "allow" });
    const held = readState(statePaths(env).leasePath).lease;
    expect(held?.agent).toBe("opencode");
    expect(held?.peerKey).toBe("opencode:ses_root");
    expect(held?.locationDir).toBe("/work/oc");

    const agyDeny = await acquireLease(
      { agent: "agy", sessionId: "root-a", toolName: "mcp_chrome_devtools_list_pages" },
      deps({ agy, oc }),
    );
    expect(agyDeny.decision).toBe("deny");
    expect(agyDeny.reason).toContain("opencode:ses_root");
  });

  test("idle opencode active lease is reaped, but idle opencode waiters survive", async () => {
    const agy = {
      "root-a": agyConv({ title: "Holder A", runState: "RUN_STATE_RUNNING" }),
      "root-b": agyConv({ title: "Waiter B", runState: "RUN_STATE_RUNNING" }),
    };
    const oc: Record<string, OpenCodeSessionLookup> = {
      ses_a: ocSession({ id: "ses_a", title: "OC Holder", runState: "running" }),
      ses_b: ocSession({ id: "ses_b", title: "OC Waiter", runState: "idle" }),
    };

    expect(
      (
        await acquireLease(
          { agent: "opencode", sessionId: "ses_a", toolName: "chrome_list_pages" },
          deps({ agy, oc }),
        )
      ).decision,
    ).toBe("allow");
    // OC waiter idle stands by without being pruned.
    const denied = await acquireLease(
      { agent: "opencode", sessionId: "ses_b", toolName: "chrome_list_pages" },
      deps({ agy, oc }),
    );
    expect(denied.decision).toBe("deny");
    const statusWhileIdleWaiter = await handleStatus(deps({ agy, oc }));
    expect(statusWhileIdleWaiter.lease?.peerKey).toBe("opencode:ses_a");
    expect(statusWhileIdleWaiter.waiters.map((w) => w.peerKey)).toEqual(["opencode:ses_b"]);

    // Holder session finishes -> runState idle -> active lease reaped and waiter promoted.
    oc.ses_a = ocSession({ id: "ses_a", title: "OC Holder", runState: "idle" });
    const statusAfterIdle = await handleStatus(deps({ agy, oc }));
    expect(statusAfterIdle.lease).toBeNull();
    expect(statusAfterIdle.reservation?.peerKey).toBe("opencode:ses_b");
  });

  test("opencode subagents: parent-to-child takeover and same-root sibling denial", async () => {
    const oc: Record<string, OpenCodeSessionLookup> = {
      ses_root: ocSession({ id: "ses_root", title: "Parent", runState: "running" }),
      ses_child1: ocSession({
        id: "ses_child1",
        parentID: "ses_root",
        title: "Child 1",
        runState: "running",
      }),
      ses_child2: ocSession({
        id: "ses_child2",
        parentID: "ses_root",
        title: "Child 2",
        runState: "running",
      }),
    };

    expect(
      (
        await acquireLease(
          { agent: "opencode", sessionId: "ses_root", toolName: "chrome_list_pages" },
          deps({ oc }),
        )
      ).decision,
    ).toBe("allow");
    expect(
      (
        await acquireLease(
          { agent: "opencode", sessionId: "ses_child1", toolName: "chrome_click" },
          deps({ oc }),
        )
      ).decision,
    ).toBe("allow");
    expect(readState(statePaths(env).leasePath).lease?.sessionId).toBe("ses_child1");
    expect(readState(statePaths(env).leasePath).lease?.rootSessionId).toBe("ses_root");

    const sibling = await acquireLease(
      { agent: "opencode", sessionId: "ses_child2", toolName: "chrome_click" },
      deps({ oc }),
    );
    expect(sibling.decision).toBe("deny");
    expect(sibling.reason).toContain("ses_child1");
    expect(sibling.reason).toContain("Serialize browser subagents");
    expect(readState(statePaths(env).leasePath).waiters).toEqual([]);
  });

  test("handleRenew extends opencode lease TTL only for the owning session", async () => {
    const oc = { ses_a: ocSession({ id: "ses_a", title: "OC A", runState: "running" }) };
    await acquireLease(
      { agent: "opencode", sessionId: "ses_a", toolName: "chrome_list_pages" },
      deps({ oc }),
    );
    const { leasePath } = statePaths(env);
    const acquired = readState(leasePath).lease;
    expect(acquired?.expiresAt).toBe(nowSec + 300);

    nowSec += 40;
    nowMs += 40_000;
    expect(
      (
        await handleRenew(
          { agent: "opencode", sessionId: "ses_a", toolName: "chrome_take_snapshot" },
          deps({ oc }),
        )
      ).renewed,
    ).toBe(true);
    const renewed = readState(leasePath).lease;
    expect(renewed?.acquiredAt).toBe(acquired?.acquiredAt);
    expect(renewed?.renewedAt).toBe(nowSec);
    expect(renewed?.expiresAt).toBe(nowSec + 300);
    expect(renewed?.lastTool).toBe("chrome_take_snapshot");

    expect(
      (
        await handleRenew(
          { agent: "opencode", sessionId: "ses_other", toolName: "chrome_click" },
          deps({ oc }),
        )
      ).renewed,
    ).toBe(false);
  });

  test("handleStop releases agy root lease; opencode releaseBySession leaves others untouched", async () => {
    const agy = { "root-a": agyConv({ title: "A", runState: "RUN_STATE_RUNNING" }) };
    const oc = { ses_a: ocSession({ id: "ses_a", title: "OC A", runState: "running" }) };
    await acquireLease(
      { agent: "opencode", sessionId: "ses_a", toolName: "chrome_list_pages" },
      deps({ agy, oc }),
    );
    await handleStop({ conversationId: "root-a", fullyIdle: true }, deps({ agy, oc }));
    expect(readState(statePaths(env).leasePath).lease?.peerKey).toBe("opencode:ses_a");
    await releaseBySession(
      { agent: "opencode", sessionId: "ses_other", fullyIdle: true },
      deps({ agy, oc }),
    );
    expect(readState(statePaths(env).leasePath).lease?.peerKey).toBe("opencode:ses_a");
    await releaseBySession(
      { agent: "opencode", sessionId: "ses_a", fullyIdle: true },
      deps({ agy, oc }),
    );
    expect(readState(statePaths(env).leasePath).lease).toBeNull();
  });
});

describe("cross-agent messaging guardrails", () => {
  let tmpDir: string;
  let env: NodeJS.ProcessEnv;
  let nowSec: number;
  let nowMs: number;
  const scriptPath = "/opt/plugins/browser-lease/hooks/browser-lease.mjs";

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "browser-lease-msg-"));
    chmodSync(tmpDir, 0o700);
    env = { BROWSER_LEASE_DIR: tmpDir };
    nowSec = 1_700_000_000;
    nowMs = nowSec * 1000;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeDeps(
    deliveries: MessageDeliveryRequest[],
    deliver: (
      req: MessageDeliveryRequest,
    ) => Promise<{ delivered: boolean; transport: string; detail?: string }> = async () => ({
      delivered: true,
      transport: "mock",
    }),
    extraEnv: NodeJS.ProcessEnv = {},
  ): LeaseDeps {
    const agy = {
      "root-a": agyConv({ title: "Holder A", runState: "RUN_STATE_RUNNING" }),
      "root-z": agyConv({ title: "Unrelated Z", runState: "RUN_STATE_RUNNING" }),
    };
    const oc = {
      ses_b: ocSession({
        id: "ses_b",
        title: "Waiter B",
        locationDir: "/work/b",
        runState: "idle",
      }),
      ses_c: ocSession({
        id: "ses_c",
        title: "Waiter C",
        locationDir: "/work/c",
        runState: "idle",
      }),
    };
    return {
      env: { ...env, ...extraEnv },
      now: () => nowSec,
      nowMs: () => nowMs,
      sleep: async (ms: number) => {
        nowMs += ms;
        nowSec += ms / 1000;
      },
      scriptPath,
      config: { waitMs: 0 },
      lookupConversation: async (id) =>
        (agy as Record<string, ConversationLookup>)[id] ?? { status: "unreachable" },
      lookupOpenCodeSession: async (id) =>
        (oc as Record<string, OpenCodeSessionLookup>)[id] ?? { status: "unreachable" },
      isPidAlive: () => true,
      deliverMessage: async (req) => {
        deliveries.push(req);
        return deliver(req);
      },
    };
  }

  async function setupContention(deliveries: MessageDeliveryRequest[]) {
    await acquireLease(
      { agent: "agy", sessionId: "root-a", toolName: "mcp_chrome_devtools_list_pages" },
      makeDeps(deliveries),
    );
    await acquireLease(
      { agent: "opencode", sessionId: "ses_b", toolName: "chrome_list_pages" },
      makeDeps(deliveries),
    );
    await acquireLease(
      { agent: "opencode", sessionId: "ses_c", toolName: "chrome_list_pages" },
      makeDeps(deliveries),
    );
  }

  test("allows holder/queue peers, tags text, rate limits, and guards replies", async () => {
    const deliveries: MessageDeliveryRequest[] = [];
    await setupContention(deliveries);

    const sent = await handleMessage(
      {
        target: "agy:root-a",
        from: "opencode:ses_b",
        text: "Need Chrome for a 30s booking check",
        kind: "request",
      },
      makeDeps(deliveries),
    );
    expect(sent.delivered).toBe(true);
    expect(sent.transport).toBe("mock");
    expect(deliveries.length).toBe(1);
    expect(deliveries[0]?.text).toBe(
      "[browser-lease from=opencode:ses_b kind=request] Need Chrome for a 30s booking check",
    );
    expect(deliveries[0]?.target.agent).toBe("agy");
    expect(deliveries[0]?.target.sessionId).toBe("root-a");

    // Rate limit same direction within cooldown (15s)
    await expect(
      handleMessage(
        { target: "agy:root-a", from: "opencode:ses_b", text: "Ping again" },
        makeDeps(deliveries),
      ),
    ).rejects.toThrow(/Message rate limit/);

    // After cooldown, holder can reply once
    nowSec += 16;
    nowMs += 16_000;
    const reply = await handleMessage(
      { target: "opencode:ses_b", from: "agy:root-a", text: "Give me 45s", kind: "reply" },
      makeDeps(deliveries),
    );
    expect(reply.delivered).toBe(true);
    expect(deliveries[1]?.kind).toBe("reply");

    // Second reply in same cycle blocked by loop guard
    nowSec += 16;
    nowMs += 16_000;
    await expect(
      handleMessage(
        { target: "opencode:ses_b", from: "agy:root-a", text: "Still there?", kind: "reply" },
        makeDeps(deliveries),
      ),
    ).rejects.toThrow(/Reply loop guard/);

    // A queued peer cannot reply without an inbound request
    await expect(
      handleMessage(
        { target: "agy:root-a", from: "opencode:ses_c", text: "unprompted reply", kind: "reply" },
        makeDeps(deliveries),
      ),
    ).rejects.toThrow(/Reply loop guard/);
  });

  test("rejects unrelated peers, self messages, and overlong text", async () => {
    const deliveries: MessageDeliveryRequest[] = [];
    await setupContention(deliveries);

    await expect(
      handleMessage(
        { target: "agy:root-z", from: "opencode:ses_b", text: "hello" },
        makeDeps(deliveries),
      ),
    ).rejects.toThrow(/not the current lease holder, reservation owner, or a queued peer/);

    await expect(
      handleMessage(
        { target: "opencode:ses_b", from: "opencode:ses_b", text: "self" },
        makeDeps(deliveries),
      ),
    ).rejects.toThrow(/your own peer key/);

    await expect(
      handleMessage(
        { target: "agy:root-a", from: "opencode:ses_b", text: "X".repeat(401) },
        makeDeps(deliveries),
      ),
    ).rejects.toThrow(/exceeds 400 characters/);

    expect(readState(statePaths(env).leasePath).messageLog).toEqual([]);
  });

  test("failed delivery rolls back message log entry so retry is allowed", async () => {
    const deliveries: MessageDeliveryRequest[] = [];
    await setupContention(deliveries);

    const failed = await handleMessage(
      { target: "agy:root-a", from: "opencode:ses_b", text: "first attempt" },
      makeDeps(deliveries, async () => ({
        delivered: false,
        transport: "mock-fail",
        detail: "offline",
      })),
    );
    expect(failed.delivered).toBe(false);
    expect(failed.transport).toBe("mock-fail");
    expect(readState(statePaths(env).leasePath).messageLog).toEqual([]);

    const retry = await handleMessage(
      { target: "agy:root-a", from: "opencode:ses_b", text: "second attempt" },
      makeDeps(deliveries),
    );
    expect(retry.delivered).toBe(true);
    expect(deliveries.length).toBe(2);
  });

  test("handoff with notify reserves target and sends tagged handoff message", async () => {
    const deliveries: MessageDeliveryRequest[] = [];
    await setupContention(deliveries);

    const res = await handleHandoff(
      "opencode:ses_b",
      { from: "agy:root-a", notify: true },
      makeDeps(deliveries),
    );
    expect(res.reservedFor.peerKey).toBe("opencode:ses_b");
    expect(res.notifyRecipient).toBe("opencode:ses_b");
    expect(deliveries.length).toBe(1);
    expect(deliveries[0]?.kind).toBe("handoff");
    expect(deliveries[0]?.fromPeerKey).toBe("agy:root-a");
    expect(deliveries[0]?.text).toContain("[browser-lease from=agy:root-a kind=handoff]");
  });

  test("default agy delivery spawns valid print-mode flags without --server", async () => {
    const deliveries: MessageDeliveryRequest[] = [];
    await setupContention(deliveries);
    const binDir = mkdtempSync(path.join(os.tmpdir(), "browser-lease-agy-bin-"));
    const logPath = path.join(binDir, "args.log");
    const fakeAgy = path.join(binDir, "agy");
    writeFileSync(fakeAgy, `#!/bin/sh\nprintf '%s\\n' "$@" > "${logPath}"\n`, "utf8");
    chmodSync(fakeAgy, 0o755);
    const originalPath = process.env.PATH ?? "";
    process.env.PATH = `${binDir}:${originalPath}`;
    try {
      const depsNoDeliver = makeDeps(deliveries);
      delete depsNoDeliver.deliverMessage;
      const sent = await handleMessage(
        { target: "agy:root-a", from: "opencode:ses_b", text: "smoke wake", kind: "request" },
        depsNoDeliver,
      );
      expect(sent.delivered).toBe(true);
      expect(sent.transport).toBe("agy-cli-detached");
      for (let i = 0; i < 100 && !existsSync(logPath); i++) {
        await Bun.sleep(10);
      }
      const args = readFileSync(logPath, "utf8").trim().split("\n");
      expect(args).toContain("--conversation");
      expect(args).toContain("root-a");
      expect(args).toContain("--disable-slash-commands");
      expect(args).toContain("--print-timeout");
      expect(args).toContain("60s");
      expect(args).not.toContain("--server");
      expect(args.join(" ")).toContain(
        "[browser-lease from=opencode:ses_b kind=request] smoke wake",
      );
    } finally {
      process.env.PATH = originalPath;
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test("default opencode delivery posts prompt to loopback API", async () => {
    const deliveries: MessageDeliveryRequest[] = [];
    let receivedText = "";
    const server = await startServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { text?: string };
      receivedText = body.text ?? "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { ok: true } }));
    });
    try {
      await setupContention(deliveries);
      // Caller opencode ses_c sends a request to holder agy root-a? Use opencode target ses_b from holder
      // so default delivery uses opencode-api transport instead of mock.
      const depsNoDeliver = makeDeps(deliveries);
      delete depsNoDeliver.deliverMessage;
      const msgDeps: LeaseDeps = {
        ...depsNoDeliver,
        env: {
          ...env,
          OPENCODE_SERVER_URL: server.baseUrl,
          OPENCODE_SERVER_PASSWORD: "pw",
        },
      };
      const sent = await handleMessage(
        { target: "opencode:ses_b", from: "agy:root-a", text: "handoff ping", kind: "handoff" },
        msgDeps,
      );
      expect(sent.delivered).toBe(true);
      expect(sent.transport).toBe("opencode-api");
      expect(receivedText).toBe("[browser-lease from=agy:root-a kind=handoff] handoff ping");
    } finally {
      await closeServer(server.server);
    }
  });
});
