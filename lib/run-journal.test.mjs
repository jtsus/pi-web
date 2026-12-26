import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  clearActiveRun,
  getActiveRunDir,
  getActiveRunPath,
  isActiveRunOwnerAlive,
  listActiveRuns,
  readProcessStartTime,
  recordActiveRun,
  removeActiveRunForSession,
} = await jiti.import("./run-journal.ts");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-run-journal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("records an active run and removes it when the owner clears it", (t) => {
  const agentDir = tempDir(t);
  const record = recordActiveRun({
    sessionId: "session/one",
    sessionFile: "/tmp/session.jsonl",
    cwd: "/tmp/work",
    startedAt: "2026-12-25T00:00:00.000Z",
    agentDir,
  });
  assert.ok(record);
  assert.equal(record.ownerPid, process.pid);
  assert.equal(record.ownerStartTime, readProcessStartTime(process.pid));
  const path = getActiveRunPath("session/one", agentDir);
  assert.equal(existsSync(path), true);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).sessionFile, "/tmp/session.jsonl");
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);

  const listed = listActiveRuns(agentDir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].record.sessionId, "session/one");
  assert.equal(listed[0].record.cwd, "/tmp/work");
  assert.equal(isActiveRunOwnerAlive(record), true);

  clearActiveRun("session/one", { agentDir, ownerPid: process.pid + 1 });
  assert.equal(existsSync(path), true, "a different owner must not clear the journal");
  clearActiveRun("session/one", { agentDir });
  assert.equal(existsSync(path), false);
  assert.deepEqual(listActiveRuns(agentDir), []);
});

test("owns the journal by pid and start time and skips malformed entries", (t) => {
  const agentDir = tempDir(t);
  const record = recordActiveRun({
    sessionId: "owned",
    sessionFile: "/tmp/owned.jsonl",
    cwd: "/tmp",
    agentDir,
  });
  assert.ok(record);
  clearActiveRun("owned", { agentDir, ownerStartTime: "not-the-owner" });
  assert.equal(existsSync(getActiveRunPath("owned", agentDir)), true);
  clearActiveRun("owned", { agentDir });
  assert.equal(existsSync(getActiveRunPath("owned", agentDir)), false);

  writeFileSync(join(getActiveRunDir(agentDir), "broken.json"), "{not json");
  writeFileSync(join(getActiveRunDir(agentDir), "wrong.json"), JSON.stringify({ version: 9 }));
  assert.deepEqual(listActiveRuns(agentDir), []);

  recordActiveRun({ sessionId: "owned", sessionFile: "/tmp/owned.jsonl", cwd: "/tmp", agentDir });
  removeActiveRunForSession("owned", agentDir);
  assert.equal(existsSync(getActiveRunPath("owned", agentDir)), false);
});

test("ignores an owner pid that no longer exists", () => {
  assert.equal(isActiveRunOwnerAlive({
    version: 1,
    sessionId: "old",
    sessionFile: "/tmp/old.jsonl",
    cwd: "/tmp",
    startedAt: "2026-01-01T00:00:00.000Z",
    ownerPid: 2_147_483_647,
    ownerStartTime: null,
  }), false);
  assert.equal(readProcessStartTime(-1), null);
});

test("every wrapper records agent_start and clears agent_settled, subagent wrappers included", async (t) => {
  const agentDir = tempDir(t);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");

  function makeInner(sessionId, sessionFile) {
    let listener;
    return {
      inner: {
        sessionId,
        sessionFile,
        isStreaming: false,
        isCompacting: false,
        isBashRunning: false,
        agent: { state: {} },
        extensionRunner: {},
        sessionManager: {
          getCwd: () => process.cwd(),
          getSessionFile: () => sessionFile,
          getSessionName: () => undefined,
          getEntries: () => [],
          getBranch: () => [],
        },
        subscribe(next) {
          listener = next;
          return () => { listener = undefined; };
        },
        getContextUsage: () => null,
        getSteeringMessages: () => [],
        getFollowUpMessages: () => [],
        dispose() {},
      },
      emit(event) {
        assert.ok(listener, "wrapper should be subscribed");
        listener(event);
      },
    };
  }

  const regular = makeInner("regular-session", "/tmp/regular-session.jsonl");
  const wrapper = new AgentSessionWrapper(regular.inner);
  wrapper.start();
  t.after(() => wrapper.destroy());
  regular.emit({ type: "agent_start" });
  assert.equal(existsSync(getActiveRunPath("regular-session", agentDir)), true);
  regular.emit({ type: "agent_settled", aborted: false });
  assert.equal(existsSync(getActiveRunPath("regular-session", agentDir)), false);

  const child = makeInner("child-session", "/tmp/child-session.jsonl");
  const subagentWrapper = new AgentSessionWrapper(child.inner, { suppressCompletionNotifications: true });
  subagentWrapper.start();
  t.after(() => subagentWrapper.destroy());
  child.emit({ type: "agent_start" });
  assert.equal(existsSync(getActiveRunPath("child-session", agentDir)), true);
  child.emit({ type: "agent_settled", aborted: false });
  assert.equal(existsSync(getActiveRunPath("child-session", agentDir)), false);
});
