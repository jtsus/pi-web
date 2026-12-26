import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  BACKGROUND_TASK_NOTIFICATION_TYPE,
  backgroundTaskDisplayName,
  buildBackgroundTaskNotification,
  buildInterruptedBackgroundTaskError,
  finalizeInterruptedBackgroundTask,
  getBackgroundTaskRuntimeDir,
  listStaleBackgroundTasks,
  parseBackgroundTaskMetadata,
  writeBackgroundTaskMetadata,
} = await jiti.import("./background-task-recovery.ts");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-background-task-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function taskMetadata(overrides = {}) {
  return {
    id: "task-1",
    name: "Run tests",
    command: "npm test",
    status: "running",
    outputPath: ".pi/tasks/task.log",
    cwd: "/work",
    startTime: 1000,
    bytesWritten: 0,
    isAgent: false,
    surviveReload: false,
    notified: false,
    notifyOnCompletion: true,
    triggerOnCompletion: true,
    ...overrides,
  };
}

function writeTask(cwd, sessionId, pid, filename, metadata) {
  const dir = getBackgroundTaskRuntimeDir(cwd, sessionId, pid);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, filename);
  writeFileSync(path, JSON.stringify(metadata));
  return path;
}

test("finds stale running and undelivered task snapshots for parent and subagent sessions", async (t) => {
  const root = tempDir(t);
  const cwd = join(root, "project");
  mkdirSync(cwd, { recursive: true });
  const parent = { id: "parent:one", path: join(root, "parent.jsonl"), cwd };
  const child = { id: "child-1", path: join(root, "child.jsonl"), cwd };
  const runPath = writeTask(cwd, parent.id, 41001, "running.json", taskMetadata({ id: "running", status: "running" }));
  const terminalPath = writeTask(cwd, child.id, 41002, "completed.json", taskMetadata({
    id: "completed",
    status: "completed",
    endTime: 2000,
    exitCode: 0,
    notified: false,
  }));
  writeTask(cwd, parent.id, 41003, "notified.json", taskMetadata({ id: "notified", status: "completed", notified: true }));
  writeTask(cwd, child.id, 41004, "live.json", taskMetadata({ id: "live", status: "running" }));
  writeTask(cwd, "other-session", 41005, "other.json", taskMetadata({ id: "other", status: "running" }));
  const brokenDir = getBackgroundTaskRuntimeDir(cwd, parent.id, 41006);
  mkdirSync(brokenDir, { recursive: true });
  writeFileSync(join(brokenDir, "broken.json"), "{not json");

  const tasks = await listStaleBackgroundTasks([parent, child], {
    isProcessAlive: (pid) => pid === 41004,
  });

  assert.deepEqual(tasks.map(({ metadata, owner }) => ({
    id: metadata.id,
    owner: owner.id,
    status: metadata.status,
    metadataPath: owner.id === parent.id ? runPath : terminalPath,
  })), [
    { id: "completed", owner: "child-1", status: "completed", metadataPath: terminalPath },
    { id: "running", owner: "parent:one", status: "running", metadataPath: runPath },
  ]);
  assert.equal(tasks[1].metadataPath, runPath);
});

test("skips a runtime directory whose session segment is ambiguous", async (t) => {
  const root = tempDir(t);
  const cwd = join(root, "project");
  mkdirSync(cwd, { recursive: true });
  const first = { id: "collision/id", path: join(root, "first.jsonl"), cwd };
  const second = { id: "collision:id", path: join(root, "second.jsonl"), cwd };
  writeTask(cwd, first.id, 42001, "task.json", taskMetadata());

  const tasks = await listStaleBackgroundTasks([first, second], {
    isProcessAlive: () => false,
  });

  assert.deepEqual(tasks, []);
});

test("validates task metadata before recovering it", () => {
  assert.equal(parseBackgroundTaskMetadata({ ...taskMetadata(), status: "unknown" }), null);
  assert.equal(parseBackgroundTaskMetadata({ ...taskMetadata(), id: "" }), null);
  assert.equal(parseBackgroundTaskMetadata({ ...taskMetadata(), outputPath: "" }), null);
  assert.equal(parseBackgroundTaskMetadata(taskMetadata()).id, "task-1");
});

test("turns an interrupted running task into a killed terminal snapshot", () => {
  const original = taskMetadata({ id: "task-2", notified: true });
  const finalized = finalizeInterruptedBackgroundTask(original, "a planned pod restart.", 12345);

  assert.equal(finalized.status, "killed");
  assert.equal(finalized.endTime, 12345);
  assert.equal(finalized.error, "Interrupted by pod reboot due to a planned pod restart.");
  assert.equal(finalized.notified, false);
  assert.equal(original.status, "running");
  assert.equal(original.notified, true);
  assert.equal(buildInterruptedBackgroundTaskError("   "), "Interrupted by pod reboot due to an unexpected restart.");

  const completed = taskMetadata({ status: "completed", endTime: 2000, notified: false });
  const preserved = finalizeInterruptedBackgroundTask(completed, "a crash", 12345);
  assert.deepEqual(preserved, completed);
  assert.notEqual(preserved, completed);
});

test("builds the package-compatible background task notification", () => {
  const metadata = {
    ...taskMetadata({ id: "task-3", status: "killed" }),
    name: "Check <build> & tests",
    error: "Interrupted & stopped",
    endTime: 3000,
    notified: true,
  };
  const notification = buildBackgroundTaskNotification(metadata);

  assert.equal(notification.message.customType, BACKGROUND_TASK_NOTIFICATION_TYPE);
  assert.equal(notification.message.display, true);
  assert.equal(notification.message.details.notified, true);
  assert.deepEqual(notification.options, { deliverAs: "steer", triggerTurn: true });
  assert.match(notification.message.content, /<status>killed<\/status>/);
  assert.match(notification.message.content, /<task-name>Check &lt;build&gt; &amp; tests<\/task-name>/);
  assert.match(notification.message.content, /<error>Interrupted &amp; stopped<\/error>/);
  assert.match(notification.message.content, /<output-file>\.pi\/tasks\/task\.log<\/output-file>/);
  assert.ok(notification.message.content.includes('<summary>Background task "Check &lt;build&gt; &amp; tests" killed</summary>'));
  assert.doesNotMatch(notification.message.content, /<exit-code>/);

  const noWake = buildBackgroundTaskNotification(taskMetadata({
    id: "task-4",
    status: "completed",
    exitCode: 0,
    triggerOnCompletion: false,
  }));
  assert.deepEqual(noWake.options, { deliverAs: "followUp", triggerTurn: false });
  assert.match(noWake.message.content, /<exit-code>0<\/exit-code>/);
});

test("derives display names like the background task extension and writes metadata atomically", (t) => {
  assert.equal(backgroundTaskDisplayName({ id: "id", command: "npm run build" }), "npm run build");
  assert.equal(backgroundTaskDisplayName({
    id: "id",
    name: "  \"Named task\"  ",
    command: "npm test",
  }), "Named task");

  const dir = tempDir(t);
  const path = join(dir, "task.json");
  const metadata = taskMetadata({ id: "written", status: "killed", notified: true });
  writeBackgroundTaskMetadata(path, metadata);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), metadata);
});
