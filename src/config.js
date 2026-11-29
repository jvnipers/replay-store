const path = require("node:path");

// Printed without a stack trace.
class ConfigError extends Error {}

// node --env-file sets NAME= to "".
function env(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

function wholeNumber(name, fallback, min, max = Number.MAX_SAFE_INTEGER) {
  const raw = env(name, String(fallback));
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < min || value > max) {
    throw new ConfigError(
      max === Number.MAX_SAFE_INTEGER
        ? `${name} must be a whole number of at least ${min}`
        : `${name} must be a whole number from ${min} to ${max}`,
    );
  }
  return value;
}

function dataDir() {
  return path.resolve(env("DATA_DIR", "data"));
}

module.exports = { ConfigError, env, wholeNumber, dataDir };
