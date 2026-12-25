import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  BILI_DEFAULTS,
  DEFAULT_MAX_OLD_SPACE_MB,
  buildNextEnv,
  ensureRestartStateOnStart,
  getRestartStatePath,
  readRestartState,
  recordPlannedTermination,
  recordUnexpectedChildExit,
  setMaxOldSpace,
} = require("../bin/pi-web-launch-env.js");

test("raises the Next heap allowance above an inherited six GiB setting", () => {
  assert.equal(setMaxOldSpace("--trace-warnings --max-old-space-size=6144", 12288), "--trace-warnings --max-old-space-size=12288");
  assert.equal(setMaxOldSpace("--max_old_space_size 4096 --no-warnings", 12288), "--no-warnings --max-old-space-size=12288");
  assert.equal(setMaxOldSpace(undefined, 12288), "--max-old-space-size=12288");
});

test("launch environment defaults Bili limits only when unset", () => {
  const env = buildNextEnv({
    NODE_OPTIONS: "--max-old-space-size=6144",
    PI_WEB_MAX_OLD_SPACE_MB: "16384",
    BILI_MAX_SESSIONS: "32",
    PI_WEB_SOMETHING: "kept",
  }, "0.0.0.0");

  assert.equal(env.PI_WEB_HOSTNAME, "0.0.0.0");
  assert.equal(env.PI_WEB_SOMETHING, "kept");
  assert.equal(env.NODE_OPTIONS, "--max-old-space-size=16384");
  assert.equal(env.BILI_MAX_SESSIONS, "32");
  assert.equal(env.BILI_SESSION_RESIDENT_MAX_BYTES, BILI_DEFAULTS.BILI_SESSION_RESIDENT_MAX_BYTES);
  assert.equal(env.BILI_SESSION_RESIDENT_HARD_MAX_BYTES, BILI_DEFAULTS.BILI_SESSION_RESIDENT_HARD_MAX_BYTES);
  assert.equal(env.BILI_SESSION_WARM_MAX_BYTES, BILI_DEFAULTS.BILI_SESSION_WARM_MAX_BYTES);

  const fallback = buildNextEnv({ PI_WEB_MAX_OLD_SPACE_MB: "nope" }, "127.0.0.1");
  assert.equal(fallback.NODE_OPTIONS, `--max-old-space-size=${DEFAULT_MAX_OLD_SPACE_MB}`);
});

test("launcher records crash, planned restart, and fallback reasons", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-launch-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PI_CODING_AGENT_DIR: dir };
  const statePath = getRestartStatePath(env);

  const initial = ensureRestartStateOnStart(env);
  assert.equal(initial.state, "running");
  assert.equal(initial.reason, "a container or node restart");
  assert.equal(readRestartState(env).reason, "a container or node restart");

  const crash = recordUnexpectedChildExit(env, null, "SIGABRT");
  assert.equal(crash.state, "interrupted");
  assert.equal(crash.reason, "a crash in the Pi Web server (signal SIGABRT)");
  assert.equal(ensureRestartStateOnStart(env).reason, crash.reason, "a recorded crash survives the new launcher");

  const planned = recordPlannedTermination(env);
  assert.equal(planned.reason, "a planned pod restart");
  assert.equal(readRestartState(env).state, "interrupted");
  assert.equal(existsSync(statePath), true);

  const fallback = ensureRestartStateOnStart({ PI_CODING_AGENT_DIR: join(dir, "other") });
  assert.equal(fallback.reason, "a container or node restart");
  assert.equal(readRestartState({ PI_CODING_AGENT_DIR: join(dir, "other") }).state, "running");
});
