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

test("resumes journaled subagents before restarting their parent and notifies only after the restart message", async (t) => {
  const agentDir = tempDir(t);
  const childFile = join(agentDir, "child.jsonl");
  const parentFile = join(agentDir, "parent.jsonl");
  const childEntries = [
    { type: "session", version: 3, id: "child-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/work" },
    { type: "custom", id: "e0", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", customType: "pi-web:subagent", data: {
      version: 1,
      parentSessionId: "parent-1",
      parentSessionPath: parentFile,
      parentToolCallId: "call-1",
      profile: "explore",
      description: "Inspect parser",
      task: "Inspect the parser",
      runInBackground: true,
      createdAt: "2026-01-01T00:00:01.000Z",
    } },
    { type: "custom", id: "e1", parentId: "e0", timestamp: "2026-01-01T00:00:02.000Z", customType: "pi-web:subagent-status", data: { version: 1, status: "running" } },
  ];
  writeFileSync(childFile, `${childEntries.map((line) => JSON.stringify(line)).join("\n")}\n`);
  writeFileSync(parentFile, "{}\n");
  const child = journalFor(agentDir, "child-1", childFile);
  const parent = journalFor(agentDir, "parent-1", parentFile);
  const events = [];
  const resumedRuns = [];

  const resumed = await recoverInterruptedSessions({
    agentDir,
    reason: "an out-of-memory crash",
    log: { warn() {}, error() {}, info() {} },
    listRuns: () => [
      { path: "child", record: child },
      { path: "parent", record: parent },
    ],
    isOwnerAlive: () => false,
    removeRun: (sessionId) => events.push(`remove:${sessionId}`),
    getSession: () => undefined,
    sessionFileExists: () => true,
    startSession: async (sessionId) => {
      events.push(`start:${sessionId}`);
      return {
        realSessionId: sessionId,
        session: {
          isAlive: () => true,
          isRunning: () => false,
          waitUntilReady: async () => {},
        },
      };
    },
    sendRestartMessage: async (_session, content) => {
      events.push(`restart:parent-1:${content}`);
    },
    resumeSubagent: async (run, prompt) => {
      events.push(`resume:${run.sessionId}`);
      resumedRuns.push({ run, prompt });
      return {
        completion: Promise.resolve({ ...run, status: "completed", completedAt: "2026-01-01T00:01:00.000Z", result: "done" }),
      };
    },
    notifySubagentParent: async (run) => {
      events.push(`notify:${run.sessionId}`);
    },
  });

  assert.equal(resumed, 2);
  assert.deepEqual(resumedRuns.map(({ run, prompt }) => ({
    sessionId: run.sessionId,
    parentSessionId: run.parentSessionId,
    parentToolCallId: run.parentToolCallId,
    description: run.description,
    task: run.task,
    runInBackground: run.runInBackground,
    prompt,
  })), [{
    sessionId: "child-1",
    parentSessionId: "parent-1",
    parentToolCallId: "call-1",
    description: "Inspect parser",
    task: "Inspect the parser",
    runInBackground: true,
    prompt: "The pod has been rebooted due to an out-of-memory crash. Continue working.",
  }]);
  assert.deepEqual(events.filter((event) => !event.startsWith("remove:")), [
    "resume:child-1",
    "start:parent-1",
    "restart:parent-1:The pod has been rebooted due to an out-of-memory crash. Continue working.",
    "notify:child-1",
  ]);
});

test("cleans up journaled subagents whose run already finished", async (t) => {
  const agentDir = tempDir(t);
  const childFile = join(agentDir, "finished.jsonl");
  const entries = [
    { type: "session", version: 3, id: "finished-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/work" },
    { type: "custom", id: "e0", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", customType: "pi-web:subagent", data: {
      version: 1,
      parentSessionId: "parent-1",
      parentSessionPath: "/tmp/parent.jsonl",
      parentToolCallId: "call-1",
      profile: "explore",
      description: "Inspect parser",
      task: "Inspect the parser",
      runInBackground: false,
      createdAt: "2026-01-01T00:00:01.000Z",
    } },
    { type: "custom", id: "e1", parentId: "e0", timestamp: "2026-01-01T00:00:02.000Z", customType: "pi-web:subagent-result", data: {
      version: 1, status: "completed", completedAt: "2026-01-01T00:01:00.000Z", result: "done",
    } },
  ];
  writeFileSync(childFile, `${entries.map((line) => JSON.stringify(line)).join("\n")}\n`);
  const child = journalFor(agentDir, "finished-1", childFile);
  const removed = [];
  let resumedSubagents = 0;

  const resumed = await recoverInterruptedSessions({
    agentDir,
    reason: "a planned pod restart",
    log: { warn() {}, error() {}, info() {} },
    listRuns: () => [{ path: "finished", record: child }],
    isOwnerAlive: () => false,
    removeRun: (sessionId) => removed.push(sessionId),
    sessionFileExists: () => true,
    resumeSubagent: async () => { resumedSubagents += 1; },
  });

  assert.equal(resumed, 0);
  assert.equal(resumedSubagents, 0);
  assert.deepEqual(removed, ["finished-1"]);
});
