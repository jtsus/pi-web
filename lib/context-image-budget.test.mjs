import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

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
