// One line per game server: its name and the SHA-256 of its token, so a leaked file reveals no token.

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { dataDir } = require("./config");
const { dataPaths, syncDir } = require("./files");

const NAME = /^[A-Za-z0-9._-]{1,64}$/;

function hash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function readTokens(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      return new Map();
    }
    throw error;
  }
  const tokens = new Map();
  for (const line of text.split("\n")) {
    const [name, digest] = line.trim().split(/\s+/);
    if (name && digest) {
      tokens.set(name, digest);
    }
  }
  return tokens;
}

async function writeTokens(file, tokens) {
  const tmp = `${file}.${process.pid}.tmp`;
  const lines = [...tokens].map(([name, digest]) => `${name} ${digest}\n`);
  await fsp.writeFile(tmp, lines.join(""), { mode: 0o600, flush: true });
  await fsp.rename(tmp, file);
  await syncDir(path.dirname(file));
}

async function addToken(file, name) {
  if (!NAME.test(name)) {
    throw new Error(
      "names are 1-64 letters, digits, dots, dashes or underscores",
    );
  }
  const tokens = readTokens(file);
  if (tokens.has(name)) {
    throw new Error(`${name} already has a token; remove it first`);
  }
  const token = crypto.randomBytes(32).toString("base64url");
  tokens.set(name, hash(token));
  await writeTokens(file, tokens);
  return token;
}

async function removeToken(file, name) {
  const tokens = readTokens(file);
  if (!tokens.delete(name)) {
    throw new Error(`${name} has no token`);
  }
  await writeTokens(file, tokens);
}

// Re-reads the file when it changes, so tokens apply without a restart.
function createAuthenticator(file) {
  let stamp = null;
  let byHash = new Map();
  return async (header) => {
    const stat = await fsp.stat(file).catch((error) => {
      if (error.code === "ENOENT") {
        return null;
      }
      throw error;
    });
    const current = stat ? `${stat.ino}:${stat.mtimeMs}:${stat.size}` : "";
    if (current !== stamp) {
      byHash = new Map(
        [...readTokens(file)].map(([name, digest]) => [digest, name]),
      );
      stamp = current;
    }
    const match = /^Bearer\s+(\S+)$/i.exec(header ?? "");
    return match ? (byHash.get(hash(match[1])) ?? null) : null;
  };
}

if (require.main === module) {
  const dir = dataDir();
  const file = dataPaths(dir).tokens;
  const [command, name] = process.argv.slice(2);
  (async () => {
    if (!fs.existsSync(dir)) {
      throw new Error(
        `no data directory at ${dir}: set DATA_DIR or start the store once to create it`,
      );
    }
    if (command === "add" && name) {
      console.log(`Bearer ${await addToken(file, name)}`);
    } else if (command === "remove" && name) {
      await removeToken(file, name);
    } else if (command === "list") {
      for (const tokenName of readTokens(file).keys()) {
        console.log(tokenName);
      }
    } else {
      console.error("usage: tokens.js add <name> | remove <name> | list");
      process.exit(2);
    }
  })().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}

module.exports = {
  readTokens,
  addToken,
  removeToken,
  createAuthenticator,
};
