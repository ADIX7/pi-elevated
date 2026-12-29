/**
 * pi-elevated extension
 *
 * Adds an `elevated_bash` tool backed by a separate elevated daemon
 * (`pi-elevated start`). Pi itself stays unprivileged. The tool is OFF by
 * default; `/elevated on` authenticates to the daemon (per-start GUID token,
 * or the PI_ELEVATED_API_KEY env var when the daemon runs with --apikey) and
 * requires explicit human approval (TUI confirm, or `pi-elevated approve <id>`
 * from a terminal in headless mode).
 *
 * Transport: HTTP on Windows (the daemon listens on 127.0.0.1 or a --bind
 * address), unix socket / TCP elsewhere — decided by endpoint.json.
 *
 * Install: `pi install npm:@adix7/pi-elevated`, plus `npm install -g @adix7/pi-elevated`
 * for the companion CLI (or build from source).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { connect, type Socket } from "node:net";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";

const TOOL = "elevated_bash";
const APPROVAL_WAIT_MS = 5 * 60 * 1000;
const APPROVAL_POLL_MS = 500;

function stateDir(): string {
  return platform() === "win32"
    ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "pi-elevated")
    : join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-elevated");
}

interface Endpoint { kind: "unix" | "tcp" | "http"; path?: string; host?: string; port?: number; pid: number; elevated: boolean; elevatedUser: string }
interface Pending { connectionId: string; cwd?: string; pid?: number; expiresAt: string }
type ServerMsg = Record<string, unknown> & { type: string };

function readJson<T>(path: string): T | undefined {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return undefined; }
}

function apiKeyEnv(): string | undefined {
  return process.env.PI_ELEVATED_API_KEY?.trim() || undefined;
}

function httpBaseOf(ep: Endpoint): string | undefined {
  return ep.kind === "http" && ep.host && ep.port
    ? `http://${ep.host.includes(":") ? `[${ep.host}]` : ep.host}:${ep.port}`
    : undefined;
}

class ElevatedClient {
  private socket?: Socket;
  private buf = "";
  private waiters = new Map<string, { resolve: (msg: ServerMsg) => void; reject: (err: Error) => void }>();
  private execHandler?: (msg: ServerMsg) => void;
  sessionId?: string;
  private http?: { base: string; headers: Record<string, string> };

  get connected(): boolean {
    return this.http ? !!this.sessionId : !!this.socket && !this.socket.destroyed;
  }

  private send(msg: object): void {
    this.socket?.write(JSON.stringify(msg) + "\n");
  }

  private waitFor(type: string, timeoutMs: number): Promise<ServerMsg> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(type); reject(new Error(`timed out waiting for ${type}`)); }, timeoutMs);
      this.waiters.set(type, { resolve: (msg) => { clearTimeout(timer); resolve(msg); }, reject: (err) => { clearTimeout(timer); reject(err); } });
    });
  }

  private handle(msg: ServerMsg): void {
    if (msg.type === "output" || msg.type === "exec_done") { this.execHandler?.(msg); return; }
    if (msg.type === "error") {
      const err = new Error(String(msg.message ?? "daemon error"));
      for (const w of this.waiters.values()) w.reject(err);
      this.waiters.clear();
      return;
    }
    const w = this.waiters.get(msg.type);
    if (w) { this.waiters.delete(msg.type); w.resolve(msg); }
  }

  private async httpPost(path: string, body: object, extraHeaders?: Record<string, string>): Promise<ServerMsg> {
    const res = await fetch(`${this.http!.base}${path}`, {
      method: "POST",
      headers: { ...this.http!.headers, ...extraHeaders },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    let msg: ServerMsg = {};
    try { msg = await res.json() as ServerMsg; } catch { /* non-JSON error */ }
    if (!res.ok || msg.type === "error") throw new Error(String(msg.message ?? `http ${res.status}`));
    return msg;
  }

  /** Authenticate and return the pending approval request. */
  async connect(cwd: string): Promise<Pending> {
    const ep = readJson<Endpoint>(join(stateDir(), "endpoint.json"));
    let token: string | undefined;
    try { token = readFileSync(join(stateDir(), "token"), "utf8").trim() || undefined; } catch { /* fall through */ }
    const apiKey = apiKeyEnv();
    if (!ep || (!token && !apiKey)) throw new Error("pi-elevated daemon not running — run `pi-elevated start` first");

    const base = httpBaseOf(ep);
    if (base) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (apiKey) headers["x-api-key"] = apiKey;
      if (token) headers["authorization"] = `Bearer ${token}`;
      this.http = { base, headers };
      const res = await fetch(`${base}/auth`, {
        method: "POST",
        headers,
        body: JSON.stringify({ client: "extension", cwd, pid: process.pid, token, apiKey }),
        signal: AbortSignal.timeout(10_000),
      });
      let reply: ServerMsg = {};
      try { reply = await res.json() as ServerMsg; } catch { /* non-JSON error */ }
      if (reply.type === "error") throw new Error(String(reply.message ?? `http ${res.status}`));
      if (reply.type !== "auth_ok" || !reply.pending) throw new Error("daemon did not return a pending approval");
      return reply.pending as Pending;
    }

    const socket = connect(ep.path as string);
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl).trim(); this.buf = this.buf.slice(nl + 1);
        if (line) this.handle(JSON.parse(line) as ServerMsg);
      }
    });
    socket.on("close", () => { this.socket = undefined; });
    socket.on("error", () => { /* close handler cleans up */ });
    const replyPromise = this.waitFor("auth_ok", 10_000);
    this.send({ type: "auth", token, apiKey, client: "extension", cwd, pid: process.pid });
    const reply = await replyPromise.catch(() => { throw new Error("daemon did not accept authentication"); });
    if (reply.type !== "auth_ok" || !reply.pending) throw new Error("daemon did not return a pending approval");
    return reply.pending as Pending;
  }

  /** Send the approval decision for a pending connection and wait for the verdict. */
  async decide(pending: Pending, approved: boolean): Promise<string> {
    if (this.http) {
      if (!approved) { this.close(); throw new Error("connection not approved"); }
      await this.httpPost("/approve", { connectionId: pending.connectionId, approved: true });
      return this.waitForApproval(pending.connectionId);
    }
    this.send({ type: "approve", connectionId: pending.connectionId, approved });
    if (!approved) { this.close(); throw new Error("connection not approved"); }
    return this.waitForApproval(pending.connectionId);
  }

  /** Wait passively for approval driven from another terminal (`pi-elevated approve`). */
  async waitForApproval(connectionId: string): Promise<string> {
    if (this.http) {
      const deadline = Date.now() + APPROVAL_WAIT_MS;
      for (;;) {
        const res = await fetch(`${this.http!.base}/pending/${encodeURIComponent(connectionId)}`, {
          headers: this.http!.headers,
          signal: AbortSignal.timeout(10_000),
        });
        const msg = await res.json() as { status?: string; sessionId?: string; message?: string };
        if (msg.status === "approved" && msg.sessionId) { this.sessionId = msg.sessionId; return msg.sessionId; }
        if (msg.status === "denied" || msg.status === "expired") throw new Error("approval timed out or was denied");
        if (Date.now() > deadline) throw new Error("approval timed out or was denied");
        await new Promise((r) => setTimeout(r, APPROVAL_POLL_MS));
      }
    }
    const msg = await this.waitFor("approved", APPROVAL_WAIT_MS).catch(() => { throw new Error("approval timed out or was denied"); });
    this.sessionId = String(msg.sessionId);
    return this.sessionId;
  }

  async exec(command: string, cwd: string | undefined, timeoutMs: number | undefined, signal: AbortSignal | undefined): Promise<{ text: string; exitCode: number | null; timedOut: boolean; durationMs: number }> {
    if (!this.connected || !this.sessionId) throw new Error("not connected to an approved elevated session");

    if (this.http) {
      const { base, headers } = this.http;
      const sid = this.sessionId;
      const res = await fetch(`${base}/exec`, {
        method: "POST",
        headers: { ...headers, "x-session-id": sid },
        body: JSON.stringify({ command, cwd, timeoutMs }),
      });
      if (!res.ok || !res.body) {
        let msg: ServerMsg = {};
        try { msg = await res.json() as ServerMsg; } catch { /* non-JSON error */ }
        throw new Error(String(msg.message ?? `exec failed (http ${res.status})`));
      }
      // Abort is a separate request: killing the fetch would orphan the child.
      const onAbort = () => {
        void fetch(`${base}/abort`, { method: "POST", headers: { ...headers, "x-session-id": sid }, body: "{}" }).catch(() => {});
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      let stdout = ""; let stderr = "";
      let done: { exitCode: number | null; timedOut: boolean; durationMs: number } | undefined;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        for (;;) {
          const { value, done: streamDone } = await reader.read();
          if (streamDone) break;
          buf += decoder.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
            if (!line) continue;
            const msg = JSON.parse(line) as ServerMsg;
            if (msg.type === "output") {
              if (msg.stream === "stdout") stdout += String(msg.data); else stderr += String(msg.data);
            } else if (msg.type === "exec_done") {
              done = { exitCode: msg.exitCode as number | null, timedOut: !!msg.timedOut, durationMs: Number(msg.durationMs) };
            } else if (msg.type === "error") {
              throw new Error(String(msg.message));
            }
          }
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      if (!done) throw new Error("daemon closed the exec stream before completion");
      const text = stdout + (stderr ? (stdout ? "\n" : "") + stderr : "");
      return { ...done, text };
    }

    let stdout = ""; let stderr = "";
    const done = new Promise<{ exitCode: number | null; timedOut: boolean; durationMs: number }>((resolve, reject) => {
      this.execHandler = (msg) => {
        if (msg.type === "output") {
          if (msg.stream === "stdout") stdout += String(msg.data); else stderr += String(msg.data);
        } else if (msg.type === "exec_done") {
          this.execHandler = undefined;
          resolve({ exitCode: msg.exitCode as number | null, timedOut: !!msg.timedOut, durationMs: Number(msg.durationMs) });
        } else if (msg.type === "error") {
          this.execHandler = undefined;
          reject(new Error(String(msg.message)));
        }
      };
      const onAbort = () => this.send({ type: "abort" });
      signal?.addEventListener("abort", onAbort, { once: true });
      setTimeout(() => { if (this.execHandler) { this.execHandler = undefined; reject(new Error("exec timed out waiting for daemon")); } }, timeoutMs ? timeoutMs + 10_000 : 10 * 60 * 1000);
      this.send({ type: "exec", command, cwd, timeoutMs });
    });
    const r = await done;
    const text = stdout + (stderr ? (stdout ? "\n" : "") + stderr : "");
    return { ...r, text };
  }

  close(): void {
    if (this.http) {
      if (this.sessionId) {
        const { base, headers } = this.http;
        const sid = this.sessionId;
        void fetch(`${base}/close`, { method: "POST", headers: { ...headers, "x-session-id": sid }, body: "{}" }).catch(() => {});
      }
      this.http = undefined;
      this.sessionId = undefined;
      return;
    }
    if (this.connected) this.send({ type: "close" });
    this.socket?.destroy();
    this.socket = undefined;
    this.sessionId = undefined;
  }
}

export default function (pi: ExtensionAPI) {
  let enabled = false;
  let client: ElevatedClient | undefined;

  const setActive = (on: boolean) => {
    const active = pi.getActiveTools();
    if (on && !active.includes(TOOL)) pi.setActiveTools([...active, TOOL]);
    if (!on && active.includes(TOOL)) pi.setActiveTools(active.filter((t) => t !== TOOL));
  };

  const disable = () => {
    enabled = false;
    client?.close();
    client = undefined;
    setActive(false);
  };

  pi.on("session_start", (_event, ctx) => {
    disable();
    ctx.ui.setStatus("elevated", "elevated: off");
  });
  pi.on("session_shutdown", () => disable());

  pi.registerTool({
    name: TOOL,
    label: "Elevated Bash",
    description: "Run a command as root/Administrator via the elevated pi-elevated daemon. Requires /elevated on and human approval. Prefer the regular bash tool when possible.",
    promptSnippet: "Run a command with elevated privileges (root/Administrator) via the pi-elevated daemon",
    promptGuidelines: ["Use elevated_bash only when the regular bash tool fails for permission reasons and the user has enabled elevation with /elevated on."],
    defaultActive: false,
    executionMode: "sequential",
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run elevated (bash -c on Linux, pwsh -Command on Windows)" }),
      cwd: Type.Optional(Type.String({ description: "Working directory (default: current)" })),
      timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (default: no timeout)" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (!enabled || !client) throw new Error("Elevation is disabled. Run /elevated on first.");
      const result = await client.exec(params.command, params.cwd ?? ctx.cwd, params.timeout ? params.timeout * 1000 : undefined, signal);
      const header = `exit ${result.exitCode ?? "?"}${result.timedOut ? " (timed out)" : ""} in ${result.durationMs}ms [elevated]`;
      return {
        content: [{ type: "text", text: `${header}\n${result.text}` }],
        details: { exitCode: result.exitCode, timedOut: result.timedOut, durationMs: result.durationMs },
        isError: result.exitCode !== 0,
      };
    },
  });

  pi.registerCommand("elevated", {
    description: "Enable/disable elevated commands: /elevated on|off|status",
    handler: async (args, ctx) => {
      const action = (args || "status").trim().toLowerCase();
      if (action === "off") {
        disable();
        ctx.ui.setStatus("elevated", "elevated: off");
        ctx.ui.notify("Elevated commands disabled.", "info");
        return;
      }
      if (action === "status") {
        const ep = readJson<Endpoint>(join(stateDir(), "endpoint.json"));
        ctx.ui.notify(ep ? `elevated: ${enabled ? "on" : "off"} — daemon pid ${ep.pid} (${ep.elevatedUser}, ${ep.kind})` : "elevated: off — daemon not running", "info");
        return;
      }
      if (action !== "on") { ctx.ui.notify("Usage: /elevated on|off|status", "warning"); return; }
      if (enabled) { ctx.ui.notify("Elevation already on.", "info"); return; }
      const ep = readJson<Endpoint>(join(stateDir(), "endpoint.json"));
      if (!ep) { ctx.ui.notify("Daemon not running. Start it with `pi-elevated start`, then /elevated on again.", "error"); return; }

      const c = new ElevatedClient();
      let pending: Pending;
      try {
        pending = await c.connect(ctx.cwd);
      } catch (err) {
        c.close();
        ctx.ui.notify(`Could not connect to elevated daemon: ${(err as Error).message}`, "error");
        return;
      }
      // Human approval: TUI confirm when interactive; otherwise the user runs
      // `pi-elevated approve <id>` in a terminal — the daemon resolves either way.
      if (ctx.hasUI) {
        const ok = await ctx.ui.confirm(
          "Enable elevated commands?",
          `The elevated daemon (pid ${ep.pid}, running as ${ep.elevatedUser}) is requesting approval for this Pi session.\n\nApproved connections can run arbitrary commands as root/Administrator.`,
        );
        if (!ok) {
          c.close();
          ctx.ui.notify("Elevation request denied.", "warning");
          return;
        }
        try {
          await c.decide(pending, true);
        } catch (err) {
          ctx.ui.notify(`Approval failed: ${(err as Error).message}`, "error");
          return;
        }
      } else {
        ctx.ui.notify(`Waiting for approval — run: pi-elevated approve ${pending.connectionId} (expires ${pending.expiresAt})`, "info");
        try {
          await c.waitForApproval(pending.connectionId);
        } catch (err) {
          c.close();
          ctx.ui.notify(`Approval failed: ${(err as Error).message}`, "error");
          return;
        }
      }
      client = c;
      enabled = true;
      setActive(true);
      ctx.ui.setStatus("elevated", "elevated: on");
      ctx.ui.notify("Elevated commands enabled.", "info");
    },
  });
}
