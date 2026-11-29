// The query endpoint's parameters (cs2kz-metamod's docs/replay-store.md), as the catalog's filter.

const { ReplayType } = require("./header");

const TYPES = {
  manual: ReplayType.RP_MANUAL,
  cheater: ReplayType.RP_CHEATER,
  run: ReplayType.RP_RUN,
  jump: ReplayType.RP_JUMPSTATS,
};
const MAX_LIMIT = 50;
const MAX_IDS = 50;

class QueryError extends Error {}

// %g can use an exponent.
const DECIMAL = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

function number(params, name, { integer = false, min = -Infinity } = {}) {
  const raw = params.get(name);
  if (raw === null) {
    return null;
  }
  const value = Number(raw);
  if (
    !DECIMAL.test(raw) ||
    !Number.isFinite(value) ||
    // SQLite refuses an OFFSET past 64 bits.
    (integer && !Number.isSafeInteger(value)) ||
    value < min
  ) {
    throw new QueryError(`invalid ${name}`);
  }
  return value;
}

function steamID(params, name) {
  const raw = params.get(name);
  if (raw === null) {
    return null;
  }
  if (!/^\d{1,20}$/.test(raw)) {
    throw new QueryError(`invalid ${name}`);
  }
  // Stored without leading zeros.
  return BigInt(raw).toString();
}

function type(params) {
  const raw = params.get("type");
  if (raw === null) {
    return null;
  }
  const name = raw.toLowerCase();
  if (!Object.hasOwn(TYPES, name)) {
    throw new QueryError("invalid type");
  }
  return TYPES[name];
}

function parseQuery(params) {
  const ids = params.getAll("id");
  if (ids.length > MAX_IDS) {
    throw new QueryError(`at most ${MAX_IDS} ids`);
  }
  return {
    ids,
    type: type(params),
    idSubstring: params.get("idsubstring"),
    player: params.get("player"),
    course: params.get("course"),
    saver: params.get("saver"),
    reason: params.get("reason"),
    mode: params.get("mode"),
    map: params.get("map"),
    steamid: steamID(params, "steamid"),
    saverSteamid: steamID(params, "saversteamid"),
    maxTime: number(params, "maxtime"),
    maxTeleports: number(params, "maxteleports", { integer: true }),
    numStyles: number(params, "numstyles", { integer: true }),
    jumpType: number(params, "jumptype", { integer: true }),
    minDistance: number(params, "mindistance"),
    offset: number(params, "offset", { integer: true, min: 0 }) ?? 0,
    limit: Math.min(
      number(params, "limit", { integer: true, min: 0 }) ?? MAX_LIMIT,
      MAX_LIMIT,
    ),
  };
}

module.exports = { parseQuery, QueryError };
