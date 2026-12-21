import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  handleEnqueue,
  handleHandoff,
  handlePre,
  handleRelease,
  handleStatus,
  handleStop,
  handleYield,
} from "../src/lease";
import { readState, statePaths, withFileLock } from "../src/lock";
import type { ConversationInfo, ConversationLookup } from "../src/types";

function makeLookup(
  map: Record<string, ConversationLookup>,
): (id: string) => Promise<ConversationLookup> {
  return async (id: string) => map[id] ?? { status: "unreachable" };
}

function okConv(opts: {
  rootId?: string;
  parentId?: string;
  title?: string;
  runState?: string;
  archived?: boolean;
}): ConversationLookup {
  const info: ConversationInfo = {
    metadata: {
      rootConversationId: opts.rootId,
      parentConversationId: opts.parentId,
    },
    annotations: {
      title: opts.title,
      archived: opts.archived,
    },
    state: {
      runState: opts.runState ?? "RUN_STATE_RUNNING",
    },
  };
  return { status: "ok", info };
}

describe("browser-lease", () => {
  let tmpDir: string;
  let env: NodeJS.ProcessEnv;
  let nowSec: number;
  let nowMs: number;
  const scriptPath = "/opt/plugins/browser-lease/hooks/browser-lease.mjs";

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "agy-browser-lease-test-"));
    env = { AGY_BROWSER_LEASE_DIR: tmpDir };
    nowSec = 1_700_000_000;
    nowMs = nowSec * 1000;
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function baseDeps(lookupMap: Record<string, ConversationLookup> = {}, waitMs = 0) {
    return {
      env,
      now: () => nowSec,
      nowMs: () => nowMs,
      sleep: async (ms: number) => {
        nowMs += ms;
        nowSec += ms / 1000;
      },
      scriptPath,
      config: { waitMs },
      lookupConversation: makeLookup(lookupMap),
      isPidAlive: () => true,
    };
  }

  test("ignores non-chrome-devtools tools and acquires/renews/releases on Stop", async () => {
    const convs = {
      "root-a": okConv({ title: "Thread A", runState: "RUN_STATE_RUNNING" }),
    };

    const ignored = await handlePre(
      { toolCall: { name: "read_file" }, conversationId: "root-a" },
      baseDeps(convs),
    );
    expect(ignored).toEqual({});

    const first = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
      baseDeps(convs),
    );
    expect(first).toEqual({ decision: "allow" });

    const { leasePath } = statePaths(env);
    const acquiredAt = readState(leasePath).lease?.acquiredAt;
    expect(acquiredAt).toBe(nowSec);

    nowSec += 30;
    nowMs += 30_000;
    const renewed = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_take_snapshot" }, conversationId: "root-a" },
      baseDeps(convs),
    );
    expect(renewed).toEqual({ decision: "allow" });
    const afterRenew = readState(leasePath).lease;
    expect(afterRenew?.acquiredAt).toBe(acquiredAt);
    expect(afterRenew?.renewedAt).toBe(nowSec);
    expect(afterRenew?.lastTool).toBe("mcp_chrome_devtools_take_snapshot");

    // fullyIdle=false must keep lease held
    await handleStop({ conversationId: "root-a", fullyIdle: false }, baseDeps(convs));
    expect(readState(leasePath).lease?.conversationId).toBe("root-a");

    // fullyIdle=true releases lease
    await handleStop({ conversationId: "root-a", fullyIdle: true }, baseDeps(convs));
    expect(readState(leasePath).lease).toBeNull();
  });

  test("blocks same-root sibling subagent without self-enqueueing, allows parent-to-child takeover", async () => {
    const convs = {
      "root-a": okConv({ title: "Parent A", runState: "RUN_STATE_RUNNING" }),
      "sub-a1": okConv({
        rootId: "root-a",
        parentId: "root-a",
        title: "Sub A1",
        runState: "RUN_STATE_RUNNING",
      }),
      "sub-a2": okConv({
        rootId: "root-a",
        parentId: "root-a",
        title: "Sub A2",
        runState: "RUN_STATE_RUNNING",
      }),
    };

    // Parent acquires directly, then spawns sub-a1 -> takeover allowed
    expect(
      await handlePre(
        { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
        baseDeps(convs),
      ),
    ).toEqual({ decision: "allow" });

    expect(
      await handlePre(
        { toolCall: { name: "mcp_chrome_devtools_navigate_page" }, conversationId: "sub-a1" },
        baseDeps(convs),
      ),
    ).toEqual({ decision: "allow" });

    const { leasePath } = statePaths(env);
    expect(readState(leasePath).lease?.conversationId).toBe("sub-a1");

    // Sibling sub-a2 tries concurrently -> denied and NOT added to waiters
    const denied = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_click" }, conversationId: "sub-a2" },
      baseDeps(convs),
    );
    expect(denied.decision).toBe("deny");
    expect(denied.reason).toContain("sub-a1");
    expect(denied.reason).toContain("Serialize browser subagents");
    expect(readState(leasePath).waiters).toEqual([]);
  });

  test("bounded wait releases file lock while sleeping and acquires when holder stops mid-wait", async () => {
    const convs = {
      "root-a": okConv({ title: "Holder A", runState: "RUN_STATE_RUNNING" }),
      "root-b": okConv({ title: "Waiter B", runState: "RUN_STATE_RUNNING" }),
    };

    expect(
      await handlePre(
        { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
        baseDeps(convs, 0),
      ),
    ).toEqual({ decision: "allow" });

    let sleepCalls = 0;
    const waitResult = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-b" },
      {
        env,
        now: () => nowSec,
        nowMs: () => nowMs,
        scriptPath,
        config: { waitMs: 2000, pollIntervalMs: 250 },
        lookupConversation: makeLookup(convs),
        isPidAlive: () => true,
        sleep: async (ms: number) => {
          sleepCalls += 1;
          nowMs += ms;
          nowSec += ms / 1000;
          if (sleepCalls === 1) {
            // Proves file lock is NOT held while handlePre sleeps.
            await handleStop({ conversationId: "root-a", fullyIdle: true }, baseDeps(convs, 0));
          }
        },
      },
    );

    expect(sleepCalls).toBe(1);
    expect(waitResult).toEqual({ decision: "allow" });
    expect(readState(statePaths(env).leasePath).lease?.rootConversationId).toBe("root-b");
  });

  test("waiter queue orders #1 and #2 and includes peers ahead in denial message", async () => {
    const convs = {
      "root-a": okConv({ title: "Alpha", runState: "RUN_STATE_RUNNING" }),
      "root-b": okConv({ title: "Beta", runState: "RUN_STATE_RUNNING" }),
      "root-c": okConv({ title: "Gamma", runState: "RUN_STATE_RUNNING" }),
    };

    expect(
      await handlePre(
        { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
        baseDeps(convs),
      ),
    ).toEqual({ decision: "allow" });

    nowSec += 1;
    nowMs += 1000;
    const denyB = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-b" },
      baseDeps(convs),
    );
    expect(denyB.decision).toBe("deny");
    expect(denyB.reason).toContain("#1 in line");
    expect(denyB.reason).toContain("recipient 'root-a'");
    expect(denyB.reason).toContain(scriptPath);

    nowSec += 1;
    nowMs += 1000;
    const denyC = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-c" },
      baseDeps(convs),
    );
    expect(denyC.decision).toBe("deny");
    expect(denyC.reason).toContain("#2 in line");
    expect(denyC.reason).toContain("#1 'Beta' (conversation://root-b)");
    expect(denyC.reason).toContain("send_message to 'root-b'");
    expect(readState(statePaths(env).leasePath).waiters.map((w) => w.rootConversationId)).toEqual([
      "root-b",
      "root-c",
    ]);
  });

  test("waiters survive RUN_STATE_IDLE while idle active holder is reaped immediately", async () => {
    const convs = {
      "root-a": okConv({ title: "Alpha", runState: "RUN_STATE_RUNNING" }),
      "root-b": okConv({ title: "Beta", runState: "RUN_STATE_IDLE" }),
      "root-c": okConv({ title: "Gamma", runState: "RUN_STATE_RUNNING" }),
    };

    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
      baseDeps(convs),
    );
    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-b" },
      baseDeps(convs),
    );

    // Alpha crashes / goes idle; Beta is intentionally idle awaiting ping.
    convs["root-a"] = okConv({ title: "Alpha", runState: "RUN_STATE_IDLE" });
    const status = await handleStatus(baseDeps(convs));
    expect(status.lease).toBeNull();
    expect(status.waiters.map((w) => w.rootConversationId)).toEqual(["root-b"]);
    expect(status.reservation?.rootConversationId).toBe("root-b");

    // Gamma tries to barge in while Beta holds reservation -> denied
    const denyC = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-c" },
      baseDeps(convs),
    );
    expect(denyC.decision).toBe("deny");
    expect(denyC.reason).toContain("reserved for 'Beta'");
  });

  test("Stop promotes waiter #1 to reservation, fresh subagent claims it, expired reservation frees for C", async () => {
    const convs: Record<string, ConversationLookup> = {
      "root-a": okConv({ title: "Alpha", runState: "RUN_STATE_RUNNING" }),
      "root-b": okConv({ title: "Beta", runState: "RUN_STATE_IDLE" }),
      "sub-b2": okConv({
        rootId: "root-b",
        parentId: "root-b",
        title: "Beta Sub 2",
        runState: "RUN_STATE_RUNNING",
      }),
      "root-c": okConv({ title: "Gamma", runState: "RUN_STATE_RUNNING" }),
    };

    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
      baseDeps(convs),
    );
    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-b" },
      baseDeps(convs),
    );
    await handleStop({ conversationId: "root-a", fullyIdle: true }, baseDeps(convs));

    // Beta stopping its own idle turn must NOT drop Beta from waiters.
    await handleStop({ conversationId: "root-b", fullyIdle: true }, baseDeps(convs));
    expect(readState(statePaths(env).leasePath).waiters.map((w) => w.rootConversationId)).toEqual([
      "root-b",
    ]);

    // Gamma denied during 45s reservation grace window.
    const denyC = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-c" },
      baseDeps(convs),
    );
    expect(denyC.decision).toBe("deny");
    expect(denyC.reason).toContain("reserved for 'Beta'");

    // Fresh subagent under root-b claims reservation cleanly.
    const allowB2 = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_navigate_page" }, conversationId: "sub-b2" },
      baseDeps(convs),
    );
    expect(allowB2).toEqual({ decision: "allow" });
    expect(readState(statePaths(env).leasePath).reservation).toBeNull();
    expect(readState(statePaths(env).leasePath).lease?.conversationId).toBe("sub-b2");

    // Release sub-b2 with Gamma waiting, then expire Gamma's reservation -> Delta claims immediately.
    convs["root-d"] = okConv({ title: "Delta", runState: "RUN_STATE_RUNNING" });
    await handleStop({ conversationId: "sub-b2", fullyIdle: true }, baseDeps(convs));
    expect(readState(statePaths(env).leasePath).reservation?.rootConversationId).toBe("root-c");

    nowSec += 46;
    nowMs += 46_000;
    const allowD = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-d" },
      baseDeps(convs),
    );
    expect(allowD).toEqual({ decision: "allow" });
    expect(readState(statePaths(env).leasePath).lease?.rootConversationId).toBe("root-d");
  });

  test("handoff, yield, release, enqueue, and legacy v1 state upgrade work cleanly", async () => {
    const convs: Record<string, ConversationLookup> = {
      "root-a": okConv({ title: "Alpha", runState: "RUN_STATE_RUNNING" }),
      "root-b": okConv({ title: "Beta", runState: "RUN_STATE_IDLE" }),
      "root-c": okConv({ title: "Urgent Gamma", runState: "RUN_STATE_IDLE" }),
      "sub-c": okConv({
        rootId: "root-c",
        parentId: "root-c",
        title: "Urgent Sub",
        runState: "RUN_STATE_RUNNING",
      }),
    };

    // Seed legacy v1 flat JSON on disk and verify seamless upgrade.
    const { leasePath } = statePaths(env);
    writeFileSync(
      leasePath,
      JSON.stringify({
        rootConversationId: "root-a",
        conversationId: "root-a",
        holderTitle: "Alpha",
        lastTool: "mcp_chrome_devtools_list_pages",
        acquiredAt: nowSec - 10,
        renewedAt: nowSec - 2,
        expiresAt: nowSec + 290,
      }),
      "utf8",
    );

    const enqB = await handleEnqueue(
      { conversationId: "root-b", note: "routine check" },
      baseDeps(convs),
    );
    expect(enqB.position).toBe(1);
    expect(enqB.entry.note).toBe("routine check");

    // Wrong caller cannot handoff without --force
    await expect(handleHandoff("root-c", { fromId: "root-b" }, baseDeps(convs))).rejects.toThrow(
      /Cannot hand off/,
    );

    // Holder hands off directly to urgent C's subagent -> reservation targets root-c
    const handoff = await handleHandoff(
      "sub-c",
      { fromId: "root-a", graceSeconds: 60 },
      baseDeps(convs),
    );
    expect(handoff.notifyRecipient).toBe("root-c");
    expect(handoff.expiresInSeconds).toBe(60);
    expect(handoff.reservedFor.rootConversationId).toBe("root-c");
    expect(handoff.waiters.map((w) => w.rootConversationId)).toEqual(["root-c", "root-b"]);

    // Beta yields its queue spot
    const yielded = await handleYield({ conversationId: "root-b" }, baseDeps(convs));
    expect(yielded.removedWaiter).toBe(true);
    expect(yielded.waiters.map((w) => w.rootConversationId)).toEqual(["root-c"]);

    // Gamma claims reservation, then releases early -> reports null nextWaiter
    expect(
      await handlePre(
        { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "sub-c" },
        baseDeps(convs),
      ),
    ).toEqual({ decision: "allow" });

    const rel = await handleRelease({ conversationId: "sub-c" }, baseDeps(convs));
    expect(rel.released).toBe(true);
    expect(rel.nextWaiter).toBeNull();
  });

  test("withFileLock reaps stale dead-PID lock cleanly", async () => {
    const { lockPath } = statePaths(env);
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999, token: "dead", createdAtMs: Date.now() }),
      "utf8",
    );
    const val = await withFileLock(lockPath, async () => "ok", {
      isPidAlive: () => false,
      timeoutMs: 1000,
    });
    expect(val).toBe("ok");
    expect(existsSync(lockPath)).toBe(false);
  });

  test("built Node ESM bundle executes pre, status, handoff, yield, release, stop end-to-end", () => {
    const bundlePath = path.resolve(import.meta.dir, "..", "hooks", "browser-lease.mjs");
    expect(existsSync(bundlePath)).toBe(true);
    const smokeEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: tmpDir,
      AGY_BROWSER_LEASE_DIR: tmpDir,
      AGY_BROWSER_LEASE_WAIT_MS: "0",
      ANTIGRAVITY_LS_ADDRESS: "",
      ANTIGRAVITY_CSRF_TOKEN: "",
    };

    const run = (args: string[], stdin = "") =>
      spawnSync("node", [bundlePath, ...args], {
        env: smokeEnv,
        input: stdin,
        encoding: "utf8",
      });

    const preA = run(
      ["pre"],
      JSON.stringify({
        toolCall: { name: "mcp_chrome_devtools_list_pages" },
        conversationId: "node-a",
      }),
    );
    expect(preA.status).toBe(0);
    expect(JSON.parse(preA.stdout)).toEqual({ decision: "allow" });

    const preB = run(
      ["pre"],
      JSON.stringify({
        toolCall: { name: "mcp_chrome_devtools_list_pages" },
        conversationId: "node-b",
      }),
    );
    expect(preB.status).toBe(0);
    const denyB = JSON.parse(preB.stdout) as { decision: string; reason: string };
    expect(denyB.decision).toBe("deny");
    expect(denyB.reason).toContain("node-a");
    expect(denyB.reason).toContain(bundlePath);

    const statusRes = run(["status"]);
    expect(statusRes.status).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      lease: { rootConversationId: string };
      waiters: Array<{ rootConversationId: string }>;
    };
    expect(statusJson.lease.rootConversationId).toBe("node-a");
    expect(statusJson.waiters.map((w) => w.rootConversationId)).toEqual(["node-b"]);

    const handoffRes = run(["handoff", "node-b", "--from", "node-a", "--grace", "30"]);
    expect(handoffRes.status).toBe(0);
    expect(JSON.parse(handoffRes.stdout).notifyRecipient).toBe("node-b");

    const yieldRes = run(["yield", "--conversation-id", "node-b"]);
    expect(yieldRes.status).toBe(0);
    expect(JSON.parse(yieldRes.stdout).clearedReservation).toBe(true);

    const preB2 = run(
      ["pre"],
      JSON.stringify({
        toolCall: { name: "mcp_chrome_devtools_list_pages" },
        conversationId: "node-b",
      }),
    );
    expect(JSON.parse(preB2.stdout)).toEqual({ decision: "allow" });

    const relRes = run(["release", "--conversation-id", "node-b"]);
    expect(relRes.status).toBe(0);
    expect(JSON.parse(relRes.stdout).released).toBe(true);

    const stopRes = run(["stop"], JSON.stringify({ conversationId: "node-b", fullyIdle: true }));
    expect(stopRes.status).toBe(0);
    expect(JSON.parse(stopRes.stdout)).toEqual({});
  });
});
