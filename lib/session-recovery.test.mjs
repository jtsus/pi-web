import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  DEFAULT_RESTART_REASON,
  POD_RESTART_CUSTOM_TYPE,
  RESTART_STATE_FILE_NAME,
  buildRestartMessage,
  clearRestartState,
  readRestartReason,
  recoverInterruptedSessions,
} = await jiti.import("./session-recovery.ts");
const { recordActiveRun } = await jiti.import("./run-journal.ts");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-session-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function journalFor(agentDir, sessionId, sessionFile) {
  const record = recordActiveRun({ sessionId, sessionFile, cwd: "/tmp/work", agentDir });
  assert.ok(record);
  return record;
}

test("builds the visible restart continuation message", () => {
  assert.equal(
    buildRestartMessage("a crash in the Pi Web server (signal SIGABRT)."),
    "The pod has been rebooted due to a crash in the Pi Web server (signal SIGABRT). Continue working.",
  );
  assert.equal(buildRestartMessage("   "), `The pod has been rebooted due to ${DEFAULT_RESTART_REASON}. Continue working.`);
});

test("reads the restart reason from env, launcher state, or fallback and clears state", (t) => {
  const agentDir = tempDir(t);
  const statePath = join(agentDir, RESTART_STATE_FILE_NAME);
  assert.equal(readRestartReason({}, agentDir), DEFAULT_RESTART_REASON);

  writeFileSync(statePath, JSON.stringify({ state: "interrupted", reason: "an out-of-memory crash" }));
  assert.equal(readRestartReason({}, agentDir), "an out-of-memory crash");
  assert.equal(readRestartReason({ PI_WEB_RESTART_REASON: "a planned restart." }, agentDir), "a planned restart");
  clearRestartState(agentDir);
  assert.equal(existsSync(statePath), false);
});

test("reopens a dead owner's session and injects the restart message with triggerTurn", async (t) => {
  const agentDir = tempDir(t);
  const sessionFile = join(agentDir, "session.jsonl");
  writeFileSync(sessionFile, "{}\n");
  const record = journalFor(agentDir, "session-1", sessionFile);
  const calls = [];
  const sent = [];
  const removed = [];
  const session = {
    isAlive: () => true,
    isRunning: () => false,
    waitUntilReady: async () => {},
    inner: {
      async sendCustomMessage(message, options) {
        sent.push({ message, options });
      },
    },
  };

  const resumed = await recoverInterruptedSessions({
    agentDir,
    reason: "an out-of-memory crash",
    log: { warn() {}, error() {}, info() {} },
    listRuns: () => [{ path: join(agentDir, "x.json"), record }],
    isOwnerAlive: () => false,
    removeRun: (sessionId) => removed.push(sessionId),
    getSession: () => undefined,
    startSession: async (...args) => {
      calls.push(args);
      return { session, realSessionId: "session-1" };
    },
    sendRestartMessage: async (target, content) => {
      await target.inner.sendCustomMessage({ customType: POD_RESTART_CUSTOM_TYPE, content, display: true }, { triggerTurn: true });
    },
    sessionFileExists: () => true,
  });

  assert.equal(resumed, 1);
  assert.deepEqual(calls, [["session-1", sessionFile, "/tmp/work"]]);
  assert.deepEqual(removed, ["session-1"]);
  assert.deepEqual(sent, [{
    message: {
      customType: POD_RESTART_CUSTOM_TYPE,
      content: "The pod has been rebooted due to an out-of-memory crash. Continue working.",
      display: true,
    },
    options: { triggerTurn: true },
  }]);
});

test("skips live owners, running sessions, and missing files but continues others", async (t) => {
  const agentDir = tempDir(t);
  const firstFile = join(agentDir, "first.jsonl");
  const secondFile = join(agentDir, "second.jsonl");
  const thirdFile = join(agentDir, "third.jsonl");
  writeFileSync(firstFile, "{}\n");
  writeFileSync(secondFile, "{}\n");
  const first = journalFor(agentDir, "live", firstFile);
  const second = journalFor(agentDir, "running", secondFile);
  const third = journalFor(agentDir, "missing", thirdFile);
  const started = [];
  const sent = [];
  const removed = [];

  const resumed = await recoverInterruptedSessions({
    agentDir,
    reason: "a planned pod restart",
    log: { warn() {}, error() {}, info() {} },
    listRuns: () => [
      { path: "a", record: first },
      { path: "b", record: second },
      { path: "c", record: third },
    ],
    isOwnerAlive: (record) => record.sessionId === "live",
    removeRun: (sessionId) => removed.push(sessionId),
    getSession: () => undefined,
    sessionFileExists: (file) => file !== thirdFile,
    startSession: async (sessionId) => {
      started.push(sessionId);
      return {
        realSessionId: sessionId,
        session: {
          isAlive: () => true,
          isRunning: () => sessionId === "running",
          waitUntilReady: async () => {},
        },
      };
    },
    sendRestartMessage: async (session, content) => { sent.push([session, content]); },
  });

  assert.equal(resumed, 0);
  assert.deepEqual(started, ["running"]);
  assert.deepEqual(removed, ["running", "missing"]);
  assert.deepEqual(sent, []);
});

test("uses an existing idle wrapper instead of starting a second session", async (t) => {
  const agentDir = tempDir(t);
  const sessionFile = join(agentDir, "existing.jsonl");
  writeFileSync(sessionFile, "{}\n");
  const record = journalFor(agentDir, "existing", sessionFile);
  const existing = {
    isAlive: () => true,
    isRunning: () => false,
    waitUntilReady: async () => {},
  };
  let started = 0;
  const sent = [];

  const resumed = await recoverInterruptedSessions({
    agentDir,
    reason: "a planned pod restart",
    log: { warn() {}, error() {}, info() {} },
    listRuns: () => [{ path: "x", record }],
    isOwnerAlive: () => false,
    removeRun: () => {},
    getSession: () => existing,
    sessionFileExists: () => true,
    startSession: async () => { started += 1; throw new Error("should not start"); },
    sendRestartMessage: async (session, content) => { sent.push([session, content]); },
  });

  assert.equal(resumed, 1);
  assert.equal(started, 0);
  assert.equal(sent[0][0], existing);
  assert.equal(sent[0][1], "The pod has been rebooted due to a planned pod restart. Continue working.");
});
