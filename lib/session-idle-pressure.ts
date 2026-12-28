import { readFileSync } from "node:fs";
import { getHeapStatistics } from "node:v8";

const DEFAULT_IDLE_LIMIT = 8;
const DEFAULT_PRESSURE_PERCENT = 80;
export const IDLE_PRESSURE_SWEEP_MS = 15_000;

type IdleCandidate = {
  lastUsedAt: number;
  canEvictIdle(): boolean;
  evictIdle(): void;
};

function nonnegativeInteger(input: string | undefined, fallback: number, max: number): number {
  const parsed = input?.trim() ? Number(input) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= max ? parsed : fallback;
}

/** Match the cgroup working set: inactive file cache can be reclaimed by the kernel. */
export function cgroupWorkingSetRatio(read: (name: string) => string): number | undefined {
  try {
    const limit = Number(read("memory.max").trim());
    const usage = Number(read("memory.current").trim());
    if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(usage) || usage < 0) return;
    const inactive = Number(read("memory.stat").match(/^inactive_file (\d+)$/m)?.[1] ?? 0);
    return Math.max(0, usage - inactive) / limit;
  } catch {
    // Non-Linux hosts, or Linux without a readable cgroup v2 limit.
    return undefined;
  }
}

export function detectSessionMemoryPressure(env: NodeJS.ProcessEnv = process.env): boolean {
  const threshold = nonnegativeInteger(env.PI_WEB_IDLE_PRESSURE_PERCENT, DEFAULT_PRESSURE_PERCENT, 100);
  if (threshold === 0) return false;
  const heap = getHeapStatistics();
  const ratio = cgroupWorkingSetRatio((name) => readFileSync(`/sys/fs/cgroup/${name}`, "utf8"));
  return Math.max(ratio ?? 0, heap.used_heap_size / heap.heap_size_limit) >= threshold / 100;
}

/** Pressure clears the idle pool; otherwise keep the most recently used idle runtimes. */
export function evictIdleSessions(
  sessions: Iterable<IdleCandidate>,
  pressure: boolean,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const limit = pressure ? 0 : nonnegativeInteger(env.PI_WEB_MAX_IDLE_SESSIONS, DEFAULT_IDLE_LIMIT, 10_000);
  const idle = Array.from(sessions).filter((session) => session.canEvictIdle());
  if (idle.length <= limit) return;
  idle.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  for (const session of idle.slice(limit)) session.evictIdle();
}
