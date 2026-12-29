import { execFileSync, spawn } from "node:child_process";
import { platform } from "node:os";
import { existsSync } from "node:fs";

export function isWindowsAdmin(): boolean {
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command",
       "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"],
      { encoding: "utf8", timeout: 10_000 },
    ).trim();
    return out === "True";
  } catch {
    return false;
  }
}

export function isElevatedNow(): boolean {
  return platform() === "win32" ? isWindowsAdmin() : process.getuid?.() === 0;
}

export function elevatedUser(): string {
  if (platform() === "win32") {
    try {
      return execFileSync("whoami.exe", { encoding: "utf8", timeout: 10_000 }).trim();
    } catch { return "unknown"; }
  }
  return process.getuid?.() === 0 ? "root" : (process.env.USER ?? `uid:${process.getuid?.()}`);
}

export interface ElevateLaunch {
  launched: boolean;
  /**
   * Resolves with the helper's exit code. Windows only: the caller MUST keep
   * its process alive until this resolves — some terminal setups put the
   * process tree in a job object with kill-on-close, which would orphan-kill
   * the helper (and the UAC prompt with it) the moment the parent exits.
   * On Unix the helper detaches immediately, so there is nothing to wait for.
   */
  done?: Promise<number>;
}

/**
 * Spawn the daemon elevated. On Windows the daemon config travels via
 * environment variables (Start-Process inherits them; this also keeps secrets
 * out of the process command line). On Unix, pkexec/run0/sudo strip the
 * environment, so config goes via argv flags.
 */
export function startElevatedDaemon(
  scriptPath: string,
  opts: { flags?: string[]; env?: Record<string, string> } = {},
): ElevateLaunch {
  const node = process.execPath;
  const env = opts.env ? { ...process.env, ...opts.env } : process.env;
  if (platform() === "win32") {
    const arg = `"${scriptPath}" daemon`;
    // NOTE: do not set detached:true here. On some Windows setups
    // powershell.exe exits silently (code 0, nothing executed) when created
    // with DETACHED_PROCESS.
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command",
       `Start-Process -FilePath "${node}" -ArgumentList '${arg}' -Verb RunAs -WindowStyle Hidden`],
      { stdio: "ignore", env },
    );
    // Intentionally NOT unref'd: see ElevateLaunch.done.
    const done = new Promise<number>((resolve) => {
      child.once("exit", (code) => resolve(code ?? 0));
      child.once("error", (err) => {
        console.error(`pi-elevated: failed to launch the UAC helper: ${err.message}`);
        resolve(1);
      });
    });
    return { launched: true, done };
  }
  const args = [node, scriptPath, "daemon", ...(opts.flags ?? [])];
  for (const helper of ["pkexec", "run0"]) {
    const bin = `/usr/bin/${helper}`;
    if (existsSync(bin)) {
      const child = spawn(bin, args, { detached: true, stdio: "ignore", env });
      child.unref();
      return { launched: true };
    }
  }
  if (existsSync("/usr/bin/sudo")) {
    const child = spawn("sudo", ["-b", ...args], { detached: true, stdio: "ignore", env });
    child.unref();
    return { launched: true };
  }
  return { launched: false };
}
