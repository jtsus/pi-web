import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { BoltRpcProcess } from "./bolt-rpc-process";
import { isBlockingExtensionUiRequest } from "./extension-ui-queue";
import { validateAgentImages } from "./image-attachments";
import { sanitizeProjectCommandEnvironment } from "./project-command-env";
import { clearActiveRun, recordActiveRun } from "./run-journal";
import { cacheSessionPath, catalogFirstMessage, invalidateSessionListCache } from "./session-reader";
import { copySessionAtEntry } from "./session-fork";
import { rememberSessionCursor, sessionFileStamp } from "./session-cursor";
import { hasActiveSessionLivenessProvider } from "./session-liveness";
import { isNestedToolExecutionEvent, type AgentEventLike } from "./agent-event-wire";
import type { AgentSessionLike } from "./pi-types";
import type { ExtensionUiRequest, SessionInfo } from "./types";

const BRIDGE_COMMAND = "/pi-web-internal";
const COMMAND_TIMEOUT_MS = 20_000;
const LONG_COMMAND_TIMEOUT_MS = 15 * 60_000;
const MAX_RECONNECT_CHARS = 256 * 1024;
const MAX_REPLAY_TOOLS = 64;
export const BOLT_BACKEND_TYPE = "pi-web:session-backend";

type CustomMessage = AgentSessionLike["sendCustomMessage"];
type BoltState = {
  sessionId: string;
  sessionFile: string;
  sessionName?: string;
  model?: { id: string; provider: string };
  thinkingLevel?: string;
  isStreaming?: boolean;
  isCompacting?: boolean;
  pendingMessageCount?: number;
  autoCompactionEnabled?: boolean;
};
type BridgeInfo = {
  version: number;
  leafId: string | null;
  systemPrompt?: string;
  contextUsage?: unknown;
  tools?: unknown[];
  totalActiveMs?: number;
};
type BoltOptions = {
  executable: string;
  agentDir: string;
  cwd: string;
  sessionFile: string;
  expectedSessionId?: string;
  initialModel?: BoltState["model"];
  thinkingLevel?: string;
  toolNames?: readonly string[];
  writeToolSelection?: boolean;
  restoreTargetId?: string;
  idleTimeoutMs: number;
  onComplete(sessionId: string, name?: string): void;
};
type StreamingSnapshot = Record<string, unknown> & { content: Array<Record<string, unknown>> };
type PendingDialog = { event: AgentEventLike; timer?: ReturnType<typeof setTimeout> };

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** A Pi-Bolt process owns the complete live session. The web process only keeps a display snapshot. */
export class BoltSession {
  readonly backend = "bolt";
  private readonly rpc: BoltRpcProcess;
  private readonly listeners = new Set<(event: AgentEventLike) => void>();
  private readonly pendingDialogs = new Map<string, PendingDialog>();
  private readonly toolReplay = new Map<string, AgentEventLike>();
  private snapshot: StreamingSnapshot | undefined;
  private snapshotChars = 0;
  private bootState: BoltState | undefined;
  private runActive = false;
  private runningWork = 0;
  private commandsInFlight = 0;
  private replacing = false;
  private startingPrompt = false;
  private nextTurnMessage = false;
  private closing = false;
  private ended = false;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private journaled = false;
  private autoRetryEnabled: boolean | undefined;
  private leafOverride: string | null | undefined;
  private branchTarget: string | undefined;
  private savedFingerprint: string | undefined;
  private firstMessage?: string;
  private readonly created = new Date().toISOString();
  private queuedMessages: { steering: string[]; followUp: string[] } = { steering: [], followUp: [] };
  private onDestroyCallback?: () => void;
  lastUsedAt = Date.now();

  private constructor(private readonly options: BoltOptions) {
    const chatOnly = options.toolNames?.length === 0;
    // The CLI's automatic extensions (including MCP) would bypass the web
    // host's transport, trust and tool policies. Only load our bridge here.
    const args = ["--mode", "rpc", "--no-approve", "--no-extensions", "--no-mcp", "--no-themes",
      "--extension", join(process.cwd(), "bin", "pi-web-bolt-bridge.mjs")];
    if (options.sessionFile) args.push("--session", resolve(options.sessionFile));
    if (chatOnly) args.push("--no-tools", "--no-skills", "--no-prompt-templates", "--system-prompt", " ", "--append-system-prompt", " ");
    else if (options.toolNames) args.push("--tools", options.toolNames.join(","));
    if (options.initialModel) args.push("--provider", options.initialModel.provider, "--model", options.initialModel.id);
    if (options.thinkingLevel) args.push("--thinking", options.thinkingLevel);

    const env = sanitizeProjectCommandEnvironment(process.env);
    delete env.NODE_OPTIONS;
    env.PI_CODING_AGENT_DIR = options.agentDir;
    env.PI_WEB_BOLT_CHAT_ONLY = chatOnly ? "1" : "0";
    this.rpc = new BoltRpcProcess({
      executable: options.executable,
      args,
      cwd: options.cwd,
      env,
      onEvent: (event) => this.acceptEvent(event),
      onExit: (error) => this.workerExited(error),
    });
  }

  static async open(options: BoltOptions): Promise<BoltSession> {
    const session = new BoltSession(options);
    try {
      // Confirm the trusted bridge loaded before sending any private prompt command.
      const result = object(await session.rpc.request("get_commands", {}, COMMAND_TIMEOUT_MS));
      const commands = Array.isArray(result?.commands) ? result.commands : [];
      if (!commands.some((command: unknown) => object(command)?.name === BRIDGE_COMMAND.slice(1))) {
        throw new Error("Pi-Bolt did not load the Pi Web bridge. Check the binary and its Pi version.");
      }
      const state = await session.readState();
      await session.inspect(false);
      if (options.expectedSessionId && state.sessionId !== options.expectedSessionId) {
        throw new Error("Pi-Bolt opened a different session than requested");
      }
      if (options.sessionFile && resolve(state.sessionFile) !== resolve(options.sessionFile)) {
        throw new Error("Pi-Bolt opened a different session file than requested");
      }
      if (options.initialModel && (state.model?.id !== options.initialModel.id || state.model.provider !== options.initialModel.provider)) {
        throw new Error(`Pi-Bolt could not select ${options.initialModel.provider}/${options.initialModel.id}`);
      }
      if (!options.sessionFile) await session.rpc.bridge("mark_backend");
      if (options.toolNames !== undefined) {
        if (options.writeToolSelection) await session.rpc.bridge("select_tools", { toolNames: options.toolNames });
        await session.rpc.bridge("apply_tools", { toolNames: options.toolNames });
      }
      if (options.restoreTargetId) await session.navigate(options.restoreTargetId);
      session.savedFingerprint = sessionFileStamp(state.sessionFile);
      session.resetIdleTimer();
      return session;
    } catch (error) {
      await session.shutdown();
      throw error;
    }
  }

  get sessionId(): string { return this.bootState?.sessionId ?? ""; }
  get sessionFile(): string { return this.bootState?.sessionFile ?? ""; }
  get cwd(): string { return this.options.cwd; }
  get isStreaming(): boolean { return this.runActive; }
  get streamingMessage(): unknown { return this.snapshot; }
  get leafIdOnDisk(): string | null | undefined {
    return this.leafOverride !== undefined && sessionFileStamp(this.sessionFile) === this.savedFingerprint
      ? this.leafOverride : undefined;
  }

  isAlive(): boolean { return !this.closing && !this.ended; }
  isChatOnly(): boolean { return this.options.toolNames?.length === 0; }
  isRunning(): boolean { return !this.ended && (this.runActive || this.runningWork > 0); }
  isAwaitingInput(): boolean { return this.isRunning() && this.pendingDialogs.size > 0; }
  hasSuppressedCompletionNotifications(): boolean { return false; }
  async waitUntilReady(): Promise<void> { /* The process has already answered the startup checks. */ }

  canEvictIdle(): boolean {
    return this.isAlive() && Boolean(this.sessionFile && this.savedFingerprint) && !this.hasIdleProtection();
  }

  private hasIdleProtection(inFlight = this.commandsInFlight): boolean {
    return this.isRunning() || this.replacing || inFlight > 0 || this.pendingDialogs.size > 0
      || this.nextTurnMessage || this.queuedMessages.steering.length > 0 || this.queuedMessages.followUp.length > 0
      || hasActiveSessionLivenessProvider(this);
  }

  evictIdle(): void {
    if (!this.canEvictIdle()) return;
    this.rememberCursor();
    void this.shutdown();
  }

  private rememberCursor(): void {
    const leafId = this.leafIdOnDisk;
    if (leafId !== undefined) rememberSessionCursor(this.sessionId, this.sessionFile, leafId, this.branchTarget);
  }

  evictIfDiskAhead(): boolean {
    if (!this.canEvictIdle() || sessionFileStamp(this.sessionFile) === this.savedFingerprint) return false;
    void this.shutdown();
    invalidateSessionListCache();
    return true;
  }

  onEvent(listener: (event: AgentEventLike) => void): () => void {
    this.listeners.add(listener);
    for (const { event } of this.pendingDialogs.values()) listener(event);
    for (const event of this.toolReplay.values()) listener(event);
    return () => this.listeners.delete(listener);
  }

  onDestroy(callback: () => void): void { this.onDestroyCallback = callback; }

  waitUntilDisposed(timeoutMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      this.rpc.closed.then(() => true),
      new Promise<false>((resolveTimer) => { timer = setTimeout(() => resolveTimer(false), timeoutMs); timer.unref(); }),
    ]).finally(() => clearTimeout(timer));
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    clearTimeout(this.idleTimer);
    await this.rpc.close();
  }

  destroy(): void {
    this.closing = true;
    clearTimeout(this.idleTimer);
    this.rpc.kill();
  }

  getTransientInfo(includeTransient: boolean): SessionInfo | undefined {
    if (!this.isAlive() || existsSync(this.sessionFile) || (!includeTransient && (!this.isRunning() || !this.firstMessage))) return;
    return {
      path: this.sessionFile, id: this.sessionId, cwd: this.cwd, name: this.bootState?.sessionName,
      created: this.created, modified: this.created, messageCount: this.firstMessage ? 1 : 0,
      firstMessage: this.firstMessage || "(no messages)", transient: true,
    };
  }

  /** Tool allowlists are fixed at process startup. Record the pin before replacing the runtime. */
  async closeForToolSelection(toolNames: string[] | undefined): Promise<{ model?: BoltState["model"]; thinkingLevel?: string }> {
    if (!this.isAlive() || this.hasIdleProtection()) {
      throw new Error("Cannot change tools while the session is busy");
    }
    this.replacing = true;
    try {
      const { model, thinkingLevel } = await this.readState();
      if (existsSync(this.sessionFile)) await this.rpc.bridge("select_tools", { toolNames: toolNames ?? null });
      await this.shutdown();
      return { model, thinkingLevel };
    } finally {
      this.replacing = false;
    }
  }

  sendCustomMessage: CustomMessage = async (message, options) => {
    if (!this.isAlive() || this.replacing) throw new Error("Pi-Bolt session is closing");
    this.commandsInFlight += 1;
    this.touch();
    try {
      await this.rpc.bridge("send_custom", { message, options });
      if (options?.deliverAs === "nextTurn") this.nextTurnMessage = true;
      this.savedFingerprint = sessionFileStamp(this.sessionFile);
    } finally {
      this.commandsInFlight -= 1;
      this.resetIdleTimer();
    }
  };

  async send(command: Record<string, unknown>): Promise<unknown> {
    if (!this.isAlive() || this.replacing) throw new Error("Pi-Bolt session is closing");
    const type = command.type;
    const mutates = type === "prompt" || type === "compact" || type === "bash";
    const reads = ["get_state", "get_tools", "get_commands", "get_session_stats", "get_last_assistant_text"].includes(String(type));
    if (type === "bash" && this.isRunning()) throw new Error("Cannot run a shell command while the session is busy");
    if (type === "prompt" && (this.bashRunning || this.startingPrompt)) {
      throw new Error("This session is starting another prompt or running a shell command");
    }
    if (type === "prompt" || type === "steer" || type === "follow_up") {
      const error = validateAgentImages(command.images);
      if (error) throw new Error(error);
      if (typeof command.message !== "string") throw new Error("message must be a string");
      if (/^\/pi-web-internal(?:\s|$)/.test(command.message.trimStart())) throw new Error("Reserved Pi Web command");
    }
    if (type === "prompt" && !existsSync(this.cwd)) throw new Error(`Directory does not exist: ${this.cwd}`);
    if (!reads) this.touch();
    this.commandsInFlight += 1;
    if (mutates) this.runningWork += 1;
    try {
      switch (type) {
        case "ensure_session": return null;
        case "get_state": {
          const includePrompt = command.includeSystemPrompt !== false;
          const [state, info] = await Promise.all([this.readState(), this.inspect(includePrompt)]);
          return { ...state, model: state.model ? { id: state.model.id, provider: state.model.provider } : undefined,
            isPromptRunning: this.runActive || this.runningWork > 0, isBashRunning: this.bashRunning,
            queuedMessages: this.queuedMessages, autoRetryEnabled: this.autoRetryEnabled,
            contextUsage: info.contextUsage ?? null, totalActiveMs: info.totalActiveMs,
            ...(includePrompt ? { systemPrompt: info.systemPrompt ?? "" } : {}),
            extensionStatuses: [], extensionWidgets: [] };
        }
        case "get_tools": return (await this.inspect(false, true)).tools ?? [];
        case "get_commands": {
          const result = object(await this.rpc.request(type));
          return { commands: (Array.isArray(result?.commands) ? result.commands : []).filter(
            (command: unknown) => object(command)?.name !== BRIDGE_COMMAND.slice(1),
          ) };
        }
        case "prompt": {
          this.startingPrompt = true;
          try {
            const disposition = object(await this.rpc.request(type, {
              message: command.message, images: command.images, streamingBehavior: command.streamingBehavior,
            }, COMMAND_TIMEOUT_MS))?.disposition;
            if (disposition === "handled" && !this.runActive && !command.streamingBehavior) this.emit({ type: "prompt_done" });
            return null;
          } finally {
            this.startingPrompt = false;
          }
        }
        case "steer":
        case "follow_up":
          await this.rpc.request(type, { message: command.message, images: command.images });
          return null;
        case "navigate_tree": {
          if (this.isRunning()) throw new Error("Cannot navigate while the session is running");
          if (typeof command.targetId !== "string") throw new Error("Invalid branch entry id");
          return await this.navigate(command.targetId);
        }
        case "fork":
        case "fork_branch":
        case "clone": {
          if (this.bashRunning || (type === "clone" && this.isRunning())) throw new Error("Cannot copy a busy session");
          const entryId = type === "clone" ? command.leafId ?? this.leafIdOnDisk : command.entryId;
          if (type !== "clone" && typeof entryId !== "string") throw new Error("Invalid branch entry id");
          const copy = copySessionAtEntry(this.sessionFile, type, typeof entryId === "string" || entryId === null ? entryId : undefined);
          if (!copy) return { cancelled: true };
          cacheSessionPath(copy.sessionId, copy.path);
          invalidateSessionListCache();
          if (type !== "fork_branch" && !this.hasIdleProtection(this.commandsInFlight - 1)) {
            this.rememberCursor();
            void this.shutdown();
          }
          return { cancelled: false, newSessionId: copy.sessionId };
        }
        case "reload":
          if (this.isRunning()) throw new Error("Wait for the current response to finish before reloading.");
          await this.rpc.bridge("reload", {}, COMMAND_TIMEOUT_MS);
          if (this.options.toolNames) await this.rpc.bridge("apply_tools", { toolNames: this.options.toolNames });
          return { success: true };
        case "extension_ui_response": {
          const id = command.id;
          if (typeof id !== "string" || !this.pendingDialogs.has(id)) return null;
          this.rpc.respondToUi({ id, ...(command.cancelled === true ? { cancelled: true }
            : { value: command.value, confirmed: command.confirmed }) });
          this.dropDialog(id);
          return null;
        }
        case "abort":
        case "abort_compaction":
          for (const id of this.pendingDialogs.keys()) {
            this.rpc.respondToUi({ id, cancelled: true });
            this.dropDialog(id);
          }
          try {
            await this.rpc.request("abort", {}, COMMAND_TIMEOUT_MS);
          } catch (error) {
            if (this.journaled) clearActiveRun(this.sessionId, { agentDir: this.options.agentDir });
            this.journaled = false;
            this.rpc.kill();
            throw error;
          }
          return null;
        case "bash": {
          this.bashRunning = true;
          try {
            return await this.rpc.request(type, { command: command.command, excludeFromContext: command.excludeFromContext }, LONG_COMMAND_TIMEOUT_MS);
          } finally { this.bashRunning = false; }
        }
        case "compact": return await this.rpc.request(type, { customInstructions: command.customInstructions }, LONG_COMMAND_TIMEOUT_MS);
        case "set_model": {
          const model = object(await this.rpc.request(type, { provider: command.provider, modelId: command.modelId }));
          invalidateSessionListCache();
          return { id: model?.id, provider: model?.provider };
        }
        case "set_session_name":
          await this.rpc.request(type, { name: command.name });
          invalidateSessionListCache();
          return null;
        case "set_thinking_level":
          await this.rpc.request(type, { level: command.level });
          invalidateSessionListCache();
          return null;
        case "set_auto_retry":
          await this.rpc.request(type, { enabled: command.enabled });
          if (typeof command.enabled === "boolean") this.autoRetryEnabled = command.enabled;
          return null;
        case "set_auto_compaction": return await this.rpc.request(type, { enabled: command.enabled });
        case "get_session_stats": return { ...object(await this.rpc.request(type)), sessionName: this.bootState?.sessionName };
        case "get_last_assistant_text":
        case "clear_queue":
        case "abort_bash": return await this.rpc.request(type);
        default: throw new Error(`Unsupported Pi-Bolt command: ${String(type)}`);
      }
    } finally {
      if (mutates) this.runningWork -= 1;
      this.commandsInFlight -= 1;
      if (!reads) {
        this.savedFingerprint = sessionFileStamp(this.sessionFile);
        this.resetIdleTimer();
      }
    }
  }

  private bashRunning = false;

  private async readState(): Promise<BoltState> {
    const state = object(await this.rpc.request("get_state"));
    if (typeof state?.sessionId !== "string" || !state.sessionId || typeof state.sessionFile !== "string" || !isAbsolute(state.sessionFile)) {
      throw new Error("Pi-Bolt did not return a persistent session identity");
    }
    if (this.bootState && (state.sessionId !== this.sessionId || state.sessionFile !== this.sessionFile)) {
      this.destroy();
      throw new Error("Pi-Bolt changed the session it owns");
    }
    this.bootState = state as BoltState;
    return this.bootState;
  }

  private async inspect(includeSystemPrompt: boolean, includeTools = false): Promise<BridgeInfo> {
    const info = object(await this.rpc.bridge("inspect", { includeSystemPrompt, includeTools }));
    if (info?.version !== 1 || (info.leafId !== null && typeof info.leafId !== "string")) {
      throw new Error("Pi-Bolt returned an incompatible Pi Web bridge response");
    }
    return info as BridgeInfo;
  }

  private async navigate(targetId: string): Promise<{ cancelled: boolean; editorText?: string }> {
    const result = object(await this.rpc.bridge("navigate", { targetId }));
    if (result?.cancelled !== true && (typeof result?.leafId === "string" || result?.leafId === null)) {
      this.leafOverride = result.leafId;
      this.branchTarget = targetId;
    }
    return { cancelled: result?.cancelled === true, ...(typeof result?.editorText === "string" ? { editorText: result.editorText } : {}) };
  }

  private touch(): void {
    this.lastUsedAt = Date.now();
    this.resetIdleTimer();
  }

  private resetIdleTimer(): void {
    clearTimeout(this.idleTimer);
    if (!this.isAlive() || this.options.idleTimeoutMs === 0) return;
    this.idleTimer = setTimeout(() => {
      // An explicitly prepared, empty composer has no JSONL to reopen. Keep
      // it through the pressure sweep, but let a genuinely idle one expire.
      if (this.sessionFile && !this.savedFingerprint && !this.firstMessage && !this.hasIdleProtection()) {
        void this.shutdown();
        return;
      }
      if (this.canEvictIdle()) this.evictIdle();
      else this.resetIdleTimer();
    }, this.options.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private emit(event: AgentEventLike): void {
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* One broken observer cannot stop the worker. */ }
    }
  }

  private dropDialog(id: string): void {
    clearTimeout(this.pendingDialogs.get(id)?.timer);
    this.pendingDialogs.delete(id);
  }

  private acceptEvent(event: AgentEventLike): void {
    if (this.ended) return;
    const message = object(event.message);
    switch (event.type) {
      case "agent_start":
        this.runActive = true;
        this.nextTurnMessage = false;
        this.touch();
        this.journaled ||= recordActiveRun({ sessionId: this.sessionId, sessionFile: this.sessionFile, cwd: this.cwd, agentDir: this.options.agentDir }) !== null;
        break;
      case "agent_end":
        this.snapshot = undefined;
        this.toolReplay.clear();
        invalidateSessionListCache();
        break;
      case "agent_settled":
        this.runActive = false;
        this.savedFingerprint = sessionFileStamp(this.sessionFile);
        if (this.journaled) clearActiveRun(this.sessionId, { agentDir: this.options.agentDir });
        this.journaled = false;
        this.touch();
        this.emit(event);
        this.emit({ type: "prompt_done", ...(event.aborted === true ? { aborted: true } : {}) });
        if (!event.aborted && !this.closing) this.options.onComplete(this.sessionId, this.bootState?.sessionName);
        return;
      case "message_start":
        if (message?.role === "assistant") {
          this.snapshot = { ...message, content: [] };
          this.snapshotChars = 0;
        }
        break;
      case "message_update": this.updateSnapshot(object(event.assistantMessageEvent)); break;
      case "message_end":
        if (message?.role === "assistant") this.snapshot = undefined;
        if (message?.role === "user" && !this.firstMessage) {
          const text = typeof message.content === "string" ? message.content : Array.isArray(message.content)
            ? message.content.find((block: unknown) => object(block)?.type === "text")?.text : undefined;
          this.firstMessage = catalogFirstMessage(typeof text === "string" && text ? text : "(no messages)");
          invalidateSessionListCache();
        }
        if (message) this.leafOverride = undefined;
        break;
      case "queue_update":
        this.queuedMessages = {
          steering: Array.isArray(event.steering) ? event.steering.filter((m): m is string => typeof m === "string") : [],
          followUp: Array.isArray(event.followUp) ? event.followUp.filter((m): m is string => typeof m === "string") : [],
        };
        break;
      case "session_info_changed":
        if (this.bootState) this.bootState.sessionName = typeof event.name === "string" ? event.name : undefined;
        this.leafOverride = undefined;
        invalidateSessionListCache();
        break;
      case "entry_appended": this.leafOverride = undefined; break;
      case "extension_ui_request":
        if (typeof event.id === "string" && isBlockingExtensionUiRequest(event as unknown as ExtensionUiRequest)) {
          const id = event.id;
          const timeout = typeof event.timeout === "number" && event.timeout > 0 ? event.timeout : undefined;
          this.pendingDialogs.set(id, { event, ...(timeout ? { timer: setTimeout(() => this.dropDialog(id), timeout) } : {}) });
        }
        break;
      case "tool_execution_start":
      case "tool_execution_update": {
        const { toolCallId, toolName } = event;
        if (typeof toolCallId === "string" && !isNestedToolExecutionEvent(event)) {
          this.toolReplay.delete(toolCallId);
          if (this.toolReplay.size >= MAX_REPLAY_TOOLS) this.toolReplay.delete(this.toolReplay.keys().next().value!);
          // A reconnect needs the set of running calls, not their partial payloads.
          this.toolReplay.set(toolCallId, { type: "tool_execution_start", toolCallId, toolName });
        }
        break;
      }
      case "tool_execution_end":
        if (typeof event.toolCallId === "string") this.toolReplay.delete(event.toolCallId);
        break;
    }
    this.emit(event);
  }

  private updateSnapshot(update: Record<string, unknown> | undefined): void {
    if (!this.snapshot || !update || typeof update.contentIndex !== "number" || !Number.isInteger(update.contentIndex)
        || update.contentIndex < 0 || update.contentIndex >= 512) return;
    // Keep sequential, bounded display replays. Authoritative message_end repairs any clipped snapshot.
    const index = update.contentIndex;
    if (index > this.snapshot.content.length) return;
    const type = update.type;
    if (type === "toolcall_start" && typeof update.id === "string" && typeof update.toolName === "string") {
      this.snapshot.content[index] = { type: "toolCall", id: update.id, name: update.toolName, arguments: {} };
    } else if (type === "text_start" || type === "thinking_start") {
      const key = type === "text_start" ? "text" : "thinking";
      this.snapshot.content[index] = { type: key, [key]: "" };
    } else if (type === "text_delta" || type === "thinking_delta") {
      const key = type === "text_delta" ? "text" : "thinking";
      const block = this.snapshot.content[index];
      const delta = typeof update.delta === "string" ? update.delta.slice(0, MAX_RECONNECT_CHARS - this.snapshotChars) : "";
      if (block?.type === key && delta) {
        block[key] = `${block[key] ?? ""}${delta}`;
        this.snapshotChars += delta.length;
      }
    }
  }

  private workerExited(error: Error): void {
    this.ended = true;
    clearTimeout(this.idleTimer);
    for (const id of this.pendingDialogs.keys()) this.dropDialog(id);
    if (!this.closing && this.runActive) {
      // The browser sees this failed turn while the web host is still alive.
      // Leave journals only for host shutdown, where recovery owns the notice.
      if (this.journaled) clearActiveRun(this.sessionId, { agentDir: this.options.agentDir });
      this.journaled = false;
      this.emit({ type: "prompt_error", errorMessage: error.message });
      this.emit({ type: "prompt_done", aborted: true });
    }
    this.emit({ type: "session_shutdown" });
    this.listeners.clear();
    this.toolReplay.clear();
    this.snapshot = undefined;
    invalidateSessionListCache();
    this.onDestroyCallback?.();
  }
}

/** In particular, do not resolve a relative executable against a workspace that can contain arbitrary code. */
export function boltExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const executable = env.PI_WEB_BOLT_BIN?.trim() || "pi-bolt";
  if (executable !== "pi-bolt" && !isAbsolute(executable)) throw new Error("PI_WEB_BOLT_BIN must be an absolute path");
  return executable;
}

export function boltWorkingDirectory(cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  // A concrete operator-selected workspace keeps existing sessions and their
  // extension loadouts elsewhere on the SDK path.
  const workspace = env.PI_WEB_BOLT_WORKSPACE?.trim();
  if (env.PI_WEB_SESSION_BACKEND !== "bolt" || !workspace || !isAbsolute(workspace) || process.platform === "win32") return false;
  try {
    return realpathSync(cwd) === realpathSync(workspace);
  } catch {
    return false;
  }
}
