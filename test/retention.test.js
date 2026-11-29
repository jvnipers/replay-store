const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { afterEach, beforeEach, test } = require("node:test");
const { openCatalog } = require("../src/catalog");
const { prepareDataDir, replayPath } = require("../src/files");
const { readHeader } = require("../src/header");
const { sweep, startRetention } = require("../src/retention");
const { makeReplay, run, id } = require("./helpers");

const RULES = {
  maxRunsPerGroup: 1,
  maxJumpsPerCategory: 1,
  maxManualSaves: 1,
  archiveRetentionMinutes: 0,
};
const MINUTE = 60 * 1000;

let dataDir;
let catalog;

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-retention-"));
  await prepareDataDir(dataDir);
  catalog = openCatalog(path.join(dataDir, "catalog.db"));
});

afterEach(() => {
  catalog.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function store(n, replay) {
  const file = replayPath(dataDir, id(n));
  fs.writeFileSync(file, replay);
  catalog.add(id(n), await readHeader(file), "test", 0);
}

async function swept(...args) {
  return (await sweep(...args)).deleted;
}

function stored(...ns) {
  return ns.filter(
    (n) => fs.existsSync(replayPath(dataDir, id(n))) && catalog.has(id(n)),
  );
}

function jump(steamid64, jumpType, distance, blockDistance) {
  return makeReplay({
    type: 3,
    map: { name: "kz_jump" },
    player: { name: "Jumper", steamid64 },
    jump: {
      mode: { name: "Classic", shortName: "CKZ" },
      jumpType,
      distance,
      blockDistance,
    },
  });
}

function manual(steamid64, timestamp) {
  return makeReplay({
    type: 0,
    map: { name: "kz_manual" },
    player: { name: "Saved", steamid64 },
    timestamp,
  });
}

test("keeps the fastest run and fastest run without teleports of each player, map, course and mode", async () => {
  await store(1, run("kz_r", "A", 10, { numTeleports: 5 }));
  await store(2, run("kz_r", "A", 20));
  await store(3, run("kz_r", "A", 30));
  await store(
    4,
    run("KZ_R", "A", 15, { numTeleports: 2, mode: { name: "classic" } }),
  );
  await store(5, run("kz_r", "A", 5, { styles: [{ name: "Tickrate" }] }));
  await store(6, run("kz_r", "A", 50, { courseName: "Bonus" }));
  // Players are grouped by SteamID, not name: run 7 shares A's SteamID, run 8 has its own.
  await store(7, run("kz_r", "B", 40, { numTeleports: 1 }));
  const other = run("kz_r", "B", 45);
  fs.writeFileSync(replayPath(dataDir, id(8)), other);
  const parsed = await readHeader(replayPath(dataDir, id(8)));
  parsed.header.player.steamid64 = "76561198000000002";
  catalog.add(id(8), parsed, "test", 0);

  const deleted = await swept({ catalog, dataDir, rules: RULES });
  assert.deepEqual(deleted.sort(), [id(3), id(4), id(5), id(7)].sort());
  assert.deepEqual(stored(1, 2, 6, 8), [1, 2, 6, 8]);
});

test("keeps the longest jump and best block jump of each player, jump type and mode", async () => {
  await store(1, jump("1", 0, 280, 0));
  await store(2, jump("1", 0, 270, 270));
  await store(3, jump("1", 0, 275, 260));
  await store(4, jump("1", 0, 260, 0));
  await store(5, jump("1", 1, 200, 0));
  await store(6, jump("2", 0, 250, 0));

  const deleted = await swept({ catalog, dataDir, rules: RULES });
  assert.deepEqual(deleted.sort(), [id(3), id(4)].sort());
});

test("keeps the newest manual saves of each player and every cheater replay", async () => {
  await store(1, manual("1", 100));
  await store(2, manual("1", 200));
  await store(3, manual("2", 50));
  await store(
    4,
    makeReplay({
      type: 1,
      map: { name: "kz_c" },
      player: { name: "C" },
      cheater: { reason: "x" },
    }),
  );
  await store(
    5,
    makeReplay({
      type: 1,
      map: { name: "kz_c" },
      player: { name: "C" },
      cheater: { reason: "y" },
    }),
  );

  const deleted = await swept({ catalog, dataDir, rules: RULES });
  assert.deepEqual(deleted, [id(1)]);
  assert.deepEqual(stored(2, 3, 4, 5), [2, 3, 4, 5]);
});

test("manual saves made at the same time keep the older replay", async () => {
  await store(1, manual("1", 100));
  await store(2, manual("1", 100));

  assert.deepEqual(await swept({ catalog, dataDir, rules: RULES }), [id(2)]);
});

test("a replay stored again while retention deletes it keeps its row", async () => {
  await store(1, run("kz_r", "A", 10));
  await store(2, run("kz_r", "A", 20));
  assert.deepEqual(catalog.archiveByHeaders(RULES, 0).expired, [id(2)]);

  // Re-uploaded between the file delete and the row delete.
  await store(2, run("kz_r", "A", 20));
  catalog.removeArchived(id(2));
  assert.equal(catalog.has(id(2)), true);
});

test("a dropped replay is deleted archiveRetentionMinutes after it was marked, unless it is kept again", async () => {
  const rules = { ...RULES, archiveRetentionMinutes: 60 };
  await store(1, run("kz_r", "A", 10, { numTeleports: 1 }));
  await store(2, run("kz_r", "A", 20, { numTeleports: 1 }));
  const t = 1_000_000_000_000;

  assert.deepEqual(await swept({ catalog, dataDir, rules }, t), []);
  assert.deepEqual(
    await swept({ catalog, dataDir, rules }, t + 59 * MINUTE),
    [],
  );

  // Kept again, so the mark is dropped and a later drop starts a new grace period.
  assert.deepEqual(
    await swept(
      { catalog, dataDir, rules: { ...rules, maxRunsPerGroup: 2 } },
      t + 59 * MINUTE,
    ),
    [],
  );
  assert.deepEqual(
    await swept({ catalog, dataDir, rules }, t + 61 * MINUTE),
    [],
  );
  assert.deepEqual(
    await swept({ catalog, dataDir, rules }, t + 120 * MINUTE),
    [],
  );
  assert.deepEqual(await swept({ catalog, dataDir, rules }, t + 121 * MINUTE), [
    id(2),
  ]);
  assert.deepEqual(stored(1, 2), [1]);
});

test("a sweep counts the replays it marks and unmarks", async () => {
  const rules = { ...RULES, archiveRetentionMinutes: 60 };
  await store(1, run("kz_r", "A", 10, { numTeleports: 1 }));
  await store(2, run("kz_r", "A", 20, { numTeleports: 1 }));
  await store(3, run("kz_r", "A", 30, { numTeleports: 1 }));

  assert.deepEqual(await sweep({ catalog, dataDir, rules }), {
    marked: 2,
    unmarked: 0,
    deleted: [],
  });
  assert.deepEqual(await sweep({ catalog, dataDir, rules }), {
    marked: 0,
    unmarked: 0,
    deleted: [],
  });
  assert.deepEqual(
    await sweep({
      catalog,
      dataDir,
      rules: { ...rules, maxRunsPerGroup: 2 },
    }),
    { marked: 0, unmarked: 1, deleted: [] },
  );
});

test("a replay whose file is already gone is still removed from the catalog", async () => {
  await store(1, run("kz_r", "A", 10));
  await store(2, run("kz_r", "A", 20));
  fs.rmSync(replayPath(dataDir, id(2)));

  assert.deepEqual(await swept({ catalog, dataDir, rules: RULES }), [id(2)]);
  assert.equal(catalog.has(id(2)), false);
});

test("a marked replay the rules stop judging stays, like the plugin", async () => {
  const cheater = makeReplay({
    type: 1,
    map: { name: "kz_c" },
    player: { name: "C" },
    cheater: { reason: "x" },
  });
  await store(1, cheater);
  // As database mode marks one without a Bans row.
  catalog.archiveByVerdicts(new Map([[id(1), false]]), 60, 0);

  assert.deepEqual(
    await swept({ catalog, dataDir, rules: RULES }, 120 * MINUTE),
    [],
  );
  assert.deepEqual(stored(1), [1]);
});

test("runs without a player or mode group like the plugin's SteamID 0 and empty mode", async () => {
  await store(
    1,
    makeReplay({
      type: 2,
      map: { name: "kz_r" },
      run: { courseName: "Main", time: 10 },
    }),
  );
  await store(
    2,
    makeReplay({
      type: 2,
      map: { name: "kz_r" },
      player: { name: "Zero" },
      run: { courseName: "Main", mode: { name: "" }, time: 20 },
    }),
  );

  assert.deepEqual(await swept({ catalog, dataDir, rules: RULES }), [id(2)]);
});

// Stands in for the cs2kz database: keeps the ids in kept, or throws while down.
function fakeDatabase(kept) {
  const database = {
    down: false,
    calls: [],
    async verdicts(idsByType, maxRunsPerGroup) {
      database.calls.push({ idsByType, maxRunsPerGroup });
      if (database.down) {
        throw new Error("database down");
      }
      const result = new Map();
      for (const ids of idsByType.values()) {
        for (const replayId of ids) {
          result.set(replayId, kept.has(replayId));
        }
      }
      return result;
    },
  };
  return database;
}

test("with the database, a replay is kept while the database keeps it", async () => {
  await store(1, run("kz_r", "A", 10));
  await store(2, run("kz_r", "A", 20));
  await store(3, jump("1", 0, 280, 0));
  await store(4, manual("1", 100));
  await store(
    5,
    makeReplay({
      type: 1,
      map: { name: "kz_c" },
      player: { name: "C" },
      cheater: { reason: "x" },
    }),
  );
  await store(
    6,
    makeReplay({
      type: 1,
      map: { name: "kz_c" },
      player: { name: "C" },
      cheater: { reason: "y" },
    }),
  );
  // The header rules would drop run 2, the database keeps it.
  const database = fakeDatabase(new Set([id(1), id(2), id(5)]));

  const deleted = await swept({ catalog, dataDir, rules: RULES, database });
  assert.deepEqual(deleted.sort(), [id(3), id(4), id(6)].sort());
  assert.deepEqual(stored(1, 2, 5), [1, 2, 5]);

  const [{ idsByType, maxRunsPerGroup }] = database.calls;
  assert.equal(maxRunsPerGroup, RULES.maxRunsPerGroup);
  assert.deepEqual(idsByType.get(2).sort(), [id(1), id(2)]);
  assert.deepEqual(idsByType.get(3), [id(3)]);
  assert.deepEqual(idsByType.get(0), [id(4)]);
  assert.deepEqual(idsByType.get(1).sort(), [id(5), id(6)]);
});

test("while the database is down nothing is marked or deleted", async () => {
  const rules = { ...RULES, archiveRetentionMinutes: 60 };
  await store(1, run("kz_r", "A", 10));
  const database = fakeDatabase(new Set());
  const t = 1_000_000_000_000;

  assert.deepEqual(await swept({ catalog, dataDir, rules, database }, t), []);
  database.down = true;
  await assert.rejects(
    sweep({ catalog, dataDir, rules, database }, t + 61 * MINUTE),
  );
  assert.deepEqual(stored(1), [1]);

  database.down = false;
  assert.deepEqual(
    await swept({ catalog, dataDir, rules, database }, t + 62 * MINUTE),
    [id(1)],
  );
});

test("with the database, a replay uploaded in the last 15 minutes isn't judged yet", async () => {
  const t = 1_000_000_000_000;
  const file = replayPath(dataDir, id(1));
  fs.writeFileSync(file, run("kz_r", "A", 10));
  catalog.add(id(1), await readHeader(file), "test", t);
  const database = fakeDatabase(new Set());

  assert.deepEqual(
    await swept({ catalog, dataDir, rules: RULES, database }, t + 14 * MINUTE),
    [],
  );
  assert.deepEqual(
    await swept({ catalog, dataDir, rules: RULES, database }, t + 15 * MINUTE),
    [id(1)],
  );
});

test("retention sweeps at once and every 15 minutes until stopped", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const database = fakeDatabase(new Set());

  const stop = startRetention({ catalog, dataDir, rules: RULES, database });
  await settle();
  assert.equal(database.calls.length, 1);

  t.mock.timers.tick(15 * MINUTE);
  await settle();
  assert.equal(database.calls.length, 2);

  await stop();
  t.mock.timers.tick(15 * MINUTE);
  await settle();
  assert.equal(database.calls.length, 2);
});
