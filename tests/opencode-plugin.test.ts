import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireLease } from "../src/lease";
import { readState, statePaths } from "../src/lock";
import { createBrowserLeasePlugin } from "../src/opencode";
import type { LeaseDeps } from "../src/types";

class EventQueue<T> {
  private items: T[] = [];
  private waiter: ((result: IteratorResult<T>) => void) | null = null;
  private closed = false;

  push(item: T) {
    if (this.closed) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close() {
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: undefined, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift() as T;
        continue;
      }
      if (this.closed) {
        return;
      }
      const next = await new Promise<IteratorResult<T>>((resolve) => {
        this.waiter = resolve;
      });
      if (next.done) {
        return;
      }
      yield next.value;
    }
  }
}

interface MockSession {
  id: string;
  parentID?: string;
  title?: string;
  location: { directory: string };
  time: { created: number; updated: number; busy?: number; idle?: number; archived?: number };
}

interface MockTool {
  name: string;
  description: string;
  input: unknown;
  options?: { namespace?: string; codemode?: boolean };
  execute: (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>;
}

function makeMockCtx(options: {
  tools?: Record<string, unknown>;
  locationDir?: string;
  sessions?: Record<string, MockSession>;
}) {
  const locationDir = options.locationDir ?? "/work/oc";
  const sessions: Record<string, MockSession> = options.sessions ?? {
    ses_root: {
      id: "ses_root",
      title: "OpenCode Root",
      location: { directory: locationDir },
      time: { created: 1, updated: 2, busy: 20, idle: 10 },
    },
    ses_other: {
      id: "ses_other",
      title: "OpenCode Other",
      location: { directory: locationDir },
      time: { created: 1, updated: 2, busy: 20, idle: 10 },
    },
  };
  const hooks = new Map<string, Array<(event: unknown) => Promise<void> | void>>();
  const tools = new Map<string, MockTool>();
  const namespaces: Array<{ name: string; description: string }> = [];
  const skills: Array<Record<string, unknown>> = [];
  const prompts: Array<{ sessionID: string; text: string }> = [];
  const disposed: string[] = [];
  const events = new EventQueue<Record<string, unknown>>();
  let subscribeSignal: AbortSignal | undefined;

  const toolEditor = {
    list: () => [...tools.values()],
    get: (id: string) => tools.get(id),
    namespace: (ns: { name: string; description: string }) => namespaces.push(ns),
    add: (tool: MockTool) => {
      const ns = tool.options?.namespace;
      const key = ns ? `${ns}_${tool.name}` : tool.name;
      tools.set(key, tool);
    },
    update: () => {},
    remove: (id: string) => {
      tools.delete(id);
    },
  };

  const skillEditor = {
    list: () => skills,
    get: (id: string) => skills.find((s) => s.id === id),
    add: (skill: Record<string, unknown>) => skills.push(skill),
    update: () => {},
    remove: () => {},
  };

  const ctx = {
    location: {
      directory: locationDir,
      project: { id: "p", directory: locationDir, canonical: locationDir },
    },
    options: options.tools ?? {},
    tool: {
      hook: async (name: string, callback: (event: unknown) => Promise<void> | void) => {
        const list = hooks.get(name) ?? [];
        list.push(callback);
        hooks.set(name, list);
        return { dispose: async () => disposed.push(`hook:${name}`) };
      },
      transform: async (callback: (editor: typeof toolEditor) => void) => {
        callback(toolEditor);
        return { dispose: async () => disposed.push("tool-transform") };
      },
    },
    skill: {
      transform: async (callback: (editor: typeof skillEditor) => void) => {
        callback(skillEditor);
        return { dispose: async () => disposed.push("skill-transform") };
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = sessions[sessionID];
        if (!info) {
          throw new Error(`Session not found: ${sessionID}`);
        }
        return info;
      },
      prompt: async (input: { sessionID: string; text: string }) => {
        prompts.push(input);
        return { id: "inbox" };
      },
    },
    event: {
      subscribe: (opts?: { types?: string[]; signal?: AbortSignal }) => {
        subscribeSignal = opts?.signal;
        opts?.signal?.addEventListener("abort", () => events.close());
        return events;
      },
    },
  };

  return {
    ctx: ctx as unknown as Parameters<ReturnType<typeof createBrowserLeasePlugin>["setup"]>[0],
    hooks,
    tools,
    namespaces,
    skills,
    prompts,
    disposed,
    events,
    getSignal: () => subscribeSignal,
    sessions,
  };
}

async function waitFor(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition");
}

describe("OpenCode browser-lease plugin", () => {
  let tmpDir: string;
  let env: NodeJS.ProcessEnv;
  let nowSec: number;
  let nowMs: number;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "browser-lease-oc-plugin-"));
    chmodSync(tmpDir, 0o700);
    env = { BROWSER_LEASE_DIR: tmpDir };
    nowSec = 1_700_000_000;
    nowMs = nowSec * 1000;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function pluginDeps(extra: Partial<LeaseDeps> = {}): Partial<LeaseDeps> {
    return {
      env,
      now: () => nowSec,
      nowMs: () => nowMs,
      sleep: async (ms: number) => {
        nowMs += ms;
        nowSec += ms / 1000;
      },
      scriptPath: "/opt/plugins/browser-lease/hooks/browser-lease.mjs",
      config: { waitMs: 0 },
      lookupConversation: async () => ({ status: "unreachable" }),
      isPidAlive: () => true,
      ...extra,
    };
  }

  test("execute.before acquires for chrome tools, ignores others; execute.after renews", async () => {
    const mock = makeMockCtx({});
    const plugin = createBrowserLeasePlugin({ deps: pluginDeps() });
    const cleanup = await plugin.setup(mock.ctx);
    const before = mock.hooks.get("execute.before")?.[0];
    const after = mock.hooks.get("execute.after")?.[0];
    expect(before).toBeDefined();
    expect(after).toBeDefined();

    await before?.({ tool: "read", sessionID: "ses_root", codemode: false });
    expect(readState(statePaths(env).leasePath).lease).toBeNull();

    await before?.({ tool: "chrome_list_pages", sessionID: "ses_root", codemode: true });
    const lease = readState(statePaths(env).leasePath).lease;
    expect(lease?.agent).toBe("opencode");
    expect(lease?.peerKey).toBe("opencode:ses_root");
    expect(lease?.locationDir).toBe("/work/oc");

    nowSec += 30;
    nowMs += 30_000;
    await after?.({ tool: "chrome_take_snapshot", sessionID: "ses_root", codemode: true });
    const renewed = readState(statePaths(env).leasePath).lease;
    expect(renewed?.renewedAt).toBe(nowSec);
    expect(renewed?.expiresAt).toBe(nowSec + 300);
    expect(renewed?.lastTool).toBe("chrome_take_snapshot");

    await cleanup?.();
  });

  test("execute.before denies with Tool.Error details when another agent holds Chrome", async () => {
    const agyDeps: LeaseDeps = {
      ...pluginDeps(),
      lookupOpenCodeSession: async () => ({ status: "unreachable" }),
      lookupConversation: async (id) =>
        id === "root-a"
          ? {
              status: "ok",
              info: {
                metadata: { rootConversationId: "root-a" },
                annotations: { title: "Agy Holder" },
                state: { runState: "RUN_STATE_RUNNING" },
              },
            }
          : { status: "unreachable" },
    };
    await acquireLease(
      { agent: "agy", sessionId: "root-a", toolName: "mcp_chrome_devtools_list_pages" },
      agyDeps,
    );

    const mock = makeMockCtx({});
    const plugin = createBrowserLeasePlugin({ deps: pluginDeps() });
    const cleanup = await plugin.setup(mock.ctx);
    const before = mock.hooks.get("execute.before")?.[0];
    let thrown: unknown;
    try {
      await before?.({ tool: "chrome_list_pages", sessionID: "ses_root", codemode: true });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(String((thrown as Error).message)).toContain("Agy Holder");
    expect(String((thrown as Error).message)).toContain("agy:root-a");

    const state = readState(statePaths(env).leasePath);
    expect(state.lease?.peerKey).toBe("agy:root-a");
    expect(state.waiters.map((w) => w.peerKey)).toContain("opencode:ses_root");
    await cleanup?.();
  });

  test("session.idle releases only for matching location and cleanup aborts", async () => {
    const mock = makeMockCtx({});
    const plugin = createBrowserLeasePlugin({ deps: pluginDeps() });
    const cleanup = await plugin.setup(mock.ctx);
    const before = mock.hooks.get("execute.before")?.[0];
    await before?.({ tool: "chrome_list_pages", sessionID: "ses_root", codemode: true });
    expect(readState(statePaths(env).leasePath).lease?.peerKey).toBe("opencode:ses_root");

    mock.events.push({
      type: "session.idle",
      location: { directory: "/other/project" },
      data: { sessionID: "ses_root" },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(readState(statePaths(env).leasePath).lease?.peerKey).toBe("opencode:ses_root");

    mock.events.push({
      type: "session.idle",
      location: { directory: "/work/oc" },
      data: { sessionID: "ses_root" },
    });
    await waitFor(() => readState(statePaths(env).leasePath).lease === null);

    await cleanup?.();
    expect(mock.getSignal()?.aborted).toBe(true);
    expect(mock.disposed.length).toBeGreaterThanOrEqual(4);
  });

  test("registers native browser_lease tools and skill with end-to-end coordination", async () => {
    const mock = makeMockCtx({});
    const plugin = createBrowserLeasePlugin({ deps: pluginDeps() });
    const cleanup = await plugin.setup(mock.ctx);

    expect(mock.namespaces.some((n) => n.name === "browser_lease")).toBe(true);
    for (const name of ["status", "handoff", "yield", "release", "enqueue", "message"]) {
      expect(mock.tools.has(`browser_lease_${name}`)).toBe(true);
    }
    expect(mock.skills.some((s) => s.id === "browser-lease")).toBe(true);
    expect(String(mock.skills[0]?.content ?? "")).toContain("browser-lease");

    const before = mock.hooks.get("execute.before")?.[0];
    await before?.({ tool: "chrome_list_pages", sessionID: "ses_root", codemode: true });

    const statusTool = mock.tools.get("browser_lease_status");
    const statusOut = await statusTool?.execute({}, { sessionID: "ses_root" });
    const statusJson = JSON.parse(statusOut?.content ?? "{}") as { lease?: { peerKey?: string } };
    expect(statusJson.lease?.peerKey).toBe("opencode:ses_root");

    const enqueueTool = mock.tools.get("browser_lease_enqueue");
    const enqueueOut = await enqueueTool?.execute(
      { note: "booking check" },
      { sessionID: "ses_other" },
    );
    const enqueueJson = JSON.parse(enqueueOut?.content ?? "{}") as { position?: number };
    expect(enqueueJson.position).toBe(1);

    const handoffTool = mock.tools.get("browser_lease_handoff");
    const handoffOut = await handoffTool?.execute(
      { target: "opencode:ses_other", graceSeconds: 30 },
      { sessionID: "ses_root" },
    );
    const handoffJson = JSON.parse(handoffOut?.content ?? "{}") as {
      reservedFor?: { peerKey?: string };
    };
    expect(handoffJson.reservedFor?.peerKey).toBe("opencode:ses_other");

    const messageTool = mock.tools.get("browser_lease_message");
    const messageOut = await messageTool?.execute(
      { target: "opencode:ses_other", text: "Chrome ready", kind: "handoff" },
      { sessionID: "ses_root" },
    );
    const messageJson = JSON.parse(messageOut?.content ?? "{}") as {
      delivered?: boolean;
      transport?: string;
    };
    expect(messageJson.delivered).toBe(true);
    expect(messageJson.transport).toBe("opencode-session-prompt");
    expect(mock.prompts[0]?.sessionID).toBe("ses_other");
    expect(mock.prompts[0]?.text).toBe(
      "[browser-lease from=opencode:ses_root kind=handoff] Chrome ready",
    );

    // ses_other claims the reservation, then releases cleanly.
    await before?.({ tool: "chrome_list_pages", sessionID: "ses_other", codemode: true });
    expect(readState(statePaths(env).leasePath).lease?.peerKey).toBe("opencode:ses_other");
    const releaseTool = mock.tools.get("browser_lease_release");
    const releaseOut = await releaseTool?.execute({}, { sessionID: "ses_other" });
    const releaseJson = JSON.parse(releaseOut?.content ?? "{}") as { released?: boolean };
    expect(releaseJson.released).toBe(true);
    expect(readState(statePaths(env).leasePath).lease).toBeNull();

    await cleanup?.();
  });
});
