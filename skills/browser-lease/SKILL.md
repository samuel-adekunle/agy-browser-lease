---
name: browser-lease
description: >-
  Coordinate shared Chrome DevTools MCP access across Antigravity and OpenCode
  conversations, subagents, and agents: inspect the active browser lease and
  waiter queue, send guarded peer messages, yield a queue spot, or hand off and
  release Chrome cleanly. Use whenever a Chrome tool call is denied by the
  browser-lease hook or when handing Chrome to another agent.
---

# Browser Lease Coordination (`browser-lease`)

This plugin serializes access to a shared Chrome DevTools MCP session across
Antigravity (`agy`) and OpenCode sessions and subagents. It combines a
file-backed lease (`browser-lease.json`) with a visible FIFO waiter queue, a
short reservation grace window on release, and guarded cross-agent messages so
peers coordinate instead of polling or colliding on tabs.

## Invoking the Helper

- **OpenCode:** use the native `browser_lease` tools registered by the plugin:
  `status`, `handoff`, `yield`, `release`, `enqueue`, and `message` (effective
  tool names `browser_lease_status`, etc., or `tools.browser_lease.*` in Code
  Mode).
- **Antigravity (`agy`):** use the exact `node "<scriptPath>" ...` command
  printed in the `PreToolUse` denial reason, or resolve it relative to this
  `SKILL.md`:

```bash
node '<directory-containing-this-SKILL.md>/../../hooks/browser-lease.mjs' <command>
```

Installed globally under `~/.gemini/config/plugins/browser-lease/`:

```bash
node "$HOME/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs" status
```

Peers are addressed as `agy:<conversationId>` or `opencode:<sessionId>` (bare
UUIDs default to `agy`; bare `ses_*` IDs default to `opencode`).

## Subcommands

| Command | Purpose |
| :--- | :--- |
| `status` | Prune stale state and print the active lease, reservation, waiter queue, and message log as JSON. |
| `handoff <agent:id> [--grace <sec>] [--from <agent:id>] [--force] [--notify]` | Release your lease (or force), reserve Chrome for the target peer's root session, and return `notifyRecipient`. With `--notify`, also send a tagged handoff wakeup. |
| `yield [--peer <agent:id>] [--conversation-id <id>]` | Remove your peer from the waiter queue, clear any reservation held for you, and return `promotedReservation` and `nextWaiter` if another peer is promoted. |
| `release [--force] [--peer <agent:id>] [--conversation-id <id>]` | Release your active lease early, promote `waiters[0]` into a reservation, and return `nextWaiter`. |
| `enqueue [--note <text>] [--peer <agent:id>] [--conversation-id <id>]` | Add or update your peer in the waiter queue with an optional priority or task note. |
| `message <agent:id> <text...> [--from <agent:id>] [--kind <request\|handoff\|reply\|notify>] [--reply]` | Send a `[browser-lease]`-tagged message to the current holder, reservation owner, or a queued peer. |

## Peer Deliberation & Chained Handoff Protocol

1. **Denied at queue position `#1` (or holding an unclaimed peer reservation):**
   - Message the holder peer (shown in the denial message) with a short note
     covering your task and urgency, requesting a handoff ping once Chrome frees
     up.
   - Do not poll in a loop. End the turn cleanly so the holder's ping wakes you.
2. **Denied at queue position `#2+`:**
   - Message the peer directly ahead of you in the queue to chain a handoff ping
     so wakeups flow down the line.
   - Message the holder and peers ahead only when urgent. A peer who agrees to
     step aside runs `yield`. The holder transfers Chrome directly with
     `handoff <peer>`.
3. **When holding Chrome and a peer requests access:**
   - Reply once via tagged `reply` acknowledging the request with a brief ETA.
   - As soon as your browser steps finish (even mid-turn before non-browser
     work), run `handoff <peer>` with `--notify` (or `handoff` followed by
     `message <notifyRecipient>`) and release so they wake within the
     reservation grace window.
4. **Same-conversation subagent collision:**
   - The active lease tracks individual session IDs, while the waiter queue and
     reservation target track root sessions (`opencode:<rootSessionId>` for
     OpenCode subagents, `agy:<rootConversationId>` for Antigravity).
   - If denied because another subagent in your own conversation already holds
     Chrome, serialize those browser subagents instead of running them in
     parallel.

## Messaging Guardrails

- Messages are prefixed `[browser-lease from=<peer> kind=<kind>]` and capped at
  400 characters.
- Only the current lease holder, reservation owner, or queued waiters can be
  messaged; arbitrary sessions are rejected.
- Per-sender/target cooldown defaults to `15s`
  (`BROWSER_LEASE_MESSAGE_COOLDOWN_SECONDS`).
- A `reply` requires a pending inbound `request` or `handoff` and is allowed
  once per cycle to prevent ping-pong wakes.
