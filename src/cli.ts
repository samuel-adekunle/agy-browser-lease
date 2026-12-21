#!/usr/bin/env node

import {
  handleEnqueue,
  handleHandoff,
  handlePre,
  handleRelease,
  handleStatus,
  handleStop,
  handleYield,
} from "./lease";
import { isRecord } from "./lock";
import type { HookPayload, LeaseDecision } from "./types";

const USAGE = `Usage: browser-lease.mjs <command> [options]

Hook commands (read JSON payload from stdin, fail open):
  pre                                   PreToolUse guard for mcp_chrome_devtools_*
  stop                                  Stop hook to release active lease and promote waiter

CLI commands (print JSON to stdout):
  status                                Show pruned lease, reservation, and waiter queue
  handoff <targetConversationId> [--grace <sec>] [--from <id>] [--force]
                                        Release lease and reserve Chrome for target root
  yield [--conversation-id <id>]        Remove your root conversation from queue/reservation
  release [--conversation-id <id>] [--force]
                                        Release active lease and promote waiters[0]
  enqueue [--note <text>] [--conversation-id <id>]
                                        Add or update your root conversation in waiter queue
  --help, -h                            Show this help text
`;

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function takeFlagValue(
  args: string[],
  index: number,
  flag: string,
): { value: string; next: number } {
  const arg = args[index] ?? "";
  if (arg.startsWith(`${flag}=`)) {
    const val = arg.slice(flag.length + 1);
    if (!val) {
      throw new Error(`Flag ${flag} requires a value`);
    }
    return { value: val, next: index };
  }
  const val = args[index + 1];
  if (val === undefined || val === "") {
    throw new Error(`Flag ${flag} requires a value`);
  }
  return { value: val, next: index + 1 };
}

function parseIntFlag(raw: string, flag: string): number {
  const num = Number.parseInt(raw, 10);
  if (!Number.isFinite(num)) {
    throw new Error(`Flag ${flag} expects an integer, got: ${raw}`);
  }
  return num;
}

async function runHook(mode: "pre" | "stop"): Promise<number> {
  let result: LeaseDecision = {};
  try {
    const raw = await readStdinText();
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
    const payload = isRecord(parsed) ? (parsed as HookPayload) : {};
    result = mode === "pre" ? await handlePre(payload) : await handleStop(payload);
  } catch {
    result = {};
  }
  process.stdout.write(JSON.stringify(result));
  return 0;
}

async function runCli(argv: string[]): Promise<number> {
  const cmd = argv[0] ?? "--help";
  const rest = argv.slice(1);

  if (cmd === "pre" || cmd === "stop") {
    return runHook(cmd);
  }

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    process.stdout.write(USAGE);
    return 0;
  }

  try {
    if (cmd === "status") {
      if (rest.length > 0) {
        throw new Error(`Unexpected arguments for status: ${rest.join(" ")}`);
      }
      const res = await handleStatus();
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (cmd === "handoff") {
      let targetId = "";
      let graceSeconds: number | undefined;
      let fromId: string | undefined;
      let force = false;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--force") {
          force = true;
        } else if (arg === "--grace" || arg.startsWith("--grace=")) {
          const parsed = takeFlagValue(rest, i, "--grace");
          graceSeconds = parseIntFlag(parsed.value, "--grace");
          i = parsed.next;
        } else if (arg === "--from" || arg.startsWith("--from=")) {
          const parsed = takeFlagValue(rest, i, "--from");
          fromId = parsed.value;
          i = parsed.next;
        } else if (arg.startsWith("-")) {
          throw new Error(`Unknown flag for handoff: ${arg}`);
        } else if (!targetId) {
          targetId = arg;
        } else {
          throw new Error(`Unexpected positional argument for handoff: ${arg}`);
        }
      }
      if (!targetId) {
        throw new Error("handoff requires <targetConversationId>");
      }
      const res = await handleHandoff(targetId, { graceSeconds, fromId, force });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (cmd === "yield") {
      let conversationId: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--conversation-id" || arg.startsWith("--conversation-id=")) {
          const parsed = takeFlagValue(rest, i, "--conversation-id");
          conversationId = parsed.value;
          i = parsed.next;
        } else {
          throw new Error(`Unknown argument for yield: ${arg}`);
        }
      }
      const res = await handleYield({ conversationId });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (cmd === "release") {
      let conversationId: string | undefined;
      let force = false;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--force") {
          force = true;
        } else if (arg === "--conversation-id" || arg.startsWith("--conversation-id=")) {
          const parsed = takeFlagValue(rest, i, "--conversation-id");
          conversationId = parsed.value;
          i = parsed.next;
        } else {
          throw new Error(`Unknown argument for release: ${arg}`);
        }
      }
      const res = await handleRelease({ conversationId, force });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (cmd === "enqueue") {
      let conversationId: string | undefined;
      let note: string | undefined;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--note" || arg.startsWith("--note=")) {
          const parsed = takeFlagValue(rest, i, "--note");
          note = parsed.value;
          i = parsed.next;
        } else if (arg === "--conversation-id" || arg.startsWith("--conversation-id=")) {
          const parsed = takeFlagValue(rest, i, "--conversation-id");
          conversationId = parsed.value;
          i = parsed.next;
        } else {
          throw new Error(`Unknown argument for enqueue: ${arg}`);
        }
      }
      const res = await handleEnqueue({ conversationId, note });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    throw new Error(`Unknown command: ${cmd}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${msg}\n`);
    return 1;
  }
}

runCli(process.argv.slice(2)).then(
  (code) => {
    process.exit(code);
  },
  (err) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
