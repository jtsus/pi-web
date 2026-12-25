import type { InlineExtension } from "@earendil-works/pi-coding-agent";

export const CONTEXT_IMAGE_BUDGET_EXTENSION_NAME = "pi-web-context-image-budget";
export const DEFAULT_RECENT_IMAGE_BLOCKS = 2;

type ContentBlock = { type?: unknown; [key: string]: unknown };
type ContextMessage = { content?: unknown; [key: string]: unknown };

export function pruneOldImageBlocks<T>(
  messages: readonly T[],
  keepRecentImages = DEFAULT_RECENT_IMAGE_BLOCKS,
): T[] {
  const keep = Math.max(0, Math.floor(keepRecentImages));
  let imageCount = 0;
  for (const value of messages) {
    const content = (value as ContextMessage | null)?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if ((block as ContentBlock | null)?.type === "image") imageCount += 1;
    }
  }
  if (imageCount <= keep) return messages as T[];

  let remaining = imageCount;
  let changed = false;
  const pruned = messages.map((value) => {
    const message = value as ContextMessage | null;
    if (!message || !Array.isArray(message.content)) return value;
    let messageChanged = false;
    const content = message.content.map((rawBlock) => {
      const block = rawBlock as ContentBlock | null;
      if (!block || block.type !== "image") return rawBlock;
      remaining -= 1;
      if (remaining < keep) return rawBlock;
      messageChanged = true;
      const mimeType = typeof block.mimeType === "string" && block.mimeType ? block.mimeType : "image";
      return {
        type: "text",
        text: `[Earlier ${mimeType} image omitted to keep the request small.]`,
      };
    });
    if (!messageChanged) return value;
    changed = true;
    return { ...message, content } as T;
  });
  return changed ? pruned : (messages as T[]);
}

/**
 * Keep only the newest image blocks in each model request. Tool results can
 * carry base64 screenshots; replaying every old one on every turn bloats the
 * provider request far beyond the text history, and copying those payloads
 * was enough to drive the server into V8's heap limit.
 *
 * The session file is never modified: `context` only changes the transcript
 * handed to the model for this request. The newest images stay visible so
 * "what did I just read?" still works for the active task.
 */
export function createContextImageBudgetExtension(options: {
  keepRecentImages?: number;
} = {}): InlineExtension {
  const keepRecentImages = options.keepRecentImages
    ?? readRecentImageBlockSetting(process.env);
  return {
    name: CONTEXT_IMAGE_BUDGET_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.on("context", (event) => {
        const messages = pruneOldImageBlocks(event.messages, keepRecentImages);
        return messages === event.messages ? undefined : { messages };
      });
    },
  };
}

function readRecentImageBlockSetting(env: Record<string, string | undefined>): number {
  const raw = env.PI_WEB_KEEP_RECENT_IMAGES?.trim();
  if (!raw) return DEFAULT_RECENT_IMAGE_BLOCKS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 50) return DEFAULT_RECENT_IMAGE_BLOCKS;
  return parsed;
}
