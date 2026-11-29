const { openCatalog } = require("./catalog");
const { dataPaths, prepareDataDir } = require("./files");
const { reindex } = require("./reindex");
const { readTokens, createAuthenticator } = require("./tokens");
const { createServer } = require("./http-server");

// close() is for after the server has closed.
async function openStore({ dataDir, maxReplayBytes }) {
  await prepareDataDir(dataDir);
  const paths = dataPaths(dataDir);
  const catalog = openCatalog(paths.catalog);
  // Every start, so the next one finishes a cut-off reindex.
  const { added, removed, unreadable, misplaced } = await reindex(
    dataDir,
    catalog,
  );
  if (added + removed > 0) {
    console.log(`catalog synced: ${added} added, ${removed} removed`);
  }
  if (unreadable.length + misplaced.length > 0) {
    console.warn(
      `${unreadable.length + misplaced.length} replay files skipped, run src/reindex.js to list them`,
    );
  }
  if (readTokens(paths.tokens).size === 0) {
    console.warn(
      "no tokens yet, add one with: node src/tokens.js add <server name>",
    );
  }
  const server = createServer({
    dataDir,
    maxReplayBytes,
    catalog,
    authenticate: createAuthenticator(paths.tokens),
  });
  return { server, catalog, close: () => catalog.close() };
}

module.exports = { openStore };
