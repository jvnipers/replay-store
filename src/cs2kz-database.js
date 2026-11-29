// The plugin's database mode: sql_times_findkeptruns, sql_jumpstats_finduuids,
// sql_manualreplays_finduuids and sql_bans_findreplayuuids from its src/kz/db/queries.

const mysql = require("mysql2/promise");
const { ReplayType } = require("./header");

const BATCH_SIZE = 500;

const BY_ID = {
  [ReplayType.RP_RUN]: `
    SELECT t.ID AS id, (t.StyleIDFlags = 0 AND (
        (SELECT COUNT(*) FROM Times f
            WHERE f.SteamID64 = t.SteamID64 AND f.MapCourseID = t.MapCourseID AND f.ModeID = t.ModeID AND f.StyleIDFlags = 0
                AND (f.RunTime < t.RunTime OR (f.RunTime = t.RunTime AND f.ID < t.ID))) < :keep
        OR (t.Teleports = 0 AND (SELECT COUNT(*) FROM Times f
            WHERE f.SteamID64 = t.SteamID64 AND f.MapCourseID = t.MapCourseID AND f.ModeID = t.ModeID AND f.StyleIDFlags = 0
                AND f.Teleports = 0 AND (f.RunTime < t.RunTime OR (f.RunTime = t.RunTime AND f.ID < t.ID))) < :keep))) AS kept
        FROM Times t
        WHERE t.ID IN (:ids)`,
  [ReplayType.RP_MANUAL]:
    "SELECT ID AS id, 1 AS kept FROM ManualReplays WHERE ID IN (:ids)",
};

// Unindexed: one scan per sweep instead of one per batch.
const ALL_REFERENCED = {
  [ReplayType.RP_JUMPSTATS]:
    "SELECT UUID AS id FROM Jumpstats WHERE UUID IS NOT NULL",
  [ReplayType.RP_CHEATER]:
    "SELECT ReplayUUID AS id FROM Bans WHERE ReplayUUID IS NOT NULL",
};

function openCs2kzDatabase(url) {
  const pool = mysql.createPool({
    uri: url,
    connectionLimit: 2,
    namedPlaceholders: true,
  });

  // Throws if any query fails, so an outage decides nothing.
  async function verdicts(idsByType, maxRunsPerGroup) {
    const result = new Map();
    for (const [type, ids] of idsByType) {
      if (ids.length === 0) {
        continue;
      }
      if (ALL_REFERENCED[type]) {
        const [rows] = await pool.query(ALL_REFERENCED[type]);
        const referenced = new Set(rows.map((row) => row.id.toLowerCase()));
        for (const id of ids) {
          result.set(id, referenced.has(id));
        }
        continue;
      }
      const sql = BY_ID[type];
      if (!sql) {
        continue;
      }
      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE);
        const [rows] = await pool.query(sql, {
          ids: batch,
          keep: maxRunsPerGroup,
        });
        const kept = new Map(
          rows.map((row) => [row.id.toLowerCase(), Number(row.kept) !== 0]),
        );
        for (const id of batch) {
          result.set(id, kept.get(id) ?? false);
        }
      }
    }
    return result;
  }

  return { verdicts, close: () => pool.end() };
}

module.exports = { openCs2kzDatabase };
