// cs2kz-metamod's docs/replay-retention.md: database mode with the cs2kz database, else files mode.

const fsp = require("node:fs/promises");
const { replayPath } = require("./files");

const SWEEP_INTERVAL_MS = 15 * 60 * 1000;
// Servers can write a replay's row after uploading it. The plugin waits too: it only asks at map start.
const DATABASE_SETTLE_MS = 15 * 60 * 1000;

// Throws before marking or deleting anything if the database can't be asked.
async function sweep({ catalog, dataDir, rules, database }, now = Date.now()) {
  const { marked, unmarked, expired } = database
    ? catalog.archiveByVerdicts(
        await database.verdicts(
          catalog.idsByType(now - DATABASE_SETTLE_MS),
          rules.maxRunsPerGroup,
        ),
        rules.archiveRetentionMinutes,
        now,
      )
    : catalog.archiveByHeaders(rules, now);
  for (const id of expired) {
    // File first: after a crash the next sweep removes the leftover row.
    await fsp.rm(replayPath(dataDir, id), { force: true });
    catalog.removeArchived(id);
  }
  return { marked, unmarked, deleted: expired };
}

function startRetention(context) {
  let timer;
  let stopped = false;
  let current;
  const tick = () => {
    current = sweep(context)
      // A setup mistake can mark every replay, which can only be undone before the deletes.
      .then(({ marked, unmarked, deleted }) => {
        if (marked + unmarked + deleted.length > 0) {
          console.log(
            `retention marked ${marked}, unmarked ${unmarked}, deleted ${deleted.length} replays`,
          );
        }
      })
      .catch((error) => console.error("retention sweep failed:", error))
      .finally(() => {
        if (!stopped) {
          timer = setTimeout(tick, SWEEP_INTERVAL_MS);
        }
      });
  };
  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await current;
  };
}

module.exports = { sweep, startRetention };
