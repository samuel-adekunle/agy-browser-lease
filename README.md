# browser-lease

Peer-coordinated shared Chrome browser lease, FIFO waiter queue, and cross-agent
handoff plugin for **Antigravity (`agy`)** and **OpenCode V2**.

When multiple Antigravity conversations, OpenCode sessions, or subagents share a
single Chrome instance via Chrome DevTools MCP (`--autoConnect`), concurrent tool
calls can overwrite navigation, race on clicks, or fight over tabs.
`browser-lease` serializes `mcp_chrome_devtools_*` and OpenCode `chrome_*` tool
calls through one shared state file (`browser-lease.json`) with:

- **Cross-agent mutual exclusion** keyed on `peerKey` (`agent:rootSessionId`) and
  individual session ID, so `agy` and OpenCode block each other while
  parent-to-child subagent takeover still works without deadlocking.
- **FIFO waiter queue & handoff reservation** on release or `handoff`, with a
  grace window so the next waiter cannot be barged in on.
- **Bounded blocking wait** (default `8s`) that releases the file lock while
  sleeping before denying with holder details and queue position.
- **Real liveness checks** for both agents:
  - `agy`: `product.v1.ConversationService/GetConversation` over loopback
    (`cli-server.json` / `ANTIGRAVITY_*`), reaping missing, archived, or idle
    conversations.
  - OpenCode: loopback `GET /api/session/active` and
    `GET /api/session/{sessionID}` using `service.json` credentials (or
    in-plugin `ctx.session.get`), reaping idle, missing, or archived sessions and
    walking `parentID` to root sessions.
  - Unreachable endpoints fall back to renewable TTL expiry.
- **Guarded cross-agent wakeups:** `[browser-lease]`-tagged messages via
  `handoff --notify` / `message`, with peer allowlisting, 400-char cap, 15s
  per-direction cooldown, and one-reply-per-cycle loop protection. OpenCode
  sessions wake through `session.prompt` / loopback prompt API; `agy` sessions
  wake through a detached `agy --conversation <id> --disable-slash-commands
  --print-timeout 60s -p <text>` invocation (never `--server` and never
  `--dangerously-skip-permissions`).
- **Native OpenCode V2 plugin:** registers `browser_lease` tools
  (`status`, `handoff`, `yield`, `release`, `enqueue`, `message`), the
  `browser-lease` skill, `execute.before`/`execute.after` tool hooks, and
  session idle/delete/archive/interrupt event release.

## Install

Requires Node.js on `PATH` (already required by `chrome-devtools-mcp`). The
`agy` hook bundle (`hooks/browser-lease.mjs`) is committed as a zero-dependency
Node ESM bundle.

### Antigravity (`agy`)

```bash
git clone --depth 1 https://github.com/samuel-adekunle/browser-lease /tmp/browser-lease
agy plugin install /tmp/browser-lease
rm -rf /tmp/browser-lease
```

Validate before installing:

```bash
agy plugin validate https://github.com/samuel-adekunle/browser-lease --strict
```

### OpenCode V2

```bash
opencode plugin add github:samuel-adekunle/browser-lease#main
opencode plugin list
```

A bare `github:samuel-adekunle/browser-lease` spec pins the installed revision
until `opencode plugin update`; `#main` tracks updates automatically.

Verify shared state:

```bash
bun ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs status
```

## Configuration

Environment variables prefer `BROWSER_LEASE_*` with legacy `AGY_BROWSER_LEASE_*`
fallbacks:

| Variable | Default | Range / Notes |
| :--- | :--- | :--- |
| `BROWSER_LEASE_DIR` (fallback `AGY_BROWSER_LEASE_DIR`) | `XDG_RUNTIME_DIR`, `/run/user/$UID` (Linux if present), else `~/.local/state/browser-lease` | Directory holding `browser-lease.json` and `browser-lease.lock` |
| `BROWSER_LEASE_TTL_SECONDS` | `300` | Min `15`. Renewable TTL for an active lease |
| `BROWSER_LEASE_WAIT_MS` | `8000` | `0` to `12000`. Set `0` to deny immediately |
| `BROWSER_LEASE_GRACE_SECONDS` | `45` | `5` to `300`. Reservation window for the next waiter on release or `handoff` |
| `BROWSER_LEASE_WAITER_TTL_SECONDS` | `900` | `60` to `7200`. Expiry for idle waiters |
| `BROWSER_LEASE_MESSAGE_COOLDOWN_SECONDS` | `15` | `0` to `300`. Per-direction message rate limit |

OpenCode service discovery checks `OPENCODE_SERVER_URL` +
`OPENCODE_SERVER_PASSWORD`, `~/.local/state/opencode/service.json`, and
`~/.config/opencode/service.json` (loopback only, HTTP Basic auth with
`opencode:<password>`).

## CLI Usage

```bash
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs status
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs handoff agy:<uuid> [--grace <sec>] [--from <agent:id>] [--force] [--notify]
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs handoff opencode:ses_<id> [--from agy:<uuid>] [--notify]
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs yield [--peer <agent:id>] [--conversation-id <id>]
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs release [--peer <agent:id>] [--conversation-id <id>] [--force]
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs enqueue [--note "<text>"] [--peer <agent:id>] [--conversation-id <id>]
node ~/.gemini/config/plugins/browser-lease/hooks/browser-lease.mjs message <agent:id> "<text>" [--from <agent:id>] [--kind request|handoff|reply|notify]
```

## How It Works

1. **`agy` `PreToolUse` (`mcp_chrome_devtools_.*`, timeout `20s`):** acquires or
   renews the shared lease, waits up to `BROWSER_LEASE_WAIT_MS`, or denies and
   queues the root conversation with holder/queue details.
2. **OpenCode `execute.before` / `execute.after`:** same acquire/wait/deny flow
   for `chrome_*` tools (prefixes configurable via plugin option
   `toolPrefixes`); `execute.after` extends TTL after long tool calls.
3. **Release paths:** `agy` `Stop` hook, OpenCode `session.idle` /
   `session.deleted` / `session.archived` / `session.execution.failed` /
   `session.execution.interrupted` events (filtered to the plugin's location),
   plus manual `release`/`handoff`/`yield`.
4. **State schema (`version: 3`):** `ActiveLease`, `WaiterEntry`, `Reservation`,
   and bounded `messageLog` keyed by `agent`, `sessionId`, `rootSessionId`,
   `peerKey`, and optional `locationDir`/`pid`. Legacy v1/v2 state files upgrade
   in-memory on read.
5. **Fail-open `agy` hooks:** unexpected errors in hook invocations emit `{}` and
   exit `0` so a broken state file cannot wedge unrelated tool calls.

## Development

```bash
bun install
make check
agy plugin validate . --strict --json
```

`make check` rebuilds `hooks/browser-lease.mjs`, runs strict TypeScript checks,
Biome lint/format, and the Bun unit/integration/plugin tests. Repository
scripts live in the `Makefile` so `package.json` stays free of npm lifecycle
scripts during OpenCode Git installs.

## Limitations

- Cooperative lease only: it prevents accidental collisions between cooperative
  agents, not a hard security boundary against uncooperative processes.
- `agy` and OpenCode liveness RPCs are best-effort; unreachable endpoints fall
  back cleanly to renewable TTL expiry and explicit release events.
- OpenCode currently guards tools whose names start with `chrome_`,
  `chrome-devtools_`, `mcp_chrome_devtools_`, or `tools.chrome.` by default;
  pass `toolPrefixes` in plugin options if your MCP server is named differently.
- `agy` messaging spawns a detached print turn on the target conversation; the
  target must still have browser permissions/approvals in place.

## License

MIT
