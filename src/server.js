const { ConfigError, env, wholeNumber, dataDir } = require("./config");
const { openStore } = require("./store");
const { startRetention } = require("./retention");
const { openCs2kzDatabase } = require("./cs2kz-database");

// Opt-in because deletes can't be undone. Defaults and minimums are the plugin's.
function retentionRules() {
  const enabled = env("RETENTION", "false");
  if (enabled !== "true" && enabled !== "false") {
    throw new ConfigError("RETENTION must be true or false");
  }
  if (enabled === "false") {
    return null;
  }
  return {
    maxRunsPerGroup: wholeNumber("MAX_RUNS_PER_GROUP", 3, 1),
    maxJumpsPerCategory: wholeNumber("MAX_JUMPS_PER_CATEGORY", 3, 0),
    maxManualSaves: wholeNumber("MAX_MANUAL_SAVES", 2, 0),
    archiveRetentionMinutes: wholeNumber("ARCHIVE_RETENTION_MINUTES", 2880, 0),
  };
}

function cs2kzDatabase(rules) {
  const url = env("CS2KZ_DATABASE_URL", null);
  if (!url) {
    return null;
  }
  if (!rules) {
    throw new ConfigError(
      "CS2KZ_DATABASE_URL is only used by retention, which needs RETENTION=true",
    );
  }
  if (!url.startsWith("mysql://")) {
    throw new ConfigError("CS2KZ_DATABASE_URL must be a mysql:// URL");
  }
  return openCs2kzDatabase(url);
}

async function main() {
  const dir = dataDir();
  const maxReplayBytes = wholeNumber("MAX_REPLAY_MB", 512, 1) * 1024 * 1024;
  const port = wholeNumber("PORT", 3100, 1, 65535);
  const host = env("HOST", "127.0.0.1");
  const rules = retentionRules();
  const database = cs2kzDatabase(rules);

  const { server, catalog, close } = await openStore({
    dataDir: dir,
    maxReplayBytes,
  });
  await new Promise((resolve, reject) => {
    server.once("error", (error) => reject(new ConfigError(error.message)));
    server.listen(port, host, resolve);
  });
  console.log(`replay store listening on ${host}:${port}`);
  const stopRetention = rules
    ? startRetention({ catalog, dataDir: dir, rules, database })
    : async () => {};

  // The plugin retries uploads cut off here.
  let stopping = false;
  const stop = (signal) => {
    if (stopping) {
      process.exit(1);
    }
    stopping = true;
    console.log(`${signal}, finishing open requests`);
    const retentionStopped = stopRetention();
    server.close(async () => {
      await retentionStopped;
      close();
      await database?.close();
      process.exit(0);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((error) => {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exit(1);
});
