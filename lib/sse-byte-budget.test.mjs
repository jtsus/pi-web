import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const load = () => createJiti(import.meta.url, { moduleCache: false }).import("./sse-byte-budget.ts");
const { createSseByteBudget, DEFAULT_SSE_GLOBAL_LIMIT_BYTES, resolveSseGlobalLimitBytes } = await load();

test("queues and pending updates reserve from the same cap and return space when drained", () => {
  const budget = createSseByteBudget(100);
  assert.equal(budget.tryReserve(60), true, "first connection queue");
  assert.equal(budget.tryReserve(25), true, "second connection queue");
  assert.equal(budget.tryReserve(15), true, "pending coalesced update");
  assert.equal(budget.tryReserve(1), false);
  assert.equal(budget.reservedBytes, 100, "a failed reservation charges nothing");
  budget.release(15); // Superseded update.
  assert.equal(budget.tryReserve(12), true);
  budget.release(20); // First connection drained part of its queue.
  assert.equal(budget.reservedBytes, 77);
  budget.release(40); // First connection closed.
  budget.release(25);
  budget.release(12);
  assert.equal(budget.reservedBytes, 0);
  assert.equal(budget.tryReserve(101), false);
  assert.equal(budget.tryReserve(100), true);
});

test("rejects invalid byte counts and over-release without changing accounting", () => {
  const budget = createSseByteBudget(10);
  assert.equal(budget.tryReserve(0), true);
  budget.release(0);
  assert.equal(budget.tryReserve(5), true);
  for (const invalid of [-1, 1.25, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => budget.tryReserve(invalid), RangeError);
    assert.throws(() => budget.release(invalid), RangeError);
  }
  assert.throws(() => budget.release(6), /more SSE bytes than reserved/);
  assert.equal(budget.reservedBytes, 5);
});

test("separately loaded copies share one process-wide budget", async (t) => {
  const previous = process.env.PI_WEB_SSE_GLOBAL_LIMIT_BYTES;
  process.env.PI_WEB_SSE_GLOBAL_LIMIT_BYTES = "8";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_SSE_GLOBAL_LIMIT_BYTES;
    else process.env.PI_WEB_SSE_GLOBAL_LIMIT_BYTES = previous;
  });
  const first = await load();
  const second = await load();
  assert.notEqual(first.tryReserveSseBytes, second.tryReserveSseBytes);
  assert.equal(first.tryReserveSseBytes(6), true);
  t.after(() => first.releaseSseBytes(6));
  assert.equal(second.getSseReservedBytes(), 6);
  assert.equal(second.tryReserveSseBytes(3), false);
  assert.equal(second.tryReserveSseBytes(2), true);
  second.releaseSseBytes(2);
  assert.equal(first.getSseReservedBytes(), 6);
});

test("resolves the SSE cap independently from any per-stream limit", () => {
  assert.equal(resolveSseGlobalLimitBytes({ PI_WEB_SSE_BACKLOG_LIMIT_BYTES: "1234" }), DEFAULT_SSE_GLOBAL_LIMIT_BYTES);
  assert.equal(resolveSseGlobalLimitBytes({ PI_WEB_SSE_GLOBAL_LIMIT_BYTES: " 4096 " }), 4096);
  for (const invalid of [" ", "0", "-1", "NaN", "Infinity", "30.5", "9007199254740992"]) {
    assert.equal(resolveSseGlobalLimitBytes({ PI_WEB_SSE_GLOBAL_LIMIT_BYTES: invalid }), DEFAULT_SSE_GLOBAL_LIMIT_BYTES);
  }
});
