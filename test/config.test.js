const assert = require("node:assert/strict");
const path = require("node:path");
const { afterEach, test } = require("node:test");
const { ConfigError, env, wholeNumber, dataDir } = require("../src/config");

afterEach(() => {
  delete process.env.REPLAY_STORE_TEST;
  delete process.env.DATA_DIR;
});

test("an empty value means the default", () => {
  process.env.REPLAY_STORE_TEST = "";
  assert.equal(env("REPLAY_STORE_TEST", "fallback"), "fallback");
  assert.equal(wholeNumber("REPLAY_STORE_TEST", 7, 0), 7);
  process.env.DATA_DIR = "";
  assert.equal(dataDir(), path.resolve("data"));
});

test("whole numbers are plain digits", () => {
  process.env.REPLAY_STORE_TEST = "12";
  assert.equal(wholeNumber("REPLAY_STORE_TEST", 7, 0), 12);
  for (const value of ["0x10", "1e3", " 7 ", "-1", "1.5", "+3"]) {
    process.env.REPLAY_STORE_TEST = value;
    assert.throws(() => wholeNumber("REPLAY_STORE_TEST", 7, 0), ConfigError);
  }
});
