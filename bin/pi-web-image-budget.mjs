import { Buffer } from "node:buffer";

export const DEFAULT_RECENT_IMAGE_BLOCKS = 2;
// Charge the base64 representation (at least as large as the decoded image).
export const DEFAULT_MAX_CONTEXT_IMAGE_BYTES = 4 * 1024 * 1024;

/** @param {Record<string, string | undefined>} env */
export function readRecentImageBlockSetting(env) {
  const raw = env.PI_WEB_KEEP_RECENT_IMAGES?.trim();
  if (!raw) return DEFAULT_RECENT_IMAGE_BLOCKS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 50 ? parsed : DEFAULT_RECENT_IMAGE_BLOCKS;
}

/** @param {Record<string, string | undefined>} env */
export function readContextImageByteSetting(env) {
  const raw = env.PI_WEB_MAX_CONTEXT_IMAGE_BYTES?.trim();
  if (!raw) return DEFAULT_MAX_CONTEXT_IMAGE_BYTES;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_CONTEXT_IMAGE_BYTES;
}

/** @param {Record<string, string | undefined>} [env] */
export function resolveContextImageBudget(env = process.env) {
  return {
    keepRecentImages: readRecentImageBlockSetting(env),
    maxImageBytes: readContextImageByteSetting(env),
  };
}

/**
 * Work backwards so an image too large for the remaining budget doesn't use
 * a slot or prevent older, smaller images from being kept. This is a display-
 * independent projection for the provider request; never write it to history.
 * @template T
 * @param {readonly T[]} messages
 * @param {number} [keepRecentImages]
 * @param {number} [maxImageBytes]
 * @returns {T[]}
 */
export function pruneOldImageBlocks(
  messages,
  keepRecentImages = DEFAULT_RECENT_IMAGE_BLOCKS,
  maxImageBytes = DEFAULT_MAX_CONTEXT_IMAGE_BYTES,
) {
  let remainingImages = Number.isFinite(keepRecentImages)
    ? Math.max(0, Math.floor(keepRecentImages)) : DEFAULT_RECENT_IMAGE_BLOCKS;
  let remainingBytes = Number.isSafeInteger(maxImageBytes)
    ? Math.max(0, maxImageBytes) : DEFAULT_MAX_CONTEXT_IMAGE_BYTES;
  /** @type {T[] | undefined} */
  let pruned;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = /** @type {{ content?: unknown } | null} */ (messages[i]);
    if (!message || !Array.isArray(message.content)) continue;
    const content = message.content;
    let nextContent;
    for (let j = content.length - 1; j >= 0; j -= 1) {
      const block = content[j];
      if (block?.type !== "image") continue;
      const data = typeof block.data === "string" ? block.data : "";
      const sourceData = block.source?.type === "base64" && typeof block.source.data === "string"
        ? block.source.data : "";
      // A UTF-8 byte uses at least one byte per UTF-16 code unit. Reject by
      // length first so we don't scan (or decode) an obviously enormous image.
      if (remainingImages > 0 && remainingBytes > 0 && data.length + sourceData.length <= remainingBytes) {
        const bytes = Buffer.byteLength(data) + Buffer.byteLength(sourceData);
        if (bytes <= remainingBytes) {
          remainingImages -= 1;
          remainingBytes -= bytes;
          continue;
        }
      }
      const mime = block.mimeType ?? block.source?.media_type;
      const mimeType = typeof mime === "string" && mime.length > 0 && mime.length <= 80 ? mime : "image";
      nextContent ??= content.slice();
      nextContent[j] = {
        type: "text",
        text: remainingImages === 0
          ? `[Earlier ${mimeType} image omitted to keep the request small.]`
          : `[${mimeType} image omitted to stay within the request's image byte limit.]`,
      };
    }
    if (nextContent) {
      pruned ??= messages.slice();
      pruned[i] = /** @type {T} */ ({ ...message, content: nextContent });
    }
  }
  return pruned ?? /** @type {T[]} */ (messages);
}
