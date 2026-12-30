import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer, type Socket, type AddressInfo } from "node:net";
import { chmodSync, chownSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { platform } from "node:os";
import {
  APPROVAL_TIMEOUT_MS, callerUid, generateToken, isElevated, readStartConfig, resolveBind, setStateDir, tokenMatches,
  endpointPath, pidPath, socketPath, startConfigPath, stateDir, tokenPath,
  type ClientMessage, type EndpointInfo, type ExecMessage, type PendingInfo,
  type ServerMessage, type StatusMessage, type TransportKind,
} from "./protocol.js";
import { runCommand, type ExecResult } from "./exec.js";
import { elevatedUser, isWindowsAdmin } from "./elevate.js";

export interface DaemonOptions {
  apiKey?: string;
  bind?: string;
  /** State dir passed through by `start` (the invoking user's state dir). */
  stateDir?: string;
  /** Ignored on Windows (always "http"). Unix-like: "unix" (default) or "tcp". */
  transport?: TransportKind;
}

interface SessionRec { abortExec?: () => void }
interface PendingRec { info: PendingInfo; timer: NodeJS.Timeout }
interface Verdict { approved: boolean; sessionId?: string; at: number }

const VERDICT_TTL_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;

export async function runDaemon(opts: DaemonOptions = {}): Promise<void> {
  if (opts.stateDir) setStateDir(opts.stateDir);
  const isWin = platform() === "win32";
  // Resolution order: flag -> env -> user-only start-config file (written by
  // `start` on Windows, where UAC elevation drops the environment).
  const startCfg = readStartConfig();
  const apiKey = opts.apiKey?.trim() || process.env.PI_ELEVATED_API_KEY?.trim() || startCfg.apiKey?.trim() || undefined;
  const bindArg = opts.bind || process.env.PI_ELEVATED_BIND || startCfg.bind;

  let transport: TransportKind;
  if (isWin) {
    transport = "http"; // named pipes are unusable across the UAC boundary; HTTP on loopback is not
  } else {
    transport = opts.transport ?? "unix";
    if (transport === "http") throw new Error("the http transport is Windows-only; use unix or tcp");
    if (transport !== "unix" && transport !== "tcp") throw new Error(`unknown transport: ${String(transport)}`);
  }

  let host: string | undefined;
  if (transport === "unix") {
    if (bindArg) throw new Error("--bind is not supported with unix sockets (use --tcp)");
  } else {
    host = resolveBind(bindArg, apiKey);
  }

  const elevated = isWin ? isWindowsAdmin() : isElevated();
  if (!elevated) {
    console.error("pi-elevated daemon: not running elevated. Use `pi-elevated start`.");
    process.exit(1);
  }

  mkdirSync(stateDir(), { recursive: true });
  // The daemon runs as root but its state dir belongs to the invoking user:
  // hand ownership back so user-level clients can read the token/endpoint
  // and connect to the unix socket. pkexec/sudo tell us the caller's uid;
  // without it (e.g. run0, or started via an all-root login) files stay
  // root-owned.
  const uid = callerUid();
  const handOff = (file: string, mode?: number): void => {
    if (uid === undefined) return;
    try {
      if (mode !== undefined) chmodSync(file, mode);
      // gid -1 = leave group unchanged (chown(2) convention).
      chownSync(file, uid, -1);
    } catch { /* best effort; e.g. filesystems without chown support */ }
  };
  handOff(stateDir());
  const token = generateToken();
  writeFileSync(tokenPath(), token, { mode: 0o600 });
  writeFileSync(pidPath(), String(process.pid), { mode: 0o600 });
  handOff(tokenPath());
  handOff(pidPath());

  const startedAt = new Date().toISOString();
  const user = elevatedUser();

  // ---- shared core state -------------------------------------------------
  const pending = new Map<string, PendingRec>();
  const verdictResolvers = new Map<string, (v: Verdict) => void>();
  const verdicts = new Map<string, Verdict>();
  const sessions = new Map<string, SessionRec>();
  let shuttingDown = false;

  const verdictCleanup = setInterval(() => {
    const now = Date.now();
    for (const [id, v] of verdicts) if (now - v.at > VERDICT_TTL_MS) verdicts.delete(id);
  }, 60_000);
  verdictCleanup.unref();

  /** API key configured -> key required; otherwise the per-start token file. */
  const credOk = (providedKey: string | undefined, providedToken: string | undefined): boolean => {
    if (apiKey) return !!providedKey && tokenMatches(providedKey, apiKey);
    return !!providedToken && tokenMatches(providedToken, token);
  };

  const writeEndpoint = (loc: { path?: string; host?: string; port?: number }) => {
    const info: EndpointInfo = {
      kind: transport, path: loc.path, host: loc.host, port: loc.port,
      pid: process.pid, startedAt, elevated: true, elevatedUser: user,
    };
    writeFileSync(endpointPath(), JSON.stringify(info, null, 2), { mode: 0o600 });
    handOff(endpointPath());
  };

  const resolvePending = (connectionId: string, approved: boolean): Verdict | undefined => {
    const p = pending.get(connectionId);
    if (!p) return verdicts.get(connectionId);
    clearTimeout(p.timer);
    pending.delete(connectionId);
    const sessionId = approved ? randomUUID() : undefined;
    if (sessionId) sessions.set(sessionId, {});
    const v: Verdict = { approved, sessionId, at: Date.now() };
    verdicts.set(connectionId, v);
    verdictResolvers.get(connectionId)?.(v);
    verdictResolvers.delete(connectionId);
    return v;
  };

  const waitVerdict = (connectionId: string): Promise<Verdict> => new Promise((resolve) => {
    const existing = verdicts.get(connectionId);
    if (existing) { resolve(existing); return; }
    verdictResolvers.set(connectionId, resolve);
  });

  const createPending = (cwd?: string, pid?: number): PendingInfo => {
    const info: PendingInfo = {
      connectionId: randomUUID(),
      cwd, pid,
      requestedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + APPROVAL_TIMEOUT_MS).toISOString(),
    };
    const timer = setTimeout(() => { resolvePending(info.connectionId, false); }, APPROVAL_TIMEOUT_MS);
    pending.set(info.connectionId, { info, timer });
    return info;
  };

  const statusMsg = (): StatusMessage => ({
    type: "status", running: true, pid: process.pid, elevated: true,
    elevatedUser: user, startedAt,
    pending: [...pending.values()].map((p) => p.info),
    sessions: [...sessions.keys()],
  });

  const runExecForSession = async (sessionId: string, msg: ExecMessage, emit: (m: ServerMessage) => void): Promise<void> => {
    const rec = sessions.get(sessionId);
    if (!rec) { emit({ type: "error", message: "session not found" }); return; }
    if (rec.abortExec) { emit({ type: "error", message: "session is already running an exec" }); return; }
    const ac = new AbortController();
    rec.abortExec = () => ac.abort();
    const result: ExecResult = await runCommand({
      command: msg.command, cwd: msg.cwd, timeoutMs: msg.timeoutMs, signal: ac.signal,
      onOutput: (stream, data) => emit({ type: "output", stream, data }),
    });
    rec.abortExec = undefined;
    emit({ type: "exec_done", ...result });
  };

  // ---- servers -----------------------------------------------------------
  let server: ReturnType<typeof createServer> | undefined;
  let httpServer: ReturnType<typeof createHttpServer> | undefined;

  if (transport === "unix" || transport === "tcp") {
    const path = transport === "unix" ? socketPath() : "";
    if (transport === "unix") { try { rmSync(path, { force: true }); } catch { /* ignore */ } }
    server = createServer((socket) => {
      let authed = false;
      let sessionId: string | undefined;
      let buf = "";
      const send = (msg: ServerMessage) => { if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\n"); };
      const fail = (message: string, closeSocket = false) => { send({ type: "error", message }); if (closeSocket) socket.end(); };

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
              if (!credOk(msg.apiKey, msg.token)) { fail("invalid credentials", true); return; }
              authed = true;
              if (msg.client === "cli") { send({ type: "auth_ok", role: "cli" }); return; }
              const info = createPending(msg.cwd, msg.pid);
              send({ type: "auth_ok", role: "pending", pending: info });
              const v = await waitVerdict(info.connectionId);
              if (!v.approved || !v.sessionId) { fail("connection not approved"); return; }
              sessionId = v.sessionId;
              send({ type: "approved", sessionId, elevatedUser: user });
              return;
            }
            if (!authed) { fail("not authenticated", true); return; }
            switch (msg.type) {
              case "approve": {
                const v = resolvePending(msg.connectionId, msg.approved);
                if (!v) fail(`unknown pending connection: ${msg.connectionId}`);
                break;
              }
              case "exec":
                if (!sessionId) { fail("not approved"); return; }
                await runExecForSession(sessionId, msg, send);
                break;
              case "abort":
                if (sessionId) sessions.get(sessionId)?.abortExec?.();
                break;
              case "status":
                send(statusMsg());
                break;
              case "stop":
                send(statusMsg());
                setTimeout(() => shutdown(0), 50);
                break;
              case "close": socket.end(); break;
            }
          })().catch((err) => fail(String(err?.message ?? err)));
        }
      });
      socket.on("close", () => { if (sessionId) sessions.delete(sessionId); });
      socket.on("error", () => { /* close handler cleans up */ });
    });
    server.listen(transport === "unix" ? path : { host: host as string, port: 0 }, () => {
      const addr = server!.address() as AddressInfo;
      const loc = transport === "unix" ? path : `${host}:${addr.port}`;
      writeEndpoint(transport === "unix" ? { path } : { host: host as string, port: addr.port });
      // The socket is created root:root (umask-dependent); give the invoking
      // user ownership so connect() (which needs write access) works for them.
      if (transport === "unix") handOff(path, 0o600);
      console.log(`pi-elevated daemon listening on ${transport === "unix" ? loc : `tcp://${loc}`} as ${user} (pid ${process.pid})`);
    });
  } else {
    const json = (res: ServerResponse, code: number, obj: object) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const readBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) throw new Error("request body too large");
        chunks.push(chunk as Buffer);
      }
      if (!chunks.length) return {};
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    };
    const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

    httpServer = createHttpServer((req, res) => {
      void (async () => {
        try {
          const url = new URL(req.url ?? "/", "http://localhost");
          const credKey = str(req.headers["x-api-key"]);
          const authHeader = str(req.headers["authorization"]);
          const credToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
          const sessionId = str(req.headers["x-session-id"]);

          if (req.method === "POST" && url.pathname === "/auth") {
            const body = await readBody(req);
            if (!credOk(credKey, credToken) && !credOk(str(body.apiKey), str(body.token))) {
              json(res, 401, { type: "error", message: "invalid credentials" }); return;
            }
            if (body.client === "cli") { json(res, 200, { type: "auth_ok", role: "cli" }); return; }
            if (body.client !== "extension") { json(res, 400, { type: "error", message: "client must be 'cli' or 'extension'" }); return; }
            const info = createPending(str(body.cwd), typeof body.pid === "number" ? body.pid : undefined);
            json(res, 200, { type: "auth_ok", role: "pending", pending: info });
            return;
          }

          if (!credOk(credKey, credToken)) { json(res, 401, { type: "error", message: "invalid credentials" }); return; }

          if (req.method === "GET" && url.pathname.startsWith("/pending/")) {
            const id = decodeURIComponent(url.pathname.slice("/pending/".length));
            const v = verdicts.get(id);
            if (v) { json(res, 200, v.approved ? { status: "approved", sessionId: v.sessionId } : { status: "denied" }); return; }
            const p = pending.get(id);
            if (p) { json(res, 200, { status: "pending", expiresAt: p.info.expiresAt }); return; }
            json(res, 200, { status: "expired" });
            return;
          }

          if (req.method === "POST" && url.pathname === "/approve") {
            const body = await readBody(req);
            const connectionId = str(body.connectionId);
            if (!connectionId) { json(res, 400, { type: "error", message: "connectionId required" }); return; }
            const v = resolvePending(connectionId, body.approved === true);
            if (!v) { json(res, 404, { type: "error", message: `unknown pending connection: ${connectionId}` }); return; }
            json(res, 200, { ok: true, approved: v.approved, sessionId: v.sessionId });
            return;
          }

          if (req.method === "POST" && url.pathname === "/exec") {
            if (!sessionId || !sessions.has(sessionId)) { json(res, 404, { type: "error", message: "unknown session" }); return; }
            if (sessions.get(sessionId)!.abortExec) { json(res, 409, { type: "error", message: "session is already running an exec" }); return; }
            const body = await readBody(req);
            const command = str(body.command);
            if (!command) { json(res, 400, { type: "error", message: "command required" }); return; }
            res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store" });
            const emit = (m: ServerMessage) => { res.write(JSON.stringify(m) + "\n"); };
            await runExecForSession(sessionId, {
              type: "exec", command, cwd: str(body.cwd),
              timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
            }, emit);
            res.end();
            return;
          }

          if (req.method === "POST" && url.pathname === "/abort") {
            if (!sessionId || !sessions.has(sessionId)) { json(res, 404, { type: "error", message: "unknown session" }); return; }
            sessions.get(sessionId)!.abortExec?.();
            json(res, 200, { ok: true });
            return;
          }

          if (req.method === "POST" && url.pathname === "/close") {
            if (sessionId) sessions.delete(sessionId);
            json(res, 200, { ok: true });
            return;
          }

          if (req.method === "GET" && url.pathname === "/status") { json(res, 200, statusMsg()); return; }

          if (req.method === "POST" && url.pathname === "/stop") {
            json(res, 200, { ok: true });
            setTimeout(() => shutdown(0), 50);
            return;
          }

          json(res, 404, { type: "error", message: "not found" });
        } catch (err) {
          try { json(res, 500, { type: "error", message: String(err instanceof Error ? err.message : err) }); } catch { /* headers already sent */ }
        }
      })();
    });
    httpServer.listen({ host: host as string, port: 0 }, () => {
      const addr = httpServer!.address() as AddressInfo;
      writeEndpoint({ host: host as string, port: addr.port });
      console.log(`pi-elevated daemon listening on http://${host}:${addr.port} as ${user} (pid ${process.pid})`);
    });
  }

  // ---- shutdown ----------------------------------------------------------
  const shutdown = (code = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(verdictCleanup);
    for (const p of [...pending.values()]) resolvePending(p.info.connectionId, false);
    try { server?.close(); } catch { /* ignore */ }
    try { httpServer?.close(); } catch { /* ignore */ }
    for (const f of [endpointPath(), tokenPath(), pidPath(), startConfigPath(), transport === "unix" ? socketPath() : ""]) {
      if (f) { try { rmSync(f, { force: true }); } catch { /* ignore */ } }
    }
    process.exit(code);
  };
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
}
