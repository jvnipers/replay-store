const fsp = require("node:fs/promises");
const path = require("node:path");

function dataPaths(dataDir) {
  return {
    replays: path.join(dataDir, "replays"),
    tmp: path.join(dataDir, "tmp"),
    catalog: path.join(dataDir, "catalog.db"),
    tokens: path.join(dataDir, "tokens"),
  };
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const REPLAY_ID = new RegExp(`^${UUID}$`);

// A v7 UUID's tail is random, unlike its timestamp head.
function replayPath(dataDir, id) {
  return path.join(dataPaths(dataDir).replays, id.slice(-2), `${id}.replay`);
}

function exists(file) {
  return fsp.access(file).then(
    () => true,
    () => false,
  );
}

// Makes new entries survive power loss. Windows can't open directories for this.
async function syncDir(dir) {
  if (process.platform === "win32") {
    return;
  }
  const handle = await fsp.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

// Uploads hard link tmp files into replays.
async function checkHardLinks(dirs) {
  const name = `link-check.${process.pid}`;
  const source = path.join(dirs.tmp, name);
  const target = path.join(dirs.replays, name);
  await fsp.writeFile(source, "");
  try {
    await fsp.link(source, target);
  } catch (error) {
    throw new Error(
      `can't hard link ${dirs.tmp} into ${dirs.replays}: both must be on one filesystem with hard links`,
      { cause: error },
    );
  } finally {
    await fsp.rm(source, { force: true });
  }
  await fsp.rm(target, { force: true });
}

async function prepareDataDir(dataDir) {
  const dirs = dataPaths(dataDir);
  // Leftovers are cut-off uploads the plugin will resend.
  await fsp.rm(dirs.tmp, { recursive: true, force: true });
  await fsp.mkdir(dirs.tmp, { recursive: true });
  for (let i = 0; i < 256; i++) {
    await fsp.mkdir(path.join(dirs.replays, i.toString(16).padStart(2, "0")), {
      recursive: true,
    });
  }
  await syncDir(dirs.replays);
  await syncDir(dataDir);
  await checkHardLinks(dirs);
}

module.exports = {
  UUID,
  REPLAY_ID,
  dataPaths,
  replayPath,
  exists,
  syncDir,
  prepareDataDir,
};
