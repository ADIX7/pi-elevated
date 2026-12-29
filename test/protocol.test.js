const { test } = require("node:test");
const assert = require("node:assert/strict");
const { tokenMatches, generateToken, truncateOutput } = require("../dist/protocol");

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
