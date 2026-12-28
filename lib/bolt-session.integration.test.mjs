import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { getRpcSession, getRpcSessionLeafIdOnDisk, setRpcSessionTools, startRpcSession } = await jiti.import("./rpc-manager.ts");
const { observeAgentRuntime } = await jiti.import("./agent-runtime-observation.ts");
const { getActiveRunPath } = await jiti.import("./run-journal.ts");
const { SessionManager } = await import("@earendil-works/pi-coding-agent");

const SKIP_ON_WINDOWS = { skip: process.platform === "win32", timeout: 40_000 };
const modelId = "fixture-model";
const provider = "fixture";

function until(session, type, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Timed out waiting for ${type}`));
    }, 8_000);
    const unsubscribe = session.onEvent((event) => {
      if (event.type !== type || !predicate(event)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(event);
    });
  });
}

function quoteShell(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-bolt-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  const unsafeExtension = join(root, "extension-loaded");
  const workers = new Set();
  const requests = [];
  let pauseNext = false;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (pauseNext) {
      pauseNext = false;
      res.flushHeaders();
      return;
    }
    const base = { id: "answer", object: "chat.completion.chunk", created: 1, model: modelId };
    for (const choice of [
      { delta: { role: "assistant", content: "Hello from the fixture" }, finish_reason: null },
      { delta: {}, finish_reason: "stop" },
    ]) res.write(`data: ${JSON.stringify({ ...base, choices: [{ ...choice, index: 0 }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const env = {};
  t.after(async () => {
    await Promise.all([...workers].map((session) => session.shutdown()));
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (server.listening) {
      const closing = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closing;
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(cwd, ".pi", "extensions"), { recursive: true });
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await writeFile(join(cwd, "AGENTS.md"), "fixture context\n");
  const extension = `import { writeFileSync } from "node:fs"; export default () => writeFileSync(${JSON.stringify(unsafeExtension)}, "loaded");\n`;
  await writeFile(join(cwd, ".pi", "extensions", "must-not-run.mjs"), extension);
  await writeFile(join(agentDir, "extensions", "must-not-run.mjs"), extension);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: provider, defaultModel: modelId, modelRegistry: { autoRefresh: false } }));
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { [provider]: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "fixture-key",
    models: [{ id: modelId, name: "Fixture", contextWindow: 8192, maxTokens: 256 }],
  } } }));

  // CI exercises the matching stock Pi RPC CLI. Point this at a local Bolt
  // binary to run the same tests against the real worker without a download.
  const executable = join(root, "stock-pi");
  const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle", "cli.js");
  await writeFile(executable, `#!/bin/sh\nexec ${quoteShell(process.execPath)} ${quoteShell(cli)} "$@"\n`, { mode: 0o700 });
  for (const [key, value] of Object.entries({
    PI_CODING_AGENT_DIR: agentDir, PI_WEB_SESSION_BACKEND: "bolt", PI_WEB_BOLT_WORKSPACE: cwd,
    PI_WEB_BOLT_BIN: process.env.PI_WEB_TEST_BOLT_BIN || executable, PI_WEB_PASSWORD: "fixture-browser-password",
    NO_PROXY: "127.0.0.1,localhost",
  })) {
    env[key] = process.env[key];
    process.env[key] = value;
  }
  return { root, cwd, agentDir, unsafeExtension, workers, requests, pause: () => { pauseNext = true; } };
}

async function prompt(session, message) {
  const reply = until(session, "message_end", (event) => event.message?.role === "assistant");
  const done = until(session, "prompt_done");
  const [, finished, settled] = await Promise.all([session.send({ type: "prompt", message }), reply, done]);
  assert.equal(settled.aborted, undefined);
  assert.equal(finished.message.content[0].text, "Hello from the fixture");
}

async function sessionEntries(path) {
  return (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
}

test("Bolt workspace: streams a reply, keeps the branch through idle eviction, and resumes from disk", SKIP_ON_WINDOWS, async (t) => {
  const f = await fixture(t);
  const started = await startRpcSession("__new_bolt", "", f.cwd, { toolNames: [] });
  const { session, realSessionId } = started;
  f.workers.add(session);
  assert.equal(session.backend, "bolt");
  assert.equal(session.sessionId, realSessionId);
  const observed = [];
  const unsubscribe = observeAgentRuntime(realSessionId, (source) => observed.push(source));
  t.after(unsubscribe);
  assert.deepEqual(await session.send({ type: "get_tools" }), []);
  assert.equal((await session.send({ type: "get_commands" })).commands.some((command) => command.name === "pi-web-internal"), false);
  await assert.rejects(session.send({ type: "prompt", message: "/pi-web-internal fake" }), /Reserved/);
  const state = await session.send({ type: "get_state", includeSystemPrompt: false });
  assert.equal("systemPrompt" in state, false);
  assert.deepEqual(state.model, { id: modelId, provider });
  assert.equal(session.canEvictIdle(), false); // no file before the first prompt

  await prompt(session, "First message");
  await prompt(session, "Second message");
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].messages.find((message) => message.role === "system")?.content.trim(), "fixture context");
  assert.equal(existsSync(f.unsafeExtension), false);
  assert.equal(existsSync(getActiveRunPath(realSessionId, f.agentDir)), false);
  const entries = await sessionEntries(session.sessionFile);
  assert.ok(entries.some((entry) => entry.customType === "pi-web:session-backend" && entry.data.backend === "bolt"));
  const selected = entries.find((entry) => entry.type === "message" && entry.message.role === "assistant");
  const result = await session.send({ type: "navigate_tree", targetId: selected.id });
  assert.equal(result.cancelled, false);
  const leaf = getRpcSessionLeafIdOnDisk(realSessionId);
  assert.equal(leaf, selected.id);
  session.evictIdle();
  assert.equal(await session.waitUntilDisposed(3_000), true);
  assert.equal(getRpcSession(realSessionId), undefined);
  assert.equal(getRpcSessionLeafIdOnDisk(realSessionId), selected.id);

  const reopened = await startRpcSession(realSessionId, session.sessionFile, undefined);
  f.workers.add(reopened.session);
  assert.equal(reopened.session.backend, "bolt");
  assert.equal(reopened.realSessionId, realSessionId);
  assert.equal(getRpcSessionLeafIdOnDisk(realSessionId), selected.id);
  await prompt(reopened.session, "Continues the selected branch");
  assert.equal(f.requests.at(-1).messages.some((message) => message.content === "Second message"), false);
  assert.deepEqual(observed, [session, null, reopened.session]);
});

test("Bolt can change the allowlist, reload the bridge, cancel an active turn and keep the transcript", SKIP_ON_WINDOWS, async (t) => {
  const f = await fixture(t);
  const { session, realSessionId } = await startRpcSession("__new_bolt_tools", "", f.cwd, { toolNames: [] });
  f.workers.add(session);
  await prompt(session, "Write the transcript");
  const { session: replacement } = await setRpcSessionTools(realSessionId, session.sessionFile, ["read"]);
  f.workers.add(replacement);
  assert.equal(replacement.sessionId, realSessionId);
  assert.equal((await replacement.send({ type: "get_tools" })).filter((tool) => tool.active).map((tool) => tool.name).join(","), "read");
  assert.deepEqual(await replacement.send({ type: "reload" }), { success: true });
  assert.equal(existsSync(f.unsafeExtension), false);
  assert.equal((await replacement.send({ type: "get_tools" })).find((tool) => tool.name === "read")?.active, true);

  f.pause();
  const running = until(replacement, "agent_start");
  const done = until(replacement, "prompt_done");
  await Promise.all([replacement.send({ type: "prompt", message: "Wait for Stop" }), running]);
  assert.equal(replacement.canEvictIdle(), false);
  const runningState = await replacement.send({ type: "get_state", includeSystemPrompt: false });
  assert.equal(runningState.isPromptRunning, true);
  assert.equal(existsSync(getActiveRunPath(realSessionId, f.agentDir)), true);
  await replacement.send({ type: "abort" });
  assert.equal((await done).aborted, true);
  assert.equal(replacement.isAlive(), true);
  assert.equal(existsSync(getActiveRunPath(realSessionId, f.agentDir)), false);
  assert.ok((await sessionEntries(replacement.sessionFile)).some((entry) => entry.type === "message"
    && entry.message.role === "user" && entry.message.content[0]?.text === "Wait for Stop"));
});

test("a pre-existing unmarked session stays on the SDK backend in the Bolt workspace", SKIP_ON_WINDOWS, async (t) => {
  const f = await fixture(t);
  const saved = SessionManager.create(f.cwd, join(f.agentDir, "saved"));
  saved.appendMessage({ role: "user", content: [{ type: "text", text: "Before Bolt" }], timestamp: Date.now() });
  const { session } = await startRpcSession(saved.getSessionId(), saved.getSessionFile(), f.cwd, { toolNames: [] });
  f.workers.add(session);
  assert.equal("inner" in session, true);
  assert.equal(existsSync(f.unsafeExtension), false);
});
