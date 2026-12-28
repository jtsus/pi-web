import assert from "node:assert/strict";
import { appendFileSync, closeSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { TranscriptBytes } = await jiti.import("./transcript-jsonl.ts");
const { withIndexedTranscript, readIndexedToolResultImage } = await jiti.import("./transcript-index.ts");
const { buildIndexedSessionContext, buildIndexedSessionTree, buildSessionContext,
  readIndexedSessionStats, readLatestIndexedCustomEntry } = await jiti.import("./session-reader.ts");
const { projectTreeForResponse, toSummaryTree } = await jiti.import("./project-tree.ts");
const { computeSessionStats } = await jiti.import("./session-stats.ts");
const { computeSessionTotalActiveMs } = await jiti.import("./session-timing.ts");
const { collectTranscriptNotices } = await jiti.import("./transcript-notices-server.ts");
const { MAX_TOOL_RESULT_IMAGE_BYTES } = await jiti.import("./tool-result-images.ts");

const timestamp = "2026-01-01T00:00:00.000Z";
const usage = { input: 25, output: 8, cacheRead: 128, cacheWrite: 4, cost: { cacheRead: .01, total: .04 } };
const line = (value) => `${JSON.stringify(value)}\n`;
const row = (id, parentId, fields, seconds = 0) => ({
  id, parentId, timestamp: new Date(Date.parse(timestamp) + seconds * 1000).toISOString(), ...fields,
});
const message = (id, parent, role, content, extra = {}, seconds) => row(id, parent, {
  type: "message", message: { role, content, ...extra },
}, seconds);
function file(t) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-transcript-index-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const id = "11111111-1111-4111-8111-111111111111";
  const path = join(cwd, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
  writeFileSync(path, line({ type: "session", version: 3, id, cwd, timestamp }));
  return path;
}

function withPage(path, leafId, options) {
  return withIndexedTranscript(path, (index, bytes) => buildIndexedSessionContext(index, bytes, leafId, options));
}

const noticeModels = { getModel: () => undefined };

test("index preserves page coverage, branch settings, compaction, notices, stats and navigation", (t) => {
  const path = file(t);
  const entries = [
    row("m", null, { type: "model_change", provider: "provider", modelId: "original" }),
    row("t", "m", { type: "thinking_level_change", thinkingLevel: "high" }),
    message("s", "t", "system", "a prompt that never renders"),
    message("u1", "s", "user", [{ type: "text", text: " \tFirst\nquote: \"\\π😺\". " }, { type: "text", text: "next block" }], {}, 1),
    message("a1", "u1", "assistant", [
      { type: "thinking", thinking: "\n  🐈 thinking\r\nrest", thinkingSignature: "not for display" },
      { type: "toolCall", id: "call", name: "read", arguments: { path: "a" }, thoughtSignature: "signature" },
    ], { provider: "provider", model: "assistant-model", stopReason: "toolUse", usage,
      diagnostics: [{ type: "anthropic_input_transformations", details: { transformations: [{ type: "thinking_dropped" }] } }] }, 3),
    message("tool", "a1", "toolResult", [
      { type: "text", text: "read it" },
      { type: "image", data: "YWJj", mimeType: "image/png" },
      { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "YQ==" } },
      { type: "image", data: "YWJj", mimeType: "image/tiff" },
    ], { toolCallId: "call", usage }, 4),
    row("w", "tool", { type: "usage", provider: "provider", model: "assistant-model", kind: "cache_warm", usage, note: "after tool" }, 5),
    row("edit", "w", { type: "context_edit", targetId: "u1", replacement: null }, 5),
    row("skip", "edit", { type: "branch_summary", fromId: "other", summary: "" }, 6),
    row("b", "skip", { type: "branch_summary", fromId: "other", summary: "summary from a branch", usage }, 7),
    row("c", "b", { type: "compaction", firstKeptEntryId: "a1", summary: "raw compaction", tokensBefore: 80, usage }, 8),
    row("notice", "c", { type: "custom_message", customType: "pi-web:subagent-notification", display: true, content: "done" }, 9),
    message("u2", "notice", "user", "new", {}, 10),
    row("m2", "u1", { type: "model_change", provider: "other", modelId: "branched" }, 11),
    message("branch", "m2", "assistant", "older than the change in file order", { usage }, 2),
    row("title1", "u2", { type: "session_info", name: "previous" }, 12),
    row("title2", "title1", { type: "session_info", name: "  renamed  " }, 13),
  ];
  appendFileSync(path, entries.map(line).join(""));
  const options = { tail: 2, deferThinking: true, deferToolResultImages: true, sessionId: "a/b" };
  for (const [leaf, overrides] of [
    [undefined, {}], [null, {}], ["branch", {}], ["u2", {}], ["a1", {}],
    ["c", { excludeLeaf: true }], ["m", { excludeLeaf: true }], ["not-found", {}], ["u2", { tail: 100 }],
  ]) {
    const opts = { ...options, ...overrides };
    assert.deepEqual(withPage(path, leaf, opts), buildSessionContext(entries, leaf, opts), `${leaf}: ${JSON.stringify(opts)}`);
  }
  const manager = SessionManager.open(path);
  withIndexedTranscript(path, (index) => {
    assert.equal(index.name, "renamed");
    assert.equal(index.firstMessage, entries[3].message.content[0].text);
    assert.deepEqual(buildIndexedSessionTree(index), toSummaryTree(projectTreeForResponse(manager.getTree())));
    assert.deepEqual(collectTranscriptNotices(index.entries, noticeModels, { leafId: "u2" }),
      collectTranscriptNotices(entries, noticeModels, { leafId: "u2" }));
    assert.equal(index.byId.get("a1").meta.message.content, undefined);
    assert.equal(index.byId.get("a1").toolCalls, 1);
    assert.equal(index.byId.get("tool").meta.message.toolCallId, "call");
  });
  assert.deepEqual(readIndexedSessionStats(path), {
    stats: computeSessionStats(entries), totalActiveMs: computeSessionTotalActiveMs(entries),
  });
});

test("malformed lines, escapes, an unterminated last line and cache replacement", async (t) => {
  const path = file(t);
  const entry = (id, parentId, data) => row(id, parentId, { type: "custom", customType: "pi-web:test-marker", data });
  const first = entry("marker1", null, { text: "quoted \\\" unicode 🐈" });
  const second = entry("marker2", "marker1", { latest: true });
  appendFileSync(path, `\r\n${line(first).replace(/\n$/, "\r\n")} {"x":"\\u0\n [12,]\n ${JSON.stringify(second)}  `);
  const snapshot = withIndexedTranscript(path, (index) => index);
  assert.equal(withIndexedTranscript(path, (index) => index), snapshot, "unchanged file reuses the offsets");
  assert.deepEqual(snapshot.entries.map(({ id }) => id), ["marker1", "marker2"]);
  assert.deepEqual(await readLatestIndexedCustomEntry(path, "pi-web:test-marker"), second);
  assert.equal(await readLatestIndexedCustomEntry(path, "not-found"), undefined);

  appendFileSync(path, `\n{"type":"message","id":"torn"`);
  const extended = withIndexedTranscript(path, (index) => index);
  assert.notEqual(extended, snapshot);
  assert.deepEqual(extended.entries.map(({ id }) => id), ["marker1", "marker2"]);
  appendFileSync(path, ',"parentId":"marker2","message":{"role":"user","content":"complete"}}');
  assert.deepEqual(withPage(path, undefined, { tail: 1 }).entryIds, ["torn"]);

  const replacement = `${path}.tmp`;
  writeFileSync(replacement, line(extended.header) + line(first));
  renameSync(replacement, path);
  assert.deepEqual(await readLatestIndexedCustomEntry(path, "pi-web:test-marker"), first);
  assert.equal(withIndexedTranscript(path, (index) => index.byId.has("torn")), false);
});

test("legacy linear rows page with stable cursors without mutating the file", (t) => {
  const path = file(t);
  writeFileSync(path, [
    { type: "session", version: 1, id: "old", cwd: "/tmp", timestamp },
    { type: "message", timestamp, message: { role: "user", content: "one" } },
    { type: "message", timestamp, message: { role: "hookMessage", content: "extension", display: true } },
    { type: "compaction", timestamp, summary: "summarized", tokensBefore: 2, firstKeptEntryIndex: 1 },
  ].map(line).join(""));
  const original = readFileSync(path, "utf8");
  const page = withPage(path, undefined, { tail: 1 });
  const older = withPage(path, page.oldestEntryId, { tail: 1, excludeLeaf: true });
  assert.equal(page.messages[0].details.firstKeptEntryId, older.entryIds[0]);
  assert.equal(page.turnsBefore, 1);
  assert.deepEqual(older.messages.map(({ role, content }) => [role, content]), [["user", "one"], ["custom", "extension"]]);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.deepEqual(withPage(path, page.oldestEntryId, { tail: 1 }), page);
});

test("large off-page text and on-page deferred image/reasoning are not materialized", (t) => {
  const path = file(t);
  const fd = openSync(path, "a");
  const chunk = Buffer.alloc(64 * 1024, "A");
  const repeated = (n) => { for (let i = 0; i < n; i++) writeSync(fd, chunk); };
  const start = (id, parentId) => JSON.stringify(row(id, parentId, { type: "message" })).slice(0, -1);
  try {
    writeSync(fd, `${start("old", null)},"message":{"role":"user","content":"old `);
    repeated(256);
    writeSync(fd, '"}}\n');
    writeSync(fd, `${start("system", "old")},"message":{"role":"system","content":"`);
    repeated(256);
    writeSync(fd, '"}}\n');
    writeSync(fd, line(message("u", "system", "user", "current")));
    writeSync(fd, `${start("tool", "u")},"message":{"role":"toolResult","toolCallId":"call","content":[{"type":"image","data":"`);
    const imageChunks = Math.ceil(MAX_TOOL_RESULT_IMAGE_BYTES * 4 / 3 / chunk.length) + 1;
    repeated(imageChunks);
    // Escaped slash, plus and padding; the second block is small but sits after the huge one.
    writeSync(fd, '","mimeType":"image/png"},{"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"\\/\\u002bA\\u003d"}}]}}\n');
    writeSync(fd, `${start("a", "tool")},"message":{"role":"assistant","content":[{"type":"thinking","thinking":"   short first line\\n`);
    repeated(256);
    writeSync(fd, '","thinkingSignature":"');
    repeated(256);
    writeSync(fd, '"},{"type":"text","text":"answer"}]}}\n');
  } finally {
    closeSync(fd);
  }

  const read = TranscriptBytes.prototype.read;
  t.mock.method(TranscriptBytes.prototype, "read", function (range) {
    assert.ok(range.end - range.start <= 128 * 1024, "never allocate a large transcript span");
    return read.call(this, range);
  });
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", (text, ...args) => {
    assert.ok(typeof text !== "string" || text.length <= 128 * 1024, "never parse a large transcript span");
    return parse(text, ...args);
  });

  const opts = { tail: 2, deferThinking: true, deferToolResultImages: true, sessionId: "test" };
  const page = withPage(path, undefined, opts);
  assert.deepEqual(page.entryIds, ["u", "tool", "a"]);
  assert.equal(page.oldestEntryId, "u");
  assert.equal(page.turnsBefore, 1);
  assert.equal(page.hasMore, true);
  assert.equal(page.messages[1].content[0].source.url, "/api/sessions/test/entries/tool/tool-result-image?blockIndex=1");
  assert.match(page.messages[1].content[1].text, /1 tool result image omitted/);
  assert.deepEqual(page.messages[2].content[0], { type: "thinking", thinking: "short first line", deferred: true });
  assert.equal(readIndexedSessionStats(path).stats.totalMessages, 5);
  assert.equal(withIndexedTranscript(path, (index) => index.firstMessage.length), 8192);
  assert.deepEqual(readIndexedToolResultImage(path, "tool", 0), { mime: "image/png", data: null });
  assert.deepEqual(readIndexedToolResultImage(path, "tool", 1), { mime: "image/jpeg", data: "/+A=" });
});
