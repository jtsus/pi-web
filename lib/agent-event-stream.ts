import {
  AGENT_EVENT_HEARTBEAT_MS,
  encodeAgentEventFrame,
  isEventIncludedInSnapshot,
  toClientAgentEvent,
  type AgentEventLike,
} from "./agent-event-wire";
import { observeAgentRuntime, type AgentRuntimeEventSource } from "./agent-runtime-observation";
import { releaseSseBytes, tryReserveSseBytes } from "./sse-byte-budget";

const STREAM_HIGH_WATER_MARK_BYTES = 512 * 1024;
const DEFAULT_BACKLOG_LIMIT_BYTES = 16 * 1024 * 1024;
const BACKPRESSURE_LOG_INTERVAL_MS = 60_000;
let lastBackpressureLogAt = 0;

/** Only the latest partial tool result per call matters within this window. */
export const TOOL_UPDATE_COALESCE_MS = 150;

function isDroppableEvent(event: AgentEventLike): boolean {
  if (event.type === "tool_execution_update" || event.type === "heartbeat") return true;
  if (event.type !== "message_update") return false;
  const update = event.assistantMessageEvent as { type?: unknown } | null | undefined;
  // The authoritative *_end repairs a dropped delta, but not a dropped start/end.
  return typeof update?.type === "string" && update.type.endsWith("_delta");
}

function resolveBacklogLimitBytes(): number {
  const raw = Number(process.env.PI_WEB_SSE_BACKLOG_LIMIT_BYTES);
  return Number.isSafeInteger(raw) && raw >= 64 * 1024 ? raw : DEFAULT_BACKLOG_LIMIT_BYTES;
}

// Next bundles instrumentation and routes into separate module graphs.
const CLOSER_REGISTRY = Symbol.for("pi-web.agentEventStreamClosers");
const activeStreamClosers = ((globalThis as Record<symbol, Set<(error?: Error) => void>>)[CLOSER_REGISTRY] ??= new Set());

/** Error rather than close: on shutdown Next must tear down even a stalled socket. */
export function closeAllAgentEventStreams(): void {
  for (const close of activeStreamClosers) close(new Error("pi-web server shutting down"));
}

type Frame = { data: Uint8Array; next: Frame | null };
type Attachment = {
  stop: (() => void) | null;
  replay: { source: AgentRuntimeEventSource; extensionUiIds: string[]; askUserIds: string[] } | null;
};

/** A transport subscribes to a session id, not the lifetime of any one runtime. */
export function createAgentEventStream(req: Request, sessionId: string): ReadableStream<Uint8Array> {
  let cancelStream = () => {};
  let pullFrame = () => {};
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (req.signal.aborted) {
        controller.close();
        return;
      }
      const limit = resolveBacklogLimitBytes();
      let closed = false;
      let cold = false;
      let waiting = false;
      let reserved = 0;
      let head: Frame | null = null;
      let tail: Frame | null = null;
      let stopObserving: (() => void) | undefined;
      let attachment: Attachment | null = null;
      const pendingTools = new Map<string, Uint8Array>();
      let toolTimer: ReturnType<typeof setTimeout> | undefined;

      function release(bytes: number) {
        releaseSseBytes(bytes);
        reserved -= bytes;
      }

      function detach() {
        const previous = attachment;
        attachment = null;
        // No old frames or coalesced results may survive a source change. The
        // next snapshot (or the transcript on disk) is authoritative instead.
        clearTimeout(toolTimer);
        toolTimer = undefined;
        pendingTools.clear();
        head = tail = null;
        if (reserved) release(reserved);
        if (previous) {
          previous.replay = null;
          previous.stop?.();
          previous.stop = null;
        }
      }

      function cleanup(error?: Error) {
        if (closed) return;
        closed = true;
        activeStreamClosers.delete(cleanup);
        clearInterval(heartbeat);
        req.signal.removeEventListener("abort", abort);
        stopObserving?.();
        stopObserving = undefined;
        detach();
        // cancel() already closed the ReadableStream. Abort discards our queue
        // before closing, and backpressure uses error() to force a reconnect.
        if (error) controller.error(error);
      }

      function abort() {
        cleanup();
        controller.close();
      }

      function overflow(reason: string) {
        const now = Date.now();
        if (now - lastBackpressureLogAt >= BACKPRESSURE_LOG_INTERVAL_MS) {
          lastBackpressureLogAt = now;
          console.warn(`[pi-web] Agent event stream for ${sessionId} closed: ${reason}; it reconnects and re-snapshots.`);
        }
        cleanup(new Error(`pi-web agent event stream closed: ${reason}`));
      }

      function hold(bytes: number, droppable: boolean): boolean {
        const reason = bytes > limit - reserved ? "client backlog exceeded"
          : !tryReserveSseBytes(bytes) ? "process SSE byte budget exceeded" : null;
        if (reason) {
          if (!droppable) overflow(reason);
          return false;
        }
        reserved += bytes;
        return true;
      }

      function drain() {
        if (!waiting || !head) return;
        const { data, next } = head;
        head = next;
        if (!next) tail = null;
        waiting = false;
        release(data.byteLength);
        controller.enqueue(data);
      }

      function queue(data: Uint8Array, prepend = false) {
        const frame = { data, next: prepend ? head : null };
        if (prepend || !head) head = frame;
        else tail!.next = frame;
        if (!prepend || !tail) tail = frame;
      }

      function send(data: Uint8Array, droppable: boolean, position: "live" | "replay" | "first") {
        if (position === "live" && waiting && !head) {
          // A pending read accepts this frame directly; nothing is retained.
          waiting = false;
          controller.enqueue(data);
        } else if (hold(data.byteLength, droppable)) {
          queue(data, position === "first");
          if (position !== "replay") drain();
        }
      }

      function forgetTool(id: string) {
        const previous = pendingTools.get(id);
        if (!previous) return;
        pendingTools.delete(id);
        release(previous.byteLength);
      }

      function flushTools() {
        toolTimer = undefined;
        for (const data of pendingTools.values()) queue(data);
        pendingTools.clear();
        // Transfer the existing reservations from coalescing to the FIFO.
        drain();
      }

      function forward(event: AgentEventLike, position: "live" | "replay" | "first" = "live") {
        const wire: AgentEventLike | null = toClientAgentEvent(event);
        if (!wire) return;
        const toolId = typeof wire.toolCallId === "string" ? wire.toolCallId : undefined;
        const coalesce = wire.type === "tool_execution_update" && toolId !== undefined;
        if ((coalesce || wire.type === "tool_execution_end") && toolId !== undefined) forgetTool(toolId);
        if (wire.type === "agent_end") {
          for (const id of pendingTools.keys()) forgetTool(id);
        }
        const droppable = isDroppableEvent(wire);
        if (droppable && reserved >= STREAM_HIGH_WATER_MARK_BYTES) return;
        const data = encodeAgentEventFrame(wire, limit);
        if (!data) {
          if (!droppable) overflow("event exceeded the wire size limit or was not serializable");
          return;
        }
        if (coalesce) {
          if (hold(data.byteLength, true)) {
            pendingTools.set(toolId, data);
            toolTimer ??= setTimeout(flushTools, TOOL_UPDATE_COALESCE_MS);
          }
        } else {
          send(data, droppable, position);
        }
      }

      function onEvent(current: Attachment, event: AgentEventLike) {
        if (attachment !== current) return;
        if (event.type === "session_shutdown") {
          onRuntime(null);
          return;
        }
        const replay = current.replay;
        if (replay) {
          if ((event.type === "message_start" || event.type === "message_update")
            && isEventIncludedInSnapshot(event, replay.source.streamingMessage)) return;
          if (typeof event.id === "string") {
            if (event.type === "extension_ui_request") replay.extensionUiIds.push(event.id);
            if (event.type === "ask_user_request") replay.askUserIds.push(event.id);
          }
        }
        forward(event, replay ? "replay" : "live");
      }

      function onRuntime(source: AgentRuntimeEventSource | null) {
        if (closed) return;
        if (source?.isAlive?.() === false) source = null;
        if (!source && cold) return;
        detach();
        cold = !source;
        if (!source) {
          forward({ type: "connected", sessionId, runtimeAttached: false, isStreaming: false,
            pendingExtensionUiIds: [], pendingAskUserIds: [] });
          return;
        }
        const replay = { source, extensionUiIds: [] as string[], askUserIds: [] as string[] };
        const current: Attachment = { stop: null, replay };
        attachment = current;
        try {
          // onEvent replays synchronously. Serialize directly into our bounded
          // queue, then put the connected snapshot (with the replay IDs) first.
          const stop = source.onEvent((event) => onEvent(current, event));
          if (attachment !== current) {
            stop();
            return;
          }
          current.stop = stop;
          current.replay = null;
          if (source.isAlive?.() === false) {
            onRuntime(null);
            return;
          }
          const message = source.streamingMessage;
          forward({ type: "connected", sessionId, runtimeAttached: true, isStreaming: source.isStreaming,
            pendingExtensionUiIds: replay.extensionUiIds, pendingAskUserIds: replay.askUserIds }, "first");
          if (attachment === current && message != null) forward({ type: "message_start", message });
        } catch (error) {
          if (attachment === current) cleanup(new Error("Failed to observe agent runtime", { cause: error }));
        }
      }

      cancelStream = cleanup;
      pullFrame = () => {
        waiting = true;
        drain();
      };
      const heartbeat = setInterval(() => forward({ type: "heartbeat" }), AGENT_EVENT_HEARTBEAT_MS);
      activeStreamClosers.add(cleanup);
      req.signal.addEventListener("abort", abort, { once: true });
      const stop = observeAgentRuntime(sessionId, onRuntime);
      if (closed) stop();
      else stopObserving = stop;
    },
    pull() { pullFrame(); },
    cancel() { cancelStream(); },
  // Only our FIFO retains chunks. Each pull hands one to a waiting read and
  // releases its bytes even if there is still a large backlog behind it.
  }, { highWaterMark: 0 });
}
