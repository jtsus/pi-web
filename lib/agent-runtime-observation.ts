import type { AgentEventLike } from "./agent-event-wire";

/** The part of a runtime a passive event stream can observe. */
export interface AgentRuntimeEventSource {
  readonly isStreaming: boolean;
  readonly streamingMessage: unknown;
  isAlive?(): boolean;
  onEvent(listener: (event: AgentEventLike) => void): () => void;
}

type Listener = (source: AgentRuntimeEventSource | null) => void;
type Observation = {
  source: AgentRuntimeEventSource | null;
  listeners: Set<Listener>;
};

// API routes may have separate server module instances. Publication and observation
// must meet even when the runtime was started by another route.
const key = Symbol.for("@agegr/pi-web/agent-runtime-observation/v1");
const store = globalThis as Record<PropertyKey, unknown>;
const observations = (store[key] ??= new Map<string, Observation>()) as Map<string, Observation>;

function getOrCreate(sessionId: string): Observation {
  let observation = observations.get(sessionId);
  if (!observation) {
    observation = { source: null, listeners: new Set() };
    observations.set(sessionId, observation);
  }
  return observation;
}

function removeIfUnused(sessionId: string, observation: Observation): void {
  if (!observation.source && observation.listeners.size === 0 && observations.get(sessionId) === observation) {
    observations.delete(sessionId);
  }
}

/** True for a published runtime, including one with no saved transcript yet. */
export function hasObservedAgentRuntime(sessionId: string): boolean {
  const source = observations.get(sessionId)?.source;
  return Boolean(source && source.isAlive?.() !== false);
}

/** Synchronously report the current source, then report changes until unsubscribed. */
export function observeAgentRuntime(sessionId: string, listener: Listener): () => void {
  const observation = getOrCreate(sessionId);
  const subscription: Listener = (source) => listener(source);
  const unsubscribe = () => {
    observation.listeners.delete(subscription);
    removeIfUnused(sessionId, observation);
  };
  observation.listeners.add(subscription);
  try {
    subscription(observation.source);
  } catch (error) {
    unsubscribe();
    throw error;
  }
  return unsubscribe;
}

/** Pass the instance being removed as expectedSource so stale cleanup cannot detach its replacement. */
export function publishAgentRuntime(
  sessionId: string,
  source: AgentRuntimeEventSource | null,
  expectedSource?: AgentRuntimeEventSource,
): void {
  const current = observations.get(sessionId);
  if (expectedSource && current?.source !== expectedSource) return;
  if ((current?.source ?? null) === source) return;
  const observation = current ?? getOrCreate(sessionId);
  observation.source = source;
  for (const listener of [...observation.listeners]) {
    if (observation.source !== source) break;
    if (!observation.listeners.has(listener)) continue;
    try {
      listener(source);
    } catch (error) {
      // A failed observer should not prevent runtime startup or other tabs attaching.
      observation.listeners.delete(listener);
      console.error(`[pi-web] Runtime observer failed for ${sessionId}:`, error);
    }
  }
  removeIfUnused(sessionId, observation);
}
