import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { withoutContentSignatures } from "./message-signatures";

export interface AgentEventLike {
  type: string;
  [key: string]: unknown;
}

/**
 * How often an agent event stream sends `{ type: "heartbeat" }`. It is a data event, not an SSE
 * comment, so the browser's EventSource sees it: a stream silent for a few of these is dead
 * (a half-open connection, a proxy that dropped it), and `AgentEventConnection` reconnects.
 */
export const AGENT_EVENT_HEARTBEAT_MS = 30_000;

type JsonMessageUpdateEvent = Extract<
  JsonAgentSessionEvent,
  { type: "message_update" }
>;

type JsonAssistantMessageEvent = JsonMessageUpdateEvent["assistantMessageEvent"];
type JsonToolCallStartEvent = Extract<JsonAssistantMessageEvent, { type: "toolcall_start" }>;
type JsonToolCallDeltaEvent = Extract<JsonAssistantMessageEvent, { type: "toolcall_delta" }>;

export type ClientAssistantMessageEvent =
  | Exclude<JsonAssistantMessageEvent, { type: "toolcall_start" | "toolcall_delta" }>
  | (JsonToolCallStartEvent & { id?: string; toolName?: string })
  | (JsonToolCallDeltaEvent & { id?: string; toolName?: string });

export type ClientMessageUpdateEvent = Omit<JsonMessageUpdateEvent, "assistantMessageEvent"> & {
  assistantMessageEvent: ClientAssistantMessageEvent;
};

const OMITTED_EVENT_TYPES = new Set([
  "turn_start",
  "turn_end",
  // Carries the whole appended entry (an extension's custom entry, such as a
  // codemode `store()` write, can be 1 MiB), and nothing in the browser reads it.
  "entry_appended",
]);

/**
 * How many nested calls a codemode progress snapshot keeps. The script
 * publishes every call made so far each time one starts or finishes, so the
 * bytes on the wire grow with the square of the call count.
 */
export const CODEMODE_SNAPSHOT_CALL_LIMIT = 200;
export const LIVE_TOOL_PAYLOAD_LIMIT_BYTES = 256 * 1024;
export const LIVE_TOOL_IMAGE_LIMIT_BYTES = 128 * 1024;
export const LIVE_ASSISTANT_SNAPSHOT_LIMIT_BYTES = 256 * 1024;
const SSE_DATA_PREFIX = "data: ";
const SSE_DATA_SUFFIX = "\n\n";
const encoder = new TextEncoder();

// Leave room for the result's identifiers, status and SSE framing in previews.
const TOOL_TEXT_PREVIEW_BYTES = 128 * 1024;
const TOOL_DETAILS_PREVIEW_BYTES = 96 * 1024;
const TOOL_OUTPUT_OMITTED = "[Tool output truncated in the live view.]";
const TOOL_INPUT_OMITTED = "[Tool input truncated in the live view.]";
const TOOL_IMAGE_OMITTED = "[Image omitted from the live view; see saved history.]";
const ASSISTANT_SNAPSHOT_OMITTED = "[Content truncated in this live snapshot.]";
const ASSISTANT_SNAPSHOT_BLOCK_LIMIT = 1_024;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Count serialized UTF-8 bytes without allocating the (possibly huge) JSON. */
function boundedJsonBytes(value: unknown, limit: number): number {
  let remaining = limit;
  const spend = (bytes: number) => (remaining -= bytes) >= 0;
  function visit(value: unknown, depth: number): boolean {
    if (depth > 32 || remaining < 0) return false;
    if (value == null) return spend(4);
    if (typeof value === "boolean") return spend(value ? 4 : 5);
    if (typeof value === "number") return spend(Number.isFinite(value) ? String(value).length : 4);
    if (typeof value === "string") {
      // JSON never uses fewer bytes than UTF-16 code units, even for astral characters.
      if (!spend(2) || value.length > remaining) return false;
      for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        let bytes = code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
        if (code === 0x22 || code === 0x5c) bytes = 2;
        else if (code < 0x20) bytes = code === 8 || code === 9 || code === 10 || code === 12 || code === 13 ? 2 : 6;
        else if (code >= 0xd800 && code <= 0xdfff) {
          const next = value.charCodeAt(i + 1);
          if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
            bytes = 4;
            i += 1;
          } else bytes = 6; // JSON.stringify escapes an unpaired surrogate.
        }
        if (!spend(bytes)) return false;
      }
      return true;
    }
    if (typeof value !== "object" || typeof (value as { toJSON?: unknown }).toJSON === "function") return false;
    if (!spend(2)) return false;
    let first = true;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        if ((!first && !spend(1)) || !visit(value[i], depth + 1)) return false;
        first = false;
      }
    } else {
      // The SDK supplies JSON values. Reject objects with custom serialization.
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) return false;
      const object = value as Record<string, unknown>;
      for (const key in object) {
        if (!Object.hasOwn(object, key) || object[key] === undefined) continue;
        if ((!first && !spend(1)) || !spend(1) || !visit(key, depth + 1) || !visit(object[key], depth + 1)) return false;
        first = false;
      }
    }
    return true;
  }
  return visit(value, 0) ? limit - remaining : Infinity;
}

/** Refuse oversize events before allocating their JSON string and UTF-8 buffer. */
export function encodeAgentEventFrame(event: AgentEventLike, maxBytes: number): Uint8Array | null {
  const framingBytes = SSE_DATA_PREFIX.length + SSE_DATA_SUFFIX.length;
  try {
    if (boundedJsonBytes(event, maxBytes - framingBytes) === Infinity) return null;
    const data = encoder.encode(`${SSE_DATA_PREFIX}${JSON.stringify(event)}${SSE_DATA_SUFFIX}`);
    return data.byteLength <= maxBytes ? data : null;
  } catch {
    return null;
  }
}

function clipDisplayText(text: string, byteLimit: number, notice: string, tail = false): string {
  if (boundedJsonBytes(text, byteLimit) !== Infinity) return text;
  // Six bytes per code unit covers even JSON's longest escape. Take only a
  // bounded slice and never cut through a surrogate pair.
  const length = Math.max(0, Math.floor((byteLimit - notice.length - 6) / 6));
  if (length === 0) return notice;
  // Flatten this bounded slice: a substring/rope kept for tool replay could
  // otherwise pin the entire original output in the JS heap.
  const copy = (start: number, end?: number) => Array.from(text.slice(start, end)).join("");
  if (tail) {
    let start = text.length - length;
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    return `${notice}\n${copy(start)}`;
  }
  const code = text.charCodeAt(length - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? length - 1 : length;
  return `${copy(0, end)}\n${notice}`;
}

function toolImagesFit(content: unknown): boolean {
  if (!Array.isArray(content)) return true;
  let remaining = LIVE_TOOL_IMAGE_LIMIT_BYTES;
  for (const block of content) {
    if (isObject(block) && block.type === "image") {
      remaining -= boundedJsonBytes(block, remaining);
      if (remaining < 0) return false;
    }
  }
  return true;
}

function previewToolContent(content: unknown, tail: boolean): unknown[] {
  const omitted = { type: "text", text: TOOL_OUTPUT_OMITTED };
  if (!Array.isArray(content)) return [omitted];
  const preview: unknown[] = [];
  let available = TOOL_TEXT_PREVIEW_BYTES - boundedJsonBytes(omitted, TOOL_TEXT_PREVIEW_BYTES) - 4;
  let imageBytes = LIVE_TOOL_IMAGE_LIMIT_BYTES;
  for (let position = 0; position < content.length; position += 1) {
    const block: unknown = content[tail ? content.length - 1 - position : position];
    let projected = block;
    let bytes = boundedJsonBytes(block, available);
    if (isObject(block) && block.type === "image") {
      if (bytes > imageBytes || bytes === Infinity) {
        // message_end precedes persistence. An entry URL isn't available yet;
        // ordinary history reconciliation will supply the authenticated stub.
        projected = { type: "text", text: TOOL_IMAGE_OMITTED };
        bytes = boundedJsonBytes(projected, available);
      } else imageBytes -= bytes;
    } else if (bytes === Infinity && isObject(block) && block.type === "text" && typeof block.text === "string" && available >= 128) {
      projected = { type: "text", text: clipDisplayText(block.text, available - 32, TOOL_OUTPUT_OMITTED, tail) };
      bytes = boundedJsonBytes(projected, available);
    }
    if (bytes >= available) break;
    preview.push(projected);
    available -= bytes + 1;
  }
  if (preview.length < content.length) preview.push(omitted);
  if (tail) preview.reverse();
  return preview;
}

/**
 * A `tool_execution_*` event for a call that another tool made while it ran
 * (`ctx.executeTool()`, which codemode scripts use). The SDK gives those
 * `parentToolCallId` and ids of the form `<parent>/<n>`; the model never sees
 * them as tool calls, and the parent's own updates already report them.
 */
export function isNestedToolExecutionEvent(event: AgentEventLike): boolean {
  return (
    event.type === "tool_execution_start"
    || event.type === "tool_execution_update"
    || event.type === "tool_execution_end"
  ) && typeof event.parentToolCallId === "string" && event.parentToolCallId !== "";
}

/** Keep the newest calls of a codemode snapshot (`details.calls`) and count the rest. */
function truncateCodemodeSnapshot(partialResult: unknown): unknown {
  if (!isObject(partialResult) || !isObject(partialResult.details)) return partialResult;
  const calls = partialResult.details.calls;
  if (!Array.isArray(calls) || calls.length <= CODEMODE_SNAPSHOT_CALL_LIMIT) return partialResult;
  return {
    ...partialResult,
    details: {
      ...partialResult.details,
      calls: calls.slice(-CODEMODE_SNAPSHOT_CALL_LIMIT),
      omittedCalls: calls.length - CODEMODE_SNAPSHOT_CALL_LIMIT
        + readOmittedCalls(partialResult.details),
    },
  };
}

function readOmittedCalls(details: Record<string, unknown>): number {
  const omitted = details.omittedCalls;
  return typeof omitted === "number" && Number.isSafeInteger(omitted) && omitted > 0 ? omitted : 0;
}

function previewToolDetails(details: unknown, codemode: boolean): unknown {
  if (boundedJsonBytes(details, TOOL_DETAILS_PREVIEW_BYTES) !== Infinity) return details;
  if (!codemode || !isObject(details) || !Array.isArray(details.calls)) return undefined;

  let remaining = TOOL_DETAILS_PREVIEW_BYTES - 64;
  const calls: unknown[] = [];
  for (let i = details.calls.length - 1; i >= 0 && calls.length < CODEMODE_SNAPSHOT_CALL_LIMIT; i -= 1) {
    const call: unknown = details.calls[i];
    const bytes = boundedJsonBytes(call, remaining - 1);
    if (bytes === Infinity) break;
    calls.push(call);
    remaining -= bytes + 1;
  }
  return { calls: calls.reverse(), omittedCalls: details.calls.length - calls.length + readOmittedCalls(details) };
}

function boundToolResult(result: unknown, toolName: unknown, partial: boolean): unknown {
  if (boundedJsonBytes(result, LIVE_TOOL_PAYLOAD_LIMIT_BYTES) !== Infinity
      && (!isObject(result) || toolImagesFit(result.content))) return result;
  if (typeof result === "string") return clipDisplayText(result, TOOL_TEXT_PREVIEW_BYTES, TOOL_OUTPUT_OMITTED, partial);
  if (!isObject(result)) return { content: [{ type: "text", text: TOOL_OUTPUT_OMITTED }] };

  const content = typeof result.content === "string" && result.role === "custom"
    ? clipDisplayText(result.content, TOOL_TEXT_PREVIEW_BYTES, TOOL_OUTPUT_OMITTED)
    : previewToolContent(result.content, partial);
  const details = previewToolDetails(result.details, toolName === "codemode");
  // A text block works in existing tool cards; no synthetic image URL or
  // history reload event. Keep codemode's empty running snapshots empty.
  if (details === undefined && result.details !== undefined && Array.isArray(content)
      && !(partial && toolName === "codemode" && content.length === 0)) {
    content.unshift({ type: "text", text: TOOL_OUTPUT_OMITTED });
  }
  return {
    // Keep the fields used by the browser's message and tool reconciliation.
    role: result.role,
    toolCallId: result.toolCallId,
    toolName: result.toolName,
    customType: result.customType,
    display: result.display,
    isError: result.isError,
    timestamp: result.timestamp,
    durationMs: result.durationMs,
    usage: boundedJsonBytes(result.usage, 4 * 1024) !== Infinity ? result.usage : undefined,
    content,
    details,
  };
}

function toolCallPreview(block: Record<string, unknown>): unknown {
  return {
    type: "toolCall",
    id: block.id,
    name: block.name,
    ...(typeof block.toolCallId === "string" ? { toolCallId: block.toolCallId } : {}),
    ...(typeof block.toolName === "string" ? { toolName: block.toolName } : {}),
    arguments: { livePreview: TOOL_INPUT_OMITTED },
    ...(typeof block.rawInput === "string" || typeof block.partialJson === "string"
        || typeof block.partialArgs === "string" || isObject(block.customInput)
      ? { rawInput: `${TOOL_INPUT_OMITTED}\n` } : {}),
  };
}

function previewAssistantSnapshot(message: Record<string, unknown>, blocks: unknown[]): unknown {
  // Keep role and request identity, and the block indices used by streaming
  // deltas. Later *_end events carry the authoritative block contents.
  const metadata = {
    role: "assistant",
    provider: message.provider,
    model: message.model,
    api: message.api,
    timestamp: message.timestamp,
    stopReason: message.stopReason,
  };
  const content: unknown[] = [];
  let remaining = LIVE_ASSISTANT_SNAPSHOT_LIMIT_BYTES - 128;
  const metadataBytes = boundedJsonBytes(metadata, 4 * 1024);
  remaining -= Number.isFinite(metadataBytes) ? metadataBytes : 0;
  const blockCount = Math.min(blocks.length, ASSISTANT_SNAPSHOT_BLOCK_LIMIT);
  for (let i = 0; i < blockCount; i += 1) {
    const block = blocks[i];
    const limit = Math.floor(remaining / (blockCount - i)) - 1;
    const bytes = boundedJsonBytes(block, limit);
    if (bytes !== Infinity) {
      content.push(block);
      remaining -= bytes + 1;
      continue;
    }
    const field = isObject(block) && block.type === "thinking" ? "thinking" : "text";
    const text = isObject(block) ? block[field] : undefined;
    let preview = isObject(block) && block.type === "toolCall" ? toolCallPreview(block) : {
      type: field,
      [field]: typeof text === "string"
        ? clipDisplayText(text, limit - 32, ASSISTANT_SNAPSHOT_OMITTED)
        : ASSISTANT_SNAPSHOT_OMITTED,
    };
    let previewBytes = boundedJsonBytes(preview, limit);
    if (previewBytes === Infinity) {
      preview = { type: field, [field]: ASSISTANT_SNAPSHOT_OMITTED };
      previewBytes = boundedJsonBytes(preview, limit);
    }
    content.push(preview);
    remaining -= previewBytes + 1;
  }
  if (blockCount < blocks.length) content.push({ type: "text", text: ASSISTANT_SNAPSHOT_OMITTED });
  return { ...(metadataBytes === Infinity ? { role: "assistant" } : metadata), content };
}

function toClientMessage(message: unknown, snapshot: boolean): unknown {
  if (!isObject(message)) return message;
  if (message.role === "toolResult" || message.role === "custom") return boundToolResult(message, message.toolName, false);
  if (message.role === "bashExecution") {
    if (typeof message.output !== "string") return message;
    const output = clipDisplayText(message.output, LIVE_TOOL_PAYLOAD_LIMIT_BYTES, TOOL_OUTPUT_OMITTED, true);
    return output === message.output ? message : { ...message, output };
  }
  if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
  let changed = false;
  let remaining = LIVE_TOOL_PAYLOAD_LIMIT_BYTES;
  // Do not walk an unbounded number of original blocks for a reconnect view.
  const blocks = snapshot && message.content.length > ASSISTANT_SNAPSHOT_BLOCK_LIMIT
    ? message.content.slice(0, ASSISTANT_SNAPSHOT_BLOCK_LIMIT + 1) : message.content;
  const content = blocks.map((block: unknown) => {
    const unsigned = withoutContentSignatures(block);
    let projected = unsigned;
    if (isObject(unsigned) && unsigned.type === "toolCall") {
      const bytes = boundedJsonBytes(unsigned, remaining);
      if (bytes === Infinity) projected = toolCallPreview(unsigned);
      else remaining -= bytes;
    }
    changed ||= projected !== block;
    return projected;
  });
  const projected = changed ? { ...message, content } : message;
  if (snapshot && (blocks !== message.content || boundedJsonBytes(projected, LIVE_ASSISTANT_SNAPSHOT_LIMIT_BYTES) === Infinity)) {
    return previewAssistantSnapshot(projected, content);
  }
  return projected;
}

/**
 * Nested calls travel as a slim start and end, and their progress updates are
 * dropped. A `tool_execution_end` never carries `result`: the browser only
 * reads its ids and renders the tool result message that follows, while the
 * raw result can hold up to 1 MiB of bash output in `structuredContent`.
 */
function toClientToolExecutionEvent(event: AgentEventLike): AgentEventLike | null {
  const nested = isNestedToolExecutionEvent(event);
  if (event.type === "tool_execution_start") {
    if (!nested) {
      return boundedJsonBytes(event.args, LIVE_TOOL_PAYLOAD_LIMIT_BYTES) !== Infinity
        ? event : { ...event, args: { livePreview: TOOL_INPUT_OMITTED } };
    }
    return {
      type: "tool_execution_start",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      parentToolCallId: event.parentToolCallId,
    };
  }
  if (event.type === "tool_execution_update") {
    if (nested) return null;
    return {
      type: "tool_execution_update",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      partialResult: boundToolResult(
        event.toolName === "codemode" ? truncateCodemodeSnapshot(event.partialResult) : event.partialResult,
        event.toolName,
        true,
      ),
    };
  }
  return {
    type: "tool_execution_end",
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    isError: event.isError,
    ...(nested ? { parentToolCallId: event.parentToolCallId } : {}),
  };
}

function toolCallMetadata(
  event: Record<string, unknown>,
): { id: string; toolName: string } | null {
  if (
    (event.type !== "toolcall_start" && event.type !== "toolcall_delta")
    || !isObject(event.partial)
  ) return null;
  const content = event.partial.content;
  const contentIndex = event.contentIndex;
  if (!Array.isArray(content) || typeof contentIndex !== "number") return null;

  const block = content[contentIndex];
  if (!isObject(block) || block.type !== "toolCall") return null;
  const id = typeof block.id === "string"
    ? block.id
    : (typeof block.toolCallId === "string" ? block.toolCallId : null);
  const toolName = typeof block.name === "string"
    ? block.name
    : (typeof block.toolName === "string" ? block.toolName : null);
  return id !== null && toolName !== null ? { id, toolName } : null;
}

/** A `message_start` / `message_end` for a transcript system message (prompt and tool loadout). */
export function isSystemMessageEvent(event: AgentEventLike): boolean {
  return (event.type === "message_start" || event.type === "message_end")
    && isObject(event.message)
    && event.message.role === "system";
}

/** Apply pi-web's event filters plus Pi 0.84's message_update projection. */
export function toClientAgentEvent(
  event: AgentEventLike,
): AgentEventLike | ClientMessageUpdateEvent | null {
  if (OMITTED_EVENT_TYPES.has(event.type)) return null;
  // Pi >= 0.86 appends the prompt and tool loadout to the transcript as system
  // messages, which the agent loop announces like any message. They carry the
  // whole prompt plus every tool schema and are never rendered, so drop them
  // before they cost the browser bandwidth.
  if (isSystemMessageEvent(event)) return null;
  // The agent loop announces a finished message (a tool result, a delivered
  // user message) with `message_start` and `message_end` back to back. The
  // browser builds only an assistant reply from its start and reads nothing
  // but the role of the others, so their body (an image read's base64) went
  // out twice.
  if (event.type === "message_start" && isObject(event.message) && event.message.role !== "assistant") {
    return { type: "message_start", message: { role: event.message.role } };
  }
  if (event.type === "message_start" || event.type === "message_end") {
    const message = toClientMessage(event.message, event.type === "message_start");
    if (message !== event.message) return { ...event, message };
  }

  if (event.type === "message_update") {
    const rawAssistantMessageEvent = event.assistantMessageEvent;
    if (!isObject(rawAssistantMessageEvent)) return null;
    let assistantMessageEvent = rawAssistantMessageEvent;

    if ("toolCall" in assistantMessageEvent) {
      let toolCall = withoutContentSignatures(assistantMessageEvent.toolCall);
      if (isObject(toolCall) && toolCall.type === "toolCall" && boundedJsonBytes(toolCall, LIVE_TOOL_PAYLOAD_LIMIT_BYTES) === Infinity) {
        toolCall = toolCallPreview(toolCall);
      }
      if (toolCall !== assistantMessageEvent.toolCall) {
        assistantMessageEvent = { ...assistantMessageEvent, toolCall };
      }
    }

    if (assistantMessageEvent.type === "toolcall_delta" && typeof assistantMessageEvent.delta === "string") {
      const delta = clipDisplayText(assistantMessageEvent.delta, LIVE_TOOL_PAYLOAD_LIMIT_BYTES, TOOL_INPUT_OMITTED);
      if (delta !== assistantMessageEvent.delta) assistantMessageEvent = { ...assistantMessageEvent, delta };
    }

    if (!("partial" in assistantMessageEvent)) {
      return {
        type: "message_update",
        assistantMessageEvent,
      } as ClientMessageUpdateEvent;
    }

    const metadata = toolCallMetadata(assistantMessageEvent as Record<string, unknown>);
    const { partial: _partial, ...deltaEvent } = assistantMessageEvent;
    void _partial;
    return {
      type: "message_update",
      assistantMessageEvent: metadata ? { ...deltaEvent, ...metadata } : deltaEvent,
    } as ClientMessageUpdateEvent;
  }

  if (
    event.type === "tool_execution_start"
    || event.type === "tool_execution_update"
    || event.type === "tool_execution_end"
  ) return toClientToolExecutionEvent(event);

  if (event.type === "agent_end") return { type: "agent_end" };
  return event;
}

export function isEventIncludedInSnapshot(
  event: AgentEventLike,
  snapshot: unknown,
): boolean {
  return snapshot !== undefined
    && (event.type === "message_start" || event.type === "message_update")
    && event.message === snapshot;
}
