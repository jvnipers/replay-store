const fsp = require("node:fs/promises");
const path = require("node:path");
const protobuf = require("protobufjs");

// kz_replay.proto is a copy of cs2kz-metamod's protobuf/kz_replay.proto.
const proto = protobuf.loadSync(path.join(__dirname, "..", "kz_replay.proto"));
const ReplayHeader = proto.lookupType("cs2kz.replay.ReplayHeader");
const ReplayType = proto.lookupEnum("cs2kz.replay.ReplayType").values;

// Real headers are a few hundred bytes; this only stops a corrupt length from allocating gigabytes.
const MAX_HEADER_BYTES = 1 << 20;

async function readHeader(file) {
  const handle = await fsp.open(file, "r");
  try {
    const prefix = Buffer.alloc(4);
    if ((await handle.read(prefix, 0, 4, 0)).bytesRead < 4) {
      return null;
    }
    const length = prefix.readUInt32LE(0);
    // The plugin refuses empty headers too.
    if (length === 0 || length > MAX_HEADER_BYTES) {
      return null;
    }
    const bytes = Buffer.alloc(4 + length);
    if (
      (await handle.read(bytes, 0, bytes.length, 0)).bytesRead < bytes.length
    ) {
      return null;
    }
    let message;
    try {
      message = ReplayHeader.decode(bytes.subarray(4));
    } catch {
      return null;
    }
    return {
      bytes,
      header: ReplayHeader.toObject(message, { longs: String, defaults: true }),
    };
  } finally {
    await handle.close();
  }
}

module.exports = { readHeader, ReplayHeader, ReplayType };
