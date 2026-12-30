import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "node:net";

const state = mkdtempSync(join(tmpdir(), "pi-elevated-test-"));

function rpcSocket(path) {
  const socket = connect(path);
  socket.setEncoding("utf8");
  let buf = "";
  const queue = [];
  const waiters = [];
  socket.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const w = waiters.shift();
      if (w) w(msg); else queue.push(msg);
    }
  });
  return {
    socket,
    send: (msg) => socket.write(JSON.stringify(msg) + "\n"),
    next: () => new Promise((resolve) => { if (queue.length) resolve(queue.shift()); else waiters.push(resolve); }),
  };
}

async function withTimeout(promise, ms, label) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`timeout: ${label}`)), ms))]);
}

// Unix-socket daemon end-to-end. On Windows the daemon speaks HTTP and the
// elevation check (isWindowsAdmin) cannot be faked via getuid, so this test
// only runs on unix-like systems; the HTTP transport is covered manually.
test("daemon: bad token rejected, approval gates exec, stop works", { skip: platform() === "win32" && "unix-socket e2e; Windows http transport covered manually" }, async () => {
  const daemon = spawn("node", ["--input-type=module", "-e",
    "process.getuid = () => 0; import('./dist/daemon.js').then((m) => m.runDaemon());"],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, XDG_STATE_HOME: state }, stdio: ["ignore", "pipe", "pipe"] });
  daemon.stderr.on("data", (d) => process.stderr.write(`[daemon] ${d}`));
  try {
    // Wait for endpoint file
    let endpoint;
    for (let i = 0; i < 50 && !endpoint; i++) {
      try { endpoint = JSON.parse(readFileSync(join(state, "pi-elevated", "endpoint.json"), "utf8")); }
      catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(endpoint, "endpoint.json written");
    const token = readFileSync(join(state, "pi-elevated", "token"), "utf8").trim();
    assert.match(token, /^[0-9a-f-]{36}$/);

    // Bad token -> error
    const bad = rpcSocket(endpoint.path);
    bad.send({ type: "auth", token: "wrong", client: "cli" });
    assert.equal((await withTimeout(bad.next(), 5000, "bad auth")).type, "error");
    bad.socket.destroy();

    // Extension auth -> pending
    const ext = rpcSocket(endpoint.path);
    ext.send({ type: "auth", token, client: "extension", cwd: "/tmp", pid: 1234 });
    const authOk = await withTimeout(ext.next(), 5000, "auth_ok");
    assert.equal(authOk.type, "auth_ok");
    assert.ok(authOk.pending?.connectionId);

    // Exec before approval -> error
    ext.send({ type: "exec", command: "id" });
    assert.equal((await withTimeout(ext.next(), 5000, "exec before approval")).type, "error");

    // CLI approves
    const cli = rpcSocket(endpoint.path);
    cli.send({ type: "auth", token, client: "cli" });
    assert.equal((await withTimeout(cli.next(), 5000, "cli auth")).type, "auth_ok");
    cli.send({ type: "approve", connectionId: authOk.pending.connectionId, approved: true });
    const approved = await withTimeout(ext.next(), 5000, "approved");
    assert.equal(approved.type, "approved");
    assert.ok(approved.sessionId);

    // Exec now runs and streams output
    ext.send({ type: "exec", command: "printf hello" });
    const first = await withTimeout(ext.next(), 5000, "exec output");
    assert.equal(first.type, "output");
    assert.equal(first.data, "hello");
    const done = await withTimeout(ext.next(), 5000, "exec_done");
    assert.equal(done.type, "exec_done");
    assert.equal(done.exitCode, 0);
    ext.socket.destroy();
    cli.socket.destroy();

    // Stop
    const stop = rpcSocket(endpoint.path);
    stop.send({ type: "auth", token, client: "cli" });
    await withTimeout(stop.next(), 5000, "stop auth");
    stop.send({ type: "stop" });
    await withTimeout(stop.next(), 5000, "stop reply");
    stop.socket.destroy();
    const exited = await Promise.race([
      new Promise((resolve) => daemon.on("exit", (code) => resolve(code))),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 5000)),
    ]);
    assert.equal(exited, 0);
  } finally {
    daemon.kill("SIGKILL");
  }
});

test("cli: --version prints the package version", () => {
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  for (const flag of ["--version", "-V"]) {
    const res = spawnSync(process.execPath, [cli, flag], { encoding: "utf8", timeout: 10_000 });
    assert.equal(res.status, 0, `${flag} exits 0`);
    assert.match(res.stdout.trim(), /^@adix7\/pi-elevated v\d+\.\d+\.\d+/);
  }
});
