import { spawn, type ChildProcess } from "node:child_process";
import { platform } from "node:os";

export interface ExecResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
}

export interface RunOptions {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  onOutput: (stream: "stdout" | "stderr", data: string) => void;
  signal?: AbortSignal;
}

export function killTree(child: ChildProcess): void {
  if (child.pid == null || child.killed) return;
  try {
    if (platform() === "win32") {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      // Spawned with detached:true, so the child leads its own process group.
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
  }
}

export function runCommand(opts: RunOptions): Promise<ExecResult> {
  const started = Date.now();
  const isWin = platform() === "win32";
  const shell = isWin ? (process.env.PI_ELEVATED_SHELL || "pwsh") : "bash";
  const args = isWin
    ? ["-NoProfile", "-NonInteractive", "-Command", opts.command]
    : ["-c", opts.command];
  const child = spawn(shell, args, {
    cwd: opts.cwd,
    env: process.env,
    detached: !isWin,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  if (opts.timeoutMs && opts.timeoutMs > 0) {
    timer = setTimeout(() => { timedOut = true; killTree(child); }, opts.timeoutMs);
  }
  const onAbort = () => killTree(child);
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (d: string) => opts.onOutput("stdout", d));
  child.stderr?.on("data", (d: string) => opts.onOutput("stderr", d));
  return new Promise((resolve) => {
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      opts.onOutput("stderr", `failed to start ${shell}: ${err.message}\n`);
      resolve({ exitCode: 1, signal: null, timedOut, durationMs: Date.now() - started });
    });
    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode: code, signal, timedOut, durationMs: Date.now() - started });
    });
  });
}
