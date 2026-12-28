import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { basename, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";

const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_PENDING = 64;
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_TIMEOUT_MS = 20_000;
const EOF_GRACE_MS = 500;
const TERM_GRACE_MS = 1_000;
const BRIDGE_COMMAND = "pi-web-internal";
const BRIDGE_FILENAME = "pi-web-bolt-bridge.mjs";
const SESSION_REPLACEMENT_COMMANDS = new Set(["new_session", "switch_session", "fork", "clone"]);

type RpcEvent = { type: string; [key: string]: unknown };
type Fields = Record<string, unknown>;
type Options = {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  onEvent: (event: RpcEvent) => void;
  onExit: (error: Error) => void;
};
type Pending = {
  command: string;
  action?: string;
  sent?: boolean;
  handled?: boolean;
  reply?: Fields;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function object(value: unknown): Fields | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

export class BoltPromptOutcomeUnknown extends Error {
  constructor(cause: Error) {
    super("Pi-Bolt did not confirm whether it accepted the prompt. Check the session before resending.", { cause });
    this.name = "BoltPromptOutcomeUnknown";
  }
}

export function isBoltPromptOutcomeUnknown(error: unknown): boolean {
  return error instanceof Error && error.name === "BoltPromptOutcomeUnknown";
}

function unanswered(pending: Pending, error: Error): Error {
  return pending.sent && pending.command === "prompt" && pending.action === undefined
    ? new BoltPromptOutcomeUnknown(error) : error;
}

function timeout(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) throw new Error("Invalid Pi-Bolt RPC timeout");
  return value;
}

function explicitBridgePath(args: string[], cwd: string): string | undefined {
  const paths = new Set<string>();
  for (let i = 0; i < args.length && args[i] !== "--"; i += 1) {
    if (args[i] !== "--extension" && args[i] !== "-e") continue;
    const path = args[++i];
    if (path && basename(path) === BRIDGE_FILENAME) paths.add(resolve(cwd, path));
  }
  return paths.size === 1 ? paths.values().next().value : undefined;
}

/** Split on LF bytes, not JS line separators. Hold at most one bounded partial frame. */
class JsonlReader {
  private buffer?: Buffer;
  private length = 0;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  reset(): void {
    this.buffer = undefined;
    this.length = 0;
  }

  read(chunk: Buffer, accept: (frame: Fields) => boolean): void {
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(0x0a, start);
      const end = lf === -1 ? chunk.length : lf;
      const bytes = end - start;
      const length = this.length + bytes;
      if (length > MAX_FRAME_BYTES) throw new Error("frame exceeds the byte limit");
      if (lf === -1 || this.length > 0) {
        if (bytes > 0) {
          if (!this.buffer || this.buffer.length < length) {
            const next = Buffer.allocUnsafe(Math.min(MAX_FRAME_BYTES, Math.max(length, (this.buffer?.length ?? 0) * 2, 4096)));
            this.buffer?.copy(next, 0, 0, this.length);
            this.buffer = next;
          }
          chunk.copy(this.buffer, this.length, start, end);
          this.length = length;
        }
        if (lf === -1) return;
      }
      let line = this.buffer ? this.buffer.subarray(0, this.length) : chunk.subarray(start, end);
      this.reset();
      if (line.at(-1) === 0x0d) line = line.subarray(0, -1);
      if (line.length > 0) {
        let frame: Fields | undefined;
        try {
          frame = object(JSON.parse(this.decoder.decode(line)));
        } catch {
          // Parse errors can quote bytes from the child. Never surface the source line.
          throw new Error("invalid JSON or UTF-8");
        }
        if (!frame) throw new Error("expected a JSON object");
        if (!accept(frame)) return;
      }
      start = end + 1;
    }
  }
}

/** Transport for one POSIX CLI worker. stdout is stock RPC; fd 3 carries only host bridge replies. */
export class BoltRpcProcess {
  readonly closed: Promise<void>;
  private resolveClosed!: () => void;
  private readonly child: ChildProcess;
  private readonly input: Writable;
  private readonly output: Readable;
  private readonly diagnostics: Readable;
  private readonly bridgeOutput: Readable;
  private readonly rpcReader = new JsonlReader();
  private readonly bridgeReader = new JsonlReader();
  private readonly pending = new Map<string, Pending>();
  private readonly bridgePath?: string;
  private readonly token = randomBytes(32).toString("hex");
  private sequence = 0;
  private bridgeCalls = 0;
  private replacing = false;
  private stopped?: Error;
  private finished = false;
  private termTimer?: ReturnType<typeof setTimeout>;
  private killTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: Options) {
    this.closed = new Promise<void>((resolvePromise) => { this.resolveClosed = resolvePromise; });
    this.bridgePath = explicitBridgePath(options.args, options.cwd);
    this.child = spawn(options.executable, options.args, {
      cwd: options.cwd,
      env: { ...options.env, PI_WEB_BOLT_BRIDGE_TOKEN: this.token },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      shell: false,
      detached: true,
    });
    this.input = this.child.stdin!;
    this.output = this.child.stdout!;
    this.diagnostics = this.child.stderr!;
    this.bridgeOutput = this.child.stdio[3] as Readable;
    this.child.on("error", () => {
      if (this.child.pid === undefined) this.finish(new Error("Could not start the Pi-Bolt worker"));
      else this.fail(new Error("Pi-Bolt worker process error"));
    });
    this.child.once("exit", (code, signal) => {
      this.finish(new Error(`Pi-Bolt worker exited (${signal ?? `code ${code ?? "unknown"}`})`));
    });
    this.input.on("error", () => this.fail(new Error("Pi-Bolt RPC stdin failed")));
    this.readOutput(this.output, this.rpcReader, "stdout", (frame) => this.receiveRpc(frame));
    this.readOutput(this.bridgeOutput, this.bridgeReader, "bridge", (frame) => this.receiveBridge(frame));
    this.diagnostics.on("error", () => {});
    this.diagnostics.resume(); // Do not collect or surface stderr, which may contain credentials.
  }

  async request(type: string, fields: Fields = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<unknown> {
    if (type === "extension_ui_response") throw new Error("Use respondToUi for Pi-Bolt UI responses");
    if ((type === "prompt" || type === "steer" || type === "follow_up") && typeof fields.message === "string"
      && /^\/pi-web-internal(?:\s|$)/.test(fields.message.trimStart())) {
      throw new Error("Reserved Pi Web command");
    }
    if (!SESSION_REPLACEMENT_COMMANDS.has(type)) return this.send(type, fields, timeout(timeoutMs));
    if (this.bridgeCalls > 0 || this.replacing) throw new Error("Pi-Bolt is busy with a session operation");
    this.replacing = true;
    try {
      return await this.send(type, fields, timeout(timeoutMs));
    } finally {
      this.replacing = false;
    }
  }

  async bridge(action: string, fields: Fields = {}, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<unknown> {
    const path = this.bridgePath;
    if (!path) throw new Error("Pi-Bolt has no explicitly loaded Pi Web bridge");
    const deadline = performance.now() + timeout(timeoutMs);
    if (this.replacing || (action === "reload" && this.bridgeCalls > 0)) {
      throw new Error("Pi-Bolt is busy with a session operation");
    }
    this.bridgeCalls += 1;
    if (action === "reload") this.replacing = true;
    try {
      // A missing extension command can fall through as an ordinary model prompt.
      // Check both registration and origin before sending any private command.
      const result = object(await this.send("get_commands", {}, timeoutMs));
      const commands = result?.commands;
      if (!Array.isArray(commands) || !commands.some((value: unknown) => {
        const command = object(value);
        const sourcePath = object(command?.sourceInfo)?.path;
        return command?.name === BRIDGE_COMMAND && command.source === "extension"
          && typeof sourcePath === "string" && resolve(this.options.cwd, sourcePath) === path;
      })) {
        throw new Error("Pi-Bolt did not register the trusted Pi Web bridge");
      }
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw new Error("Pi-Bolt bridge verification timed out");
      return await this.send("prompt", fields, remaining, action);
    } finally {
      this.bridgeCalls -= 1;
      if (action === "reload") this.replacing = false;
    }
  }

  respondToUi(fields: Fields): void {
    if (typeof fields.id !== "string" || fields.id.length === 0) throw new Error("Missing Pi-Bolt UI request ID");
    this.write({ ...fields, type: "extension_ui_response" });
  }

  close(): Promise<void> {
    if (!this.stopped) {
      this.stop(new Error("Pi-Bolt worker is closing"));
      this.input.end(); // Stock RPC disposes its runtime on stdin EOF.
      this.termTimer = setTimeout(() => this.signal("SIGTERM"), EOF_GRACE_MS);
      this.killTimer = setTimeout(() => this.signal("SIGKILL"), EOF_GRACE_MS + TERM_GRACE_MS);
      this.termTimer.unref();
      this.killTimer.unref();
    }
    return this.closed;
  }

  kill(): void {
    this.fail(new Error("Pi-Bolt worker was killed"));
  }

  private send(command: string, fields: Fields, timeoutMs: number, action?: string): Promise<unknown> {
    return new Promise((resolvePromise, reject) => {
      if (this.stopped) throw this.stopped;
      if (this.pending.size >= MAX_PENDING) throw new Error("Too many pending Pi-Bolt RPC requests");
      const id = String(++this.sequence);
      let payload: Fields;
      try {
        payload = action === undefined ? { ...fields, type: command, id } : {
          type: "prompt", id,
          message: `/${BRIDGE_COMMAND} ${this.token} ${id} ${JSON.stringify({ ...fields, action })}`,
        };
      } catch {
        throw new Error("Could not encode Pi-Bolt RPC request");
      }
      const timer = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        const error = new Error(`Pi-Bolt ${action === undefined ? "RPC request" : "bridge request"} timed out`);
        const result = unanswered(pending, error);
        this.settle(id, result);
        // No command may race an unacknowledged prompt or a changing command table.
        if (result !== error || action === "reload" || SESSION_REPLACEMENT_COMMANDS.has(command)) this.fail(error);
      }, timeoutMs);
      timer.unref();
      const pending: Pending = { command, action, resolve: resolvePromise, reject, timer };
      this.pending.set(id, pending);
      try {
        this.write(payload);
        pending.sent = true;
      } catch (error) {
        this.settle(id, error instanceof Error ? error : new Error("Could not write Pi-Bolt RPC request"));
      }
    });
  }

  private write(payload: Fields): void {
    if (this.stopped) throw this.stopped;
    // Node stops accepting new messages from us as soon as its high-water mark
    // is reached. The only queued bytes are its own buffer plus one capped frame.
    if (this.input.writableNeedDrain) throw new Error("Pi-Bolt RPC input is backpressured");
    let json: string;
    try {
      json = JSON.stringify(payload);
    } catch {
      throw new Error("Could not encode Pi-Bolt RPC request");
    }
    if (Buffer.byteLength(json) > MAX_FRAME_BYTES) throw new Error("Pi-Bolt RPC request exceeds the byte limit");
    this.input.write(`${json}\n`);
  }

  private readOutput(stream: Readable, reader: JsonlReader, name: string, receive: (frame: Fields) => void): void {
    stream.on("data", (chunk: Buffer) => {
      if (this.finished) return;
      try {
        reader.read(chunk, (frame) => { receive(frame); return !this.finished && !stream.destroyed; });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "invalid frame";
        this.fail(new Error(`Pi-Bolt ${name} protocol error: ${reason}`));
      }
    });
    stream.on("error", () => this.fail(new Error(`Pi-Bolt ${name} pipe failed`)));
    stream.on("end", () => {
      if (!this.stopped) this.fail(new Error(`Pi-Bolt ${name} pipe closed`));
    });
  }

  private receiveRpc(frame: Fields): void {
    if (typeof frame.type !== "string" || !frame.type) throw new Error("missing RPC frame type");
    if (frame.type !== "response") {
      try { this.options.onEvent(frame as RpcEvent); } catch { /* A consumer cannot interrupt framing. */ }
      return;
    }
    const { id, command, success } = frame;
    if (typeof id !== "string" || typeof command !== "string" || typeof success !== "boolean") {
      throw new Error("invalid RPC response");
    }
    const pending = this.pending.get(id);
    if (!pending) return; // Late response after timeout (or a duplicate already consumed).
    if (command !== pending.command) throw new Error("RPC response command does not match its request");
    if (pending.action === undefined) {
      this.settle(id, success ? undefined : this.remoteError(frame, "Pi-Bolt RPC request failed"), frame.data);
    } else if (!success) {
      this.settle(id, new Error("Pi-Bolt rejected the private bridge command"));
    } else {
      if (object(frame.data)?.disposition !== "handled") throw new Error("private command was not handled by the bridge");
      pending.handled = true;
      this.resolveBridge(id, pending);
    }
  }

  private receiveBridge(frame: Fields): void {
    const { id, success } = frame;
    if (typeof id !== "string" || typeof success !== "boolean") throw new Error("invalid bridge response");
    const pending = this.pending.get(id);
    if (!pending) return;
    if (pending.action === undefined || pending.reply) throw new Error("unexpected bridge response");
    pending.reply = frame;
    this.resolveBridge(id, pending);
  }

  private resolveBridge(id: string, pending: Pending): void {
    const reply = pending.reply;
    if (!pending.handled || !reply) return;
    this.settle(id, reply.success === true ? undefined : this.remoteError(reply, "Pi-Bolt bridge request failed"), reply.data);
  }

  private remoteError(frame: Fields, fallback: string): Error {
    const message = typeof frame.error === "string" && frame.error ? frame.error : fallback;
    return new Error(message.replaceAll(this.token, "[redacted]").slice(0, 2048));
  }

  private settle(id: string, error?: Error, data?: unknown): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(data);
  }

  private stop(error: Error): void {
    this.stopped ??= error;
    for (const [id, pending] of this.pending) this.settle(id, unanswered(pending, this.stopped));
  }

  private fail(error: Error): void {
    if (this.finished) return;
    this.stop(error);
    this.signal("SIGKILL");
    this.destroyPipes();
  }

  private signal(signal: NodeJS.Signals): void {
    if (this.finished || this.child.pid === undefined) return;
    try {
      // A detached POSIX child leads its own process group. Kill its attached
      // subprocesses as well, without signalling the web host's process group.
      process.kill(-this.child.pid, signal);
    } catch {
      try { this.child.kill(signal); } catch { /* The worker may have already exited. */ }
    }
  }

  private destroyPipes(): void {
    this.input.destroy();
    this.output.destroy();
    this.bridgeOutput.destroy();
    this.diagnostics.destroy();
    this.rpcReader.reset();
    this.bridgeReader.reset();
  }

  private finish(error: Error): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.termTimer);
    clearTimeout(this.killTimer);
    this.stop(error);
    // Descendants may have inherited a pipe. The session owner is gone; don't
    // wait indefinitely for 'close' on unrelated inherited descriptors.
    this.destroyPipes();
    this.resolveClosed();
    try { this.options.onExit(this.stopped!); } catch { /* Closure must always settle. */ }
  }
}
