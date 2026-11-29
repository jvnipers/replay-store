// Drops and recreates the plugin's tables in CS2KZ_TEST_DATABASE_URL.

const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const mysql = require("mysql2/promise");
const { openCs2kzDatabase } = require("../src/cs2kz-database");
const { ReplayType } = require("../src/header");
const { id } = require("./helpers");

const url = process.env.CS2KZ_TEST_DATABASE_URL;

// The columns the queries read, with the plugin's types.
const SCHEMA = [
  `CREATE TABLE Times (
    ID VARCHAR(36) NOT NULL PRIMARY KEY,
    SteamID64 BIGINT UNSIGNED NOT NULL,
    MapCourseID INTEGER UNSIGNED NOT NULL,
    ModeID INTEGER UNSIGNED NOT NULL,
    StyleIDFlags INTEGER UNSIGNED NOT NULL,
    RunTime DOUBLE UNSIGNED NOT NULL,
    Teleports SMALLINT UNSIGNED NOT NULL)`,
  `CREATE TABLE Jumpstats (
    ID INTEGER UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    UUID TEXT NULL)`,
  "CREATE TABLE ManualReplays (ID CHAR(36) NOT NULL PRIMARY KEY)",
  `CREATE TABLE Bans (
    ID CHAR(36) NOT NULL PRIMARY KEY,
    ReplayUUID CHAR(36) NULL)`,
];

let setup;
let database;

before(async () => {
  if (!url) {
    return;
  }
  setup = await mysql.createConnection(url);
  for (const table of ["Times", "Jumpstats", "ManualReplays", "Bans"]) {
    await setup.query(`DROP TABLE IF EXISTS ${table}`);
  }
  for (const sql of SCHEMA) {
    await setup.query(sql);
  }
  database = openCs2kzDatabase(url);
});

after(async () => {
  await database?.close();
  await setup?.end();
});

test("verdicts follow the plugin's database mode", { skip: !url }, async () => {
  const time = (n, runTime, teleports, styles = 0, course = 1) => [
    id(n),
    1,
    course,
    1,
    styles,
    runTime,
    teleports,
  ];
  await setup.query(
    `INSERT INTO Times (ID, SteamID64, MapCourseID, ModeID, StyleIDFlags, RunTime, Teleports) VALUES ?`,
    [
      [
        time(1, 10, 5),
        time(2, 20, 0),
        time(3, 30, 0),
        time(4, 5, 0, 1),
        time(5, 40, 3, 0, 2),
        // Ties run 2, which is older.
        time(6, 20, 0),
      ],
    ],
  );
  // The plugin may write uppercase.
  await setup.query("INSERT INTO Jumpstats (UUID) VALUES (?), (NULL)", [
    id(10).toUpperCase(),
  ]);
  await setup.query("INSERT INTO ManualReplays (ID) VALUES (?)", [id(20)]);
  await setup.query("INSERT INTO Bans (ID, ReplayUUID) VALUES (?, ?)", [
    id(99),
    id(30),
  ]);

  // Over one batch.
  const missingManuals = Array.from({ length: 600 }, (_, n) => id(1000 + n));
  const verdicts = await database.verdicts(
    new Map([
      [ReplayType.RP_RUN, [1, 2, 3, 4, 5, 6, 7].map(id)],
      [ReplayType.RP_JUMPSTATS, [id(10), id(11)]],
      [ReplayType.RP_MANUAL, [id(20), id(21), ...missingManuals]],
      [ReplayType.RP_CHEATER, [id(30), id(31)]],
    ]),
    1,
  );

  const kept = [...verdicts].filter(([, keep]) => keep).map(([key]) => key);
  assert.deepEqual(kept.sort(), [1, 2, 5, 10, 20, 30].map(id).sort());
  assert.equal(verdicts.size, 7 + 2 + 602 + 2);
});
