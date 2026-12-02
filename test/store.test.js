const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { after, before, describe, test } = require("node:test");
const { makeReplay, run, id } = require("./helpers");
const { openStore } = require("../src/store");
const { DatabaseSync } = require("node:sqlite");
const { dataPaths, prepareDataDir, replayPath } = require("../src/files");
const { openCatalog } = require("../src/catalog");
const { reindex } = require("../src/reindex");
const { addToken, removeToken } = require("../src/tokens");

let AUTH;
const MAX_BYTES = 64 * 1024;

let dataDir;
let store;
let base;

function put(replayId, body, headers = AUTH) {
  return fetch(`${base}/replays/${replayId}`, { method: "PUT", headers, body });
}

async function waitFor(condition, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function query(params) {
  const response = await fetch(
    `${base}/replays?${new URLSearchParams(params)}`,
    { headers: AUTH },
  );
  assert.equal(response.status, 200);
  return response.json();
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-store-"));
  AUTH = {
    Authorization: `Bearer ${await addToken(dataPaths(dataDir).tokens, "test")}`,
  };
  store = await openStore({ dataDir, maxReplayBytes: MAX_BYTES });
  await new Promise((resolve) => store.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${store.server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => store.server.close(resolve));
  await store.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("required endpoints", () => {
  test("upload, download and availability", async () => {
    const replay = run("kz_store", "Alice", 10);
    assert.equal((await put(id(1), replay)).status, 201);

    const download = await fetch(`${base}/replays/${id(1)}`, { headers: AUTH });
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), replay);

    const head = await fetch(`${base}/replays/${id(1)}`, {
      method: "HEAD",
      headers: AUTH,
    });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers.get("content-length")), replay.length);

    assert.equal(
      (
        await fetch(`${base}/replays/${id(999)}`, {
          method: "HEAD",
          headers: AUTH,
        })
      ).status,
      404,
    );
    assert.equal(
      (await fetch(`${base}/replays/${id(999)}`, { headers: AUTH })).status,
      404,
    );
  });

  test("uppercase UUIDs address the same replay", async () => {
    assert.equal((await put(id(10), run("kz_store", "Upper", 10))).status, 201);
    const response = await fetch(`${base}/replays/${id(10).toUpperCase()}`, {
      method: "HEAD",
      headers: AUTH,
    });
    assert.equal(response.status, 200);
  });

  test("a repeated upload is a 409 and keeps the stored replay", async () => {
    const original = run("kz_store", "Alice", 10);
    assert.equal((await put(id(11), original)).status, 201);
    assert.equal(
      (await put(id(11), run("kz_store", "Mallory", 1))).status,
      409,
    );
    assert.deepEqual(fs.readFileSync(replayPath(dataDir, id(11))), original);
  });

  test("concurrent uploads of one replay store it once and completely", async () => {
    const replay = run("kz_store", "Bob", 20);
    const statuses = (
      await Promise.all([
        put(id(2), replay),
        put(id(2), replay),
        put(id(2), replay),
      ])
    ).map((response) => response.status);
    assert.deepEqual(statuses.sort(), [201, 409, 409]);
    assert.deepEqual(fs.readFileSync(replayPath(dataDir, id(2))), replay);
  });

  test("requests without a valid token are refused", async () => {
    assert.equal((await put(id(3), run("kz_store", "Eve", 5), {})).status, 401);
    assert.equal(
      (
        await put(id(3), run("kz_store", "Eve", 5), {
          Authorization: "Bearer wrong",
        })
      ).status,
      401,
    );
    assert.equal((await fetch(`${base}/replays/${id(1)}`)).status, 401);
    assert.equal(fs.existsSync(replayPath(dataDir, id(3))), false);
  });

  test("a body sent without a token is read no further than the size limit", async () => {
    const limit = MAX_BYTES * 1000;
    const sent = await new Promise((resolve) => {
      let bytes = 0;
      const req = http.request(`${base}/replays/${id(13)}`, { method: "PUT" });
      req.on("error", () => {});
      req.on("close", () => resolve(bytes));
      req.on("response", (res) => res.resume());
      const chunk = Buffer.alloc(MAX_BYTES);
      const write = () => {
        while (!req.destroyed && bytes < limit) {
          bytes += chunk.length;
          if (!req.write(chunk)) {
            req.once("drain", write);
            return;
          }
        }
        req.end();
      };
      write();
    });
    assert.ok(sent < limit, `the server read all ${sent} bytes`);
  });

  test("health needs no token and other methods are a 405", async () => {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal(
      (await fetch(`${base}/health`, { method: "HEAD" })).status,
      200,
    );
    const health = await fetch(`${base}/health`, { method: "POST" });
    assert.equal(health.status, 405);
    assert.equal(health.headers.get("allow"), "GET, HEAD");
    assert.equal(
      (await fetch(`${base}/replays`, { method: "HEAD", headers: AUTH }))
        .status,
      200,
    );
    const replays = await fetch(`${base}/replays`, {
      method: "POST",
      headers: AUTH,
    });
    assert.equal(replays.status, 405);
    assert.equal(replays.headers.get("allow"), "GET, HEAD");
    const replay = await fetch(`${base}/replays/${id(1)}`, {
      method: "DELETE",
      headers: AUTH,
    });
    assert.equal(replay.status, 405);
    assert.equal(replay.headers.get("allow"), "GET, HEAD, PUT");
  });

  test("a path that isn't a URL is a 400", async () => {
    const status = await new Promise((resolve, reject) => {
      http
        .get(`${base}//`, { headers: AUTH }, (res) => {
          res.resume();
          resolve(res.statusCode);
        })
        .on("error", reject);
    });
    assert.equal(status, 400);
  });

  test("a body that isn't a replay is refused", async () => {
    assert.equal((await put(id(4), Buffer.from("not a replay"))).status, 400);
    assert.equal((await put(id(4), Buffer.alloc(0))).status, 400);
    // An empty header, which the plugin can't read.
    assert.equal((await put(id(4), Buffer.alloc(100))).status, 400);
    assert.equal(fs.existsSync(replayPath(dataDir, id(4))), false);
  });

  test("a replay over the size limit is a 413", async () => {
    const big = Buffer.concat([
      run("kz_store", "Big", 1),
      crypto.randomBytes(MAX_BYTES),
    ]);
    assert.equal((await put(id(5), big)).status, 413);
    assert.equal(fs.existsSync(replayPath(dataDir, id(5))), false);
  });

  test("an upload cut off midway stores nothing", async () => {
    const replay = run("kz_store", "Cut", 1);
    await new Promise((resolve) => {
      const req = http.request(`${base}/replays/${id(6)}`, {
        method: "PUT",
        headers: { ...AUTH, "Content-Length": replay.length },
      });
      req.on("error", () => {});
      req.on("close", resolve);
      req.write(replay.subarray(0, 100), () =>
        setTimeout(() => req.destroy(), 50),
      );
    });
    await waitFor(() => fs.readdirSync(path.join(dataDir, "tmp")).length === 0);
    assert.equal(fs.existsSync(replayPath(dataDir, id(6))), false);
  });

  test("a stored replay missing from the catalog is added back on its next upload", async () => {
    const replay = run("kz_heal", "Healer", 3);
    assert.equal((await put(id(7), replay)).status, 201);
    const catalog = openCatalog(dataPaths(dataDir).catalog);
    catalog.remove(id(7));
    catalog.close();
    assert.equal((await query({ type: "run", map: "kz_heal" })).total, 0);

    assert.equal((await put(id(7), replay)).status, 409);
    assert.equal((await query({ type: "run", map: "kz_heal" })).total, 1);
  });
});

describe("paths and health", () => {
  test("any path ending in the UUID addresses the replay", async () => {
    const replay = run("kz_paths", "Pathy", 1);
    assert.equal(
      (await put(`kz/kz_paths/${id(20)}.replay`, replay)).status,
      201,
    );
    for (const route of [
      `replays/${id(20)}`,
      `kz/other/${id(20)}`,
      `${id(20)}.replay`,
    ]) {
      const response = await fetch(`${base}/${route}`, { headers: AUTH });
      assert.equal(response.status, 200, route);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), replay);
    }
    assert.equal(
      (await fetch(`${base}/replays/${id(20)}.txt`, { headers: AUTH })).status,
      404,
    );
  });

  test("health reports a disk that can't take uploads", async () => {
    assert.equal((await fetch(`${base}/health`)).status, 200);

    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-health-"));
    const other = await openStore({
      dataDir: otherDir,
      maxReplayBytes: Number.MAX_SAFE_INTEGER,
    });
    await new Promise((resolve) =>
      other.server.listen(0, "127.0.0.1", resolve),
    );
    const otherBase = `http://127.0.0.1:${other.server.address().port}`;
    try {
      const full = await fetch(`${otherBase}/health`);
      assert.equal(full.status, 503);
      assert.equal(await full.text(), "no room for a full-size replay");

      fs.rmSync(path.join(otherDir, "tmp"), { recursive: true });
      const unwritable = await fetch(`${otherBase}/health`);
      assert.equal(unwritable.status, 503);
      assert.equal(await unwritable.text(), "data directory not writable");
    } finally {
      await new Promise((resolve) => other.server.close(resolve));
      await other.close();
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });
});

test("health needs no readable token file", async () => {
  const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-health-"));
  const other = await openStore({ dataDir: otherDir, maxReplayBytes: 1 });
  await new Promise((resolve) => other.server.listen(0, "127.0.0.1", resolve));
  const otherBase = `http://127.0.0.1:${other.server.address().port}`;
  try {
    fs.mkdirSync(dataPaths(otherDir).tokens);
    assert.equal((await fetch(`${otherBase}/health`)).status, 200);
    assert.equal((await fetch(`${otherBase}/replays`)).status, 500);
  } finally {
    await new Promise((resolve) => other.server.close(resolve));
    other.close();
    fs.rmSync(otherDir, { recursive: true, force: true });
  }
});

describe("tokens", () => {
  test("tokens added or removed while running apply without a restart", async () => {
    const auth = {
      Authorization: `Bearer ${await addToken(dataPaths(dataDir).tokens, "late")}`,
    };
    const url = `${base}/replays`;
    assert.equal((await fetch(url, { headers: auth })).status, 200);
    await removeToken(dataPaths(dataDir).tokens, "late");
    assert.equal((await fetch(url, { headers: auth })).status, 401);
    assert.equal((await fetch(url, { headers: AUTH })).status, 200);
  });
});

describe("query endpoint", () => {
  before(async () => {
    const uploads = [
      [100, run("kz_query", "Fast", 5)],
      [101, run("kz_query", "Slow", 50, { numTeleports: 3 })],
      [
        102,
        run("kz_query", "Mid", 20, {
          mode: { name: "Vanilla", shortName: "VNL" },
        }),
      ],
      [103, run("kz_query_extended", "Other", 1)],
      [
        104,
        run("kz_query", "Styled", 30, {
          styles: [{ name: "Tickrate", shortName: "TR" }],
        }),
      ],
      [
        105,
        makeReplay({
          type: 3,
          map: { name: "kz_query" },
          player: { name: "Jumper" },
          jump: {
            mode: { name: "Classic", shortName: "CKZ" },
            jumpType: 0,
            distance: 280,
          },
        }),
      ],
      [
        106,
        makeReplay({
          type: 3,
          map: { name: "kz_query" },
          player: { name: "Jumper" },
          jump: {
            mode: { name: "Classic", shortName: "CKZ" },
            jumpType: 0,
            distance: 250,
          },
        }),
      ],
      [
        107,
        makeReplay({
          type: 0,
          map: { name: "kz_query" },
          player: { name: "Saved" },
          manual: {
            savedBy: { name: "Admin", steamid64: "76561198000000009" },
          },
        }),
      ],
      [
        108,
        makeReplay({
          type: 1,
          map: { name: "kz_query" },
          player: { name: "Cheater" },
          cheater: { reason: "Bhop Hack" },
        }),
      ],
    ];
    for (const [n, replay] of uploads) {
      assert.equal((await put(id(n), replay)).status, 201);
    }
  });

  test("runs on a map are sorted fastest first", async () => {
    const result = await query({ type: "run", map: "KZ_QUERY" });
    assert.equal(result.total, 4);
    assert.deepEqual(
      result.replays.map((replay) => replay.id),
      [id(100), id(102), id(104), id(101)],
    );
  });

  test("a map with no exact match falls back to maps containing it", async () => {
    assert.deepEqual(
      (await query({ type: "run", map: "extended" })).replays.map((r) => r.id),
      [id(103)],
    );
  });

  test("run filters", async () => {
    assert.equal(
      (await query({ type: "run", map: "kz_query", mode: "vnl" })).total,
      1,
    );
    assert.equal(
      (await query({ type: "run", map: "kz_query", mode: "classic" })).total,
      3,
    );
    assert.equal(
      (await query({ type: "run", map: "kz_query", maxtime: "20" })).total,
      2,
    );
    assert.equal(
      (await query({ type: "run", map: "kz_query", maxteleports: "0" })).total,
      3,
    );
    assert.equal(
      (await query({ type: "run", map: "kz_query", numstyles: "1" })).total,
      1,
    );
    assert.equal(
      (await query({ type: "run", map: "kz_query", player: "SLO" })).total,
      1,
    );
    assert.equal(
      (
        await query({
          type: "run",
          course: "mai",
          steamid: "76561198000000001",
          map: "kz_query",
        })
      ).total,
      4,
    );
  });

  test("jump, manual and cheater filters", async () => {
    assert.equal(
      (await query({ type: "jump", jumptype: "0", mindistance: "260" })).total,
      1,
    );
    assert.equal(
      (
        await query({
          type: "manual",
          saver: "adm",
          saversteamid: "76561198000000009",
        })
      ).total,
      1,
    );
    assert.equal((await query({ type: "cheater", reason: "bhop" })).total, 1);
  });

  test("float filters include replays at exactly the plugin's bound", async () => {
    // As float32, 59.9 rounds up and 1.3 down.
    assert.equal((await put(id(110), run("kz_float", "F", 59.9))).status, 201);
    const jump = makeReplay({
      type: 3,
      map: { name: "kz_float" },
      player: { name: "F" },
      jump: { mode: { name: "Classic" }, jumpType: 0, distance: 1.3 },
    });
    assert.equal((await put(id(111), jump)).status, 201);
    assert.equal(
      (await query({ type: "run", map: "kz_float", maxtime: "59.9" })).total,
      1,
    );
    assert.equal(
      (await query({ type: "run", map: "kz_float", maxtime: "5.99e+01" }))
        .total,
      1,
    );
    assert.equal(
      (await query({ type: "jump", map: "kz_float", mindistance: "1.3" }))
        .total,
      1,
    );
  });

  test("text filters ignore only ASCII case, like the plugin", async () => {
    assert.equal(
      (await put(id(120), run("kz_greek", "ΟΔΥΣΣΕΥΣ", 1))).status,
      201,
    );
    // Lowercasing all of it would turn the trailing Σ into ς.
    assert.equal((await query({ map: "KZ_GREEK", player: "ΔΥΣ" })).total, 1);
    assert.equal((await query({ map: "kz_greek", player: "δυσ" })).total, 0);
  });

  test("SteamIDs match with leading zeros", async () => {
    assert.equal(
      (
        await query({
          type: "run",
          map: "kz_query",
          steamid: "076561198000000001",
        })
      ).total,
      4,
    );
  });

  test("offset and limit page through matches and total ignores them", async () => {
    const page = await query({
      type: "run",
      map: "kz_query",
      offset: "1",
      limit: "2",
    });
    assert.equal(page.total, 4);
    assert.deepEqual(
      page.replays.map((r) => r.id),
      [id(102), id(104)],
    );
  });

  test("limit is capped at 50", async () => {
    for (let n = 0; n < 51; n++) {
      const replay = run("kz_limit", "Many", n + 1);
      assert.equal((await put(id(200 + n), replay)).status, 201);
    }
    const result = await query({ type: "run", map: "kz_limit", limit: "100" });
    assert.equal(result.total, 51);
    assert.equal(result.replays.length, 50);
  });

  test("lookups by id", async () => {
    const params = new URLSearchParams([
      ["id", id(100)],
      ["id", id(105).toUpperCase()],
      ["id", id(999)],
    ]);
    const response = await fetch(`${base}/replays?${params}`, {
      headers: AUTH,
    });
    const result = await response.json();
    assert.deepEqual(result.replays.map((r) => r.id).sort(), [
      id(100),
      id(105),
    ]);

    assert.deepEqual(
      (await query({ idsubstring: "00000000006B", limit: "2" })).replays.map(
        (r) => r.id,
      ),
      [id(107)],
    );
  });

  test("headers are the leading bytes of the replay file", async () => {
    const [replay] = (await query({ id: id(100) })).replays;
    const file = fs.readFileSync(replayPath(dataDir, id(100)));
    const header = Buffer.from(replay.header, "base64");
    assert.deepEqual(header, file.subarray(0, 4 + file.readUInt32LE(0)));
  });

  test("invalid parameters are a 400", async () => {
    for (const params of [
      { type: "bogus" },
      { type: "run", maxtime: "abc" },
      { type: "run", maxtime: "0x10" },
      { type: "run", maxtime: " 5" },
      { steamid: "x" },
      { offset: "-1" },
      { offset: "1e300" },
      { type: "constructor" },
      { type: "__proto__" },
    ]) {
      const response = await fetch(
        `${base}/replays?${new URLSearchParams(params)}`,
        { headers: AUTH },
      );
      assert.equal(response.status, 400, JSON.stringify(params));
    }
  });
});

// Own data folder: reindex rewrites the catalog.
describe("reindex", () => {
  let reindexDir;
  let catalog;

  before(async () => {
    reindexDir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-reindex-"));
    await prepareDataDir(reindexDir);
  });

  after(() => {
    fs.rmSync(reindexDir, { recursive: true, force: true });
  });

  test("rebuilds a lost catalog and drops replays whose file is gone", async () => {
    for (const n of [1, 2]) {
      fs.writeFileSync(replayPath(reindexDir, id(n)), run("kz_lost", "L", n));
    }
    catalog = openCatalog(dataPaths(reindexDir).catalog);
    catalog.add(
      id(500),
      {
        bytes: Buffer.alloc(4),
        header: {
          type: 2,
          timestamp: "0",
          run: { time: 0, numTeleports: 0, styles: [] },
        },
      },
      null,
      0,
    );

    const stats = await reindex(reindexDir, catalog);
    assert.deepEqual(stats, {
      added: 2,
      removed: 1,
      unreadable: [],
      misplaced: [],
    });
    assert.deepEqual(catalog.ids().sort(), [id(1), id(2)]);
    assert.equal((await reindex(reindexDir, catalog)).added, 0);
    catalog.close();
  });

  test("the store finishes a startup reindex that was cut off", async () => {
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-startup-"));
    try {
      await prepareDataDir(otherDir);
      fs.writeFileSync(replayPath(otherDir, id(700)), run("kz_cut", "Cut", 1));
      // As a start killed mid-reindex leaves it.
      openCatalog(dataPaths(otherDir).catalog).close();

      const other = await openStore({ dataDir: otherDir, maxReplayBytes: 1 });
      assert.equal(other.catalog.has(id(700)), true);
      other.close();
    } finally {
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });

  test("the reindex command refuses another version's catalog", () => {
    const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), "replay-version-"));
    const file = dataPaths(otherDir).catalog;
    try {
      const db = new DatabaseSync(file);
      db.exec("PRAGMA user_version = 99");
      db.close();
      assert.throws(
        () => openCatalog(file, { rebuild: false }),
        /another version/,
      );
      openCatalog(file).close();
      openCatalog(file, { rebuild: false }).close();
    } finally {
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });

  test("lists replay files that downloads and retention can't find", async () => {
    const replaysDir = dataPaths(reindexDir).replays;
    const wrongShard = path.join(replaysDir, "00", `${id(600)}.replay`);
    const uppercase = path.join(
      path.dirname(replayPath(reindexDir, id(601))),
      `${id(601).toUpperCase()}.replay`,
    );
    const notUUID = path.join(replaysDir, "00", "not-a-uuid-00.replay");
    const unsharded = path.join(replaysDir, `${id(602)}.replay`);
    for (const file of [wrongShard, uppercase, notUUID, unsharded]) {
      fs.writeFileSync(file, run("kz_misplaced", "Lost", 1));
    }
    fs.writeFileSync(path.join(replaysDir, "stray"), "");

    catalog = openCatalog(dataPaths(reindexDir).catalog);
    const stats = await reindex(reindexDir, catalog);
    const misplacedIds = catalog
      .ids()
      .filter((replayId) => [600, 601, 602].map(id).includes(replayId));
    catalog.close();
    assert.deepEqual(
      stats.misplaced.sort(),
      [wrongShard, uppercase, notUUID, unsharded].sort(),
    );
    assert.deepEqual(misplacedIds, []);
  });
});
