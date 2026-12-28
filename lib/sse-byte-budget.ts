export const DEFAULT_SSE_GLOBAL_LIMIT_BYTES = 64 * 1024 * 1024;
const SSE_BYTE_BUDGET = Symbol.for("pi-web.sseByteBudget");

interface SseByteBudget {
  readonly reservedBytes: number;
  tryReserve(bytes: number): boolean;
  release(bytes: number): void;
}

export function resolveSseGlobalLimitBytes(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PI_WEB_SSE_GLOBAL_LIMIT_BYTES?.trim();
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_SSE_GLOBAL_LIMIT_BYTES;
}

function assertByteCount(bytes: number): void {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError("Expected a non-negative integer byte count");
}

export function createSseByteBudget(limitBytes: number): SseByteBudget {
  assertByteCount(limitBytes);
  let reservedBytes = 0;
  return {
    get reservedBytes() { return reservedBytes; },
    tryReserve(bytes) {
      assertByteCount(bytes);
      if (bytes > limitBytes - reservedBytes) return false;
      reservedBytes += bytes;
      return true;
    },
    release(bytes) {
      assertByteCount(bytes);
      if (bytes > reservedBytes) throw new RangeError("Cannot release more SSE bytes than reserved");
      reservedBytes -= bytes;
    },
  };
}

function processBudget(): SseByteBudget {
  // Next's route and instrumentation graphs can evaluate separate copies.
  const globals = globalThis as Record<symbol, SseByteBudget | undefined>;
  return (globals[SSE_BYTE_BUDGET] ??= createSseByteBudget(resolveSseGlobalLimitBytes()));
}

/** Reserve bytes before retaining a serialized pending update or queuing a frame. */
export function tryReserveSseBytes(bytes: number): boolean {
  return processBudget().tryReserve(bytes);
}

/** Release exactly the bytes drained, replaced, or discarded by the owner. */
export function releaseSseBytes(bytes: number): void {
  processBudget().release(bytes);
}

export function getSseReservedBytes(): number {
  return processBudget().reservedBytes;
}
