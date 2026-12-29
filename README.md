# pi-elevated

Run elevated commands from [Pi](https://pi.dev) without running Pi itself
elevated. A separate daemon runs as root (Linux) / Administrator (Windows)
and executes `bash -c` / `pwsh -Command` on its behalf. No GUI anywhere.

## How it works

- `pi-elevated start` elevates itself (`pkexec` → `run0` → `sudo` on Linux,
  UAC via `Start-Process -Verb RunAs` on Windows) and starts the daemon.
- The daemon generates a fresh random GUID token on every start, writes it
  (user-only, `0600`) plus an `endpoint.json` to the state dir
  (`~/.local/state/pi-elevated` on Linux, `%LOCALAPPDATA%\pi-elevated` on
  Windows), and listens on a Unix socket / named pipe. No TCP listener.
- The Pi extension registers an `elevated_bash` tool, **disabled by default**.
  `/elevated on` authenticates with the token; the daemon then creates a
  *pending* connection. A human must approve it — via the TUI confirm dialog,
  or, in headless/print/RPC mode, from another terminal:

  ```
  pi-elevated status            # see pending connection ids
  pi-elevated approve <id>      # asks y/N in the terminal
  pi-elevated deny <id>
  ```

- Approvals are per-connection and expire after 5 minutes; `/elevated off`,
  session shutdown, or a daemon restart revokes everything. Every `exec` is
  re-checked against an approved session on the daemon side.

## Install

```bash
npm install -g pi-elevated          # or: git clone … && npm ci && npm run build && npm link
ln -s /path/to/pi-elevated/extension ~/.pi/agent/extensions/pi-elevated
pi-elevated start                   # approve the elevation prompt
```

Then in Pi: `/elevated on` → approve → ask the agent to use `elevated_bash`.

## CLI

| Command | Description |
|---|---|
| `pi-elevated start` | Start the daemon elevated |
| `pi-elevated daemon` | Run the daemon (must already be elevated) |
| `pi-elevated status` | Daemon state, pending approvals |
| `pi-elevated approve <id>` / `deny <id>` | Approve / deny a pending connection |
| `pi-elevated stop` | Stop the daemon |

## Development

```bash
npm ci
npm test          # builds + runs node:test tests
```

## Security notes

- The token proves the client read a user-only file; it is **not** a
  substitute for approval — a human must still approve each connection.
- On Windows, Node cannot set a named-pipe security descriptor, so the pipe
  uses a random per-start name plus token + approval gating. Verify the
  effective pipe ACL on your Windows build.
- Child processes are killed via process-group kill (Linux) or
  `taskkill /T` (Windows) on timeout/abort.
