import { readdir, readFile } from "node:fs/promises";
import { opendirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { readProcessStartTime } from "./run-journal";
import { readRegularFileText } from "./regular-file";

export const BACKGROUND_TASK_NOTIFICATION_TYPE = "background-task-notification";
export const BACKGROUND_TASK_DIR_NAME = ".pi/tasks";
const MAX_BACKGROUND_TASK_METADATA_BYTES = 512 * 1024;
const DEFAULT_INTERRUPTED_REASON = "an unexpected restart";
const PROCESS_REUSE_SLACK_MS = 2000;

const TASK_STATUSES = new Set(["running", "completed", "failed", "killed"]);

export type BackgroundTaskStatus = "running" | "completed" | "failed" | "killed";

export interface BackgroundTaskMetadata extends Record<string, unknown> {
  id: string;
  status: BackgroundTaskStatus;
  outputPath: string;
  name?: string;
  description?: string;
  command?: string;
  startTime?: number;
  endTime?: number;
  exitCode?: number;
  error?: string;
  notified?: boolean;
  notifyOnCompletion?: boolean;
  triggerOnCompletion?: boolean;
}

export interface BackgroundTaskOwner {
  id: string;
  path: string;
  cwd: string;
}

export interface RecoverableBackgroundTask {
  metadataPath: string;
  metadata: BackgroundTaskMetadata;
  owner: BackgroundTaskOwner;
}

export interface BackgroundTaskNotification {
  message: {
    customType: string;
    content: string;
    display: true;
    details: BackgroundTaskMetadata;
  };
  options: {
    deliverAs: "steer" | "followUp";
    triggerTurn: boolean;
  };
}

interface ParsedRuntimeDir {
  safeSessionId: string;
  pid: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Matches pi-background-tasks' runtime directory segment for a session id. */
export function sanitizeBackgroundTaskSessionId(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized || "session";
}

export function getBackgroundTaskRuntimeDir(cwd: string, sessionId: string, pid: number): string {
  return join(cwd, BACKGROUND_TASK_DIR_NAME, `${sanitizeBackgroundTaskSessionId(sessionId)}-${pid}`);
}

/** A same-process background task owns callbacks that would be lost on idle shutdown. */
export function hasUnsettledLocalBackgroundTasks(cwd: string, sessionId: string, pid = process.pid): boolean {
  if (!cwd || !sessionId) return false;
  const runtimePath = getBackgroundTaskRuntimeDir(cwd, sessionId, pid);
  try {
    const dir = opendirSync(runtimePath);
    try {
      for (let count = 0; count < 512; count++) {
        const file = dir.readSync();
        if (!file) return false;
        if (!file.isFile() || !file.name.endsWith(".json")) continue;
        const source = readRegularFileText(join(runtimePath, file.name), MAX_BACKGROUND_TASK_METADATA_BYTES);
        if (!source) continue;
        const task = parseBackgroundTaskMetadata(JSON.parse(source));
        if (task && (task.status === "running" || (task.notifyOnCompletion !== false && task.notified !== true))) return true;
      }
      return true; // Stop scanning a large directory without risking an active task.
    } finally {
      dir.closeSync();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

function parseRuntimeDir(name: string): ParsedRuntimeDir | null {
  const dash = name.lastIndexOf("-");
  if (dash <= 0) return null;
  const pidText = name.slice(dash + 1);
  if (!/^\d+$/.test(pidText)) return null;
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return { safeSessionId: name.slice(0, dash), pid };
}

export function parseBackgroundTaskMetadata(value: unknown): BackgroundTaskMetadata | null {
  if (!isRecord(value)) return null;
  if (typeof value.id !== "string" || !value.id) return null;
  if (typeof value.status !== "string" || !TASK_STATUSES.has(value.status)) return null;
  if (typeof value.outputPath !== "string" || !value.outputPath) return null;
  return value as BackgroundTaskMetadata;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function processStartTimeMs(pid: number): number | null {
  const ticks = readProcessStartTime(pid);
  if (!ticks) return null;
  const startTicks = Number(ticks);
  if (!Number.isFinite(startTicks)) return null;
  try {
    const uptimeSeconds = Number(readFileSync("/proc/uptime", "utf8").split(/\s+/)[0]);
    if (!Number.isFinite(uptimeSeconds)) return null;
    return Date.now() - (uptimeSeconds - startTicks / 100) * 1000;
  } catch {
    return null;
  }
}

function isTaskProcessAlive(pid: number, taskStartedAt: number | undefined): boolean {
  if (!isPidAlive(pid)) return false;
  if (typeof taskStartedAt !== "number" || !Number.isFinite(taskStartedAt)) return true;
  const processStartedAt = processStartTimeMs(pid);
  if (processStartedAt === null) return true;
  return processStartedAt <= taskStartedAt + PROCESS_REUSE_SLACK_MS;
}

export interface ListStaleBackgroundTasksOptions {
  isProcessAlive?: (pid: number, taskStartedAt: number | undefined) => boolean;
}

async function readTaskMetadata(path: string): Promise<BackgroundTaskMetadata | null> {
  try {
    const text = await readFile(path, "utf8");
    if (Buffer.byteLength(text) > MAX_BACKGROUND_TASK_METADATA_BYTES) return null;
    return parseBackgroundTaskMetadata(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Read task metadata left behind in each session's cwd. A task is stale when
 * its runtime directory belongs to a process from before the restart and the
 * snapshot is either still running or never delivered its final notification.
 */
export async function listStaleBackgroundTasks(
  sessions: BackgroundTaskOwner[],
  options: ListStaleBackgroundTasksOptions = {},
): Promise<RecoverableBackgroundTask[]> {
  const ownersByCwd = new Map<string, Map<string, BackgroundTaskOwner[]>>();
  for (const session of sessions) {
    if (!session.id || !session.path || !session.cwd) continue;
    let bySafeId = ownersByCwd.get(session.cwd);
    if (!bySafeId) {
      bySafeId = new Map();
      ownersByCwd.set(session.cwd, bySafeId);
    }
    const safeId = sanitizeBackgroundTaskSessionId(session.id);
    const owners = bySafeId.get(safeId) ?? [];
    owners.push(session);
    bySafeId.set(safeId, owners);
  }

  const isProcessAlive = options.isProcessAlive ?? isTaskProcessAlive;
  const tasks: RecoverableBackgroundTask[] = [];

  for (const [cwd, ownersBySafeId] of ownersByCwd) {
    const tasksRoot = join(cwd, BACKGROUND_TASK_DIR_NAME);
    let entries;
    try {
      entries = await readdir(tasksRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const runtimeDir = parseRuntimeDir(entry.name);
      if (!runtimeDir) continue;
      const owners = ownersBySafeId.get(runtimeDir.safeSessionId);
      if (!owners || owners.length !== 1) continue;
      const owner = owners[0];
      const runtimePath = join(tasksRoot, entry.name);
      let runtimeEntries;
      try {
        runtimeEntries = await readdir(runtimePath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const runtimeEntry of runtimeEntries) {
        if (!runtimeEntry.isFile() || !runtimeEntry.name.endsWith(".json")) continue;
        const metadataPath = join(runtimePath, runtimeEntry.name);
        const metadata = await readTaskMetadata(metadataPath);
        if (!metadata) continue;
        if (isProcessAlive(runtimeDir.pid, metadata.startTime)) continue;
        if (metadata.status !== "running" && metadata.notified === true) continue;
        tasks.push({ metadataPath, metadata, owner });
      }
    }
  }

  tasks.sort((left, right) => {
    const byOwner = left.owner.id.localeCompare(right.owner.id);
    if (byOwner !== 0) return byOwner;
    const leftStart = typeof left.metadata.startTime === "number" ? left.metadata.startTime : 0;
    const rightStart = typeof right.metadata.startTime === "number" ? right.metadata.startTime : 0;
    if (leftStart !== rightStart) return leftStart - rightStart;
    return left.metadataPath.localeCompare(right.metadataPath);
  });
  return tasks;
}

function cleanReason(reason: string): string {
  const cleaned = reason.trim().replace(/[\s.]+$/, "");
  return cleaned || DEFAULT_INTERRUPTED_REASON;
}

export function buildInterruptedBackgroundTaskError(reason: string): string {
  return `Interrupted by pod reboot due to ${cleanReason(reason)}.`;
}

export function finalizeInterruptedBackgroundTask(
  metadata: BackgroundTaskMetadata,
  reason: string,
  now = Date.now(),
): BackgroundTaskMetadata {
  if (metadata.status !== "running") return { ...metadata };
  return {
    ...metadata,
    status: "killed",
    endTime: now,
    error: buildInterruptedBackgroundTaskError(reason),
    notified: false,
  };
}

export function writeBackgroundTaskMetadata(path: string, metadata: BackgroundTaskMetadata): void {
  writePrivateFileAtomicSync(path, `${JSON.stringify(metadata, null, 2)}\n`);
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function compactWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateChars(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function normalizeTaskName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = compactWhitespace(stripMatchingQuotes(value));
  if (!normalized) return undefined;
  return truncateChars(normalized, 80);
}

function deriveTaskNameFromCommand(command: string): string {
  const normalized = compactWhitespace(stripMatchingQuotes(command));
  if (!normalized) return "Background task";

  const packageScript = /^(npm|pnpm|yarn|bun)\s+(?:(run)\s+)?([^\s;&|]+)/.exec(normalized);
  if (packageScript) {
    const runner = packageScript[1] ?? "npm";
    const run = packageScript[2] !== undefined ? " run" : "";
    const script = packageScript[3] ?? "";
    return truncateChars(`${runner}${run} ${script}`, 48);
  }

  const words = normalized.split(/\s+/).slice(0, 5).join(" ");
  return truncateChars(words.length > 0 ? words : normalized, 48);
}

export function backgroundTaskDisplayName(metadata: Pick<BackgroundTaskMetadata, "id" | "name" | "description" | "command">): string {
  const commandName = metadata.command && metadata.command.length > 0
    ? deriveTaskNameFromCommand(metadata.command)
    : undefined;
  return normalizeTaskName(metadata.name)
    ?? normalizeTaskName(metadata.description)
    ?? commandName
    ?? metadata.id
    ?? "Background task";
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function completionGuidance(metadata: BackgroundTaskMetadata): string {
  const fusion = isRecord(metadata.fusion) ? metadata.fusion : undefined;
  const artifactDir = typeof fusion?.artifactDir === "string" ? fusion.artifactDir : "";
  if (fusion) {
    if (metadata.status === "completed") {
      return `Fusion result is durably committed at ${artifactDir}. Call bg_result({taskId:${JSON.stringify(metadata.id)}}) once to retrieve it; do not poll.`;
    }
    return `Fusion ended ${metadata.status}. Inspect the preserved artifacts at ${artifactDir}; do not poll.`;
  }
  return "Terminal state and output metadata are durable. Do not call bg_status to reconfirm; use bg_logs only if output is needed.";
}

/** The same custom message pi-background-tasks sends when a task finishes. */
export function buildBackgroundTaskNotification(metadata: BackgroundTaskMetadata): BackgroundTaskNotification {
  const task = { ...metadata, notified: true };
  const taskName = backgroundTaskDisplayName(task);
  const exit = typeof task.exitCode === "number"
    ? `\n  <exit-code>${task.exitCode}</exit-code>`
    : "";
  const error = task.error ? `\n  <error>${escapeXml(task.error)}</error>` : "";
  const content = [
    "<background-task-notification>",
    `  <task-id>${task.id}</task-id>`,
    `  <task-name>${escapeXml(taskName)}</task-name>`,
    `  <status>${task.status}</status>`,
    exit,
    error,
    `  <output-file>${escapeXml(task.outputPath)}</output-file>`,
    `  <summary>${escapeXml(`Background task ${JSON.stringify(taskName)} ${task.status}`)}</summary>`,
    `  <guidance>${escapeXml(completionGuidance(task))}</guidance>`,
    "</background-task-notification>",
  ]
    .filter(Boolean)
    .join("\n");
  const triggerTurn = task.triggerOnCompletion !== false;
  return {
    message: {
      customType: BACKGROUND_TASK_NOTIFICATION_TYPE,
      content,
      display: true,
      details: task,
    },
    options: {
      deliverAs: triggerTurn ? "steer" : "followUp",
      triggerTurn,
    },
  };
}
