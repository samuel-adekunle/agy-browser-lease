import { readFileSync } from "node:fs";
import { Plugin, Skill } from "@opencode/plugin";
import { Tool } from "@opencode/plugin/effect";
import {
  acquireLease,
  deliverMessageRequest,
  handleEnqueue,
  handleHandoff,
  handleMessage,
  handleRelease,
  handleRenew,
  handleStatus,
  handleYield,
  releaseBySession,
} from "./lease";
import type {
  AgentKind,
  LeaseDeps,
  MessageKind,
  OpenCodeSessionInfo,
  OpenCodeSessionLookup,
} from "./types";

export const DEFAULT_OPENCODE_TOOL_PREFIXES = [
  "chrome_",
  "chrome-devtools_",
  "mcp_chrome_devtools_",
  "tools.chrome.",
];

const EVENT_TYPES = [
  "session.idle",
  "session.deleted",
  "session.archived",
  "session.execution.failed",
  "session.execution.interrupted",
] as const;

const SKILL_FALLBACK = `---
name: browser-lease
description: Coordinate shared Chrome DevTools MCP access across Antigravity and OpenCode sessions.
---

Use the browser_lease tools (status, handoff, yield, release, enqueue, message) to inspect the
shared Chrome lease, negotiate priority with the holder or queued peers, and hand off cleanly.
Never run parallel browser agents against the same Chrome session or send unapproved outbound
WhatsApp/Instagram messages.
`;

export interface BrowserLeasePluginOptions {
  env?: NodeJS.ProcessEnv;
  deps?: Partial<LeaseDeps>;
  toolPrefixes?: string[];
}

export function isChromeToolName(
  toolName: string,
  prefixes: string[] = DEFAULT_OPENCODE_TOOL_PREFIXES,
): boolean {
  return prefixes.some((prefix) => toolName.startsWith(prefix));
}

function loadSkillContent(): string {
  try {
    return readFileSync(new URL("../skills/browser-lease/SKILL.md", import.meta.url), "utf8");
  } catch {
    return SKILL_FALLBACK;
  }
}

function toolPrefixesFromOptions(
  options: Readonly<Record<string, unknown>>,
  override?: string[],
): string[] {
  if (override && override.length > 0) {
    return override;
  }
  const configured = options.toolPrefixes;
  if (Array.isArray(configured) && configured.every((item) => typeof item === "string")) {
    return configured as string[];
  }
  return DEFAULT_OPENCODE_TOOL_PREFIXES;
}

function sessionInfoToLookup(info: unknown): OpenCodeSessionLookup {
  if (typeof info !== "object" || info === null) {
    return { status: "unreachable" };
  }
  const rec = info as Record<string, unknown>;
  const time =
    typeof rec.time === "object" && rec.time !== null ? (rec.time as Record<string, unknown>) : {};
  const location =
    typeof rec.location === "object" && rec.location !== null
      ? (rec.location as Record<string, unknown>)
      : {};
  const busy = Number(time.busy);
  const idle = Number(time.idle);
  const archivedAt = Number(time.archived);
  let runState = "idle";
  if (Number.isFinite(busy) && busy > 0 && (!Number.isFinite(idle) || busy > idle)) {
    runState = "running";
  }
  const normalized: OpenCodeSessionInfo = {
    id: typeof rec.id === "string" ? rec.id : "",
    runState,
    archived: Number.isFinite(archivedAt) && archivedAt > 0,
  };
  if (typeof rec.parentID === "string" && rec.parentID) {
    normalized.parentID = rec.parentID;
  }
  if (typeof rec.title === "string" && rec.title) {
    normalized.title = rec.title;
  }
  if (typeof location.directory === "string" && location.directory) {
    normalized.locationDir = location.directory;
  }
  return { status: "ok", info: normalized };
}

export function createBrowserLeasePlugin(overrides: BrowserLeasePluginOptions = {}) {
  return Plugin.define({
    id: "browser-lease",
    async setup(ctx) {
      const baseEnv = overrides.env ?? overrides.deps?.env ?? process.env;
      const baseDeps: LeaseDeps = {
        ...overrides.deps,
        env: baseEnv,
      };
      if (!baseDeps.lookupOpenCodeSession && ctx.session?.get) {
        const sessionFn = ctx.session.get.bind(ctx.session);
        baseDeps.lookupOpenCodeSession = async (sessionId: string) => {
          try {
            const info = await sessionFn({ sessionID: sessionId });
            const normalized = sessionInfoToLookup(info);
            if (normalized.status === "ok" && !normalized.info.id) {
              normalized.info.id = sessionId;
            }
            return normalized;
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            if (/not found|404/i.test(message)) {
              return { status: "not_found" };
            }
            return { status: "unreachable" };
          }
        };
      }
      const mergedDeps: LeaseDeps = {
        ...baseDeps,
        deliverMessage:
          overrides.deps?.deliverMessage ??
          (async (request) => {
            if (request.target.agent === "opencode") {
              try {
                await ctx.session.prompt({
                  sessionID: request.target.sessionId,
                  text: request.text,
                });
                return { delivered: true, transport: "opencode-session-prompt" };
              } catch (err) {
                return {
                  delivered: false,
                  transport: "opencode-session-prompt",
                  detail: err instanceof Error ? err.message : String(err),
                };
              }
            }
            return deliverMessageRequest(request, baseDeps);
          }),
      };

      const prefixes = toolPrefixesFromOptions(
        (ctx.options ?? {}) as Readonly<Record<string, unknown>>,
        overrides.toolPrefixes,
      );
      const registrations: Array<{ dispose: () => Promise<void> }> = [];

      const beforeReg = await ctx.tool.hook("execute.before", async (event) => {
        if (!isChromeToolName(event.tool, prefixes)) {
          return;
        }
        const decision = await acquireLease(
          {
            agent: "opencode" as AgentKind,
            sessionId: event.sessionID,
            toolName: event.tool,
            locationDir: ctx.location?.directory,
            pid: process.pid,
          },
          mergedDeps,
        );
        if (decision.decision === "deny") {
          throw new Tool.Error({
            message: decision.reason ?? "Shared Chrome browser lease is busy.",
          });
        }
      });
      registrations.push(beforeReg);

      const afterReg = await ctx.tool.hook("execute.after", async (event) => {
        if (!isChromeToolName(event.tool, prefixes)) {
          return;
        }
        await handleRenew(
          { agent: "opencode", sessionId: event.sessionID, toolName: event.tool },
          mergedDeps,
        );
      });
      registrations.push(afterReg);

      const controller = new AbortController();
      const runEvents = async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: [...EVENT_TYPES],
            signal: controller.signal,
          })) {
            if (controller.signal.aborted) {
              break;
            }
            const raw = event as {
              location?: { directory?: string };
              data?: { sessionID?: string };
            };
            const eventDir = raw.location?.directory;
            if (eventDir && ctx.location?.directory && eventDir !== ctx.location.directory) {
              continue;
            }
            const sessionID = raw.data?.sessionID;
            if (!sessionID) {
              continue;
            }
            try {
              await releaseBySession(
                { agent: "opencode", sessionId: sessionID, fullyIdle: true },
                mergedDeps,
              );
            } catch {
              // Release is best-effort; lease TTL and liveness checks still reap stale state.
            }
          }
        } catch {
          // Subscription aborted on unload or server shutdown.
        }
      };
      void runEvents();

      const runTool = async (fn: () => Promise<unknown>) => {
        try {
          return { content: JSON.stringify(await fn(), null, 2) };
        } catch (err) {
          return {
            content: `Error: ${err instanceof Error ? err.message : String(err)}`,
            metadata: { ok: false },
          };
        }
      };

      const toolReg = await ctx.tool.transform((editor) => {
        editor.namespace({
          name: "browser_lease",
          description: "Coordinate the shared cross-agent Chrome browser lease.",
        });
        const options = { namespace: "browser_lease", codemode: true };
        editor.add({
          name: "status",
          description:
            "Show the pruned shared Chrome lease, reservation, waiter queue, and message log.",
          input: { type: "object", properties: {}, additionalProperties: false },
          options,
          execute: async () => runTool(() => handleStatus(mergedDeps)),
        });
        editor.add({
          name: "handoff",
          description:
            "Release your Chrome lease and reserve Chrome for a waiting peer (agent:id).",
          input: {
            type: "object",
            properties: {
              target: {
                type: "string",
                description: "Target peer as <agent:id>, e.g. agy:<uuid> or opencode:<ses_id>",
              },
              graceSeconds: { type: "integer", minimum: 5, maximum: 300 },
              notify: {
                type: "boolean",
                description: "Also send a tagged handoff wakeup message.",
              },
              force: { type: "boolean" },
            },
            required: ["target"],
            additionalProperties: false,
          },
          options,
          execute: async (input, context) => {
            const args = (input ?? {}) as Record<string, unknown>;
            return runTool(() =>
              handleHandoff(
                String(args.target ?? ""),
                {
                  graceSeconds:
                    typeof args.graceSeconds === "number" ? args.graceSeconds : undefined,
                  force: args.force === true,
                  notify: args.notify === true,
                  from: `opencode:${context.sessionID}`,
                },
                mergedDeps,
              ),
            );
          },
        });
        editor.add({
          name: "yield",
          description: "Remove your session from the Chrome waiter queue or reservation.",
          input: { type: "object", properties: {}, additionalProperties: false },
          options,
          execute: async (_input, context) =>
            runTool(() =>
              handleYield({ agent: "opencode", sessionId: context.sessionID }, mergedDeps),
            ),
        });
        editor.add({
          name: "release",
          description: "Release your Chrome lease early and promote the next queued peer.",
          input: {
            type: "object",
            properties: { force: { type: "boolean" } },
            additionalProperties: false,
          },
          options,
          execute: async (input, context) => {
            const args = (input ?? {}) as Record<string, unknown>;
            return runTool(() =>
              handleRelease(
                { agent: "opencode", sessionId: context.sessionID, force: args.force === true },
                mergedDeps,
              ),
            );
          },
        });
        editor.add({
          name: "enqueue",
          description: "Join the FIFO Chrome waiter queue with an optional short note.",
          input: {
            type: "object",
            properties: { note: { type: "string" } },
            additionalProperties: false,
          },
          options,
          execute: async (input, context) => {
            const args = (input ?? {}) as Record<string, unknown>;
            return runTool(() =>
              handleEnqueue(
                {
                  agent: "opencode",
                  sessionId: context.sessionID,
                  note: typeof args.note === "string" ? args.note : undefined,
                },
                mergedDeps,
              ),
            );
          },
        });
        editor.add({
          name: "message",
          description:
            "Send a tagged coordination message to the current Chrome holder, reservation owner, or a queued peer. Rate-limited and loop-guarded.",
          input: {
            type: "object",
            properties: {
              target: { type: "string", description: "Target peer as <agent:id>" },
              text: { type: "string", description: "Concise task/urgency text (<= 400 chars)" },
              kind: { type: "string", enum: ["request", "handoff", "reply", "notify"] },
            },
            required: ["target", "text"],
            additionalProperties: false,
          },
          options,
          execute: async (input, context) => {
            const args = (input ?? {}) as Record<string, unknown>;
            const kindRaw = typeof args.kind === "string" ? args.kind : "request";
            const kind: MessageKind =
              kindRaw === "handoff" || kindRaw === "reply" || kindRaw === "notify"
                ? kindRaw
                : "request";
            return runTool(() =>
              handleMessage(
                {
                  target: String(args.target ?? ""),
                  text: String(args.text ?? ""),
                  kind,
                  agent: "opencode",
                  sessionId: context.sessionID,
                },
                mergedDeps,
              ),
            );
          },
        });
      });
      registrations.push(toolReg);

      const skillReg = await ctx.skill.transform((editor) => {
        editor.add({
          id: Skill.ID.make("browser-lease"),
          name: Skill.Name.make("browser-lease"),
          description:
            "Coordinate shared Chrome DevTools MCP access across Antigravity and OpenCode sessions: lease status, FIFO waiters, handoff, yield, release, and cross-agent messaging.",
          autoinvoke: true,
          path: "/plugin/browser-lease/SKILL.md" as unknown as typeof editor extends {
            add(skill: infer S): void;
          }
            ? S extends { path: infer P }
              ? P
              : never
            : never,
          content: loadSkillContent(),
        });
      });
      registrations.push(skillReg);

      return async () => {
        controller.abort();
        for (const registration of registrations) {
          try {
            await registration.dispose();
          } catch {
            // Ignore disposal failures during unload.
          }
        }
      };
    },
  });
}

export default createBrowserLeasePlugin();
