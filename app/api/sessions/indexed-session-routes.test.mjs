import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET: getDetails } = await jiti.import("./[id]/route.ts");
const { GET: getContext } = await jiti.import("./[id]/context/route.ts");
const { cacheSessionPath, invalidateSessionPathCache } = await jiti.import("../../../lib/session-reader.ts");
const timestamp = "2026-01-01T00:00:00.000Z";
const append = (file, entries) => appendFileSync(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
const row = (id, parentId, fields) => ({ id, parentId, timestamp, ...fields });
const user = (id, parentId, content) => row(id, parentId, { type: "message", message: { role: "user", content } });
const pin = (id, parentId, data) => row(id, parentId, { type: "custom", customType: "pi-web:tool-selection", data });

function fixture(t, suffix) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-index-route-"));
  const id = `session-indexed-route-${suffix}`;
  const file = join(cwd, `${id}.jsonl`);
  cacheSessionPath(id, file);
  t.after(() => {
    globalThis.__piSessions?.delete(id);
    invalidateSessionPathCache(id);
    rmSync(cwd, { recursive: true, force: true });
  });
  const call = async (get, query) => {
    const suffix = get === getContext ? "/context" : "";
    const response = await get(new Request(`http://localhost/api/sessions/${id}${suffix}?${query ?? ""}`), { params: Promise.resolve({ id }) });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };
  return { cwd, id, file, call, header: { type: "session", version: 3, id, timestamp, cwd } };
}

test("cold detail, older page and Bolt leaf selection use indexed data", async (t) => {
  const { cwd, id, file, call, header } = fixture(t, "cold");
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "settings.json"), '{"showCacheMissNotices":true}');
  const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 25, cost: { total: .1 } };
  append(file, [
    header,
    row("sub", null, { type: "custom", customType: "pi-web:subagent", data: {
      version: 1, parentSessionId: "parent", parentSessionPath: "/parent/session.jsonl", profile: "test-profile", description: "Test run",
    } }),
    user("u1", "sub", "first"),
    row("c", "u1", { type: "compaction", summary: "reduced", tokensBefore: 100, firstKeptEntryId: "u1", usage }),
    user("u2", "c", "second"),
    row("name", "u2", { type: "session_info", name: "A named session" }),
    pin("pin", "name", { version: 1, tools: ["read"] }),
    pin("not-a-pin", "pin", { version: 1, tools: ["bad-tool"] }),
    row("result", "not-a-pin", { type: "custom", customType: "pi-web:subagent-result", data: { status: "completed", result: "not sent" } }),
    user("other", "u1", "unselected branch"),
  ]);
  globalThis.__piSessions ??= new Map();
  const bolt = { backend: "bolt", sessionId: id, sessionFile: file, leafIdOnDisk: "result", isAlive: () => true, isRunning: () => false };
  globalThis.__piSessions.set(id, bolt);

  const detail = await call(getDetails, "deferThinking=1&deferMedia=1&tree=summary&tail=1");
  assert.equal(detail.leafId, "result");
  assert.equal(detail.treeFormat, "summary");
  assert.deepEqual(detail.context.entryIds, ["u2"]);
  assert.equal(detail.context.oldestEntryId, "u2");
  assert.equal(detail.context.hasMore, true);
  assert.equal(detail.context.turnsBefore, 2);
  assert.equal(detail.info.name, "A named session");
  assert.equal(detail.info.firstMessage, "first");
  assert.deepEqual(detail.info.relation, { kind: "subagent", profile: "test-profile", parentSessionId: "parent", description: "Test run", status: "completed" });
  assert.deepEqual(detail.toolNames, ["read"]);
  assert.equal(detail.stats.tokens.total, 175);
  assert.equal(detail.stats.userMessages, 3);
  assert.ok(detail.snapshotRevision);
  assert.equal((await call(getDetails, "tail=1")).snapshotRevision, detail.snapshotRevision);

  const older = await call(getContext, "tail=1&before=u2&leafId=result");
  assert.deepEqual(older.context.entryIds, ["c"]);
  assert.equal(older.context.messages[0].content, "reduced");
  assert.deepEqual(older.context.messages[0].transcriptNotices, [{ kind: "summary_cost", source: "compaction", tokens: 175, cost: .1 }]);
  assert.equal(older.context.turnsBefore, 1);
  assert.equal(older.context.hasMore, true);
  assert.deepEqual((await call(getContext, "tail=1&before=c")).context.entryIds, ["u1"]);
  assert.deepEqual((await call(getContext, "tail=1&leafId=other")).context.entryIds, ["other"]);
  assert.deepEqual((await call(getContext, "tail=1")).context.entryIds, ["u2"]);

  bolt.leafIdOnDisk = null;
  const empty = await call(getDetails, "tail=1");
  assert.equal(empty.leafId, null);
  assert.deepEqual(empty.context.entryIds, []);
  assert.notEqual(empty.snapshotRevision, detail.snapshotRevision);
  assert.deepEqual((await call(getContext)).context.entryIds, []);

  bolt.evictIfDiskAhead = () => globalThis.__piSessions.delete(id);
  append(file, [pin("clear", "other", { version: 1, cleared: true })]);
  const updated = await call(getDetails, "force=1&tail=1");
  assert.equal(updated.wrapperRebuilt, true);
  assert.equal(updated.leafId, "clear");
  assert.deepEqual(updated.context.entryIds, ["other"]);
  assert.equal(updated.toolNames, undefined);
  assert.notEqual(updated.snapshotRevision, detail.snapshotRevision);
});

test("an SDK wrapper stays the read source until an idle force refresh evicts it", async (t) => {
  const { id, file, call, header } = fixture(t, "sdk");
  append(file, [header, user("u", null, "from SDK"), user("other", null, "on disk")]);
  const sessionManager = SessionManager.open(file);
  sessionManager.branch("u");
  globalThis.__piSessions ??= new Map();
  globalThis.__piSessions.set(id, {
    sessionFile: file, isAlive: () => true, isRunning: () => false,
    inner: { sessionId: id, sessionManager },
    evictIfDiskAhead: () => globalThis.__piSessions.delete(id),
  });

  const warm = await call(getDetails);
  assert.equal(warm.leafId, "u");
  assert.equal(warm.treeFormat, undefined);
  assert.equal(warm.tree[0].entry.message.content, "from SDK");
  assert.deepEqual((await call(getContext)).context.entryIds, ["u"]);

  const cold = await call(getDetails, "force=1");
  assert.equal(cold.wrapperRebuilt, true);
  assert.equal(cold.treeFormat, "summary");
  assert.equal(cold.leafId, "other");
  assert.equal(cold.tree[0].entry.message, undefined);
  assert.deepEqual(cold.context.entryIds, ["other"]);
});

test("a live Bolt session without a transcript returns an empty transient snapshot", async (t) => {
  const { cwd, id, file, call } = fixture(t, "transient");
  globalThis.__piSessions ??= new Map();
  globalThis.__piSessions.set(id, {
    backend: "bolt", sessionFile: file, isAlive: () => true,
    getTransientInfo: () => ({ path: file, id, cwd, created: timestamp, modified: timestamp, messageCount: 0, firstMessage: "", transient: true }),
  });
  const detail = await call(getDetails);
  assert.equal(detail.info.transient, true);
  assert.equal(detail.snapshotRevision, null);
  assert.deepEqual(detail.context.entryIds, []);
  assert.deepEqual((await call(getContext)).context.entryIds, []);
});
