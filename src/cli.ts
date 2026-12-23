#!/usr/bin/env node

import {
  handleEnqueue,
  handleHandoff,
  handleMessage,
  handlePre,
  handleRelease,
  handleStatus,
  handleStop,
  handleYield,
  parseStrictInt,
} from "./lease";
import { isRecord } from "./lock";
import type { HookPayload, LeaseDecision, MessageKind } from "./types";

const MAX_STDIN_BYTES = 16 * 1024 * 1024;

const USAGE = `Usage: browser-lease.mjs <command> [options]

Hook commands (read JSON payload from stdin, fail open):
  pre                                   PreToolUse guard for mcp_chrome_devtools_*
  stop                                  Stop hook to release active lease and promote waiter

CLI commands (print JSON to stdout):
  status                                Show pruned lease, reservation, waiters, and message log
  handoff <agent:id> [--grace <sec>] [--from <agent:id>] [--force] [--notify]
                                        Release lease and reserve Chrome for target peer
  yield [--peer <agent:id>] [--conversation-id <id>]
                                        Remove your peer from queue/reservation
  release [--peer <agent:id>] [--conversation-id <id>] [--force]
                                        Release active lease and promote waiters[0]
  enqueue [--note <text>] [--peer <agent:id>] [--conversation-id <id>]
                                        Add or update your peer in waiter queue
  message <agent:id> <text...> [--from <agent:id>] [--kind <request|handoff|reply|notify>] [--reply]
                                        Send a tagged browser-lease coordination message
  --help, -h                            Show this help text
`;

async function readStdinText(maxBytes = MAX_STDIN_BYTES): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.byteLength;
    if (total > maxBytes) {
      process.stdin.destroy();
      throw new Error(`stdin exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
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
  const num = parseStrictInt(raw);
  if (num === null) {
    throw new Error(`Flag ${flag} expects a base-10 integer, got: ${raw}`);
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

function takePeerOrConversationFlag(
  args: string[],
  index: number,
  state: { peer?: string; conversationId?: string; from?: string },
): number {
  const arg = args[index] ?? "";
  if (arg === "--from" || arg.startsWith("--from=")) {
    const parsed = takeFlagValue(args, index, "--from");
    state.from = parsed.value;
    return parsed.next;
  }
  if (arg === "--peer" || arg.startsWith("--peer=")) {
    const parsed = takeFlagValue(args, index, "--peer");
    state.peer = parsed.value;
    return parsed.next;
  }
  if (arg === "--conversation-id" || arg.startsWith("--conversation-id=")) {
    const parsed = takeFlagValue(args, index, "--conversation-id");
    state.conversationId = parsed.value;
    return parsed.next;
  }
  throw new Error(`Unknown argument: ${arg}`);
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
      let target = "";
      let graceSeconds: number | undefined;
      let from: string | undefined;
      let force = false;
      let notify = false;
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--force") {
          force = true;
        } else if (arg === "--notify") {
          notify = true;
        } else if (arg === "--grace" || arg.startsWith("--grace=")) {
          const parsed = takeFlagValue(rest, i, "--grace");
          const grace = parseIntFlag(parsed.value, "--grace");
          if (grace < 5 || grace > 300) {
            throw new Error(`Flag --grace must be between 5 and 300 seconds, got: ${grace}`);
          }
          graceSeconds = grace;
          i = parsed.next;
        } else if (arg === "--from" || arg.startsWith("--from=")) {
          const parsed = takeFlagValue(rest, i, "--from");
          from = parsed.value;
          i = parsed.next;
        } else if (arg.startsWith("-")) {
          throw new Error(`Unknown flag for handoff: ${arg}`);
        } else if (!target) {
          target = arg;
        } else {
          throw new Error(`Unexpected positional argument for handoff: ${arg}`);
        }
      }
      if (!target) {
        throw new Error("handoff requires <agent:id>");
      }
      const res = await handleHandoff(target, { graceSeconds, from, force, notify });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (cmd === "yield") {
      const state: { peer?: string; conversationId?: string; from?: string } = {};
      for (let i = 0; i < rest.length; ) {
        i = takePeerOrConversationFlag(rest, i, state) + 1;
      }
      const res = await handleYield({
        peer: state.from ?? state.peer,
        conversationId: state.conversationId,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (cmd === "release") {
      const state: { peer?: string; conversationId?: string; from?: string } = {};
      let force = false;
      for (let i = 0; i < rest.length; ) {
        const arg = rest[i] ?? "";
        if (arg === "--force") {
          force = true;
          i += 1;
          continue;
        }
        i = takePeerOrConversationFlag(rest, i, state) + 1;
      }
      const res = await handleRelease({
        peer: state.from ?? state.peer,
        conversationId: state.conversationId,
        force,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (cmd === "enqueue") {
      const state: { peer?: string; conversationId?: string; from?: string } = {};
      let note: string | undefined;
      for (let i = 0; i < rest.length; ) {
        const arg = rest[i] ?? "";
        if (arg === "--note" || arg.startsWith("--note=")) {
          const parsed = takeFlagValue(rest, i, "--note");
          note = parsed.value;
          i = parsed.next + 1;
          continue;
        }
        i = takePeerOrConversationFlag(rest, i, state) + 1;
      }
      const res = await handleEnqueue({
        peer: state.from ?? state.peer,
        conversationId: state.conversationId,
        note,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }

    if (cmd === "message") {
      let target = "";
      let from: string | undefined;
      let kind: MessageKind | undefined;
      const textParts: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i] ?? "";
        if (arg === "--from" || arg.startsWith("--from=")) {
          const parsed = takeFlagValue(rest, i, "--from");
          from = parsed.value;
          i = parsed.next;
        } else if (arg === "--kind" || arg.startsWith("--kind=")) {
          const parsed = takeFlagValue(rest, i, "--kind");
          if (
            parsed.value !== "request" &&
            parsed.value !== "handoff" &&
            parsed.value !== "reply" &&
            parsed.value !== "notify"
          ) {
            throw new Error(`Flag --kind must be request, handoff, reply, or notify`);
          }
          kind = parsed.value;
          i = parsed.next;
        } else if (arg === "--reply") {
          kind = "reply";
        } else if (arg.startsWith("-") && arg !== "-") {
          throw new Error(`Unknown flag for message: ${arg}`);
        } else if (!target) {
          target = arg;
        } else {
          textParts.push(arg);
        }
      }
      if (!target) {
        throw new Error("message requires <agent:id> <text...>");
      }
      const text = textParts.join(" ");
      const res = await handleMessage({ target, text, from, kind });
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
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
