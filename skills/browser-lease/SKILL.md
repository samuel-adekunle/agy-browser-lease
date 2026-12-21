---
name: browser-lease
description: >-
  Coordinate shared Chrome DevTools MCP access across concurrent Antigravity
  conversations and subagents: inspect the active browser lease and waiter
  queue, negotiate priority via send_message, yield a queue spot, or hand off
  and release Chrome cleanly. Use whenever a mcp_chrome_devtools_* call is
  denied by the browser-lease hook or when handing Chrome to another agent.
---

# Browser Lease Coordination (`browser-lease`)

This plugin serializes access to a shared Chrome DevTools MCP session across
concurrent Antigravity conversations and subagents. It combines a file-backed
lease with a visible FIFO waiter queue, a short reservation grace window on
release, and explicit peer handoff commands so agents can coordinate cleanly
over `send_message` instead of polling or colliding on tabs.

## Resolving the Helper CLI

Use the exact `node "<scriptPath>" ...` command printed in the `PreToolUse`
denial reason whenever available. When invoking the helper manually without a
denial message, resolve it relative to this `SKILL.md` file:

```bash
node '<directory-containing-this-SKILL.md>/../../hooks/browser-lease.mjs' <command>
```

For example, when installed globally under `~/.gemini/config/plugins/browser-lease/`:

```bash
node "$HOME/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs" status
```

## Subcommands

| Command | Purpose |
| :--- | :--- |
| `status` | Prune stale state and print the active lease, reservation, and waiter queue as JSON. |
| `handoff <targetConversationId> [--grace <sec>] [--from <id>] [--force]` | Release the active lease (if held by you, or with `--force`), reserve Chrome for `<targetConversationId>`'s root conversation, and return `notifyRecipient` for `send_message`. |
| `yield [--conversation-id <id>]` | Remove your root conversation from the waiter queue, clear any reservation held for you, and return `promotedReservation` and `nextWaiter` if another peer is promoted. |
| `release [--force] [--conversation-id <id>]` | Release your active lease early, promote `waiters[0]` (if any) into a reservation, and return `nextWaiter`. |
| `enqueue [--note <text>] [--conversation-id <id>]` | Add or update your root conversation in the waiter queue with an optional priority or task note. |

## Peer Deliberation & Chained Handoff Protocol

1. **Denied at queue position `#1` (or holding an unclaimed peer reservation):**
   - Call `send_message` to the holder's `rootConversationId` (shown in the denial message) with a short note covering your task and urgency, requesting a handoff ping once Chrome frees up.
   - Do not poll in a loop. End the turn cleanly so the holder's ping wakes you up.
2. **Denied at queue position `#2+`:**
   - Call `send_message` to the peer directly ahead of you in the queue to chain a handoff ping so wakeups flow down the line.
   - Message the holder and peers ahead only when your task is urgent and needs priority negotiation. A peer who agrees to step aside runs `yield`. The holder transfers Chrome directly to the chosen recipient by running `handoff <urgentRootId>`.
3. **When holding Chrome and a peer requests access:**
   - Reply immediately via `send_message` acknowledging the request with a brief ETA.
   - As soon as your browser steps finish (even mid-turn before starting non-browser work), run `handoff <peerRootId>` (or `release` if no specific target was requested) and immediately `send_message` the returned `notifyRecipient` (or `nextWaiter.rootConversationId`) so they wake up within the reservation grace window.
4. **Same-conversation subagent collision:**
   - The active lease tracks individual `conversationId` values, while the waiter queue and reservation target track `rootConversationId`.
   - If denied because another subagent in your own conversation already holds Chrome, serialize those browser subagents instead of running them in parallel.
