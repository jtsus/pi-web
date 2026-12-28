import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { cgroupWorkingSetRatio, evictIdleSessions } = await jiti.import("./session-idle-pressure.ts");
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { registerSessionLivenessProvider } = await jiti.import("./session-liveness.ts");
const { getSessionCursor, clearSessionCursor } = await jiti.import("./session-cursor.ts");
const { getBackgroundTaskRuntimeDir } = await jiti.import("./background-task-recovery.ts");

function candidate(name, lastUsedAt, eligible, evictions) {
  return { lastUsedAt, canEvictIdle: () => eligible, evictIdle: () => evictions.push(name) };
}

test("idle pool keeps the most recent saved runtimes and never selects protected ones", () => {
  const evictions = [];
  const sessions = [
    candidate("recent", 300, true, evictions), candidate("active", 0, false, evictions),
    candidate("oldest", 100, true, evictions), candidate("middle", 200, true, evictions),
  ];
  evictIdleSessions(sessions, false, { PI_WEB_MAX_IDLE_SESSIONS: "1" });
  assert.deepEqual(evictions, ["middle", "oldest"]);
  evictions.length = 0;
  evictIdleSessions(sessions, true, { PI_WEB_MAX_IDLE_SESSIONS: "99" });
  assert.deepEqual(evictions, ["recent", "middle", "oldest"]);
});

test("working set excludes inactive file cache and requires a finite cgroup limit", () => {
  const files = { "memory.max": "2400\n", "memory.current": "2160\n", "memory.stat": "anon 1600\ninactive_file 480\n" };
  assert.equal(cgroupWorkingSetRatio((name) => files[name]), 0.7);
  files["memory.max"] = "max\n";
  assert.equal(cgroupWorkingSetRatio((name) => files[name]), undefined);
  assert.equal(cgroupWorkingSetRatio(() => { throw new Error("missing"); }), undefined);
});

test("a saved SDK runtime protects queued and background work plus its selected branch", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-idle-"));
  const sessionId = "idle-test";
  const sessionFile = join(cwd, "session.jsonl");
  const inner = {
    sessionId, sessionFile, sessionManager: { getCwd: () => cwd, getLeafId: () => "branch", getEntries: () => [{ id: "latest" }] },
    agent: { state: {} }, extensionRunner: {}, subscribe: () => () => {}, dispose() {},
    isIdle: true, pendingMessageCount: 0, _pendingNextTurnMessages: [],
  };
  const wrapper = new AgentSessionWrapper(inner);
  t.after(async () => {
    await wrapper.shutdown();
    clearSessionCursor(sessionId);
    await rm(cwd, { recursive: true, force: true });
  });
  assert.equal(wrapper.canEvictIdle(), false);
  await writeFile(sessionFile, '{}\n');
  const detach = wrapper.onEvent(() => {});
  t.after(detach);
  assert.equal(wrapper.canEvictIdle(), true);

  inner.pendingMessageCount = 1;
  assert.equal(wrapper.canEvictIdle(), false);
  inner.pendingMessageCount = 0;
  inner._pendingNextTurnMessages = [{ content: "queued custom message" }];
  assert.equal(wrapper.canEvictIdle(), false);
  inner._pendingNextTurnMessages = [];
  inner.isIdle = false;
  assert.equal(wrapper.canEvictIdle(), false);
  inner.isIdle = true;

  const releaseProvider = registerSessionLivenessProvider({ name: "test", sessionId, isActive: () => true });
  t.after(releaseProvider);
  assert.equal(wrapper.canEvictIdle(), false);
  releaseProvider();

  const runtimeDir = getBackgroundTaskRuntimeDir(cwd, sessionId, process.pid);
  await mkdir(runtimeDir, { recursive: true });
  const taskPath = join(runtimeDir, "task.json");
  const task = { id: "task", status: "running", outputPath: "task.out" };
  await writeFile(taskPath, JSON.stringify(task));
  assert.equal(wrapper.canEvictIdle(), false);
  await writeFile(taskPath, JSON.stringify({ ...task, status: "completed", notified: false }));
  assert.equal(wrapper.canEvictIdle(), false);
  await writeFile(taskPath, JSON.stringify({ ...task, status: "completed", notified: true }));
  assert.equal(wrapper.canEvictIdle(), true);

  let release;
  const using = wrapper.withRuntimeInUse(() => new Promise((resolve) => { release = resolve; }));
  assert.equal(wrapper.canEvictIdle(), false);
  release();
  await using;
  evictIdleSessions([wrapper], true);
  assert.equal(await wrapper.waitUntilDisposed(1_000), true);
  assert.equal(getSessionCursor(sessionId, sessionFile)?.leafId, "branch");
  await appendFile(sessionFile, '{}\n');
  assert.equal(getSessionCursor(sessionId, sessionFile), undefined);
});
