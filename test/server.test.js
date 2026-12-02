const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const SERVER = path.join(__dirname, "..", "src", "server.js");
const CONFIG = [
  "MAX_REPLAY_MB",
  "PORT",
  "HOST",
  "RETENTION",
  "CS2KZ_DATABASE_URL",
  "MAX_RUNS_PER_GROUP",
  "MAX_JUMPS_PER_CATEGORY",
  "MAX_MANUAL_SAVES",
  "ARCHIVE_RETENTION_MINUTES",
];

function start(config) {
  const env = { ...process.env };
  for (const name of CONFIG) {
    delete env[name];
  }
  const dataDir = path.join(os.tmpdir(), "replay-store-never-created");
  // Node 22 warns that node:sqlite is experimental, which would break the stderr checks.
  return spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", SERVER],
    {
      env: { ...env, ...config, DATA_DIR: dataDir },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

for (const [config, message] of [
  [
    { MAX_REPLAY_MB: "0" },
    "MAX_REPLAY_MB must be a whole number of at least 1",
  ],
  [{ PORT: "0x10" }, "PORT must be a whole number from 1 to 65535"],
  [{ PORT: "70000" }, "PORT must be a whole number from 1 to 65535"],
  [{ PORT: "3100.5" }, "PORT must be a whole number from 1 to 65535"],
  [{ RETENTION: "yes" }, "RETENTION must be true or false"],
  [
    { RETENTION: "true", MAX_RUNS_PER_GROUP: "0" },
    "MAX_RUNS_PER_GROUP must be a whole number of at least 1",
  ],
  [
    { CS2KZ_DATABASE_URL: "mysql://localhost/cs2kz" },
    "CS2KZ_DATABASE_URL is only used by retention, which needs RETENTION=true",
  ],
  [
    { RETENTION: "true", CS2KZ_DATABASE_URL: "postgres://localhost/cs2kz" },
    "CS2KZ_DATABASE_URL must be a mysql:// URL",
  ],
]) {
  test(`refuses ${JSON.stringify(config)}`, () => {
    const result = start(config);
    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), message);
    assert.equal(
      fs.existsSync(path.join(os.tmpdir(), "replay-store-never-created")),
      false,
    );
  });
}
