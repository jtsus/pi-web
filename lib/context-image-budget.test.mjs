import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import {
  DEFAULT_MAX_CONTEXT_IMAGE_BYTES,
  pruneOldImageBlocks as pruneBoltImages,
  resolveContextImageBudget,
} from "../bin/pi-web-image-budget.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  CONTEXT_IMAGE_BUDGET_EXTENSION_NAME,
  createContextImageBudgetExtension,
  pruneOldImageBlocks,
} = await jiti.import("./context-image-budget.ts");

const image = (tag) => ({ type: "image", data: `base64-${tag}`, mimeType: "image/png" });
const text = (value) => ({ type: "text", text: value });

function makeMessages() {
  return [
    { role: "user", content: [{ type: "text", text: "start" }] },
    { role: "toolResult", toolName: "read", content: [text("Read image file [image/png]"), image("one")] },
    { role: "assistant", content: [text("looked")] },
    { role: "toolResult", toolName: "bash", content: [text("ok")] },
    { role: "toolResult", toolName: "read", content: [text("Read image file [image/png]"), image("two")] },
    { role: "assistant", content: [text("then")] },
    { role: "toolResult", toolName: "read", content: [text("Read image file [image/png]"), image("three")] },
  ];
}

test("keeps only the newest image blocks without mutating the source messages", () => {
  const messages = makeMessages();
  const snapshot = JSON.stringify(messages);
  const pruned = pruneOldImageBlocks(messages, 2);

  assert.notEqual(pruned, messages);
  assert.equal(JSON.stringify(messages), snapshot, "input transcript must stay untouched");
  assert.deepEqual(pruned[1].content, [
    text("Read image file [image/png]"),
    text("[Earlier image/png image omitted to keep the request small.]"),
  ]);
  assert.equal(pruned[4].content[1], messages[4].content[1]);
  assert.equal(pruned[6].content[1], messages[6].content[1]);
  assert.equal(pruned[0], messages[0], "text-only messages stay shared");
});

test("returns the same array when there is nothing to drop", () => {
  const messages = makeMessages().slice(0, 5);
  assert.equal(pruneOldImageBlocks(messages, 2), messages);
  assert.equal(pruneOldImageBlocks(messages, 0).length, messages.length);
  assert.equal(pruneOldImageBlocks(messages, 0)[1].content[1].type, "text");
});

test("shares the pruning behavior with Bolt and skips newer images that do not fit", () => {
  const older = image("a");
  const legacy = { type: "image", source: { type: "base64", data: "Yg==", media_type: "image/png" } };
  const latest = image("c");
  const giant = { type: "image", data: "A".repeat(DEFAULT_MAX_CONTEXT_IMAGE_BYTES + 4), mimeType: "image/jpeg" };
  const messages = [
    { role: "toolResult", content: [older] },
    { role: "user", content: [legacy, text("question")] },
    { role: "toolResult", content: [latest, giant] },
  ];
  const limit = legacy.source.data.length + latest.data.length;
  const pruned = pruneOldImageBlocks(messages, 3, limit);

  assert.deepEqual(pruned, pruneBoltImages(messages, 3, limit));
  assert.match(pruned[0].content[0].text, /image byte limit/);
  assert.equal(pruned[1], messages[1]);
  assert.equal(pruned[2].content[0], latest);
  assert.match(pruned[2].content[1].text, /image byte limit/);
  assert.equal(messages[2].content[1], giant);
  assert.match(pruneOldImageBlocks(messages, 3)[2].content[1].text, /image byte limit/);
  assert.equal(pruneOldImageBlocks(messages, 3, 0).every((m) => m.content.every((b) => b.type === "text")), true);
});

test("resolves image count and byte limits independently", () => {
  assert.deepEqual(resolveContextImageBudget({}), { keepRecentImages: 2, maxImageBytes: DEFAULT_MAX_CONTEXT_IMAGE_BYTES });
  assert.deepEqual(resolveContextImageBudget({ PI_WEB_KEEP_RECENT_IMAGES: "5", PI_WEB_MAX_CONTEXT_IMAGE_BYTES: "0" }), {
    keepRecentImages: 5,
    maxImageBytes: 0,
  });
  assert.deepEqual(resolveContextImageBudget({ PI_WEB_KEEP_RECENT_IMAGES: "51", PI_WEB_MAX_CONTEXT_IMAGE_BYTES: " 1024 " }), {
    keepRecentImages: 2,
    maxImageBytes: 1024,
  });
  for (const invalid of ["-1", "1.5", "NaN", "Infinity", "9007199254740992"]) {
    assert.equal(resolveContextImageBudget({ PI_WEB_MAX_CONTEXT_IMAGE_BYTES: invalid }).maxImageBytes, DEFAULT_MAX_CONTEXT_IMAGE_BYTES);
  }
});

test("the extension registers a hidden context hook and only returns changed transcripts", () => {
  let handler;
  const extension = createContextImageBudgetExtension({ keepRecentImages: 1 });
  assert.equal(extension.name, CONTEXT_IMAGE_BUDGET_EXTENSION_NAME);
  assert.equal(extension.hidden, true);
  extension.factory({
    on(event, callback) {
      assert.equal(event, "context");
      handler = callback;
    },
  });

  const messages = makeMessages();
  const result = handler({ type: "context", messages });
  assert.equal(result.messages[1].content[1].type, "text");
  assert.equal(result.messages[4].content[1].type, "text");
  assert.equal(result.messages[6].content[1], messages[6].content[1]);

  const onlyRecent = handler({ type: "context", messages: messages.slice(5) });
  assert.equal(onlyRecent, undefined);
});

test("the extension applies the byte setting without consuming an image slot", () => {
  let handler;
  createContextImageBudgetExtension({ keepRecentImages: 1, maxImageBytes: 8 }).factory({
    on(_type, callback) { handler = callback; },
  });
  const eligible = image("a");
  const newest = image("too-big");
  const messages = [{ role: "toolResult", content: [eligible, newest] }];
  const result = handler({ type: "context", messages });
  assert.equal(result.messages[0].content[0], eligible);
  assert.match(result.messages[0].content[1].text, /image byte limit/);
});
