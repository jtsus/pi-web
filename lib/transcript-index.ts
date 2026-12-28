import { closeSync, constants, fstatSync, openSync, type Stats } from "node:fs";
import { getThinkingPreview } from "./message-display";
import { sessionPathKey } from "./session-path";
import { computeSessionStats, type SessionFileStats } from "./session-stats";
import { computeSessionTotalActiveMs } from "./session-timing";
import { MAX_TOOL_RESULT_IMAGE_BYTES, TOOL_RESULT_IMAGE_MIMES } from "./tool-result-images";
import { InvalidTranscriptJson, TranscriptBytes, TranscriptJson, type ByteRange, type JsonStringRange } from "./transcript-jsonl";
import type { BranchPreview, SessionEntry, SessionHeader } from "./types";

const CACHE_FILES = 16;
const CACHE_METADATA_BYTES = 24 * 1024 * 1024;
const PREVIEW_LENGTH = 40;
const MAX_FIRST_MESSAGE_CHARS = 8 * 1024;
const MAX_METADATA_JSON_BYTES = 16 * 1024;
const MAX_BASE64_CHARS = Math.ceil(MAX_TOOL_RESULT_IMAGE_BYTES * 4 / 3) + 4;

export interface IndexedTranscriptRow extends ByteRange {
  /** A projection for branch walks, settings, timing and notices; not a UI entry. */
  readonly meta: SessionEntry;
  readonly preview?: BranchPreview;
  readonly toolCalls?: number;
  readonly content?: ByteRange;
  readonly data?: ByteRange;
  readonly legacyId?: true;
}

export interface IndexedSessionStats {
  readonly stats: SessionFileStats;
  readonly totalActiveMs: number;
}

export interface TranscriptIndex extends IndexedSessionStats {
  readonly header: SessionHeader;
  readonly stamp: string;
  readonly modified: string;
  readonly entries: readonly SessionEntry[];
  readonly rows: readonly IndexedTranscriptRow[];
  readonly byId: ReadonlyMap<string, IndexedTranscriptRow>;
  readonly custom: ReadonlyMap<string, readonly IndexedTranscriptRow[]>;
  readonly name?: string;
  readonly firstMessage: string;
}

interface CachedTranscript { index: TranscriptIndex; weight: number }

declare global {
  var __piTranscriptIndexCache: { files: Map<string, CachedTranscript>; weight: number } | undefined;
}

// API routes can have separate server bundles; share the budget and offsets.
const cache = globalThis.__piTranscriptIndexCache ??= { files: new Map(), weight: 0 };

function forget(pathKey: string): void {
  cache.weight -= cache.files.get(pathKey)?.weight ?? 0;
  cache.files.delete(pathKey);
}

function fingerprint(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(json: TranscriptJson, maxBytes?: number): string | undefined {
  const range = json.string();
  return range && json.decode(range, maxBytes ?? 4096);
}

function scalarFields(json: TranscriptJson, names: ReadonlySet<string>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  json.object((key) => {
    if (names.has(key)) fields[key] = json.scalar();
    else json.skip();
  });
  return fields;
}

/** Read at most a prefix of a selected string, even if it spans many chunks. */
function textPrefix(bytes: TranscriptBytes, range: JsonStringRange, limit: number): string {
  let text = "";
  new TranscriptJson(bytes, range.start, range.end).string((chunk) => {
    text += chunk.slice(0, limit - text.length);
    return text.length < limit;
  });
  return text;
}

/** Like the tree's whitespace-normalized preview, without allocating the text. */
function scanPreview(json: TranscriptJson, limit: number): { range?: JsonStringRange; text: string } {
  let text = "";
  let gap = false;
  const range = json.string(limit > 0 ? (chunk) => {
    const normalized = chunk.replace(/\s+/g, " ");
    const trimmed = normalized.trim();
    if (trimmed) {
      if (text && (gap || normalized.startsWith(" "))) text += " ";
      text += trimmed.slice(0, Math.max(0, limit - text.length));
      gap = normalized.endsWith(" ");
    } else if (text && normalized) {
      gap = true;
    }
    return text.length < limit;
  } : undefined);
  return { range, text: text.slice(0, limit) };
}

function scanContent(json: TranscriptJson): { preview: string; hasImage: boolean; toolCalls: number; firstText?: JsonStringRange } {
  let preview = "";
  let hasImage = false;
  let toolCalls = 0;
  let firstText: JsonStringRange | undefined;
  let firstTextBlock = true;
  if (json.peek() === 0x22) {
    ({ range: firstText, text: preview } = scanPreview(json, PREVIEW_LENGTH + 1));
  } else {
    json.array(() => {
      let type: string | undefined;
      let text: ReturnType<typeof scanPreview> | undefined;
      const room = Math.max(0, PREVIEW_LENGTH + 1 - preview.length - (preview ? 1 : 0));
      json.object((key) => {
        if (key === "type") type = stringField(json, 256);
        else if (key === "text") text = scanPreview(json, room || (preview.length === PREVIEW_LENGTH ? 1 : 0));
        else json.skip();
      });
      if (type === "text") {
        if (firstTextBlock) firstText = text?.range;
        firstTextBlock = false;
        if (text?.text && preview.length <= PREVIEW_LENGTH) {
          preview = (preview ? `${preview} ${text.text}` : text.text).slice(0, PREVIEW_LENGTH + 1);
        }
      } else if (type === "image") hasImage = true;
      else if (type === "toolCall") toolCalls++;
    });
  }
  return { preview, hasImage, toolCalls, firstText };
}

const MESSAGE_SCALARS = new Set([
  "role", "customType", "display", "provider", "model", "timestamp", "stopReason",
  "toolCallId", "toolName", "isError", "durationMs",
]);
const ENTRY_SCALARS = new Set([
  "id", "type", "parentId", "timestamp", "cwd", "version", "parentSession", "customType", "display",
  "provider", "model", "modelId", "thinkingLevel", "name", "targetId", "label", "kind", "note", "firstKeptEntryIndex",
]);

function scanRow(json: TranscriptJson) {
  const fields: Record<string, unknown> = {};
  let message: Record<string, unknown> | undefined;
  let content: (ReturnType<typeof scanContent> & ByteRange) | undefined;
  let data: ByteRange | undefined;
  if (!json.object((key) => {
    if (ENTRY_SCALARS.has(key)) fields[key] = json.scalar();
    else if (key === "data") data = json.value();
    else if (key === "usage") fields.usage = json.parse(json.value(), MAX_METADATA_JSON_BYTES);
    else if (key === "summary") {
      const summary = json.string();
      // Branch grouping and notices need only distinguish an empty summary.
      fields.summary = summary && summary.end - summary.start > 2 ? "…" : "";
    }
    else if (key === "message") {
      content = undefined;
      const meta: Record<string, unknown> = {};
      message = json.object((key) => {
        if (MESSAGE_SCALARS.has(key)) meta[key] = json.scalar();
        else if (key === "content") {
          json.peek();
          const start = json.offset;
          content = { ...scanContent(json), start, end: json.offset };
        }
        else if (key === "usage" || key === "diagnostics") meta[key] = json.parse(json.value(), MAX_METADATA_JSON_BYTES);
        else json.skip();
      }) ? meta : undefined;
      if (message?.role === "hookMessage") message.role = "custom"; // Pi v2 → v3 display compatibility.
    } else json.skip();
  })) return undefined;
  return { fields, message, content, data };
}

function previewOf(message: Record<string, unknown> | undefined, content: ReturnType<typeof scanContent> | undefined): BranchPreview | undefined {
  const role = message?.role;
  if (typeof role !== "string" || role === "system") return undefined;
  let text = content?.preview ?? "";
  if (text.length > PREVIEW_LENGTH) text = `${text.slice(0, PREVIEW_LENGTH)}…`;
  else if (!text) text = content?.hasImage ? "[image]" : role === "assistant" ? "[assistant]" : "message";
  return { ...(role === "user" || role === "assistant" ? { role } : {}), text: copyShortString(text) };
}

function copyShortString(text: string): string {
  // A V8 slice can pin the entire 64 KiB decoded chunk it came from.
  return Buffer.from(text, "utf16le").toString("utf16le");
}

function scan(bytes: TranscriptBytes, stat: Stats, stamp: string): { index: TranscriptIndex; weight: number } | null {
  let header: SessionHeader | undefined;
  let firstMessage = "";
  let sawFirstUser = false;
  let name: string | undefined;
  let toolCalls = 0;
  let weight = 0;
  const rows: IndexedTranscriptRow[] = [];
  const entries: SessionEntry[] = [];
  const byId = new Map<string, IndexedTranscriptRow>();
  const custom = new Map<string, IndexedTranscriptRow[]>();
  const legacyCompactions: Array<{ entry: Extract<SessionEntry, { type: "compaction" }>; firstKept: number }> = [];
  let offset = 0;
  while (offset < bytes.size) {
    const json = new TranscriptJson(bytes, offset);
    const start = offset;
    let parsed: ReturnType<typeof scanRow>;
    try {
      parsed = scanRow(json);
      if (json.peek() !== 0x0a && json.offset !== bytes.size) throw new InvalidTranscriptJson();
      offset = Math.min(bytes.size, json.offset + 1);
    } catch (error) {
      if (!(error instanceof InvalidTranscriptJson) && !(error instanceof SyntaxError)) throw error;
      // The cursor never crosses LF inside a value. Resume at the next row.
      offset = bytes.afterLine(json.offset);
      continue;
    }
    if (!parsed) continue;
    const { fields, message, content, data } = parsed;
    if (!header) {
      if (fields.type !== "session" || typeof fields.id !== "string") return null;
      header = {
        type: "session", id: fields.id, cwd: typeof fields.cwd === "string" ? fields.cwd : "",
        timestamp: typeof fields.timestamp === "string" ? fields.timestamp : stat.mtime.toISOString(),
        ...(typeof fields.parentSession === "string" ? { parentSession: fields.parentSession } : {}),
        ...(typeof fields.version === "number" ? { version: fields.version } : {}),
      };
      continue;
    }
    if (fields.type === "session" || typeof fields.type !== "string") continue;
    if (fields.type === "message" && typeof message?.role !== "string") continue;
    const legacyId = (header.version ?? 1) < 2 && !(typeof fields.id === "string" && fields.id);
    // V1 stored a linear chain without entry IDs. Give its read-only pages
    // stable cursors; only the SDK's explicit open/migration writes real IDs.
    const id = legacyId ? `legacy-${start.toString(36)}` : fields.id;
    if (typeof id !== "string" || !id || byId.has(id)) continue;
    const parentId = legacyId ? entries.at(-1)?.id ?? null : typeof fields.parentId === "string" ? fields.parentId : null;
    const meta = {
      ...fields, id, parentId: parentId === id ? null : parentId,
      timestamp: typeof fields.timestamp === "string" ? fields.timestamp : "",
      ...(fields.type === "message" ? { message } : {}),
    } as unknown as SessionEntry;
    const row: IndexedTranscriptRow = {
      start, end: json.offset, meta,
      ...(fields.type === "message" ? {
        preview: previewOf(message, content),
        ...(content ? { content: { start: content.start, end: content.end } } : {}),
      } : {}),
      ...(message?.role === "assistant" ? { toolCalls: content?.toolCalls ?? 0 } : {}),
      ...(fields.type === "custom" && data ? { data } : {}),
      ...(legacyId ? { legacyId: true } : {}),
    };
    if (legacyId && meta.type === "compaction" && typeof fields.firstKeptEntryIndex === "number") {
      legacyCompactions.push({ entry: meta, firstKept: fields.firstKeptEntryIndex });
    }
    rows.push(row);
    entries.push(meta);
    byId.set(meta.id, row);
    if (meta.type === "custom" && typeof meta.customType === "string") {
      const matches = custom.get(meta.customType);
      if (matches) matches.push(row);
      else custom.set(meta.customType, [row]);
    }
    if (meta.type === "session_info") name = typeof meta.name === "string" ? meta.name.trim() || undefined : undefined;
    toolCalls += row.toolCalls ?? 0;
    if (message?.role === "user" && !sawFirstUser) {
      sawFirstUser = true;
      if (content?.firstText) firstMessage = copyShortString(textPrefix(bytes, content.firstText, MAX_FIRST_MESSAGE_CHARS));
    }
    // Charge the compact index rather than the size of text/images it skips.
    weight += 512 + 4 * JSON.stringify(meta).length + 2 * (row.preview?.text.length ?? 0);
  }
  if (!header) return null;
  for (const { entry, firstKept } of legacyCompactions) {
    // V1 counted the session header at position zero.
    entry.firstKeptEntryId = entries[firstKept - 1]?.id;
  }
  const stats = computeSessionStats(entries);
  stats.toolCalls = toolCalls;
  const index: TranscriptIndex = {
    header, stamp, modified: stat.mtime.toISOString(), rows, entries, byId, custom, name, firstMessage,
    stats, totalActiveMs: computeSessionTotalActiveMs(entries),
  };
  return { index, weight: weight + 2 * firstMessage.length };
}

/** Scan or reuse metadata, then read positions from the same file descriptor. No payload or fd is cached. */
export function withIndexedTranscript<T>(filePath: string, read: (index: TranscriptIndex, bytes: TranscriptBytes) => T): T | null {
  const key = sessionPathKey(filePath);
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error) {
      forget(key);
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
      throw error;
    }
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) { forget(key); return null; }
      const stamp = fingerprint(info);
      const bytes = new TranscriptBytes(fd, info.size);
      const existing = cache.files.get(key);
      const cached = existing?.index.stamp === stamp ? existing : undefined;
      if (!cached) forget(key);
      let snapshot: ReturnType<typeof scan>;
      let result: T | null;
      try {
        snapshot = cached ?? scan(bytes, info, stamp);
        result = snapshot ? read(snapshot.index, bytes) : null;
      } catch (error) {
        if (attempt === 0 && fingerprint(fstatSync(fd)) !== stamp) continue;
        throw error;
      }
      if (fingerprint(fstatSync(fd)) !== stamp) continue;
      if (snapshot && snapshot.weight <= CACHE_METADATA_BYTES) {
        forget(key);
        cache.files.set(key, snapshot);
        cache.weight += snapshot.weight;
        while (cache.files.size > CACHE_FILES || cache.weight > CACHE_METADATA_BYTES) forget(cache.files.keys().next().value!);
      }
      return result;
    } finally {
      closeSync(fd);
    }
  }
  throw new Error("Session transcript changed during read");
}

export function readIndexedSessionStats(filePath: string): IndexedSessionStats | null {
  return withIndexedTranscript(filePath, ({ stats, totalActiveMs }) => ({ stats, totalActiveMs }));
}

export async function readLatestIndexedCustomEntry(filePath: string, customType: string): Promise<SessionEntry | undefined> {
  return withIndexedTranscript(filePath, (index, bytes) => {
    const row = index.custom.get(customType)?.at(-1);
    return row ? hydrateIndexedRow(bytes, row) : undefined;
  }) ?? undefined;
}

const SUBAGENT_FIELDS = new Set(["version", "parentSessionId", "parentSessionPath", "profile", "description"]);
const RESOURCE_FIELDS = new Set(["version", "loadExtensions", "mcp", "codemode"]);
const STATUS_FIELDS = new Set(["version", "status"]);

/** Only the subagent metadata used by the detail route; results can be large. */
export function readIndexedSubagentEntry(bytes: TranscriptBytes, row: IndexedTranscriptRow): SessionEntry {
  if (!row.data) return row.meta;
  const json = new TranscriptJson(bytes, row.data.start, row.data.end);
  if (row.meta.type !== "custom" || row.meta.customType !== "pi-web:subagent") {
    return { ...row.meta, data: scalarFields(json, STATUS_FIELDS) } as SessionEntry;
  }
  const data: Record<string, unknown> = {};
  json.object((key) => {
    if (SUBAGENT_FIELDS.has(key)) data[key] = json.scalar();
    else if (key === "resourceSnapshot") {
      const resources: Record<string, unknown> = {};
      if (json.object((key) => {
        if (RESOURCE_FIELDS.has(key)) resources[key] = json.scalar();
        else if (key === "tools") resources.tools = json.parse(json.value(), MAX_METADATA_JSON_BYTES);
        else if (key === "appendSystemPrompt") {
          let allStrings = true;
          const array = json.array(() => { if (!json.string()) allStrings = false; });
          // The route only reads .tools; retain the prompt list's validity, not its strings.
          resources.appendSystemPrompt = array && allStrings ? [] : null;
        } else json.skip();
      })) data.resourceSnapshot = resources;
      else delete data.resourceSnapshot;
    } else json.skip();
  });
  return { ...row.meta, data } as SessionEntry;
}

export function readIndexedToolSelectionEntry(bytes: TranscriptBytes, row: IndexedTranscriptRow): SessionEntry {
  if (!row.data) return row.meta;
  const data = new TranscriptJson(bytes, row.data.start, row.data.end).parse(row.data, MAX_METADATA_JSON_BYTES);
  return { ...row.meta, data } as SessionEntry;
}

interface ImageFields { data: JsonStringRange; mime?: string }

function scanImageSource(json: TranscriptJson): ImageFields | undefined {
  let type: string | undefined;
  let data: JsonStringRange | undefined;
  let mime: string | undefined;
  json.object((key) => {
    if (key === "type") type = stringField(json, 256);
    else if (key === "data") data = json.string();
    else if (key === "media_type") mime = stringField(json, 256);
    else json.skip();
  });
  return type === "base64" && data ? { data, mime } : undefined;
}

const SIGNATURE_FIELDS = new Set(["thinkingSignature", "textSignature", "thoughtSignature"]);

function scanBlock(json: TranscriptJson, options: { media?: boolean; assistant?: boolean; thinking?: boolean }) {
  const start = json.offset;
  let type: string | undefined;
  let data: JsonStringRange | undefined;
  let mime: string | undefined;
  let source: ImageFields | undefined;
  let thinking: JsonStringRange | undefined;
  const signatures: ByteRange[] = [];
  json.object((key) => {
    if (key === "type") type = stringField(json, 256);
    else if (options.media && key === "data") data = json.string();
    else if (options.media && key === "mimeType") mime = stringField(json, 256);
    else if (options.media && key === "source") source = scanImageSource(json);
    else if (options.thinking && key === "thinking") thinking = json.string();
    else if (options.assistant && SIGNATURE_FIELDS.has(key)) signatures.push(json.value());
    else json.skip();
  });
  return { start, end: json.offset, type, direct: data ? { data, mime } : undefined, source, thinking, signatures };
}

export interface IndexedImageInfo { bytes: number; mime?: string }

function imageInfo(bytes: TranscriptBytes, image: ImageFields): IndexedImageInfo | undefined {
  const { data, mime } = image;
  let length = data.end - data.start - 2;
  if (!length) return undefined;
  const tail = { start: Math.max(data.start + 1, data.end - 3), end: data.end - 1 };
  let ending = bytes.read(tail).toString("ascii");
  if (data.escaped) {
    length = 0;
    ending = "";
    new TranscriptJson(bytes, data.start, data.end).string((chunk) => {
      length += chunk.length;
      ending = (ending + chunk.slice(-2)).slice(-2);
      return true;
    });
  }
  const padding = ending.endsWith("==") ? 2 : ending.endsWith("=") ? 1 : 0;
  return { bytes: Math.max(0, Math.floor(length * 3 / 4) - padding), mime };
}

function thinkingPreview(bytes: TranscriptBytes, range: JsonStringRange): string {
  let prefix = "";
  new TranscriptJson(bytes, range.start, range.end).string((chunk) => {
    prefix += (prefix ? chunk : chunk.trimStart()).slice(0, 482 - prefix.length);
    return prefix.length < 482 && !/[\r\n]/.test(prefix);
  });
  return getThinkingPreview(prefix);
}

interface JsonReplacement extends ByteRange { json: string }

function parseProjectedRow(bytes: TranscriptBytes, row: ByteRange, replacements: JsonReplacement[]): SessionEntry {
  const parts: string[] = [];
  let offset = row.start;
  for (const part of replacements) {
    parts.push(bytes.read({ start: offset, end: part.start }).toString("utf8"), part.json);
    offset = part.end;
  }
  parts.push(bytes.read({ start: offset, end: row.end }).toString("utf8"));
  return JSON.parse(parts.join("")) as SessionEntry;
}

export function readIndexedPageEntry(bytes: TranscriptBytes, row: IndexedTranscriptRow, options: {
  deferThinking?: boolean;
  deferToolResultImages?: boolean;
}): { entry: SessionEntry; images?: ReadonlyMap<number, IndexedImageInfo> } {
  const assistant = row.meta.type === "message" && row.meta.message.role === "assistant";
  const media = !!options.deferToolResultImages && row.meta.type === "message" && row.meta.message.role === "toolResult";
  const thinking = !!options.deferThinking && assistant;
  const replacements: JsonReplacement[] = [];
  let images: Map<number, IndexedImageInfo> | undefined;
  if (row.content && (assistant || media)) {
    const json = new TranscriptJson(bytes, row.content.start, row.content.end);
    json.array((index) => {
      const block = scanBlock(json, { media, assistant, thinking });
      const image = block.type === "image" && (block.direct ?? block.source);
      if (image) {
        const info = imageInfo(bytes, image);
        if (info) {
          (images ??= new Map()).set(index, info);
          // Keep the original index until the shared UI projection inserts a URL or omission note.
          replacements.push({ ...block, json: '{"type":"image"}' });
          return;
        }
      }
      const edits = block.signatures.map((range) => ({ ...range, json: "null" }));
      if (block.type === "thinking" && block.thinking) {
        edits.push({ ...block.thinking, json: JSON.stringify(thinkingPreview(bytes, block.thinking)) });
        edits.sort((a, b) => a.start - b.start);
      }
      for (const edit of edits) replacements.push(edit);
    });
  }
  return { entry: hydrateIndexedRow(bytes, row, replacements), images };
}

function hydrateIndexedRow(bytes: TranscriptBytes, row: IndexedTranscriptRow, replacements?: JsonReplacement[]): SessionEntry {
  const entry = replacements?.length
    ? parseProjectedRow(bytes, row, replacements)
    : new TranscriptJson(bytes, row.start, row.end).parse(row) as SessionEntry;
  if (row.legacyId) {
    entry.id = row.meta.id;
    entry.parentId = row.meta.parentId;
    if (entry.type === "compaction" && row.meta.type === "compaction") {
      entry.firstKeptEntryId = row.meta.firstKeptEntryId;
    }
  }
  if (entry.type === "message" && (entry.message.role as string) === "hookMessage") {
    (entry.message as { role: string }).role = "custom";
  }
  return entry;
}

export type IndexedToolResultImage = { mime: string; data: string | null } | "entry-not-found" | "image-not-found";

/** Seek to one entry, scan its block structure, then decode only the selected image's JSON string. */
export function readIndexedToolResultImage(filePath: string, entryId: string, blockIndex: number): IndexedToolResultImage | null {
  return withIndexedTranscript(filePath, (index, bytes) => {
    const row = index.byId.get(entryId);
    if (row?.meta.type !== "message" || row.meta.message.role !== "toolResult") return "entry-not-found";
    if (!row.content) return "image-not-found";
    const json = new TranscriptJson(bytes, row.content.start, row.content.end);
    let selected: ReturnType<typeof scanBlock> | undefined;
    json.array((index) => {
      if (index === blockIndex) selected = scanBlock(json, { media: true });
      else json.skip();
    });
    const image = selected?.direct?.mime !== undefined ? selected.direct : selected?.source;
    if (selected?.type !== "image" || image?.mime === undefined) return "image-not-found";
    const { mime, data } = image;
    if (!TOOL_RESULT_IMAGE_MIMES.has(mime)) return { mime, data: null };
    if (!data.escaped) return { mime, data: json.decode(data, MAX_BASE64_CHARS + 2) ?? null };
    // JSON escapes may expand a valid base64 string's on-disk length up to 6×.
    // Stop retaining text above the same decoded limit, not the raw limit.
    const prefix = textPrefix(bytes, data, MAX_BASE64_CHARS + 1);
    return { mime, data: prefix.length > MAX_BASE64_CHARS ? null : prefix };
  });
}
