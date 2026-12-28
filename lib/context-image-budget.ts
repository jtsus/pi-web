import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { pruneOldImageBlocks, resolveContextImageBudget } from "../bin/pi-web-image-budget.mjs";

export {
  DEFAULT_MAX_CONTEXT_IMAGE_BYTES,
  DEFAULT_RECENT_IMAGE_BLOCKS,
  pruneOldImageBlocks,
  readContextImageByteSetting,
  readRecentImageBlockSetting,
  resolveContextImageBudget,
} from "../bin/pi-web-image-budget.mjs";

export const CONTEXT_IMAGE_BUDGET_EXTENSION_NAME = "pi-web-context-image-budget";

/**
 * Keep the newest images that fit in each model request. Replaying every old
 * screenshot bloats the provider request and can exhaust the server heap.
 * The context hook does not change the session's own messages or history.
 */
export function createContextImageBudgetExtension(options: {
  keepRecentImages?: number;
  maxImageBytes?: number;
} = {}): InlineExtension {
  const defaults = resolveContextImageBudget();
  const keepRecentImages = options.keepRecentImages ?? defaults.keepRecentImages;
  const maxImageBytes = options.maxImageBytes ?? defaults.maxImageBytes;
  return {
    name: CONTEXT_IMAGE_BUDGET_EXTENSION_NAME,
    hidden: true,
    factory: (pi) => {
      pi.on("context", (event) => {
        const messages = pruneOldImageBlocks(event.messages, keepRecentImages, maxImageBytes);
        return messages === event.messages ? undefined : { messages };
      });
    },
  };
}
