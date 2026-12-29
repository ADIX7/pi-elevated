import assert from "node:assert/strict";
import { test } from "node:test";
import { createJiti } from "jiti";

function createHarness() {
  const tools = new Map();
  const commands = new Map();
  const hooks = new Map();
  let active = ["read", "bash"];
  return {
    tools, commands, hooks,
    pi: {
      on: (name, handler) => hooks.set(name, handler),
      registerTool: (def) => tools.set(def.name, def),
      registerCommand: (name, def) => commands.set(name, def),
      getActiveTools: () => [...active],
      setActiveTools: (names) => { active = [...names]; },
    },
    ctx: {
      hasUI: true,
      cwd: "/tmp",
      ui: { setStatus() {}, notify() {}, confirm: async () => true },
    },
    get active() { return active; },
  };
}

test("extension registers elevated_bash (inactive) and /elevated", async () => {
  const jiti = createJiti(import.meta.url);
  const factory = await jiti.import("../index.ts", { default: true });
  const h = createHarness();
  factory(h.pi);

  const tool = h.tools.get("elevated_bash");
  assert.ok(tool, "elevated_bash tool registered");
  assert.equal(tool.defaultActive, false);
  assert.equal(tool.executionMode, "sequential");
  assert.ok(h.commands.has("elevated"), "/elevated command registered");
  assert.ok(h.hooks.has("session_start"));
  assert.ok(h.hooks.has("session_shutdown"));

  // Tool refuses to run before /elevated on.
  await assert.rejects(
    () => tool.execute("1", { command: "id" }, new AbortController().signal, undefined, h.ctx),
    /disabled/,
  );

  // session_start keeps the tool inactive.
  await h.hooks.get("session_start")({}, h.ctx);
  assert.ok(!h.active.includes("elevated_bash"));
});
