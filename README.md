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
  Windows), and listens on one of:
  - **Windows: HTTP** on `127.0.0.1` (or `--bind <ip>`). Named pipes are not
    usable here: Windows blocks non-elevated clients from pipes owned by an
    elevated (High integrity) process, and neither Node nor the standard ACL
    tools can change a pipe's security descriptor. HTTP on loopback has no
    such boundary.
  - **Linux/macOS: a unix socket** by default, or **TCP** with `--tcp`.
- Because the daemon runs as root, it hands the state dir, token, pid/endpoint
  files and unix socket back to the invoking user (`pkexec`'s `PKEXEC_UID` /
  `sudo`'s `SUDO_UID`); the socket is `0600` owned by you, so your
  user-level clients can read the token and connect. Via `run0` there is no
  equivalent uid hint, so those files stay root-owned (use `pkexec` or
  `sudo` if you need user-level access to the state files).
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
pi install npm:@adix7/pi-elevated   # registers the extension in Pi
npm install -g @adix7/pi-elevated   # puts the `pi-elevated` CLI on PATH
pi-elevated start                   # approve the elevation prompt
```

From a checkout instead: `pi install /absolute/path/to/pi-elevated`, then
`npm ci && npm run build && npm link` for the CLI.

Then in Pi: `/elevated on` → approve → ask the agent to use `elevated_bash`.

## CLI

| Command | Description |
|---|---|
| `pi-elevated start [options]` | Start the daemon elevated |
| `pi-elevated daemon [options]` | Run the daemon (must already be elevated) |
| `pi-elevated status` | Daemon state, pending approvals |
| `pi-elevated approve <id>` / `deny <id>` | Approve / deny a pending connection |
| `pi-elevated stop` | Stop the daemon |

Options for `start` / `daemon`:

| Option | Description |
|---|---|
| `--tcp` | Use TCP instead of a unix socket (unix-like systems only) |
| `--bind <ip>` | Bind address for the http (Windows) or tcp server; default `127.0.0.1`. Non-loopback requires `--apikey` |
| `--apikey <key>` | Require this API key from every client (env fallback: `PI_ELEVATED_API_KEY`) |

Authentication: without `--apikey`, clients prove local file access with the
per-start token (`0600`). With `--apikey`, every request must carry the key
(`x-api-key` header over HTTP / `apiKey` field on socket transports) and the
token is not required — this is what makes binding to a routable address
possible. The Pi extension reads the key from `PI_ELEVATED_API_KEY`.

## Development

```bash
npm ci
npm test          # builds + runs node:test tests
```

## Security notes

- The token proves the client read a user-only file; it is **not** a
  substitute for approval — a human must still approve each connection.
- An API key configured with `--apikey` is required for every request when
  set, but is still **not** a substitute for per-connection approval.
- Binding to a non-loopback address **requires** `--apikey` (the daemon
  refuses to start otherwise) and exposes an unencrypted HTTP endpoint —
  put it behind TLS (reverse proxy) or keep it on loopback. On Windows a
  firewall prompt may appear for non-loopback binds.
- On Unix, `start` passes `--apikey`/`--bind` to the elevated helper via argv
  (sudo/pkexec/run0 strip the environment), so the key is briefly visible in
  the process list to other local users. On Windows, UAC elevation drops the
  environment entirely, so `start` stages the config in a user-only
  (`0600`) `start-config.json` in the state dir; the daemon reads it as a
  fallback and deletes it on shutdown.
- Child processes are killed via process-group kill (Linux) or
  `taskkill /T` (Windows) on timeout/abort.
