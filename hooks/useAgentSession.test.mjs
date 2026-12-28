import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const shimPath = fileURLToPath(new URL("./__fixtures__/react-hook-shim.mjs", import.meta.url));
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shimPath } });
const { renderHook } = await import(shimPath);
const { useAgentSession } = await jiti.import("./useAgentSession.ts");

function deferred() {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
}

function render(t, id) {
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const sources = [];
  const requests = [];
  const ended = [];
  const saved = { role: "user", content: "Saved history", timestamp: 1 };
  let state = { running: false };
  let prompt;
  const globals = {
    document,
    window: new EventTarget(),
    EventSource: class {
      readyState = 1;
      onmessage = null;
      constructor() { sources.push(this); }
      message(data) { this.onmessage?.({ data: JSON.stringify(data) }); }
      close() { this.readyState = 2; }
    },
    fetch: async (url, init) => {
      const method = init?.method ?? "GET";
      requests.push({ method, url });
      if (method === "POST" && url === `/api/agent/${id}` && prompt) return prompt.promise;
      if (method === "GET" && url.startsWith(`/api/agent/${id}`)) return Response.json(await state);
      if (method === "GET" && url.startsWith("/api/models?")) return Response.json({ models: [] });
      if (method === "GET" && url.startsWith(`/api/sessions/${id}?`)) {
        return Response.json({ sessionId: id, leafId: null, tree: [], context: {
          messages: [saved], entryIds: ["saved"], oldestEntryId: null, hasMore: false, turnsBefore: 0,
        } });
      }
      assert.fail(`Unexpected ${method} ${url}`);
    },
  };
  const originals = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  const hook = renderHook(useAgentSession, {
    session: { id, cwd: "/project" }, newSessionCwd: null, newSessionDraftKey: null,
    onAgentEnd: (event) => ended.push(event),
  });
  t.after(() => {
    hook.unmount();
    for (const [key, original] of originals) {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    }
  });
  assert.equal(sources.length, 1);
  return {
    hook, requests, saved, ended, source: sources[0],
    connect(runtimeAttached, isStreaming = false, pendingExtensionUiIds = []) {
      sources[0].message({ type: "connected", sessionId: id, runtimeAttached, isStreaming, pendingExtensionUiIds, pendingAskUserIds: [] });
    },
    setState(value) { state = value; },
    deferPrompt() { prompt = deferred(); return prompt; },
    async settle() { await new Promise((resolve) => setImmediate(resolve)); hook.flush(); },
  };
}

test("mounting a cold session is passive; attach replays UI and detaching only clears live state", async (t) => {
  const h = render(t, "observe-session");
  h.connect(false);
  await h.settle();
  assert.deepEqual(h.hook.result.messages, [h.saved]);
  assert.equal(h.hook.result.agentRunning, false);
  assert.equal(h.requests.some(({ url }) => url.startsWith("/api/agent/")), false);

  const state = deferred();
  h.setState(state.promise);
  h.connect(true, true, ["confirm"]);
  h.source.message({ type: "extension_ui_request", method: "confirm", id: "confirm", title: "Continue?" });
  h.source.message({ type: "queue_update", steering: ["new"], followUp: [] });
  state.resolve({ running: true, state: { isStreaming: true, queuedMessages: { steering: ["stale"] } } });
  await h.settle();
  assert.equal(h.hook.result.extensionDialog.id, "confirm");
  assert.deepEqual(h.hook.result.queuedMessages.steering, ["new"]);
  assert.equal(h.hook.result.agentRunning, true);

  h.connect(false);
  await h.settle();
  assert.equal(h.hook.result.agentRunning, false);
  assert.equal(h.hook.result.extensionDialog, null);
  assert.deepEqual(h.hook.result.queuedMessages.steering, []);
  assert.deepEqual(h.hook.result.messages, [h.saved]);
  assert.deepEqual(h.ended, [], "losing the observed runtime is not a successful prompt completion");
  assert.equal(h.source.readyState, 1);
  assert.ok(h.requests.every(({ method }) => method === "GET"));
});

test("the cold handshake releases a pending prompt without clearing its optimistic UI", async (t) => {
  const h = render(t, "cold-prompt");
  await h.settle();
  const prompt = h.deferPrompt();
  const sending = h.hook.result.handleSend("Start a turn");
  await h.settle();
  assert.equal(h.requests.some(({ method }) => method === "POST"), false);
  h.connect(false);
  await h.settle();
  assert.deepEqual(h.requests.filter(({ method }) => method === "POST"), [{ method: "POST", url: "/api/agent/cold-prompt" }]);
  assert.equal(h.hook.result.agentRunning, true);
  assert.equal(h.hook.result.messages.at(-1).content, "Start a turn");

  // Runtime publication can precede prompt acceptance, and its first state
  // read may still be idle. Neither event means the submitted prompt is lost.
  h.setState({ running: true, state: { isStreaming: false, isPromptRunning: false } });
  h.connect(true);
  await h.settle();
  assert.equal(h.hook.result.agentRunning, true);
  assert.equal(h.hook.result.messages.at(-1).content, "Start a turn");
  assert.deepEqual(h.ended, []);
  prompt.resolve(Response.json({ success: true }));
  await sending;
});
