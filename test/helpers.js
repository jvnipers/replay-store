const crypto = require("node:crypto");
const { ReplayHeader } = require("../src/header");

function makeReplay(fields, tickBytes = 1000) {
  const header = Buffer.from(
    ReplayHeader.encode(ReplayHeader.fromObject(fields)).finish(),
  );
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(header.length);
  return Buffer.concat([prefix, header, crypto.randomBytes(tickBytes)]);
}

function run(map, player, time, extra = {}) {
  return makeReplay({
    type: 2,
    map: { name: map },
    player: { name: player, steamid64: "76561198000000001" },
    run: {
      courseName: "Main",
      mode: { name: "Classic", shortName: "CKZ" },
      time,
      numTeleports: 0,
      ...extra,
    },
  });
}

function id(n) {
  return `019a0000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
}

module.exports = { makeReplay, run, id };
