import { test } from "node:test";
import assert from "node:assert/strict";
import { tokenMatches, generateToken, truncateOutput, isLoopbackAddress, resolveBind } from "../dist/protocol.js";

test("isLoopbackAddress recognises loopback hosts", () => {
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("127.7.0.5"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("localhost"), true);
  assert.equal(isLoopbackAddress("0.0.0.0"), false);
  assert.equal(isLoopbackAddress("192.168.1.10"), false);
  assert.equal(isLoopbackAddress("example.com"), false);
});

test("resolveBind defaults to loopback and requires an apikey for non-loopback", () => {
  assert.equal(resolveBind(undefined, undefined), "127.0.0.1");
  assert.equal(resolveBind("127.0.0.5", undefined), "127.0.0.5");
  assert.equal(resolveBind("0.0.0.0", "k"), "0.0.0.0");
  assert.throws(() => resolveBind("0.0.0.0", undefined), /without --apikey/);
  assert.throws(() => resolveBind("not-an-ip", "k"), /invalid --bind/);
});

test("tokenMatches accepts only the exact token", () => {
  const token = generateToken();
  assert.equal(tokenMatches(token, token), true);
  assert.equal(tokenMatches(token.slice(0, -1) + (token.at(-1) === "0" ? "1" : "0"), token), false);
  assert.equal(tokenMatches("short", token), false);
  assert.equal(tokenMatches(123, token), false);
  assert.equal(tokenMatches(undefined, token), false);
});

test("generateToken is a UUID", () => {
  assert.match(generateToken(), /^[0-9a-f-]{36}$/);
});

test("truncateOutput caps lines and bytes", () => {
  const many = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n");
  const out = truncateOutput(many);
  assert.ok(out.split("\n").length <= 2002);
  assert.match(out, /lines truncated/);
  assert.ok(Buffer.byteLength(truncateOutput("x".repeat(100_000))) <= 50 * 1024 + 20);
  assert.equal(truncateOutput("hello"), "hello");
});
