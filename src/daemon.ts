import { createServer, type Server, type Socket } from "node:net";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { platform } from "node:os";
import {
  APPROVAL_TIMEOUT_MS, generateToken, isElevated, tokenMatches,
  endpointPath, pidPath, socketPath, stateDir, tokenPath,
  type ClientMessage, type PendingInfo, type ServerMessage,
} from "./protocol.js";
import { runCommand, type ExecResult } from "./exec.js";
import { elevatedUser, isWindowsAdmin } from "./elevate.js";

interface Pending {
  info: PendingInfo;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
}

interface Conn {
  socket: Socket;
  authed: boolean;
  client?: "extension" | "cli";
  sessionId?: string;
  abortExec?: () => void;
}

export async function runDaemon(): Promise<void> {
  const elevated = platform() === "win32" ? isWindowsAdmin() : isElevated();
  if (!elevated) {
    console.error("pi-elevated daemon: not running elevated. Use `pi-elevated start`.");
    process.exit(1);
  }
  mkdirSync(stateDir(), { recursive: true });
  const token = generateToken();
  writeFileSync(tokenPath(), token, { mode: 0o600 });
  writeFileSync(pidPath(), String(process.pid), { mode: 0o600 });

  const path = socketPath();
  if (platform() !== "win32") {
    try { rmSync(path, { force: true }); } catch { /* ignore */ }
  }
  const startedAt = new Date().toISOString();
  const user = elevatedUser();
  writeFileSync(endpointPath(), JSON.stringify({
    kind: platform() === "win32" ? "pipe" : "unix",
    path, pid: process.pid, startedAt, elevated: true, elevatedUser: user,
  }, null, 2), { mode: 0o600 });

  const pending = new Map<string, Pending>();
  const sessions = new Map<string, Conn>();
  let server: Server | undefined;
  let shuttingDown = false;

  const send = (socket: Socket, msg: ServerMessage) => {
    if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\n");
  };

  const resolvePending = (connectionId: string, approved: boolean): boolean => {
    const p = pending.get(connectionId);
    if (!p) return false;
    clearTimeout(p.timer);
    pending.delete(connectionId);
    p.resolve(approved);
    return true;
  };

  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const p of pending.values()) { clearTimeout(p.timer); p.resolve(false); }
    pending.clear();
    try { server?.close(); } catch { /* ignore */ }
    for (const f of [endpointPath(), tokenPath(), pidPath(), platform() === "win32" ? "" : path]) {
      if (f) { try { rmSync(f, { force: true }); } catch { /* ignore */ } }
    }
    process.exit(code);
  };
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));

  const handleExec = async (conn: Conn, msg: Extract<ClientMessage, { type: "exec" }>) => {
    const ac = new AbortController();
    conn.abortExec = () => ac.abort();
    const result: ExecResult = await runCommand({
      command: msg.command, cwd: msg.cwd, timeoutMs: msg.timeoutMs, signal: ac.signal,
      onOutput: (stream, data) => send(conn.socket, { type: "output", stream, data }),
    });
    conn.abortExec = undefined;
    send(conn.socket, { type: "exec_done", ...result });
  };

  server = createServer((socket) => {
    const conn: Conn = { socket, authed: false };
    let buf = "";
    const fail = (message: string, closeSocket = false) => { send(socket, { type: "error", message }); if (closeSocket) socket.end(); };

    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: ClientMessage;
        try { msg = JSON.parse(line) as ClientMessage; } catch { fail("invalid JSON"); return; }
        void (async () => {
          if (msg.type === "auth") {
            if (!tokenMatches(msg.token, token)) { fail("invalid token", true); return; }
            conn.authed = true;
            conn.client = msg.client;
            if (msg.client === "cli") {
              send(socket, { type: "auth_ok", role: "cli" });
              return;
            }
            const info: PendingInfo = {
              connectionId: randomUUID(),
              cwd: msg.cwd, pid: msg.pid,
              requestedAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + APPROVAL_TIMEOUT_MS).toISOString(),
            };
            send(socket, { type: "auth_ok", role: "pending", pending: info });
            const approved = await new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => resolvePending(info.connectionId, false), APPROVAL_TIMEOUT_MS);
              pending.set(info.connectionId, { info, resolve, timer });
            });
            if (!approved) { fail("connection not approved"); return; }
            conn.sessionId = randomUUID();
            sessions.set(conn.sessionId, conn);
            send(socket, { type: "approved", sessionId: conn.sessionId, elevatedUser: user });
            return;
          }
          if (!conn.authed) { fail("not authenticated", true); return; }
          switch (msg.type) {
            case "approve": {
              if (!pending.has(msg.connectionId)) { fail(`unknown pending connection: ${msg.connectionId}`); return; }
              resolvePending(msg.connectionId, msg.approved);
              break;
            }
            case "exec":
              if (!conn.sessionId) { fail("not approved"); return; }
              await handleExec(conn, msg);
              break;
            case "abort": conn.abortExec?.(); break;
            case "status":
              send(socket, {
                type: "status", running: true, pid: process.pid, elevated: true,
                elevatedUser: user, startedAt,
                pending: [...pending.values()].map((p) => p.info),
                sessions: [...sessions.keys()],
              });
              break;
            case "stop":
              send(socket, { type: "status", running: true, pid: process.pid, elevated: true, elevatedUser: user, startedAt, pending: [], sessions: [] });
              setTimeout(() => shutdown(0), 50);
              break;
            case "close": socket.end(); break;
          }
        })().catch((err) => fail(String(err?.message ?? err)));
      }
    });
    socket.on("close", () => {
      if (conn.sessionId) sessions.delete(conn.sessionId);
      conn.abortExec?.();
    });
    socket.on("error", () => { /* close handler cleans up */ });
  });

  server.listen(path, () => {
    console.log(`pi-elevated daemon listening on ${path} as ${user} (pid ${process.pid})`);
  });
}
