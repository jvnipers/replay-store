// The plugin deletes its copy on 2xx or 409, so both are sent only for a complete, fsynced replay.
// link() never overwrites an existing one.

const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { readHeader } = require("./header");
const { parseQuery, QueryError } = require("./query");
const { readStoredReplay } = require("./reindex");
const { UUID, dataPaths, replayPath, exists, syncDir } = require("./files");

// Any path ending in the UUID, so the plugin docs' /kz/{map}/{id}.replay works as well as /replays/{id}.
const REPLAY_PATH = new RegExp(`^/(?:.+/)?(${UUID})(?:\\.replay)?$`, "i");

// Client hung up; the plugin retries cut-off uploads.
const CLIENT_GONE = new Set(["ECONNRESET", "ERR_STREAM_PREMATURE_CLOSE"]);

// Keeps reading past the limit so the client still sees the 413.
function sizeLimit(maxBytes) {
  let size = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      callback(null, size <= maxBytes ? chunk : undefined);
    },
  });
  limiter.exceeded = () => size > maxBytes;
  return limiter;
}

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function createServer({ dataDir, maxReplayBytes, catalog, authenticate }) {
  // Waits for the body: the plugin's client may miss an answer sent mid-upload and retry instead.
  // Only up to the size limit, so a 401 body can't be endless.
  function reply(req, res, status, body = "") {
    const send = () => {
      res.writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
      });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    if (req.readableEnded) {
      send();
      return;
    }
    let drained = 0;
    req.on("data", (chunk) => {
      drained += chunk.length;
      if (drained > maxReplayBytes) {
        req.destroy();
      }
    });
    req.once("end", send);
  }

  // Heals a crash between storing the file and cataloguing it.
  async function ensureCatalogued(id, file) {
    if (catalog.has(id)) {
      return;
    }
    const stored = await readStoredReplay(id, file);
    if (stored) {
      catalog.addMissing([stored]);
    }
  }

  async function upload(req, res, id, uploader) {
    const file = replayPath(dataDir, id);
    if (await exists(file)) {
      await ensureCatalogued(id, file);
      reply(req, res, 409, "replay already stored");
      return;
    }
    const tmp = path.join(
      dataPaths(dataDir).tmp,
      `${id}.${crypto.randomUUID()}`,
    );
    try {
      const limiter = sizeLimit(maxReplayBytes);
      // flush fsyncs the file before it is closed.
      await pipeline(
        req,
        limiter,
        fs.createWriteStream(tmp, { flags: "wx", flush: true }),
      );
      if (limiter.exceeded()) {
        reply(req, res, 413, `replays are limited to ${maxReplayBytes} bytes`);
        return;
      }
      const parsed = await readHeader(tmp);
      if (!parsed) {
        reply(req, res, 400, "the body is not a replay file");
        return;
      }
      try {
        await fsp.link(tmp, file);
      } catch (error) {
        if (error.code !== "EEXIST") {
          throw error;
        }
        await ensureCatalogued(id, file);
        reply(req, res, 409, "replay already stored");
        return;
      }
      await syncDir(path.dirname(file));
      catalog.add(id, parsed, uploader, Date.now());
      reply(req, res, 201);
    } finally {
      await fsp.rm(tmp, { force: true });
    }
  }

  async function download(req, res, id) {
    let fileHandle;
    try {
      fileHandle = await fsp.open(replayPath(dataDir, id), "r");
    } catch (error) {
      if (error.code === "ENOENT") {
        reply(req, res, 404, "replay not found");
        return;
      }
      throw error;
    }
    let size;
    try {
      ({ size } = await fileHandle.stat());
    } catch (error) {
      await fileHandle.close();
      throw error;
    }
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": size,
    });
    if (req.method === "HEAD") {
      await fileHandle.close();
      res.end();
      return;
    }
    await pipeline(fileHandle.createReadStream(), res);
  }

  // Uploads fail on a full or read-only disk; reporting it makes Docker mark the container unhealthy.
  async function diskProblem() {
    try {
      await fsp.access(dataPaths(dataDir).tmp, fs.constants.W_OK);
    } catch {
      return "data directory not writable";
    }
    const { bavail, bsize } = await fsp.statfs(dataDir);
    return bavail * bsize < maxReplayBytes
      ? "no room for a full-size replay"
      : null;
  }

  async function handle(req, res, url, uploader) {
    if (url.pathname === "/replays") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.setHeader("Allow", "GET, HEAD");
        reply(req, res, 405);
        return;
      }
      try {
        json(res, 200, catalog.query(parseQuery(url.searchParams)));
      } catch (error) {
        if (!(error instanceof QueryError)) {
          throw error;
        }
        reply(req, res, 400, error.message);
      }
      return;
    }

    const match = REPLAY_PATH.exec(url.pathname);
    if (!match) {
      reply(req, res, 404, "not found");
      return;
    }
    const id = match[1].toLowerCase();
    switch (req.method) {
      case "PUT":
        await upload(req, res, id, uploader);
        return;
      case "GET":
      case "HEAD":
        await download(req, res, id);
        return;
      default:
        res.setHeader("Allow", "GET, HEAD, PUT");
        reply(req, res, 405);
    }
  }

  const server = http.createServer((req, res) => {
    const start = Date.now();
    let url;
    let uploader = null;
    res.on("finish", () => {
      // Polled by the container healthcheck.
      if (url?.pathname !== "/health") {
        console.log(
          `${req.method} ${req.url} ${res.statusCode} ${Date.now() - start}ms ${uploader ?? "-"}`,
        );
      }
    });
    (async () => {
      try {
        url = new URL(req.url, "http://store");
      } catch {
        reply(req, res, 400, "invalid URL");
        return;
      }
      // Before auth, so a broken token file can't fail it.
      if (url.pathname === "/health") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.setHeader("Allow", "GET, HEAD");
          reply(req, res, 405);
          return;
        }
        const problem = await diskProblem();
        reply(req, res, problem ? 503 : 200, problem ?? "ok");
        return;
      }
      uploader = await authenticate(req.headers.authorization);
      if (!uploader) {
        reply(req, res, 401, "invalid token");
        return;
      }
      await handle(req, res, url, uploader);
    })().catch((error) => {
      if (CLIENT_GONE.has(error.code)) {
        console.log(`${req.method} ${req.url} client disconnected`);
      } else {
        console.error(`${req.method} ${req.url} failed:`, error);
      }
      if (res.headersSent) {
        res.destroy();
      } else {
        reply(req, res, 500, "internal error");
      }
    });
  });
  // Node's 5 minute default cuts off long uploads on slow links.
  server.requestTimeout = 30 * 60 * 1000;
  return server;
}

module.exports = { createServer };
