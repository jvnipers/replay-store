const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { afterEach, beforeEach, test } = require("node:test");
const {
  addToken,
  removeToken,
  readTokens,
  createAuthenticator,
} = require("../src/tokens");

let dir;
let file;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-tokens-"));
  file = path.join(dir, "tokens");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

test("tokens are stored only as hashes", async () => {
  const token = await addToken(file, "server-1");
  assert.ok(token.length >= 40);
  assert.equal(fs.readFileSync(file, "utf8").includes(token), false);
  assert.deepEqual([...readTokens(file).keys()], ["server-1"]);
});

test("names must be unique and simple", async () => {
  await addToken(file, "server-1");
  await assert.rejects(addToken(file, "server-1"), /already has a token/);
  await assert.rejects(addToken(file, "has space"), /names are/);
  await assert.rejects(removeToken(file, "missing"), /has no token/);
});

test("the authenticator follows changes to the file", async () => {
  const authenticate = createAuthenticator(file);
  assert.equal(await authenticate("Bearer anything"), null);

  const one = await addToken(file, "one");
  const two = await addToken(file, "two");
  assert.equal(await authenticate(`Bearer ${one}`), "one");
  assert.equal(await authenticate(`bearer ${two}`), "two");
  assert.equal(await authenticate(one), null);
  assert.equal(await authenticate("Bearer wrong"), null);

  await removeToken(file, "one");
  assert.equal(await authenticate(`Bearer ${one}`), null);
  assert.equal(await authenticate(`Bearer ${two}`), "two");
});
