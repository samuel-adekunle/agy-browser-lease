# agy-browser-lease

Peer-coordinated shared Chrome browser lease and FIFO waiter queue plugin for
Antigravity (CLI, IDE, and App).

When multiple Antigravity conversations or subagents share a single Chrome
instance via Chrome DevTools MCP (`--autoConnect`), concurrent tool calls can
overwrite navigation, race on clicks, or fight over tabs. `browser-lease`
serializes `mcp_chrome_devtools_*` calls through a zero-dependency Node ESM
hook (`hooks/browser-lease.mjs`) with:

- **Cross-conversation mutual exclusion** keyed on `conversationId` (so
  parallel browser subagents inside the same conversation cannot collide, while
  parent-to-child takeover still works without deadlocking).
- **FIFO waiter queue & handoff reservation** keyed on `rootConversationId`
  (waiters survive `RUN_STATE_IDLE` and `Stop` while waiting for a ping, and on
  release the next waiter gets a short reservation grace window before any new
  caller can barge in).
- **Bounded blocking wait** (default `8s`, configurable) that releases the lock
  between retries to absorb brief overlaps before denying.
- **Liveness checks via `product.v1.ConversationService/GetConversation`**
  using `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` (with fallback to
  `~/.gemini/antigravity-cli/daemon/cli-server.json`) so crashed or stopped
  lease holders are reaped immediately.
- **Peer deliberation CLI** (`status`, `handoff`, `yield`, `release`,
  `enqueue`) plus a progressive-disclosure `browser-lease` skill so agents can
  negotiate priority and chain handoff pings via `send_message`.

## Install

Requires Node.js on `PATH` (already required by `chrome-devtools-mcp`). No Bun
runtime or `npm install` is needed by end users because `hooks/browser-lease.mjs`
is committed as a zero-dependency Node ESM bundle.

```bash
git clone --depth 1 https://github.com/samuel-adekunle/agy-browser-lease /tmp/agy-browser-lease
agy plugin install /tmp/agy-browser-lease
rm -rf /tmp/agy-browser-lease
```

To validate the repository remotely without installing:

```bash
agy plugin validate https://github.com/samuel-adekunle/agy-browser-lease --strict
```

Verify installation:

```bash
agy plugin list
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs status
```

## Configuration

All timings can be overridden via environment variables:

| Variable | Default | Range / Notes |
| :--- | :--- | :--- |
| `AGY_BROWSER_LEASE_DIR` | `XDG_RUNTIME_DIR`, `/run/user/$UID` (Linux if present), else `~/.gemini/runtime` | Directory holding `agy-browser-lease.json` and `agy-browser-lease.lock` |
| `AGY_BROWSER_LEASE_TTL_SECONDS` | `300` | Min `15`. Renewable TTL for an active lease |
| `AGY_BROWSER_LEASE_WAIT_MS` | `8000` | `0` to `12000`. Set `0` to deny immediately |
| `AGY_BROWSER_LEASE_GRACE_SECONDS` | `45` | `5` to `300`. Reservation window for the next waiter on release or `handoff` |
| `AGY_BROWSER_LEASE_WAITER_TTL_SECONDS` | `900` | `60` to `7200`. Expiry for idle waiters |

## CLI Usage

```bash
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs status
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs handoff <targetConversationId> [--grace <sec>] [--from <id>] [--force]
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs yield [--conversation-id <id>]
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs release [--conversation-id <id>] [--force]
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs enqueue [--note "<text>"] [--conversation-id <id>]
```

## How It Works

1. **`PreToolUse` (`mcp_chrome_devtools_.*`, timeout `20s`):**
   - Renews immediately if the caller owns the lease.
   - Allows parent-to-child takeover if a root conversation touched Chrome and
     then spawned a browser subagent.
   - Waits up to `AGY_BROWSER_LEASE_WAIT_MS` (releasing the file lock while
     sleeping every `250ms`) when another conversation or subagent holds Chrome
     or a reservation is active.
   - If still busy, upserts the caller's `rootConversationId` into `waiters`
     (skipping self-enqueue on same-root sibling collisions) and denies with
     the active holder link, queue position, peers ahead, `send_message`
     guidance, and the exact resolved helper command path.
2. **`Stop` (timeout `10s`):**
   - Ignores `fullyIdle: false`.
   - Releases the active lease if held by the stopping conversation (or its root
     when `fullyIdle: true`), promotes `waiters[0]` into a `reservation` with
     the configured grace window, and keeps waiters intact so standing-by peers
     never lose their spot.
3. **Fail-open hook safety:** Unexpected errors inside hook invocations emit
   `{}` and exit `0` so a broken state file cannot wedge unrelated tool calls.

## Development

```bash
bun install
bun run check
agy plugin validate . --strict --json
```

`bun run check` rebuilds `hooks/browser-lease.mjs`, runs strict TypeScript
checks (`src/` against `@types/node` only, `tests/` against Bun + Node), runs
Biome lint/format checks, and executes the unit and Node smoke tests.

## Limitations

- Antigravity user and plugin `PreToolUse` hooks are fail-open by design; this
  plugin prevents accidental collisions between cooperative agents rather than
  acting as a hard security boundary.
- `product.v1.ConversationService` is best-effort. When unreachable, leases
  fall back cleanly to renewable TTL expiry and `Stop` release.
- Currently guards `mcp_chrome_devtools_.*` tools only.

## License

MIT
