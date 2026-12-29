import { randomUUID, timingSafeEqual } from "node:crypto";
import { homedir, platform } from "node:os";
import { join } from "node:path";

export const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_OUTPUT_LINES = 2000;
export const MAX_OUTPUT_BYTES = 50 * 1024;

export type ClientKind = "extension" | "cli";

export interface AuthMessage {
  type: "auth";
  token: string;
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

export function stateDir(): string {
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

export function socketPath(): string {
  if (platform() === "win32") {
    return `\\\\.\\pipe\\pi-elevated-${process.pid}`;
  }
  return join(stateDir(), "pi-elevated.sock");
}

export function isElevated(): boolean {
  if (platform() === "win32") return false; // checked asynchronously by caller
  return typeof process.getuid === "function" && process.getuid() === 0;
}

export interface EndpointInfo {
  kind: "unix" | "pipe";
  path: string;
  pid: number;
  startedAt: string;
  elevated: boolean;
  elevatedUser: string;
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
