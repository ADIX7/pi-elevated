#!/usr/bin/env node
import { connect, type Socket } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { platform, homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runDaemon } from "./daemon.js";
import { startElevatedDaemon } from "./elevate.js";
import { endpointPath, stateDir, tokenPath, type EndpointInfo } from "./protocol.js";

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), "cli.js");

function readEndpoint(): EndpointInfo | undefined {
  try { return JSON.parse(readFileSync(endpointPath(), "utf8")) as EndpointInfo; } catch { return undefined; }
}

function readToken(): string | undefined {
  try { return readFileSync(tokenPath(), "utf8").trim() || undefined; } catch { return undefined; }
}

function rpc<T>(message: object, timeoutMs = 10_000): Promise<T> {
  const ep = readEndpoint();
  const token = readToken();
  if (!ep || !token) return Promise.reject(new Error("pi-elevated daemon not running (no endpoint/token file)"));
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(ep.path);
    let buf = "";
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("timed out waiting for daemon")); }, timeoutMs);
    socket.on("connect", () => {
      socket.write(JSON.stringify({ type: "auth", token, client: "cli" }) + "\n");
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
      if (nl2 >= 0) { clearTimeout(timer); socket.destroy(); resolve(JSON.parse(rest.slice(0, nl2)) as T); }
    });
    socket.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

async function askYesNo(question: string): Promise<boolean> {
  process.stdout.write(`${question} [y/N] `);
  for await (const line of process.stdin) {
    return /^y(es)?$/i.test(line.trim());
  }
  return false;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "daemon":
      await runDaemon();
      return 0;
    case "start": {
      if (platform() === "win32") {
        const { isWindowsAdmin } = await import("./elevate.js");
        if (isWindowsAdmin()) { await runDaemon(); return 0; }
      } else if (process.getuid?.() === 0) { await runDaemon(); return 0; }
      if (readEndpoint() && readToken()) {
        console.log("pi-elevated daemon appears to already be running.");
        return 0;
      }
      if (startElevatedDaemon(scriptPath)) {
        console.log("Elevation requested. Approve the prompt (pkexec / run0 / sudo / UAC), then check `pi-elevated status`.");
        return 0;
      }
      console.error("No elevation helper found (pkexec, run0, sudo, or PowerShell).");
      return 1;
    }
    case "status": {
      const ep = readEndpoint();
      if (!ep || !existsSync(tokenPath())) {
        console.log("pi-elevated daemon: not running");
        return 1;
      }
      try {
        const s = await rpc<{ type: "status"; pid: number; elevated: boolean; elevatedUser: string; startedAt: string; pending: unknown[]; sessions: string[] }>({ type: "status" });
        console.log(`running: pid=${s.pid} elevated=${s.elevated} user=${s.elevatedUser} started=${s.startedAt}`);
        console.log(`pending approvals: ${s.pending.length}`);
        for (const p of s.pending as Array<Record<string, unknown>>) {
          console.log(`  ${p.connectionId}  cwd=${p.cwd ?? "?"} pid=${p.pid ?? "?"} expires=${p.expiresAt}`);
        }
        console.log(`approved sessions: ${s.sessions.length}`);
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
      const s = await rpc<{ pending: Array<{ connectionId: string; cwd?: string; pid?: number; expiresAt: string }> }>({ type: "status" }).catch((e) => { console.error(e.message); process.exit(1); });
      const p = s.pending.find((x) => x.connectionId === connectionId);
      if (!p) { console.error(`No pending connection ${connectionId}. Run \`pi-elevated status\`.`); return 1; }
      console.log(`Pending elevated connection:\n  cwd: ${p.cwd ?? "?"}\n  pid: ${p.pid ?? "?"}\n  expires: ${p.expiresAt}`);
      const approved = cmd === "approve" ? await askYesNo("Allow this connection to run elevated commands?") : false;
      if (!approved) {
        await rpc({ type: "approve", connectionId, approved: false });
        console.log("Denied.");
        return 0;
      }
      await rpc({ type: "approve", connectionId, approved: true });
      console.log("Approved.");
      return 0;
    }
    case "stop":
      await rpc({ type: "stop" });
      console.log("Daemon stop requested.");
      return 0;
    default:
      console.log(`pi-elevated — elevated commands for Pi (no GUI)

Usage:
  pi-elevated start            Start the daemon elevated (pkexec/run0/sudo or UAC)
  pi-elevated daemon           Run the daemon (must already be elevated)
  pi-elevated status           Show daemon + pending approvals
  pi-elevated approve <id>     Approve a pending connection (asks y/N)
  pi-elevated deny <id>        Deny a pending connection
  pi-elevated stop             Stop the daemon

State dir: ${stateDir()} (token, endpoint.json — user-only)`);
      return cmd ? 1 : 0;
  }
}

main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
