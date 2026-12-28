import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { BoltRpcProcess, isBoltPromptOutcomeUnknown } = await createJiti(import.meta.url).import("./bolt-rpc-process.ts");
const posix = { skip: process.platform === "win32", timeout: 10_000 };

function worker(t, handler, onEvent = () => {}) {
  const code = `
    import { createInterface } from "node:readline";
    import { createWriteStream } from "node:fs";
    createWriteStream(null, { fd: 3, autoClose: false });
    const inputs = createInterface({ input: process.stdin });
    setInterval(() => {}, 60_000);
    inputs.on("line", async (line) => {
      const request = JSON.parse(line);
      const respond = (fields) => process.stdout.write(JSON.stringify({ type: "response", id: request.id, command: request.type, ...fields }) + "\\n");
      ${handler}
    });
  `;
  const rpc = new BoltRpcProcess({
    executable: process.execPath, args: ["--input-type=module", "-e", code], cwd: process.cwd(),
    env: process.env, onEvent, onExit() {},
  });
  t.after(async () => { await rpc.close(); });
  return rpc;
}

test("worker RPC accepts a split UTF-8 frame and preserves U+2028 inside JSONL", posix, async (t) => {
  const events = [];
  const rpc = worker(t, `
    const frame = Buffer.from(JSON.stringify({ type: "fixture", text: "🐈\\u2028test" }) + "\\n");
    const split = frame.indexOf(0xf0) + 1;
    process.stdout.write(frame.subarray(0, split));
    setImmediate(() => {
      process.stdout.write(frame.subarray(split));
      respond({ success: true, data: request.message });
    });
  `, (event) => events.push(event));
  assert.equal(await rpc.request("get_state", { message: "fixture state" }), "fixture state");
  assert.deepEqual(events, [{ type: "fixture", text: "🐈\u2028test" }]);
});

test("worker protocol distinguishes a refused prompt from an unacknowledged prompt", posix, async (t) => {
  const rpc = worker(t, `
    if (request.message === "refuse") respond({ success: false, error: "Prompt refused" });
    else if (request.message === "lost") process.exit(0);
  `);
  await assert.rejects(rpc.request("prompt", { message: "refuse" }), (error) => {
    assert.match(error.message, /Prompt refused/);
    return !isBoltPromptOutcomeUnknown(error);
  });
  await assert.rejects(rpc.request("prompt", { message: "lost" }), isBoltPromptOutcomeUnknown);
  await rpc.closed;
});

test("worker stops on an oversized incomplete frame", posix, async (t) => {
  const rpc = worker(t, `
    const part = Buffer.alloc(1024 * 1024, 0x61);
    for (let count = 0; count < 33; count++) {
      await new Promise((resolve) => process.stdout.write(part, resolve));
    }
  `);
  await assert.rejects(rpc.request("get_state"), /frame exceeds the byte limit/);
  await rpc.closed;
});
