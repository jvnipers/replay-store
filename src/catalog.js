// Rebuildable from the replay files by src/reindex.js.
// Text is lowercased for case-insensitive filters; the plugin re-filters results, so loose matching is safe.

const { DatabaseSync } = require("node:sqlite");
const { ReplayType } = require("./header");

const { RP_MANUAL, RP_CHEATER, RP_RUN, RP_JUMPSTATS } = ReplayType;

const SCHEMA_VERSION = 1;

// ASCII only, like the plugin's V_strlower and V_stristr.
function lower(text) {
  return (text ?? "").replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

function columns(id, { bytes, header }, uploader, uploadedAt) {
  const { run, jump, manual, cheater } = header;
  const mode = run?.mode ?? jump?.mode;
  return {
    id,
    type: header.type,
    map: lower(header.map?.name),
    player: lower(header.player?.name),
    steamid: header.player?.steamid64 ?? null,
    course: run ? lower(run.courseName) : null,
    mode: mode ? lower(mode.name) : null,
    mode_short: mode ? lower(mode.shortName) : null,
    time: run ? run.time : null,
    teleports: run ? run.numTeleports : null,
    num_styles: run ? run.styles.length : null,
    jump_type: jump ? jump.jumpType : null,
    distance: jump ? jump.distance : null,
    block_distance: jump ? jump.blockDistance : null,
    saver: manual ? lower(manual.savedBy?.name) : null,
    saver_steamid: manual?.savedBy?.steamid64 ?? null,
    reason: cheater ? lower(cheater.reason) : null,
    recorded_at: Number(header.timestamp),
    header: bytes,
    uploader,
    uploaded_at: uploadedAt,
  };
}

// The startup reindex refills a dropped table.
function openCatalog(file, { rebuild = true } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
  `);
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (version !== SCHEMA_VERSION) {
    if (version !== 0 && !rebuild) {
      db.close();
      throw Object.assign(
        new Error(
          "catalog.db is from another version of the store, start the store to rebuild it",
        ),
        { code: "CATALOG_VERSION" },
      );
    }
    db.exec("DROP TABLE IF EXISTS replays");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS replays (
      id TEXT PRIMARY KEY,
      type INTEGER NOT NULL,
      map TEXT NOT NULL,
      player TEXT NOT NULL,
      steamid TEXT,
      course TEXT,
      mode TEXT,
      mode_short TEXT,
      time REAL,
      teleports INTEGER,
      num_styles INTEGER,
      jump_type INTEGER,
      distance REAL,
      block_distance INTEGER,
      saver TEXT,
      saver_steamid TEXT,
      reason TEXT,
      recorded_at INTEGER NOT NULL,
      header BLOB NOT NULL,
      uploader TEXT,
      uploaded_at INTEGER NOT NULL,
      -- set while marked for deletion
      archived_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS replays_type_map_time ON replays (type, map, time);
    CREATE INDEX IF NOT EXISTS replays_steamid ON replays (steamid);
    CREATE INDEX IF NOT EXISTS replays_archived_at ON replays (archived_at) WHERE archived_at IS NOT NULL;
    PRAGMA user_version = ${SCHEMA_VERSION};
  `);

  const insert = (conflict) =>
    db.prepare(`
      INSERT OR ${conflict} INTO replays
        (id, type, map, player, steamid, course, mode, mode_short, time, teleports, num_styles,
         jump_type, distance, block_distance, saver, saver_steamid, reason, recorded_at, header, uploader, uploaded_at)
      VALUES
        (:id, :type, :map, :player, :steamid, :course, :mode, :mode_short, :time, :teleports, :num_styles,
         :jump_type, :distance, :block_distance, :saver, :saver_steamid, :reason, :recorded_at, :header, :uploader, :uploaded_at)
    `);
  const upsert = insert("REPLACE");
  const insertMissing = insert("IGNORE");
  const has = db.prepare("SELECT 1 FROM replays WHERE id = ?");
  const ids = db.prepare("SELECT id FROM replays");
  const remove = db.prepare("DELETE FROM replays WHERE id = ?");
  // A re-upload clears the mark, so its row stays.
  const removeArchived = db.prepare(
    "DELETE FROM replays WHERE id = ? AND archived_at IS NOT NULL",
  );

  // Per sweep: 1 keeps, 0 drops, no row leaves the replay as it is.
  db.exec(
    "CREATE TEMP TABLE verdicts (id TEXT PRIMARY KEY, keep INTEGER NOT NULL)",
  );
  const clearVerdicts = db.prepare("DELETE FROM verdicts");
  const addVerdict = db.prepare(
    "INSERT INTO verdicts (id, keep) VALUES (?, ?)",
  );

  // Port of the plugin's RankRunReplays, RankJumpReplays and RankManualReplays (watcher.cpp).
  // Ties go to the older replay, where the plugin's order is undefined. Cheater replays get no verdict.
  // A missing player or mode groups as the plugin's defaults: SteamID 0, empty name.
  const judgeHeaders = db.prepare(`
    INSERT INTO verdicts (id, keep)
    SELECT id, 0 FROM replays WHERE type = ${RP_RUN} AND num_styles > 0
    UNION ALL
    SELECT id, overall <= :runs OR (teleports = 0 AND pro <= :runs) FROM (
      SELECT id, teleports,
        ROW_NUMBER() OVER (PARTITION BY COALESCE(steamid, '0'), map, COALESCE(mode, ''), course ORDER BY time, id) AS overall,
        ROW_NUMBER() OVER (PARTITION BY COALESCE(steamid, '0'), map, COALESCE(mode, ''), course, teleports = 0 ORDER BY time, id) AS pro
      FROM replays WHERE type = ${RP_RUN} AND num_styles = 0
    )
    UNION ALL
    SELECT id, (by_block <= :jumps AND block_distance > 0) OR by_distance <= :jumps FROM (
      SELECT id, block_distance,
        ROW_NUMBER() OVER (PARTITION BY COALESCE(steamid, '0'), jump_type, COALESCE(mode, '') ORDER BY block_distance DESC, distance DESC, id) AS by_block,
        ROW_NUMBER() OVER (PARTITION BY COALESCE(steamid, '0'), jump_type, COALESCE(mode, '') ORDER BY distance DESC, id) AS by_distance
      FROM replays WHERE type = ${RP_JUMPSTATS} AND jump_type IS NOT NULL
    )
    UNION ALL
    SELECT id, newest <= :manual FROM (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY steamid ORDER BY recorded_at DESC, id) AS newest
      FROM replays WHERE type = ${RP_MANUAL} AND steamid IS NOT NULL
    )
  `);
  const mark = db.prepare(`
    UPDATE replays SET archived_at = :now FROM verdicts
    WHERE verdicts.id = replays.id AND NOT verdicts.keep AND replays.archived_at IS NULL
  `);
  const unmark = db.prepare(`
    UPDATE replays SET archived_at = NULL FROM verdicts
    WHERE verdicts.id = replays.id AND verdicts.keep AND replays.archived_at IS NOT NULL
  `);
  // Like the plugin, only replays this sweep drops.
  const expired = db.prepare(`
    SELECT replays.id FROM replays JOIN verdicts ON verdicts.id = replays.id
    WHERE NOT verdicts.keep AND replays.archived_at <= ?
  `);
  const idsWithType = db.prepare(
    "SELECT id, type FROM replays WHERE uploaded_at <= ?",
  );

  // A deferred write that reads first fails without waiting if another connection committed since.
  function transaction(mode, fn) {
    db.exec(`BEGIN ${mode}`);
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      // Fails if SQLite already rolled back (SQLITE_FULL, IOERR); the original error matters.
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  // Must not replace the row a concurrent upload of the same replay writes.
  function addMissing(entries) {
    return transaction("IMMEDIATE", () => {
      let added = 0;
      for (const { id, parsed, uploadedAt } of entries) {
        added += Number(
          insertMissing.run(columns(id, parsed, null, uploadedAt)).changes,
        );
      }
      return added;
    });
  }

  function archive(judge, archiveRetentionMinutes, now) {
    return transaction("IMMEDIATE", () => {
      clearVerdicts.run();
      judge();
      return {
        marked: Number(mark.run({ now }).changes),
        unmarked: Number(unmark.run().changes),
        expired: expired
          .all(now - archiveRetentionMinutes * 60 * 1000)
          .map((row) => row.id),
      };
    });
  }

  function archiveByHeaders(rules, now) {
    const judge = () =>
      judgeHeaders.run({
        runs: rules.maxRunsPerGroup,
        jumps: rules.maxJumpsPerCategory,
        manual: rules.maxManualSaves,
      });
    return archive(judge, rules.archiveRetentionMinutes, now);
  }

  function archiveByVerdicts(verdicts, archiveRetentionMinutes, now) {
    const judge = () => {
      for (const [id, keep] of verdicts) {
        addVerdict.run(id, keep ? 1 : 0);
      }
    };
    return archive(judge, archiveRetentionMinutes, now);
  }

  function idsByType(uploadedBefore) {
    const byType = new Map(
      [RP_MANUAL, RP_CHEATER, RP_RUN, RP_JUMPSTATS].map((type) => [type, []]),
    );
    for (const { id, type } of idsWithType.all(uploadedBefore)) {
      byType.get(type)?.push(id);
    }
    return byType;
  }

  // filter is from src/query.js.
  function query(filter) {
    const where = [];
    const args = [];
    const add = (clause, ...values) => {
      where.push(clause);
      args.push(...values);
    };

    if (filter.ids.length > 0) {
      add(
        `id IN (${filter.ids.map(() => "?").join(", ")})`,
        ...filter.ids.map(lower),
      );
    }
    if (filter.type !== null) {
      add("type = ?", filter.type);
    }
    for (const [name, column] of [
      ["idSubstring", "id"],
      ["player", "player"],
      ["course", "course"],
      ["saver", "saver"],
      ["reason", "reason"],
    ]) {
      if (filter[name] !== null) {
        add(`instr(${column}, ?) > 0`, lower(filter[name]));
      }
    }
    if (filter.mode !== null) {
      const mode = lower(filter.mode);
      add("(instr(mode, ?) > 0 OR instr(mode_short, ?) > 0)", mode, mode);
    }
    if (filter.steamid !== null) {
      add("steamid = ?", filter.steamid);
    }
    if (filter.saverSteamid !== null) {
      add("saver_steamid = ?", filter.saverSteamid);
    }
    // The plugin compares these as float32.
    if (filter.maxTime !== null) {
      add("time <= ?", Math.fround(filter.maxTime));
    }
    if (filter.maxTeleports !== null) {
      add("teleports <= ?", filter.maxTeleports);
    }
    if (filter.numStyles !== null) {
      add("num_styles = ?", filter.numStyles);
    }
    if (filter.jumpType !== null) {
      add("jump_type = ?", filter.jumpType);
    }
    if (filter.minDistance !== null) {
      add("distance >= ?", Math.fround(filter.minDistance));
    }

    const count = (clauses, values) => {
      const sql = `SELECT COUNT(*) AS total FROM replays${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""}`;
      return Number(db.prepare(sql).get(...values).total);
    };

    // So total matches the page.
    return transaction("DEFERRED", () => {
      // Like the plugin: the exact map if anything matches it, else maps containing the text.
      let clauses = where;
      let values = args;
      let total;
      if (filter.map !== null) {
        const map = lower(filter.map);
        clauses = [...where, "map = ?"];
        values = [...args, map];
        total = count(clauses, values);
        if (total === 0) {
          clauses = [...where, "instr(map, ?) > 0"];
          total = count(clauses, values);
        }
      } else {
        total = count(clauses, values);
      }

      // v7 UUIDs sort oldest first.
      const order = filter.type === RP_RUN ? "time ASC, id ASC" : "id ASC";
      const rows = db
        .prepare(
          `SELECT id, header FROM replays${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""}
           ORDER BY ${order} LIMIT ? OFFSET ?`,
        )
        .all(...values, filter.limit, filter.offset);

      return {
        total,
        replays: rows.map((row) => ({
          id: row.id,
          header: Buffer.from(row.header).toString("base64"),
        })),
      };
    });
  }

  return {
    add: (id, parsed, uploader, uploadedAt) =>
      upsert.run(columns(id, parsed, uploader, uploadedAt)),
    addMissing,
    has: (id) => has.get(id) !== undefined,
    ids: () => ids.all().map((row) => row.id),
    remove: (id) => remove.run(id),
    removeArchived: (id) => removeArchived.run(id),
    archiveByHeaders,
    archiveByVerdicts,
    idsByType,
    query,
    close: () => db.close(),
  };
}

module.exports = { openCatalog };
