import { createWriteStream } from "node:fs";
import { pruneOldImageBlocks, resolveContextImageBudget } from "./pi-web-image-budget.mjs";

const BACKEND_TYPE = "pi-web:session-backend";
const TOOL_SELECTION_TYPE = "pi-web:tool-selection";
const stateKey = Symbol.for("pi-web.bolt-bridge");

// Pi can reload this file. Keep the local pipe and token inside the worker, and
// remove the token from the environment before starting any tools.
function getBridgeState() {
  if (globalThis[stateKey]) return globalThis[stateKey];
  const token = process.env.PI_WEB_BOLT_BRIDGE_TOKEN;
  delete process.env.PI_WEB_BOLT_BRIDGE_TOKEN;
  if (!token || !/^[0-9a-f]{64}$/.test(token)) throw new Error("Pi Web bridge requires a parent process");
  const output = createWriteStream("", { fd: 3, autoClose: false });
  output.on("error", () => {});
  return globalThis[stateKey] = { token, output };
}

function contextFilesPrompt(options) {
  return (options.contextFiles ?? []).map(({ content }) => content).join("\n\n");
}

function textContent(content) {
  if (typeof content === "string") return content.slice(0, 512 * 1024);
  let text = "";
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    text += `${text ? "\n" : ""}${block.text.slice(0, 512 * 1024 - text.length)}`;
    if (text.length >= 512 * 1024) break;
  }
  return text;
}

export default function bridge(pi) {
  const { token, output } = getBridgeState();
  const chatOnly = process.env.PI_WEB_BOLT_CHAT_ONLY === "1";
  const { keepRecentImages, maxImageBytes } = resolveContextImageBudget();
  pi.on("context", ({ messages }) => {
    const projected = pruneOldImageBlocks(messages, keepRecentImages, maxImageBytes);
    if (projected !== messages) return { messages: projected };
  });
  if (chatOnly) {
    pi.on("before_agent_start", (event) => ({ systemPrompt: contextFilesPrompt(event.systemPromptOptions) }));
  }

  pi.registerCommand("pi-web-internal", {
    handler: async (args, ctx) => {
      const match = /^([0-9a-f]{64}) (\d{1,16}) ([\s\S]+)$/.exec(args);
      if (!match || match[1] !== token) return;
      const [, , id, payload] = match;
      let response;
      try {
        const request = JSON.parse(payload);
        const data = await handle(request, ctx);
        response = { id, success: true, data };
      } catch (error) {
        response = { id, success: false, error: error instanceof Error ? error.message : "Pi Web bridge failed" };
      }
      await new Promise((resolve, reject) => {
        output.write(`${JSON.stringify(response)}\n`, (error) => error ? reject(error) : resolve());
      });
    },
  });

  async function handle(request, ctx) {
    const leafId = () => ctx.sessionManager.getLeafId();
    switch (request.action) {
      case "inspect": {
        const active = request.includeTools ? new Set(pi.getActiveTools()) : undefined;
        return {
          version: 1,
          leafId: leafId(),
          ...(request.includeSystemPrompt ? {
            systemPrompt: chatOnly ? contextFilesPrompt(ctx.getSystemPromptOptions()) : ctx.getSystemPrompt(),
          } : {}),
          contextUsage: ctx.getContextUsage(),
          ...(active ? {
            tools: pi.getAllTools().filter((tool) => tool.exposure !== "hidden")
              .map((tool) => ({ ...tool, active: active.has(tool.name) })),
          } : {}),
        };
      }
      case "mark_backend":
        pi.appendEntry(BACKEND_TYPE, { version: 1, backend: "bolt" });
        return;
      case "select_tools":
        if (request.toolNames === null) pi.appendEntry(TOOL_SELECTION_TYPE, { version: 1, cleared: true });
        else if (Array.isArray(request.toolNames) && request.toolNames.every((name) => typeof name === "string")) {
          pi.appendEntry(TOOL_SELECTION_TYPE, { version: 1, tools: request.toolNames });
        } else throw new Error("Invalid Pi Web tool selection");
        return;
      case "navigate": {
        if (typeof request.targetId !== "string") throw new Error("Invalid Pi Web branch target");
        const entry = ctx.sessionManager.getEntry(request.targetId);
        if (!entry) throw new Error("Branch entry not found");
        const oldLeaf = leafId();
        const activeTools = pi.getActiveTools();
        const { cancelled } = await ctx.navigateTree(request.targetId);
        if (!cancelled) pi.setActiveTools(activeTools);
        const editorText = oldLeaf === request.targetId || cancelled ? undefined
          : entry.type === "message" && entry.message.role === "user" ? textContent(entry.message.content)
          : entry.type === "custom_message" ? textContent(entry.content) : undefined;
        return { cancelled, leafId: leafId(), editorText };
      }
      case "send_custom":
        if (typeof request.message?.customType !== "string") throw new Error("Invalid Pi Web custom message");
        pi.sendMessage(request.message, request.options);
        return;
      case "reload":
        await ctx.reload();
        return;
      case "apply_tools":
        if (!Array.isArray(request.toolNames) || request.toolNames.some((name) => typeof name !== "string")) {
          throw new Error("Invalid Pi Web tool selection");
        }
        pi.setActiveTools(request.toolNames);
        return;
      default: throw new Error("Unknown Pi Web bridge action");
    }
  }
}
