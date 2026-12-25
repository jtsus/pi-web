"use strict";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { randomUUID } = require("node:crypto");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getAgentDir } = require("./run-records");

const DEFAULT_MAX_OLD_SPACE_MB = 12_288;
const RESTART_STATE_FILE_NAME = "pi-web-restart-state.json";
const BILI_DEFAULTS = {
  // Bound the in-process Bili session pool well below the pod limit. The old
  // 4 GiB default let one warm session duplicate a large transcript repeatedly.
  BILI_SESSION_RESIDENT_MAX_BYTES: "2147483648",
  BILI_SESSION_RESIDENT_HARD_MAX_BYTES: "2147483648",
  BILI_SESSION_WARM_MAX_BYTES: "33554432",
  BILI_MAX_SESSIONS: "128",
};

function parseMaxOldSpaceMb(raw) {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1024 && value <= 65536
    ? value
    : DEFAULT_MAX_OLD_SPACE_MB;
}

function setMaxOldSpace(nodeOptions, maxOldSpaceMb) {
  const cleaned = String(nodeOptions || "")
    .replace(/--max[-_]old[-_]space[-_]size(?:=|\s+)\d+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const flag = `--max-old-space-size=${maxOldSpaceMb}`;
  return cleaned ? `${cleaned} ${flag}` : flag;
}

function buildNextEnv(env = process.env, hostname) {
  const childEnv = { ...env, PI_WEB_HOSTNAME: hostname };
  childEnv.NODE_OPTIONS = setMaxOldSpace(
    env.NODE_OPTIONS,
    parseMaxOldSpaceMb(env.PI_WEB_MAX_OLD_SPACE_MB),
  );
  for (const [key, value] of Object.entries(BILI_DEFAULTS)) {
    if (!childEnv[key] || !String(childEnv[key]).trim()) childEnv[key] = value;
  }
  return childEnv;
}

function getRestartStatePath(env = process.env) {
  return path.join(getAgentDir(env), RESTART_STATE_FILE_NAME);
}

function readRestartState(env = process.env) {
  try {
    return JSON.parse(fs.readFileSync(getRestartStatePath(env), "utf8"));
  } catch {
    return null;
  }
}

function writeRestartState(env, fields) {
  const target = getRestartStatePath(env);
  const dir = path.dirname(target);
  const temp = path.join(dir, `.${path.basename(target)}-${randomUUID()}.tmp`);
  const state = {
    version: 1,
    state: "interrupted",
    reason: "an unexpected restart",
    pid: process.pid,
    recordedAt: new Date().toISOString(),
    ...fields,
  };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temp, `${JSON.stringify(state)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    fs.renameSync(temp, target);
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return state;
}

function ensureRestartStateOnStart(env = process.env) {
  const existing = readRestartState(env);
  if (
    existing
    && existing.state === "interrupted"
    && typeof existing.reason === "string"
    && existing.reason.trim()
  ) return existing;
  return writeRestartState(env, {
    state: "running",
    reason: "a container or node restart",
  });
}

function recordPlannedTermination(env = process.env) {
  return writeRestartState(env, {
    state: "interrupted",
    reason: "a planned pod restart",
  });
}

function recordUnexpectedChildExit(env, code, signal) {
  return writeRestartState(env, {
    state: "interrupted",
    reason: signal
      ? `a crash in the Pi Web server (signal ${signal})`
      : `the Pi Web server exiting with code ${code}`,
    exitCode: code ?? null,
    exitSignal: signal ?? null,
  });
}

module.exports = {
  BILI_DEFAULTS,
  DEFAULT_MAX_OLD_SPACE_MB,
  buildNextEnv,
  ensureRestartStateOnStart,
  getRestartStatePath,
  readRestartState,
  recordPlannedTermination,
  recordUnexpectedChildExit,
  setMaxOldSpace,
  writeRestartState,
};
