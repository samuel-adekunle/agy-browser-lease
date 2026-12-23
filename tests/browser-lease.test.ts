import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  createCachedLookup,
  fetchConversation,
  resolveDaemonEndpoint,
  resolveIdentity,
} from "../src/conversation";
import {
  handleEnqueue,
  handleHandoff,
  handlePre,
  handleStatus,
  handleStop,
  handleYield,
  MAX_DISPLAY_TITLE_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_WAITERS,
  parseStrictInt,
  resolveConfig,
  sanitizeDisplayText,
  shellQuotePath,
} from "../src/lease";
import { defaultIsPidAlive, readState, statePaths, withFileLock, writeState } from "../src/lock";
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
  omitState?: boolean;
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
  };
  if (!opts.omitState) {
    info.state = {
      runState: opts.runState ?? "RUN_STATE_RUNNING",
    };
  }
  return { status: "ok", info };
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

describe("browser-lease core", () => {
  let tmpDir: string;
  let env: NodeJS.ProcessEnv;
  let nowSec: number;
  let nowMs: number;
  const scriptPath = "/opt/plugins/browser-lease/hooks/browser-lease.mjs";

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "agy-browser-lease-test-"));
    chmodSync(tmpDir, 0o700);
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

    expect(
      await handlePre(
        { toolCall: { name: "read_file" }, conversationId: "root-a" },
        baseDeps(convs),
      ),
    ).toEqual({});

    expect(
      await handlePre(
        { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
        baseDeps(convs),
      ),
    ).toEqual({ decision: "allow" });

    const { leasePath } = statePaths(env);
    const acquiredAt = readState(leasePath).lease?.acquiredAt;
    expect(acquiredAt).toBe(nowSec);

    nowSec += 30;
    nowMs += 30_000;
    expect(
      await handlePre(
        { toolCall: { name: "mcp_chrome_devtools_take_snapshot" }, conversationId: "root-a" },
        baseDeps(convs),
      ),
    ).toEqual({ decision: "allow" });
    const afterRenew = readState(leasePath).lease;
    expect(afterRenew?.acquiredAt).toBe(acquiredAt);
    expect(afterRenew?.renewedAt).toBe(nowSec);
    expect(afterRenew?.lastTool).toBe("mcp_chrome_devtools_take_snapshot");

    await handleStop({ conversationId: "root-a", fullyIdle: false }, baseDeps(convs));
    expect(readState(leasePath).lease?.sessionId).toBe("root-a");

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
    expect(readState(leasePath).lease?.sessionId).toBe("sub-a1");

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
            await handleStop({ conversationId: "root-a", fullyIdle: true }, baseDeps(convs, 0));
          }
        },
      },
    );

    expect(sleepCalls).toBe(1);
    expect(waitResult).toEqual({ decision: "allow" });
    expect(readState(statePaths(env).leasePath).lease?.rootSessionId).toBe("root-b");
  });

  test("denial hints sanitize titles, quote scriptPath safely, and drop self-handoff (V7/V14)", async () => {
    const nastyTitle = `Evil's\n\tTitle\x00 ${"A".repeat(150)}`;
    const convs = {
      "root-a": okConv({ title: nastyTitle, runState: "RUN_STATE_RUNNING" }),
      "root-b": okConv({ title: "Beta", runState: "RUN_STATE_RUNNING" }),
      "root-c": okConv({ title: "Gamma", runState: "RUN_STATE_RUNNING" }),
    };

    const trickyScript = "/tmp/my plugin's dir/browser-lease.mjs";
    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
      { ...baseDeps(convs), scriptPath: trickyScript },
    );

    const denyB = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-b" },
      { ...baseDeps(convs), scriptPath: trickyScript },
    );
    expect(denyB.decision).toBe("deny");
    expect(denyB.reason).toContain("#1 in line");
    expect(denyB.reason).toContain("Message the holder 'agy:root-a'");
    expect(denyB.reason).not.toContain("handoff root-b");
    expect(denyB.reason).not.toContain("\n");
    expect(denyB.reason).not.toContain("\x00");
    expect(denyB.reason).toContain("<status|yield|enqueue|message>");
    expect(denyB.reason).toContain(shellQuotePath(trickyScript));
    expect(sanitizeDisplayText(nastyTitle).length).toBeLessThanOrEqual(MAX_DISPLAY_TITLE_LENGTH);

    nowSec += 1;
    nowMs += 1000;
    const denyC = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-c" },
      { ...baseDeps(convs), scriptPath: trickyScript },
    );
    expect(denyC.reason).toContain("#2 in line");
    expect(denyC.reason).toContain("#1 'Beta' (agy:root-b)");
    expect(denyC.reason).toContain("Message 'agy:root-b'");
  });

  test("reservation expiry, archival, and yield promote waiter #2 instead of letting newcomer barge in (V4)", async () => {
    const convs: Record<string, ConversationLookup> = {
      "root-a": okConv({ title: "Alpha", runState: "RUN_STATE_RUNNING" }),
      "root-b": okConv({ title: "Beta", runState: "RUN_STATE_IDLE" }),
      "root-c": okConv({ title: "Gamma", runState: "RUN_STATE_IDLE" }),
      "root-d": okConv({ title: "Delta", runState: "RUN_STATE_RUNNING" }),
    };

    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
      baseDeps(convs),
    );
    nowSec += 1;
    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-b" },
      baseDeps(convs),
    );
    nowSec += 1;
    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-c" },
      baseDeps(convs),
    );
    await handleStop({ conversationId: "root-a", fullyIdle: true }, baseDeps(convs));
    expect(readState(statePaths(env).leasePath).reservation?.rootSessionId).toBe("root-b");

    // Beta's reservation expires -> Gamma is automatically promoted, Delta cannot barge in!
    nowSec += 46;
    const denyD = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-d" },
      baseDeps(convs),
    );
    expect(denyD.decision).toBe("deny");
    expect(denyD.reason).toContain("reserved for 'Gamma'");
    expect(readState(statePaths(env).leasePath).reservation?.rootSessionId).toBe("root-c");

    // Gamma yields while Delta is queued behind -> Delta is promoted immediately!
    const yieldC = await handleYield({ conversationId: "root-c" }, baseDeps(convs));
    expect(yieldC.clearedReservation).toBe(true);
    expect(yieldC.promotedReservation?.rootSessionId).toBe("root-d");
    expect(yieldC.nextWaiter?.rootSessionId).toBe("root-d");

    // Delta claims cleanly.
    expect(
      await handlePre(
        { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-d" },
        baseDeps(convs),
      ),
    ).toEqual({ decision: "allow" });
  });

  test("handleYield persists pruneState changes even when caller is not in waiters (V11)", async () => {
    const convs: Record<string, ConversationLookup> = {
      "root-a": okConv({ title: "Alpha", runState: "RUN_STATE_RUNNING" }),
      "root-x": okConv({ title: "Unrelated", runState: "RUN_STATE_RUNNING" }),
    };

    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
      baseDeps(convs),
    );
    convs["root-a"] = okConv({ title: "Alpha", runState: "RUN_STATE_IDLE" });

    const y = await handleYield({ conversationId: "root-x" }, baseDeps(convs));
    expect(y.removedWaiter).toBe(false);
    expect(readState(statePaths(env).leasePath).lease).toBeNull();
  });

  test("promoteNextWaiter extends waiter expiresAt to cover reservation grace (V11)", async () => {
    const convs: Record<string, ConversationLookup> = {
      "root-a": okConv({ title: "Alpha", runState: "RUN_STATE_RUNNING" }),
      "root-b": okConv({ title: "Beta", runState: "RUN_STATE_IDLE" }),
    };

    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
      baseDeps(convs),
    );
    const { leasePath } = statePaths(env);
    const st = readState(leasePath);
    st.waiters.push({
      agent: "agy",
      sessionId: "root-b",
      rootSessionId: "root-b",
      peerKey: "agy:root-b",
      title: "Beta",
      enqueuedAt: nowSec - 10,
      updatedAt: nowSec - 10,
      expiresAt: nowSec + 5, // Shorter than 45s grace
    });
    writeState(leasePath, st);

    await handleStop({ conversationId: "root-a", fullyIdle: true }, baseDeps(convs));
    const after = readState(leasePath);
    expect(after.reservation?.rootSessionId).toBe("root-b");
    expect(after.waiters[0]?.expiresAt).toBeGreaterThanOrEqual(nowSec + 45);
  });

  test("handleHandoff enforces ownership when lease is null and rejects bad targets/grace (V5/V9/V13)", async () => {
    const convs: Record<string, ConversationLookup> = {
      "root-a": okConv({ title: "Alpha", runState: "RUN_STATE_RUNNING" }),
      "root-b": okConv({ title: "Beta", runState: "RUN_STATE_IDLE" }),
      "root-c": okConv({ title: "Gamma", runState: "RUN_STATE_IDLE" }),
      "root-arch": okConv({ title: "Archived", archived: true }),
      "root-gone": { status: "not_found" },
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

    // Active reservation belongs to root-b -> root-c cannot hijack without --force!
    await expect(handleHandoff("root-c", { fromId: "root-c" }, baseDeps(convs))).rejects.toThrow(
      /reservation is held by/,
    );

    // Invalid graceSeconds fails fast
    await expect(
      handleHandoff("root-c", { fromId: "root-b", graceSeconds: Number.NaN }, baseDeps(convs)),
    ).rejects.toThrow(/Invalid graceSeconds/);

    // Missing / archived targets rejected
    await expect(handleHandoff("root-gone", { fromId: "root-b" }, baseDeps(convs))).rejects.toThrow(
      /missing or archived/,
    );
    await expect(handleHandoff("root-arch", { fromId: "root-b" }, baseDeps(convs))).rejects.toThrow(
      /missing or archived/,
    );

    // Reservation holder root-b CAN hand off to root-c without --force
    const res = await handleHandoff(
      "root-c",
      { fromId: "root-b", graceSeconds: 60 },
      baseDeps(convs),
    );
    expect(res.notifyRecipient).toBe("agy:root-c");
    expect(res.reservedFor.rootSessionId).toBe("root-c");
  });

  test("handleEnqueue rejects active holder, archived target, caps notes and queue length (V9/V14)", async () => {
    const convs: Record<string, ConversationLookup> = {
      "root-a": okConv({ title: "Alpha", runState: "RUN_STATE_RUNNING" }),
      "root-arch": okConv({ title: "Archived", archived: true }),
    };

    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "root-a" },
      baseDeps(convs),
    );
    await expect(handleEnqueue({ conversationId: "root-a" }, baseDeps(convs))).rejects.toThrow(
      /already holds/,
    );
    await expect(handleEnqueue({ conversationId: "root-arch" }, baseDeps(convs))).rejects.toThrow(
      /missing or archived/,
    );

    const longNote = "N".repeat(MAX_NOTE_LENGTH + 120);
    const enq = await handleEnqueue(
      { conversationId: "waiter-0", note: longNote },
      baseDeps(convs),
    );
    expect(enq.entry.note?.length).toBe(MAX_NOTE_LENGTH);

    for (let i = 1; i < MAX_WAITERS; i++) {
      await handleEnqueue({ conversationId: `waiter-${i}` }, baseDeps(convs));
    }
    await expect(
      handleEnqueue({ conversationId: "waiter-overflow" }, baseDeps(convs)),
    ).rejects.toThrow(/waiter queue is full/);
  });

  test("missing runState preserves lease; archived root reaps subagent lease (V11)", async () => {
    const convs: Record<string, ConversationLookup> = {
      "root-a": okConv({ title: "Parent A", runState: "RUN_STATE_RUNNING" }),
      "sub-a": okConv({
        rootId: "root-a",
        parentId: "root-a",
        title: "Sub A",
        runState: "RUN_STATE_RUNNING",
      }),
    };

    await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "sub-a" },
      baseDeps(convs),
    );

    // HTTP 200 omitting state keeps lease alive.
    convs["sub-a"] = okConv({ rootId: "root-a", parentId: "root-a", omitState: true });
    expect((await handleStatus(baseDeps(convs))).lease?.sessionId).toBe("sub-a");

    // Archiving root reaps running subagent lease.
    convs["root-a"] = okConv({ title: "Parent A", archived: true });
    expect((await handleStatus(baseDeps(convs))).lease).toBeNull();
  });

  test("prefetchLookups runs outside lock and finishes concurrently within budget (V1)", async () => {
    const { leasePath, lockPath } = statePaths(env);
    writeState(leasePath, {
      version: 3,
      lease: {
        agent: "agy",
        sessionId: "root-a",
        rootSessionId: "root-a",
        parentSessionId: "",
        peerKey: "agy:root-a",
        holderTitle: "Alpha",
        lastTool: "mcp_chrome_devtools_list_pages",
        acquiredAt: nowSec,
        renewedAt: nowSec,
        expiresAt: nowSec + 300,
      },
      reservation: null,
      waiters: [
        {
          agent: "agy",
          sessionId: "root-b",
          rootSessionId: "root-b",
          peerKey: "agy:root-b",
          title: "Beta",
          enqueuedAt: nowSec + 1,
          updatedAt: nowSec + 1,
          expiresAt: nowSec + 900,
        },
        {
          agent: "agy",
          sessionId: "root-c",
          rootSessionId: "root-c",
          peerKey: "agy:root-c",
          title: "Gamma",
          enqueuedAt: nowSec + 2,
          updatedAt: nowSec + 2,
          expiresAt: nowSec + 900,
        },
      ],
      messageLog: [],
    });

    let lockExistedDuringLookup = false;
    const start = Date.now();
    const status = await handleStatus({
      env,
      now: () => nowSec,
      config: { httpTimeoutMs: 500 },
      lookupConversation: async () => {
        if (existsSync(lockPath)) {
          lockExistedDuringLookup = true;
        }
        await Bun.sleep(60);
        return okConv({ runState: "RUN_STATE_RUNNING" });
      },
    });
    const elapsed = Date.now() - start;
    expect(lockExistedDuringLookup).toBe(false);
    expect(elapsed).toBeLessThan(160);
    expect(status.waiters.length).toBe(2);
  });

  test("parseStrictInt and resolveConfig reject garbage and invalid overrides (V13)", () => {
    expect(parseStrictInt("30")).toBe(30);
    expect(parseStrictInt("-5")).toBe(-5);
    expect(parseStrictInt("30abc")).toBeNull();
    expect(parseStrictInt("1e3")).toBeNull();
    expect(() => resolveConfig({}, { pollIntervalMs: 0 })).toThrow(/Invalid config pollIntervalMs/);
    expect(() => resolveConfig({}, { graceSeconds: Number.NaN })).toThrow(
      /Invalid config graceSeconds/,
    );
    expect(resolveConfig({ AGY_BROWSER_LEASE_GRACE_SECONDS: "30abc" }).graceSeconds).toBe(45);
  });

  test("legacy v1/v2 state JSON upgrades cleanly and future version 4 throws (V10)", async () => {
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
    const v1 = readState(leasePath);
    expect(v1.version).toBe(3);
    expect(v1.lease?.rootSessionId).toBe("root-a");
    expect(v1.lease?.peerKey).toBe("agy:root-a");

    writeFileSync(
      leasePath,
      JSON.stringify({
        version: 2,
        lease: {
          conversationId: "root-a",
          rootConversationId: "root-a",
          parentConversationId: "",
          holderTitle: "Alpha",
          lastTool: "mcp_chrome_devtools_list_pages",
          acquiredAt: nowSec - 10,
          renewedAt: nowSec - 2,
          expiresAt: nowSec + 290,
        },
        reservation: null,
        waiters: [],
      }),
      "utf8",
    );
    const v2 = readState(leasePath);
    expect(v2.version).toBe(3);
    expect(v2.lease?.peerKey).toBe("agy:root-a");
    expect(v2.messageLog).toEqual([]);

    writeFileSync(leasePath, JSON.stringify({ version: 4, lease: null }), "utf8");
    expect(() => readState(leasePath)).toThrow(/Unsupported lease state version/);
  });

  test("lock safety: dangling symlink throws, live PID never reaped on age, corrupt lock reaped past grace, EPERM is alive (V2/V3/V10)", async () => {
    const { lockPath, leasePath } = statePaths(env);

    // Dangling symlink fails immediately instead of busy-looping.
    symlinkSync(path.join(tmpDir, "missing-target"), lockPath);
    await expect(withFileLock(lockPath, async () => "bad", { timeoutMs: 200 })).rejects.toThrow(
      /not a regular file/,
    );
    rmSync(lockPath);

    // Live PID lock older than corruptGraceMs MUST NOT be reaped.
    const fakeNow = { ms: 100_000 };
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: "live", createdAtMs: 0 }),
      "utf8",
    );
    await expect(
      withFileLock(lockPath, async () => "stolen", {
        timeoutMs: 60,
        corruptGraceMs: 100,
        isPidAlive: () => true,
        nowMs: () => fakeNow.ms,
        sleep: async (ms) => {
          fakeNow.ms += ms;
        },
      }),
    ).rejects.toThrow(/Timed out acquiring lock/);
    rmSync(lockPath);

    // 0-byte corrupt lock older than corruptGraceMs IS reaped cleanly.
    writeFileSync(lockPath, "", "utf8");
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(lockPath, oldTime, oldTime);
    const val = await withFileLock(lockPath, async () => "recovered", {
      corruptGraceMs: 2000,
      timeoutMs: 500,
    });
    expect(val).toBe("recovered");

    // defaultIsPidAlive treats EPERM as alive.
    const origKill = process.kill;
    try {
      process.kill = (() => {
        const err = new Error("EPERM") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }) as typeof process.kill;
      expect(defaultIsPidAlive(12345)).toBe(true);
    } finally {
      process.kill = origKill;
    }

    // writeState cleans up .tmp when rename fails (target is a directory).
    mkdirSync(leasePath);
    expect(() =>
      writeState(leasePath, {
        version: 3,
        lease: null,
        reservation: null,
        waiters: [],
        messageLog: [],
      }),
    ).toThrow();
    const leftovers = readdirSync(tmpDir).filter((f) => f.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  test("statePaths tightens owned group/world-writable dirs and rejects symlinks (V10)", () => {
    const worldDir = path.join(tmpDir, "world");
    mkdirSync(worldDir);
    chmodSync(worldDir, 0o777);
    expect(statePaths({ AGY_BROWSER_LEASE_DIR: worldDir }).dir).toBe(worldDir);
    expect(statSync(worldDir).mode & 0o077).toBe(0);

    const realDir = path.join(tmpDir, "real");
    mkdirSync(realDir, { mode: 0o700 });
    const linkDir = path.join(tmpDir, "link");
    symlinkSync(realDir, linkDir);
    expect(() => statePaths({ AGY_BROWSER_LEASE_DIR: linkDir })).toThrow(/not a real directory/);
  });

  test("stale RUN_STATE_IDLE prefetch does not reap a freshly renewed live lease (V1 regression)", async () => {
    const { leasePath } = statePaths(env);
    writeState(leasePath, {
      version: 3,
      lease: {
        agent: "agy",
        sessionId: "conv-a",
        rootSessionId: "conv-a",
        parentSessionId: "",
        peerKey: "agy:conv-a",
        holderTitle: "Alpha",
        lastTool: "mcp_chrome_devtools_list_pages",
        acquiredAt: nowSec - 10,
        renewedAt: nowSec - 5,
        expiresAt: nowSec + 295,
      },
      reservation: null,
      waiters: [],
      messageLog: [],
    });

    const decision = await handlePre(
      { toolCall: { name: "mcp_chrome_devtools_list_pages" }, conversationId: "conv-b" },
      {
        env,
        now: () => nowSec,
        nowMs: () => nowMs,
        scriptPath,
        config: { waitMs: 0 },
        isPidAlive: () => true,
        lookupConversation: async (id) => {
          if (id === "conv-a") {
            // Simulate conv-a renewing the lease while conv-b's prefetch was in flight.
            const cur = readState(leasePath);
            if (cur.lease) {
              cur.lease.renewedAt = nowSec;
              cur.lease.expiresAt = nowSec + 300;
              writeState(leasePath, cur);
            }
            return okConv({ title: "Alpha", runState: "RUN_STATE_IDLE" });
          }
          return okConv({ title: "Beta", runState: "RUN_STATE_RUNNING" });
        },
      },
    );
    expect(decision.decision).toBe("deny");
    expect(readState(leasePath).lease?.sessionId).toBe("conv-a");
  });
});

describe("conversation client", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "agy-browser-lease-conv-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("resolveDaemonEndpoint enforces loopback, port range, and trims cli-server token (V6)", () => {
    const daemonPath = path.join(tmpDir, "cli-server.json");
    writeFileSync(
      daemonPath,
      JSON.stringify({ pid: process.pid, port: 4567, csrfToken: "  tok-1  " }),
    );

    expect(
      resolveDaemonEndpoint(
        { ANTIGRAVITY_LS_ADDRESS: "http://127.0.0.1:8123/", ANTIGRAVITY_CSRF_TOKEN: "abc" },
        daemonPath,
        () => true,
      ),
    ).toEqual({ baseUrl: "http://127.0.0.1:8123", token: "abc" });

    expect(
      resolveDaemonEndpoint(
        { ANTIGRAVITY_LS_ADDRESS: "evil.example.com:8123", ANTIGRAVITY_CSRF_TOKEN: "abc" },
        daemonPath,
        () => true,
      ),
    ).toBeNull();

    expect(
      resolveDaemonEndpoint(
        { ANTIGRAVITY_LS_ADDRESS: "http://127.0.0.1:99999", ANTIGRAVITY_CSRF_TOKEN: "abc" },
        daemonPath,
        () => true,
      ),
    ).toBeNull();

    expect(resolveDaemonEndpoint({}, daemonPath, () => true)).toEqual({
      baseUrl: "http://127.0.0.1:4567",
      token: "tok-1",
    });

    writeFileSync(daemonPath, JSON.stringify({ pid: process.pid, port: 70000, csrfToken: "t" }));
    expect(resolveDaemonEndpoint({}, daemonPath, () => true)).toBeNull();
  });

  test("fetchConversation blocks 307 redirect CSRF leaks and maps 404/Connect not_found/500 (V6)", async () => {
    let leakedToken: string | undefined;
    const victim = await startServer((req, res) => {
      leakedToken = String(req.headers["x-antigravity-csrf-token"] ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ state: { runState: "RUN_STATE_RUNNING" } }));
    });
    const daemon = await startServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(c as Buffer);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        conversationId?: string;
      };
      if (body.conversationId === "redir") {
        res.writeHead(307, {
          Location: `${victim.baseUrl}/product.v1.ConversationService/GetConversation`,
        });
        res.end();
        return;
      }
      if (body.conversationId === "ok") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            annotations: { title: "Good" },
            state: { runState: "RUN_STATE_RUNNING" },
          }),
        );
        return;
      }
      if (body.conversationId === "gone404") {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      if (body.conversationId === "goneConnect") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "not_found" }));
        return;
      }
      res.writeHead(500);
      res.end("boom");
    });

    try {
      const env = {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${daemon.port}`,
        ANTIGRAVITY_CSRF_TOKEN: "secret-csrf",
      };
      expect((await fetchConversation("redir", env)).status).toBe("unreachable");
      expect(leakedToken).toBeUndefined();
      expect((await fetchConversation("ok", env)).status).toBe("ok");
      expect((await fetchConversation("gone404", env)).status).toBe("not_found");
      expect((await fetchConversation("goneConnect", env)).status).toBe("not_found");
      expect((await fetchConversation("err500", env)).status).toBe("unreachable");
    } finally {
      await closeServer(daemon.server);
      await closeServer(victim.server);
    }
  });

  test("createCachedLookup sets TTL post-await and dedups in-flight calls; resolveIdentity exposes lookupStatus (V1/V9)", async () => {
    let calls = 0;
    const cached = createCachedLookup(async () => {
      calls += 1;
      await Bun.sleep(60);
      return okConv({ title: "Slow", runState: "RUN_STATE_RUNNING" });
    }, 80);

    const [r1, r2] = await Promise.all([cached("c1"), cached("c1")]);
    expect(calls).toBe(1);
    expect(r1.status).toBe("ok");
    expect(r2.status).toBe("ok");
    // Immediately after slow await completes, TTL (80ms) must still be warm!
    expect((await cached("c1")).status).toBe("ok");
    expect(calls).toBe(1);

    const idOffline = await resolveIdentity("sub-1", async () => ({ status: "unreachable" }), {
      ANTIGRAVITY_CONVERSATION_ID: "other",
      ANTIGRAVITY_ROOT_CONVERSATION_ID: "wrong-root",
    });
    expect(idOffline.lookupStatus).toBe("unreachable");
    expect(idOffline.rootConversationId).toBe("sub-1");
  });
});

describe("built Node ESM bundle", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "agy-browser-lease-node-"));
    chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("executes lifecycle commands, rejects bad --grace, handles 6-way concurrency, and preserves >64KB piped stdout (V8/V13)", async () => {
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

    // Strict --grace validation
    expect(run(["handoff", "node-b", "--from", "node-a", "--grace", "30abc"]).status).toBe(1);
    expect(run(["handoff", "node-b", "--from", "node-a", "--grace", "-5"]).status).toBe(1);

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
    const denyB = JSON.parse(preB.stdout) as { decision: string; reason: string };
    expect(denyB.decision).toBe("deny");
    expect(denyB.reason).toContain("node-a");
    expect(denyB.reason).toContain(shellQuotePath(bundlePath));
    expect(denyB.reason).not.toContain("handoff node-b");

    // 6-way concurrent enqueue via separate Node processes (zero lost updates)
    const exits = await Promise.all(
      [1, 2, 3, 4, 5, 6].map(
        (n) =>
          new Promise<number | null>((resolve) => {
            const child = spawn(
              "node",
              [bundlePath, "enqueue", "--conversation-id", `par-${n}`, "--note", "N".repeat(450)],
              { env: smokeEnv, stdio: "ignore" },
            );
            child.on("close", resolve);
          }),
      ),
    );
    expect(exits).toEqual([0, 0, 0, 0, 0, 0]);
    const afterPar = JSON.parse(run(["status"]).stdout) as {
      waiters: Array<{ rootSessionId: string; peerKey: string }>;
    };
    const waiterIds = afterPar.waiters.map((w) => w.rootSessionId);
    for (const n of [1, 2, 3, 4, 5, 6]) {
      expect(waiterIds).toContain(`par-${n}`);
    }

    // >64KB piped stdout integrity check via process.exitCode
    const hugeState = readState(statePaths(smokeEnv).leasePath);
    hugeState.waiters = Array.from({ length: 64 }, (_, i) => ({
      agent: "agy" as const,
      sessionId: `bulk-${i}`,
      rootSessionId: `bulk-${i}`,
      peerKey: `agy:bulk-${i}`,
      title: `Title-${i}-${"T".repeat(900)}`,
      enqueuedAt: 1_700_000_000 + i,
      updatedAt: 1_700_000_000 + i,
      expiresAt: 1_900_000_000 + i,
      note: "X".repeat(500),
    }));
    writeState(statePaths(smokeEnv).leasePath, hugeState);
    const hugeStatus = run(["status"]);
    expect(hugeStatus.status).toBe(0);
    expect(Buffer.byteLength(hugeStatus.stdout, "utf8")).toBeGreaterThan(65_536);
    const parsedHuge = JSON.parse(hugeStatus.stdout) as { waiters: unknown[] };
    expect(parsedHuge.waiters.length).toBe(64);
  });
});
