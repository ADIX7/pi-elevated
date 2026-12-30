import { randomUUID, timingSafeEqual } from "node:crypto";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { isIP } from "node:net";
import { readFileSync } from "node:fs";

export const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_OUTPUT_LINES = 2000;
export const MAX_OUTPUT_BYTES = 50 * 1024;

export type ClientKind = "extension" | "cli";

export interface AuthMessage {
  type: "auth";
  token?: string;
  apiKey?: string;
  client: ClientKind;
  cwd?: string;
  pid?: number;
}

export interface ApproveMessage {
  type: "approve";
  connectionId: string;
  approved: boolean;
}

export interface ExecMessage {
  type: "exec";
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface AbortMessage {
  type: "abort";
}

export interface CloseMessage {
  type: "close";
}

export interface StatusRequestMessage {
  type: "status";
}

export interface StopMessage {
  type: "stop";
}

export type ClientMessage =
  | AuthMessage | ApproveMessage | ExecMessage | AbortMessage | CloseMessage
  | StatusRequestMessage | StopMessage;

export interface PendingInfo {
  connectionId: string;
  cwd?: string;
  pid?: number;
  requestedAt: string;
  expiresAt: string;
}

export interface AuthOkMessage {
  type: "auth_ok";
  role: "cli" | "pending";
  pending?: PendingInfo;
}

export interface ApprovedMessage {
  type: "approved";
  sessionId: string;
  elevatedUser: string;
}

export interface ErrorMessage {
  type: "error";
  message: string;
}

export interface OutputMessage {
  type: "output";
  stream: "stdout" | "stderr";
  data: string;
}

export interface ExecDoneMessage {
  type: "exec_done";
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
}

export interface StatusMessage {
  type: "status";
  running: true;
  pid: number;
  elevated: boolean;
  elevatedUser: string;
  startedAt: string;
  pending: PendingInfo[];
  sessions: string[];
}

export type ServerMessage =
  | AuthOkMessage
  | ApprovedMessage
  | ErrorMessage
  | OutputMessage
  | ExecDoneMessage
  | StatusMessage;

export function generateToken(): string {
  return randomUUID();
}

export function tokenMatches(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== "string" || candidate.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(candidate), Buffer.from(expected));
  } catch {
    return false;
  }
}

export type TransportKind = "unix" | "tcp" | "http";

/** True for 127.0.0.0/8, ::1 and "localhost". */
export function isLoopbackAddress(host: string): boolean {
  if (host === "localhost" || host === "::1") return true;
  return isIP(host) === 4 && host.startsWith("127.");
}

/**
 * Validates a --bind/--apikey combination and returns the resolved host.
 * Non-loopback binds require an API key (the token file is not readable by
 * remote clients, so the key is the only credential that can work there).
 */
export function resolveBind(bind: string | undefined, apiKey: string | undefined): string {
  const host = bind || "127.0.0.1";
  if (host !== "localhost" && !isIP(host)) throw new Error(`invalid --bind address: ${bind}`);
  if (!isLoopbackAddress(host) && !apiKey) {
    throw new Error(`refusing to bind to non-loopback address ${host} without --apikey`);
  }
  return host;
}

let stateDirOverride: string | undefined;

/**
 * Override for the elevated daemon. `start` passes the invoking user's state
 * dir via --state-dir because pkexec/run0/sudo strip the environment (the
 * elevated process would otherwise resolve the state dir under root's home).
 */
export function setStateDir(override: string | undefined): void {
  stateDirOverride = override;
}

export function stateDir(): string {
  if (stateDirOverride) return stateDirOverride;
  if (platform() === "win32") {
    return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "pi-elevated");
  }
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-elevated");
}

export function endpointPath(): string {
  return join(stateDir(), "endpoint.json");
}

export function tokenPath(): string {
  return join(stateDir(), "token");
}

export function pidPath(): string {
  return join(stateDir(), "daemon.pid");
}

/**
 * User-only file carrying start config (--apikey/--bind) to the elevated
 * daemon. UAC elevation (Start-Process -Verb RunAs) does NOT inherit the
 * caller's environment, so `pi-elevated start` on Windows writes the config
 * here; the daemon reads it as a fallback after flags and env vars.
 */
export function startConfigPath(): string {
  return join(stateDir(), "start-config.json");
}

export interface StartConfig { apiKey?: string; bind?: string }

export function readStartConfig(): StartConfig {
  try {
    const cfg = JSON.parse(readFileSync(startConfigPath(), "utf8")) as Partial<StartConfig>;
    return {
      apiKey: typeof cfg.apiKey === "string" ? cfg.apiKey : undefined,
      bind: typeof cfg.bind === "string" ? cfg.bind : undefined,
    };
  } catch { return {}; }
}

export function socketPath(): string {
  if (platform() === "win32") {
    return `\\\\.\\pipe\\pi-elevated-${process.pid}`;
  }
  return join(stateDir(), "pi-elevated.sock");
}

/**
 * uid of the user who invoked the elevation helper, when detectable:
 * pkexec sets PKEXEC_UID, sudo sets SUDO_UID. run0 exposes no equivalent,
 * in which case the daemon's state files stay root-owned.
 */
export function callerUid(): number | undefined {
  const raw = process.env.PKEXEC_UID ?? process.env.SUDO_UID;
  if (!raw) return undefined;
  const uid = Number(raw);
  return Number.isInteger(uid) && uid >= 0 ? uid : undefined;
}

export function isElevated(): boolean {
  if (platform() === "win32") return false; // checked asynchronously by caller
  return typeof process.getuid === "function" && process.getuid() === 0;
}

export interface EndpointInfo {
  kind: TransportKind;
  /** Unix socket path (kind === "unix"). */
  path?: string;
  /** Bind host (kind === "tcp" | "http"). */
  host?: string;
  /** Bound port (kind === "tcp" | "http"). */
  port?: number;
  pid: number;
  startedAt: string;
  elevated: boolean;
  elevatedUser: string;
}

/** Base URL for http endpoints, or undefined for unix/tcp sockets. */
export function httpBase(ep: EndpointInfo): string | undefined {
  return ep.kind === "http" && ep.host && ep.port
    ? `http://${ep.host.includes(":") ? `[${ep.host}]` : ep.host}:${ep.port}`
    : undefined;
}

export function truncateOutput(text: string): string {
  const lines = text.split("\n");
  let out = lines.length > MAX_OUTPUT_LINES ? lines.slice(0, MAX_OUTPUT_LINES).join("\n") : text;
  if (Buffer.byteLength(out, "utf8") > MAX_OUTPUT_BYTES) {
    out = out.slice(0, MAX_OUTPUT_BYTES) + "\n[truncated]";
  }
  if (lines.length > MAX_OUTPUT_LINES) out += `\n[${lines.length - MAX_OUTPUT_LINES} lines truncated]`;
  return out;
}
