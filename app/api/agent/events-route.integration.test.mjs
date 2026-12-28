import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });

test("GET opens a saved, cold session without starting it and accepts a published unsaved id", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-agent-events-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const { GET } = await jiti.import("./[id]/events/route.ts");
  const { getRpcSession } = await jiti.import("../../../lib/rpc-manager.ts");
  // Deliberately load the publisher in a separate module evaluation.
  const { publishAgentRuntime } = await createJiti(import.meta.url, { moduleCache: false }).import("../../../lib/agent-runtime-observation.ts");
  const id = "09b2bfae-2c72-49cf-8a81-2dd192355c01";
  const unsaved = "09b2bfae-2c72-49cf-8a81-2dd192355c02";
  t.after(async () => {
    publishAgentRuntime(unsaved, null);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const sessionDir = join(dir, "sessions", "--project--");
  await mkdir(sessionDir, { recursive: true });
  await writeFile(join(sessionDir, `2026-12-28T00-00-00-000Z_${id}.jsonl`), `${JSON.stringify({
    type: "session", version: 3, id, cwd: "/project", timestamp: "2026-12-28T00:00:00.000Z",
  })}\n`);

  const request = (id, signal) => GET(new Request(`http://localhost/api/agent/${id}/events`, { signal }), {
    params: Promise.resolve({ id }),
  });
  const initial = async (response) => {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "text/event-stream");
    const reader = response.body.getReader();
    t.after(() => reader.cancel());
    const { value } = await reader.read();
    return JSON.parse(new TextDecoder().decode(value).slice(6));
  };
  assert.equal((await request(unsaved)).status, 404);
  assert.deepEqual(await initial(await request(id)), {
    type: "connected", sessionId: id, runtimeAttached: false, isStreaming: false,
    pendingExtensionUiIds: [], pendingAskUserIds: [],
  });
  assert.equal(getRpcSession(id), undefined);
  publishAgentRuntime(unsaved, { isStreaming: false, streamingMessage: null, onEvent() { return () => {}; } });
  assert.equal((await initial(await request(unsaved))).runtimeAttached, true);
  assert.equal((await request(id, AbortSignal.abort())).status, 204);
});
