import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createAgentEventStream, closeAllAgentEventStreams, TOOL_UPDATE_COALESCE_MS } = await jiti.import("./agent-event-stream.ts");
const { publishAgentRuntime, hasObservedAgentRuntime } = await jiti.import("./agent-runtime-observation.ts");
const { getSseReservedBytes } = await jiti.import("./sse-byte-budget.ts");
const { AGENT_EVENT_HEARTBEAT_MS, LIVE_ASSISTANT_SNAPSHOT_LIMIT_BYTES } = await jiti.import("./agent-event-wire.ts");

// Each node:test file runs in its own process. All streams here share this cap.
const GLOBAL_CAP = 1024 * 1024;
process.env.PI_WEB_SSE_GLOBAL_LIMIT_BYTES = String(GLOBAL_CAP);

function runtime({ streaming = false, snapshot, replay = [], alive = true } = {}) {
  const listeners = new Set();
  return {
    isAlive: () => alive,
    isStreaming: streaming,
    streamingMessage: snapshot,
    listeners,
    onEvent(listener) {
      listeners.add(listener);
      for (const event of replay) listener(event);
      return () => { listeners.delete(listener); };
    },
    emit(event) {
      for (const listener of listeners) listener(event);
    },
    shutDown() {
      alive = false;
      this.emit({ type: "session_shutdown" });
    },
  };
}

function open(t, sessionId) {
  const abort = new AbortController();
  const reader = createAgentEventStream(new Request("http://localhost/events", { signal: abort.signal }), sessionId).getReader();
  t.after(async () => {
    await reader.cancel().catch(() => {});
    publishAgentRuntime(sessionId, null);
  });
  return { reader, abort };
}

async function read(reader) {
  let timeout;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Timed out reading SSE")), 1_000); }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function event(reader) {
  const res = await read(reader);
  assert.equal(res.done, false);
  const text = new TextDecoder().decode(res.value);
  assert.match(text, /^data: .*\n\n$/);
  return JSON.parse(text.slice(6));
}

function connected(sessionId, attached = false, streaming = false, extensionUiIds = [], askUserIds = []) {
  return {
    type: "connected", sessionId, runtimeAttached: attached, isStreaming: streaming,
    pendingExtensionUiIds: extensionUiIds, pendingAskUserIds: askUserIds,
  };
}

function wireSize(data) {
  return Buffer.byteLength(`data: ${JSON.stringify(data)}\n\n`);
}

function toolUpdate(toolCallId, partialResult) {
  return { type: "tool_execution_update", toolCallId, toolName: "bash", partialResult };
}

function textUpdate(type, value) {
  return { type: "message_update", assistantMessageEvent: { type, contentIndex: 0,
    ...(type.endsWith("_end") ? { content: value } : { delta: value }),
  } };
}

test("a cold stream survives idle shutdown and replays the next runtime immediately", async (t) => {
  const id = "cold-to-live";
  const { reader } = open(t, id);
  assert.deepEqual(await event(reader), connected(id));
  assert.equal(hasObservedAgentRuntime(id), false);

  const first = runtime();
  publishAgentRuntime(id, first);
  assert.equal(first.listeners.size, 1, "attaches synchronously, before the first command can emit");
  first.emit({ type: "agent_start" });
  assert.deepEqual(await event(reader), connected(id, true));
  assert.deepEqual(await event(reader), { type: "agent_start" });

  first.shutDown();
  assert.equal(first.listeners.size, 0);
  assert.deepEqual(await event(reader), connected(id));
  publishAgentRuntime(id, null, first);
  assert.equal(hasObservedAgentRuntime(id), false);

  const dialog = { type: "extension_ui_request", id: "dialog-b", method: "confirm", title: "Run?" };
  const panel = { type: "extension_ui_request", id: "panel-c", method: "custom", lines: [] };
  const ask = { type: "ask_user_request", id: "ask-a", questions: [{ question: "Ship it?" }] };
  const toolStart = { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "make" } };
  const toolProgress = toolUpdate("call-1", "latest output");
  const replacement = runtime({ streaming: true, replay: [dialog, panel, ask, toolStart, toolProgress] });
  publishAgentRuntime(id, replacement);
  assert.deepEqual(await event(reader), connected(id, true, true, [dialog.id, panel.id], [ask.id]));
  for (const expected of [dialog, panel, ask, toolStart, toolProgress]) assert.deepEqual(await event(reader), expected);
  publishAgentRuntime(id, null, first);
  assert.equal(replacement.listeners.size, 1, "late destroy cannot detach the replacement");
  await reader.cancel();
  assert.equal(replacement.listeners.size, 0);
  assert.equal(getSseReservedBytes(), 0);
});

test("publishing a replacement drops old-source bytes and ignores late callbacks", async (t) => {
  const id = "direct-replacement";
  const first = runtime();
  publishAgentRuntime(id, first);
  const { reader } = open(t, id);
  assert.deepEqual(await event(reader), connected(id, true));
  const [lateListener] = first.listeners;
  first.emit({ type: "prompt_error", errorMessage: "x".repeat(30_000) });
  first.emit(toolUpdate("old", "y".repeat(30_000)));
  assert.ok(getSseReservedBytes() > 60_000);

  const second = runtime();
  publishAgentRuntime(id, second);
  assert.equal(first.listeners.size, 0);
  assert.equal(getSseReservedBytes(), wireSize(connected(id, true)));
  lateListener({ type: "session_shutdown" });
  lateListener({ type: "agent_end" });
  publishAgentRuntime(id, null, first);
  second.emit({ type: "agent_start" });
  assert.deepEqual(await event(reader), connected(id, true));
  assert.deepEqual(await event(reader), { type: "agent_start" });
  assert.equal(second.listeners.size, 1);
  assert.equal(getSseReservedBytes(), 0);
});

test("does not subscribe to a dead source or to runtimes published after cancel or abort", async (t) => {
  const id = "dead-and-cancelled";
  const dead = runtime({ alive: false });
  publishAgentRuntime(id, dead);
  const { reader, abort } = open(t, id);
  assert.deepEqual(await event(reader), connected(id));
  assert.equal(dead.listeners.size, 0);
  const second = open(t, id);
  abort.abort();
  await second.reader.cancel();
  const future = runtime();
  publishAgentRuntime(id, future);
  assert.equal(future.listeners.size, 0);
  assert.equal((await read(reader)).done, true);
  assert.equal(getSseReservedBytes(), 0);
});

test("does not retain a subscription if a source shuts down during synchronous replay", async (t) => {
  const id = "shutdown-during-replay";
  const first = runtime({ replay: [toolUpdate("old", "old progress"), { type: "session_shutdown" }] });
  publishAgentRuntime(id, first);
  const { reader } = open(t, id);
  assert.deepEqual(await event(reader), connected(id));
  assert.equal(first.listeners.size, 0);
  assert.equal(getSseReservedBytes(), 0);
});

test("deduplicates the synchronous replay against the raw snapshot, but not later deltas", async (t) => {
  const id = "signed-snapshot";
  const snapshot = { role: "assistant", content: [{ type: "text", text: "回答", textSignature: "signature" }] };
  const display = { role: "assistant", content: [{ type: "text", text: "回答" }] };
  const first = runtime({ streaming: true, snapshot, replay: [
    { type: "message_start", message: snapshot },
    { ...textUpdate("text_delta", "already represented"), message: snapshot },
  ] });
  publishAgentRuntime(id, first);
  const { reader } = open(t, id);
  assert.deepEqual(await event(reader), connected(id, true, true));
  assert.deepEqual(await event(reader), { type: "message_start", message: display });
  first.emit({ ...textUpdate("text_delta", "!"), message: snapshot });
  assert.deepEqual(await event(reader), textUpdate("text_delta", "!"));
  first.emit({ type: "message_end", message: snapshot });
  assert.deepEqual(await event(reader), { type: "message_end", message: display });
  assert.equal(snapshot.content[0].textSignature, "signature");
});

test("oversize streaming snapshots are bounded without disconnecting or modifying the runtime", async (t) => {
  const id = "large-snapshot";
  const text = "🌿\u0000\\\"".repeat(120_000);
  const snapshot = { role: "assistant", timestamp: 23, content: [{ type: "text", text }] };
  publishAgentRuntime(id, runtime({ streaming: true, snapshot }));
  const { reader } = open(t, id);
  assert.deepEqual(await event(reader), connected(id, true, true));
  const frame = await read(reader);
  assert.ok(frame.value.byteLength <= LIVE_ASSISTANT_SNAPSHOT_LIMIT_BYTES);
  const projected = JSON.parse(new TextDecoder().decode(frame.value).slice(6));
  assert.equal(projected.message.timestamp, 23);
  assert.match(projected.message.content[0].text, /truncated in this live snapshot/);
  assert.equal(snapshot.content[0].text, text);
  assert.equal(getSseReservedBytes(), 0);
});

test("a cold connection still emits a heartbeat visible to EventSource", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const id = "heartbeat";
  const { reader } = open(t, id);
  assert.deepEqual(await event(reader), connected(id));
  t.mock.timers.tick(AGENT_EVENT_HEARTBEAT_MS);
  assert.deepEqual(await event(reader), { type: "heartbeat" });
});

test("counts coalesced frames before flush, releases replaced frames, and transfers on flush", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const id = "coalesced";
  const first = runtime();
  publishAgentRuntime(id, first);
  const { reader } = open(t, id);
  await event(reader);
  const a = toolUpdate("call-a", "prior output".repeat(100));
  const b = toolUpdate("call-a", "last output 🙂");
  const c = toolUpdate("call-b", "other output");
  first.emit(a);
  assert.equal(getSseReservedBytes(), wireSize(a));
  first.emit(b);
  first.emit(c);
  assert.equal(getSseReservedBytes(), wireSize(b) + wireSize(c));
  t.mock.timers.tick(TOOL_UPDATE_COALESCE_MS);
  assert.equal(getSseReservedBytes(), wireSize(b) + wireSize(c));
  assert.deepEqual(await event(reader), b);
  assert.equal(getSseReservedBytes(), wireSize(c));
  assert.deepEqual(await event(reader), c);
  assert.equal(getSseReservedBytes(), 0);
});

test("tool end and agent end discard pending progress before the coalesce timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = runtime();
  publishAgentRuntime("tool-end", first);
  const { reader } = open(t, "tool-end");
  await event(reader);
  first.emit(toolUpdate("finished", "discard on its end"));
  const ongoing = toolUpdate("ongoing", "discard on agent_end");
  first.emit(ongoing);
  const toolEnd = { type: "tool_execution_end", toolCallId: "finished", toolName: "bash", isError: false };
  first.emit({ ...toolEnd, result: { content: ["not forwarded"] } });
  assert.equal(getSseReservedBytes(), wireSize(ongoing) + wireSize(toolEnd));
  first.emit({ type: "agent_end", messages: ["not forwarded"] });
  assert.equal(getSseReservedBytes(), wireSize(toolEnd) + wireSize({ type: "agent_end" }));
  t.mock.timers.tick(TOOL_UPDATE_COALESCE_MS);
  assert.deepEqual(await event(reader), toolEnd);
  assert.deepEqual(await event(reader), { type: "agent_end" });
  assert.equal(getSseReservedBytes(), 0);
});

test("charges unread frames and unflushed progress across multiple concurrent streams", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const a = runtime();
  const b = runtime();
  publishAgentRuntime("global-a", a);
  publishAgentRuntime("global-b", b);
  const left = open(t, "global-a");
  const right = open(t, "global-b");
  await event(left.reader);
  await event(right.reader);
  const chunk = { type: "prompt_error", errorMessage: "日".repeat(78_000) };
  const progress = toolUpdate("call", "x".repeat(250_000));
  a.emit(chunk);
  a.emit(chunk);
  b.emit(chunk);
  b.emit(progress);
  assert.equal(getSseReservedBytes(), 3 * wireSize(chunk) + wireSize(progress));

  // Droppable events do not push the total over budget or disconnect the tab.
  b.emit(toolUpdate("other-call", "y".repeat(120_000)));
  assert.equal(b.listeners.size, 1);
  assert.ok(getSseReservedBytes() <= GLOBAL_CAP);
  // A non-repairable event cannot be silently dropped, so this tab reconnects.
  b.emit(chunk);
  await assert.rejects(read(right.reader), /process SSE byte budget exceeded/);
  assert.equal(b.listeners.size, 0);
  assert.equal(getSseReservedBytes(), 2 * wireSize(chunk));
  t.mock.timers.tick(TOOL_UPDATE_COALESCE_MS);
  assert.deepEqual(await event(left.reader), chunk);
  assert.equal(getSseReservedBytes(), wireSize(chunk));
  left.abort.abort();
  assert.equal(getSseReservedBytes(), 0);
  assert.equal((await read(left.reader)).done, true);
});

test("a large backlog releases bytes on each read, even above the high water mark", async (t) => {
  const first = runtime();
  publishAgentRuntime("read-above-water", first);
  const { reader } = open(t, "read-above-water");
  await event(reader);
  const chunk = { type: "prompt_error", errorMessage: "x".repeat(300_000) };
  for (let i = 0; i < 3; i += 1) first.emit(chunk);
  assert.deepEqual(await event(reader), chunk);
  assert.equal(getSseReservedBytes(), 2 * wireSize(chunk));
  await reader.cancel();
  assert.equal(getSseReservedBytes(), 0);
});

test("drops deltas under backpressure but keeps the block start and authoritative end", async (t) => {
  const first = runtime();
  publishAgentRuntime("block", first);
  const { reader } = open(t, "block");
  await event(reader);
  first.emit(textUpdate("text_start", ""));
  for (let i = 0; i < 30; i += 1) first.emit(textUpdate("text_delta", "x".repeat(30_000)));
  const end = textUpdate("text_end", "final");
  first.emit(end);

  assert.equal((await event(reader)).assistantMessageEvent.type, "text_start");
  let deltas = 0;
  for (;;) {
    const next = await event(reader);
    if (next.assistantMessageEvent.type === "text_end") {
      assert.deepEqual(next, end);
      break;
    }
    deltas++;
  }
  assert.ok(deltas > 0 && deltas < 30);
  assert.equal(getSseReservedBytes(), 0);
});

test("enforces the per-stream limit before admitting a frame including a pending update", async (t) => {
  const oldLimit = process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
  process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = String(64 * 1024);
  t.after(() => {
    if (oldLimit === undefined) delete process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES;
    else process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES = oldLimit;
  });
  const first = runtime();
  publishAgentRuntime("local-cap", first);
  const { reader } = open(t, "local-cap");
  await event(reader);
  first.emit(toolUpdate("almost-full", "山".repeat(20_000)));
  first.emit({ type: "prompt_error", errorMessage: "x".repeat(6_000) });
  await assert.rejects(read(reader), /client backlog exceeded/);
  assert.equal(getSseReservedBytes(), 0);
});

test("server shutdown hard-terminates even unread connections and drops pending bytes", async (t) => {
  const id = "server-shutdown";
  const first = runtime();
  publishAgentRuntime(id, first);
  const { reader } = open(t, id);
  first.emit(toolUpdate("call", "pending output"));
  assert.ok(getSseReservedBytes() > 0);
  closeAllAgentEventStreams();
  await assert.rejects(read(reader), /server shutting down/);
  assert.equal(first.listeners.size, 0);
  assert.equal(getSseReservedBytes(), 0);
});
