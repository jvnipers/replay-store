// Safe while the store runs.

const fsp = require("node:fs/promises");
const path = require("node:path");
const { dataDir } = require("./config");
const { readHeader } = require("./header");
const { openCatalog } = require("./catalog");
const { REPLAY_ID, dataPaths, replayPath, exists } = require("./files");

// A stored file's mtime stands in for its upload time.
async function readStoredReplay(id, file) {
  const parsed = await readHeader(file);
  if (!parsed) {
    return null;
  }
  return { id, parsed, uploadedAt: Math.round((await fsp.stat(file)).mtimeMs) };
}

async function reindex(dataDir, catalog) {
  const stats = { added: 0, removed: 0, unreadable: [], misplaced: [] };
  const onDisk = new Set();
  const replaysDir = dataPaths(dataDir).replays;
  for (const entry of await fsp.readdir(replaysDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      if (entry.name.endsWith(".replay")) {
        stats.misplaced.push(path.join(replaysDir, entry.name));
      }
      continue;
    }
    const missing = [];
    const shardDir = path.join(replaysDir, entry.name);
    for (const name of await fsp.readdir(shardDir)) {
      if (!name.endsWith(".replay")) {
        continue;
      }
      const id = name.slice(0, -".replay".length);
      const file = path.join(shardDir, name);
      // Elsewhere it could never be served or deleted.
      if (!REPLAY_ID.test(id) || replayPath(dataDir, id) !== file) {
        stats.misplaced.push(file);
        continue;
      }
      onDisk.add(id);
      if (catalog.has(id)) {
        continue;
      }
      let stored;
      try {
        stored = await readStoredReplay(id, file);
      } catch (error) {
        // Deleted by retention since the folder was listed.
        if (error.code === "ENOENT") {
          continue;
        }
        throw error;
      }
      if (!stored) {
        stats.unreadable.push(file);
        continue;
      }
      missing.push(stored);
    }
    // Headers are read first so the write lock isn't held across file reads.
    stats.added += catalog.addMissing(missing);
  }
  for (const id of catalog.ids()) {
    // Rechecked: a replay uploaded after the directories were read isn't in onDisk.
    if (!onDisk.has(id) && !(await exists(replayPath(dataDir, id)))) {
      catalog.remove(id);
      stats.removed++;
    }
  }
  return stats;
}

if (require.main === module) {
  const dir = dataDir();
  let catalog;
  Promise.resolve()
    .then(() => {
      catalog = openCatalog(dataPaths(dir).catalog, { rebuild: false });
      return reindex(dir, catalog);
    })
    .finally(() => catalog?.close())
    .then(({ added, removed, unreadable, misplaced }) => {
      console.log(`added ${added}, removed ${removed}`);
      for (const file of unreadable) {
        console.warn(`unreadable header: ${file}`);
      }
      for (const file of misplaced) {
        console.warn(
          `ignored, not named <lowercase uuid>.replay in the folder of its last 2 characters: ${file}`,
        );
      }
      if (unreadable.length + misplaced.length > 0) {
        process.exitCode = 1;
      }
    })
    .catch((error) => {
      console.error(error.code === "CATALOG_VERSION" ? error.message : error);
      process.exit(1);
    });
}

module.exports = { reindex, readStoredReplay };
