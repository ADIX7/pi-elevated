import { execFileSync, spawn } from "node:child_process";
import { platform } from "node:os";
import { existsSync } from "node:fs";

export function isWindowsAdmin(): boolean {
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command",
       "[Security.Principal.WindowsIdentity]::GetCurrent().IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"],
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

/** Spawn the daemon elevated and detached. Returns true if a helper was launched. */
export function startElevatedDaemon(scriptPath: string): boolean {
  const node = process.execPath;
  if (platform() === "win32") {
    const arg = `"${scriptPath}" daemon`;
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command",
       `Start-Process -FilePath "${node}" -ArgumentList '${arg}' -Verb RunAs -WindowStyle Hidden`],
      { detached: true, stdio: "ignore" },
    );
    child.unref();
    return true;
  }
  for (const helper of ["pkexec", "run0"]) {
    const bin = `/usr/bin/${helper}`;
    if (existsSync(bin)) {
      const child = spawn(bin, [node, scriptPath, "daemon"], { detached: true, stdio: "ignore" });
      child.unref();
      return true;
    }
  }
  if (existsSync("/usr/bin/sudo")) {
    const child = spawn("sudo", ["-b", node, scriptPath, "daemon"], { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  }
  return false;
}
