#!/usr/bin/env node
import { connect, type Socket } from "node:net";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runDaemon } from "./daemon.js";
import { startElevatedDaemon, isWindowsAdmin } from "./elevate.js";
import {
  endpointPath, pidPath, httpBase, resolveBind, startConfigPath, stateDir, tokenPath,
  type EndpointInfo, type StartConfig, type TransportKind,
} from "./protocol.js";

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), "cli.js");

function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { name?: string; version?: string };
    return `${pkg.name ?? "pi-elevated"} v${pkg.version ?? "0.0.0"}`;
  } catch {
    return "pi-elevated";
  }
}

interface CliFlags { tcp: boolean; bind?: string; apikey?: string; stateDir?: string; version?: boolean }
interface ParsedArgs { cmd?: string; rest: string[]; flags: CliFlags }

function parseArgs(argv: string[]): ParsedArgs {
  const flags: CliFlags = { tcp: false };
  const rest: string[] = [];
  let cmd: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--version" || a === "-V") flags.version = true;
    else if (a === "--tcp") flags.tcp = true;
    else if (a === "--bind") flags.bind = argv[++i];
    else if (a === "--apikey") flags.apikey = argv[++i];
    else if (a.startsWith("--bind=")) flags.bind = a.slice("--bind=".length);
    else if (a.startsWith("--apikey=")) flags.apikey = a.slice("--apikey=".length);
    else if (a === "--state-dir") flags.stateDir = argv[++i];
    else if (a.startsWith("--state-dir=")) flags.stateDir = a.slice("--state-dir=".length);
    else if (a.startsWith("-") && a.length > 1) { console.error(`unknown option: ${a}`); process.exit(2); }
    else if (cmd === undefined) cmd = a;
    else rest.push(a);
  }
  return { cmd, rest, flags };
}

function readEndpoint(): EndpointInfo | undefined {
  try { return JSON.parse(readFileSync(endpointPath(), "utf8")) as EndpointInfo; } catch { return undefined; }
}

function readToken(): string | undefined {
  try { return readFileSync(tokenPath(), "utf8").trim() || undefined; } catch { return undefined; }
}

function apiKeyOf(flags: CliFlags): string | undefined {
  return flags.apikey?.trim() || process.env.PI_ELEVATED_API_KEY?.trim() || undefined;
}

function credHeaders(apiKey: string | undefined): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) h["x-api-key"] = apiKey;
  const t = readToken();
  if (t) h["authorization"] = `Bearer ${t}`;
  return h;
}

async function httpJson(method: string, base: string, path: string, headers: Record<string, string>, body?: object, timeoutMs = 10_000): Promise<Record<string, unknown>> {
  const res = await fetch(`${base}${path}`, {
    method, headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let msg: Record<string, unknown> = {};
  try { msg = await res.json() as Record<string, unknown>; } catch { /* non-JSON error */ }
  if (!res.ok || msg.type === "error") throw new Error(String(msg.message ?? `http ${res.status}`));
  return msg;
}

/** Newline-JSON RPC over a unix socket or TCP connection (auth, then one request). */
function socketRpc(ep: EndpointInfo, apiKey: string | undefined, message: object, timeoutMs = 10_000): Promise<Record<string, unknown>> {
  const token = readToken();
  if (!token && !apiKey) return Promise.reject(new Error("pi-elevated daemon not running (no endpoint/token file)"));
  return new Promise((resolve, reject) => {
    const socket: Socket = ep.kind === "unix"
      ? connect(ep.path as string)
      : connect({ host: ep.host as string, port: ep.port as number });
    let buf = "";
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("timed out waiting for daemon")); }, timeoutMs);
    socket.on("connect", () => {
      socket.write(JSON.stringify({ type: "auth", token, apiKey, client: "cli" }) + "\n");
    });
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const first = JSON.parse(buf.slice(0, nl));
      if (first.type === "error") { clearTimeout(timer); socket.destroy(); reject(new Error(first.message)); return; }
      if (first.type !== "auth_ok") return; // wait for the real reply
      socket.write(JSON.stringify(message) + "\n");
      const rest = buf.slice(nl + 1);
      const nl2 = rest.indexOf("\n");
      if (nl2 >= 0) { clearTimeout(timer); socket.destroy(); resolve(JSON.parse(rest.slice(0, nl2)) as Record<string, unknown>); }
    });
    socket.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

async function fetchStatus(ep: EndpointInfo, apiKey: string | undefined): Promise<Record<string, unknown>> {
  const base = httpBase(ep);
  if (base) return httpJson("GET", base, "/status", credHeaders(apiKey));
  return socketRpc(ep, apiKey, { type: "status" });
}

async function askYesNo(question: string): Promise<boolean> {
  process.stdout.write(`${question} [y/N] `);
  for await (const chunk of process.stdin) {
    return /^y(es)?$/i.test(chunk.toString().trim());
  }
  return false;
}

function usage(): string {
  return `pi-elevated — elevated commands for Pi (no GUI)

Usage:
  pi-elevated start [options]     Start the daemon elevated (pkexec/run0/sudo or UAC)
  pi-elevated daemon [options]    Run the daemon (must already be elevated)
  pi-elevated status              Show daemon + pending approvals
  pi-elevated approve <id>        Approve a pending connection (asks y/N)
  pi-elevated deny <id>           Deny a pending connection
  pi-elevated stop                Stop the daemon

Options (start/daemon):
  --version, -V                   Print the version and exit
  --tcp                           Use TCP instead of a unix socket (unix-like systems only)
  --bind <ip>                     Bind address for the http (Windows) or tcp server
                                  (default 127.0.0.1; non-loopback requires --apikey)
  --apikey <key>                  Require this API key from all clients
                                  (env fallback: PI_ELEVATED_API_KEY)
  --state-dir <dir>               State dir for the daemon (default: the
                                  invoking user's). start passes this
                                  automatically; set it only when invoking
                                  daemon directly after elevation.

Transports: Windows uses HTTP on 127.0.0.1 (named pipes are unusable across the
UAC elevation boundary). Unix-like systems use a unix socket by default, or TCP
with --tcp.

State dir: ${stateDir()} (token, endpoint.json — user-only)`;
}

async function main({ cmd, rest, flags }: ParsedArgs): Promise<number> {
  if (flags.version) {
    console.log(packageVersion());
    return 0;
  }
  const apiKey = apiKeyOf(flags);
  switch (cmd) {
    case "daemon": {
      const isWin = platform() === "win32";
      const transport: TransportKind = isWin ? "http" : (flags.tcp ? "tcp" : "unix");
      await runDaemon({ apiKey, bind: flags.bind, transport, stateDir: flags.stateDir });
      // runDaemon() resolves once the server is listening; the server handle
      // keeps the event loop alive. Never exit here — the daemon lives on and
      // exits via its own shutdown() (SIGINT/SIGTERM/`stop`).
      await new Promise<never>(() => {});
      return 0; // unreachable
    }
    case "start": {
      const isWin = platform() === "win32";
      const transport: TransportKind = isWin ? "http" : (flags.tcp ? "tcp" : "unix");
      // Validate before requesting elevation so mistakes fail fast.
      if (transport === "unix") {
        if (flags.bind || process.env.PI_ELEVATED_BIND) {
          console.error("--bind is not supported with unix sockets (use --tcp).");
          return 1;
        }
      } else {
        try { resolveBind(flags.bind || process.env.PI_ELEVATED_BIND, apiKey); }
        catch (err) { console.error((err as Error).message); return 1; }
      }
      if (isWin ? isWindowsAdmin() : process.getuid?.() === 0) {
        await runDaemon({ apiKey, bind: flags.bind, transport, stateDir: flags.stateDir });
        await new Promise<never>(() => {});
        return 0;
      }
      const ep = readEndpoint();
      if (ep) {
        const alive = await (async () => {
          try { await fetchStatus(ep, apiKey); return true; } catch { return false; }
        })();
        if (alive) {
          console.log("pi-elevated daemon appears to already be running.");
          return 0;
        }
        console.log("Daemon endpoint is stale (daemon unreachable) — cleaning up.");
        for (const f of [endpointPath(), tokenPath(), pidPath(), startConfigPath()]) {
          try { rmSync(f, { force: true }); } catch { /* ignore */ }
        }
      }
      if (isWin) {
        // UAC elevation drops the environment, so stage --apikey/--bind in a
        // user-only file the elevated daemon reads as a fallback.
        if (apiKey || flags.bind) {
          try {
            mkdirSync(stateDir(), { recursive: true });
            const cfg: StartConfig = {};
            if (apiKey) cfg.apiKey = apiKey;
            if (flags.bind) cfg.bind = flags.bind;
            writeFileSync(startConfigPath(), JSON.stringify(cfg), { mode: 0o600 });
          } catch (err) {
            console.error(`could not stage the start config: ${(err as Error).message}`);
            return 1;
          }
        }
        const launch = startElevatedDaemon(scriptPath);
        if (launch.launched) {
          console.log("Elevation requested. Approve the UAC prompt, then check `pi-elevated status`.");
          // Stay alive until the UAC helper finishes — exiting now would
          // orphan-kill it (and the prompt) in job-object setups.
          const code = await launch.done;
          if (code !== 0) {
            console.error(`Elevation helper exited with code ${code} — was the UAC prompt declined?`);
            return 1;
          }
          return 0;
        }
        console.error("No elevation helper found (PowerShell).");
        return 1;
      }
      const spawnFlags: string[] = [];
      if (transport === "tcp") spawnFlags.push("--tcp");
      if (flags.bind) spawnFlags.push("--bind", flags.bind);
      if (apiKey) spawnFlags.push("--apikey", apiKey);
      // pkexec/run0/sudo strip the environment, so the elevated daemon must
      // be told explicitly where the invoking user's state dir is; otherwise
      // it would write endpoint/token/socket files under root's home.
      if (!flags.stateDir) spawnFlags.push("--state-dir", stateDir());
      const launch = startElevatedDaemon(scriptPath, { flags: spawnFlags });
      if (launch.launched) {
        console.log("Elevation requested. Approve the prompt (pkexec / run0 / sudo), then check `pi-elevated status`.");
        // Stay alive while the elevation helper authenticates: some setups
        // tear down detached children when the spawner exits, killing the
        // prompt (and the daemon) mid-flight. Poll for the daemon's endpoint
        // file and exit once it appears; pkexec gives up on its own after
        // its interaction timeout, so a deadline keeps us from hanging forever.
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
          if (readEndpoint()) {
            console.log("Daemon started.");
            return 0;
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        console.error("The daemon did not start within 2 minutes — was the prompt declined or timed out?");
        return 1;
      }
      console.error("No elevation helper found (pkexec, run0, sudo).");
      return 1;
    }
    case "status": {
      const ep = readEndpoint();
      if (!ep) {
        console.log("pi-elevated daemon: not running");
        return 1;
      }
      try {
        const s = await fetchStatus(ep, apiKey);
        const loc = ep.kind === "unix" ? ep.path : `${ep.host}:${ep.port}`;
        console.log(`running: pid=${s.pid} transport=${ep.kind} ${loc} elevated=${s.elevated} user=${s.elevatedUser} started=${s.startedAt}`);
        const pending = (s.pending ?? []) as Array<Record<string, unknown>>;
        console.log(`pending approvals: ${pending.length}`);
        for (const p of pending) {
          console.log(`  ${p.connectionId}  cwd=${p.cwd ?? "?"} pid=${p.pid ?? "?"} expires=${p.expiresAt}`);
        }
        const sessions = (s.sessions ?? []) as string[];
        console.log(`approved sessions: ${sessions.length}`);
        return 0;
      } catch (err) {
        console.error(`endpoint exists but daemon unreachable: ${(err as Error).message}`);
        return 1;
      }
    }
    case "approve":
    case "deny": {
      const connectionId = rest[0];
      if (!connectionId) { console.error(`Usage: pi-elevated ${cmd} <connection-id>`); return 1; }
      const ep = readEndpoint();
      if (!ep) { console.error("pi-elevated daemon not running. Start it with `pi-elevated start`."); return 1; }
      const headers = credHeaders(apiKey);
      let pendingList: Array<Record<string, unknown>>;
      try {
        const s = await fetchStatus(ep, apiKey);
        pendingList = (s.pending ?? []) as Array<Record<string, unknown>>;
      } catch (err) { console.error((err as Error).message); return 1; }
      const p = pendingList.find((x) => x.connectionId === connectionId);
      if (!p) { console.error(`No pending connection ${connectionId}. Run \`pi-elevated status\`.`); return 1; }
      console.log(`Pending elevated connection:\n  cwd: ${p.cwd ?? "?"}\n  pid: ${p.pid ?? "?"}\n  expires: ${p.expiresAt}`);
      const approved = cmd === "approve" ? await askYesNo("Allow this connection to run elevated commands?") : false;
      try {
        const base = httpBase(ep);
        if (base) await httpJson("POST", base, "/approve", headers, { connectionId, approved });
        else await socketRpc(ep, apiKey, { type: "approve", connectionId, approved });
      } catch (err) { console.error((err as Error).message); return 1; }
      console.log(approved ? "Approved." : "Denied.");
      return 0;
    }
    case "stop": {
      const ep = readEndpoint();
      if (!ep) { console.log("pi-elevated daemon: not running"); return 1; }
      try {
        const base = httpBase(ep);
        if (base) await httpJson("POST", base, "/stop", credHeaders(apiKey));
        else await socketRpc(ep, apiKey, { type: "stop" });
        console.log("Daemon stop requested.");
        return 0;
      } catch (err) {
        console.error(`could not stop daemon: ${(err as Error).message}`);
        return 1;
      }
    }
    default:
      console.log(cmd ? `unknown command: ${cmd}\n\n${usage()}` : usage());
      return cmd ? 1 : 0;
  }
}

main(parseArgs(process.argv.slice(2))).then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
