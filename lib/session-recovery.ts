import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import {
  getRpcSession,
  notifySubagentParent as notifySubagentParentResult,
  resumeInterruptedSubagent,
  startRpcSession,
} from "./rpc-manager";
import { listAllSessions, readSubagentRunFromSessionFile } from "./session-reader";
import {
  buildBackgroundTaskNotification,
  finalizeInterruptedBackgroundTask,
  listStaleBackgroundTasks,
  writeBackgroundTaskMetadata,
  type BackgroundTaskMetadata,
  type RecoverableBackgroundTask,
} from "./background-task-recovery";
import type { SubagentRunInfo } from "./subagents";
import {
  getActiveRunPath,
  isActiveRunOwnerAlive,
  listActiveRuns,
  removeActiveRunForSession,
  type ActiveRunRecord,
} from "./run-journal";

export const POD_RESTART_CUSTOM_TYPE = "pi-web:pod-restarted";
export const RESTART_STATE_FILE_NAME = "pi-web-restart-state.json";
export const DEFAULT_RESTART_REASON = "an unexpected restart";

interface RestartState {
  state?: string;
  reason?: string;
}

function getRestartStatePath(agentDir: string): string {
  return join(agentDir, RESTART_STATE_FILE_NAME);
}

/** Reason recorded by the launcher before restarting, else the platform default. */
export function readRestartReason(
  env: Record<string, string | undefined> = process.env,
  agentDir = getAgentDir(),
): string {
  const fromEnv = env.PI_WEB_RESTART_REASON?.trim();
  if (fromEnv) return cleanReason(fromEnv);
  try {
    const parsed = JSON.parse(readFileSync(getRestartStatePath(agentDir), "utf8")) as RestartState;
    if (typeof parsed.reason === "string" && parsed.reason.trim()) {
      return cleanReason(parsed.reason);
    }
  } catch {
    // Missing or unreadable state is itself a restart without details.
  }
  return DEFAULT_RESTART_REASON;
}

export function buildRestartMessage(reason: string): string {
  return `The pod has been rebooted due to ${cleanReason(reason)}. Continue working.`;
}

function cleanReason(reason: string): string {
  const cleaned = reason.trim().replace(/[\s.]+$/, "");
  return cleaned || DEFAULT_RESTART_REASON;
}

export function clearRestartState(agentDir = getAgentDir()): void {
  try {
    rmSync(getRestartStatePath(agentDir), { force: true });
  } catch {
    // Best effort; a stale state is overwritten by the next launcher.
  }
}

export interface RecoveryDependencies {
  agentDir?: string;
  reason?: string;
  log?: Pick<Console, "warn" | "error" | "info">;
  listRuns?: () => { path: string; record: ActiveRunRecord }[];
  isOwnerAlive?: (record: ActiveRunRecord) => boolean;
  removeRun?: (sessionId: string) => void;
  getSession?: typeof getRpcSession;
  startSession?: typeof startRpcSession;
  sendRestartMessage?: (
    session: { inner: { sendCustomMessage: (message: {
      customType: string;
      content: string;
      display: boolean;
    }, options: { triggerTurn: boolean }) => Promise<unknown> } },
    content: string,
  ) => Promise<unknown>;
  sessionFileExists?: (path: string) => boolean;
  readSubagent?: (record: ActiveRunRecord) => SubagentRunInfo | null;
  resumeSubagent?: (
    run: SubagentRunInfo,
    prompt: string,
  ) => Promise<{ completion: Promise<SubagentRunInfo> } | void>;
  notifySubagentParent?: (run: SubagentRunInfo) => Promise<void>;
  listBackgroundTasks?: () => Promise<RecoverableBackgroundTask[]>;
  writeBackgroundTask?: (path: string, metadata: BackgroundTaskMetadata) => void | Promise<void>;
  sendBackgroundTaskMessage?: (
    session: NonNullable<ReturnType<typeof getRpcSession>>,
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options: { deliverAs: "steer" | "followUp"; triggerTurn: boolean },
  ) => Promise<unknown>;
}

/**
 * Resume runs that were in flight when the previous server process died.
 * Journals written by a live process are left alone, as are sessions the user
 * already started again during boot. The custom message is visible in the
 * transcript and injected as the next user context so the agent continues.
 */
export async function recoverInterruptedSessions(
  dependencies: RecoveryDependencies = {},
): Promise<number> {
  const agentDir = dependencies.agentDir ?? getAgentDir();
  const log = dependencies.log ?? console;
  const reason = dependencies.reason ?? readRestartReason(process.env, agentDir);
  const listRuns = dependencies.listRuns ?? (() => listActiveRuns(agentDir));
  const isOwnerAlive = dependencies.isOwnerAlive ?? isActiveRunOwnerAlive;
  const removeRun = dependencies.removeRun ?? ((sessionId: string) => removeActiveRunForSession(sessionId, agentDir));
  const getSession = dependencies.getSession ?? getRpcSession;
  const startSession = dependencies.startSession ?? startRpcSession;
  const sessionFileExists = dependencies.sessionFileExists ?? existsSync;
  const readSubagent = dependencies.readSubagent ?? ((record: ActiveRunRecord) =>
    readSubagentRunFromSessionFile(record.sessionFile, record.sessionId));
  const resumeSubagent = dependencies.resumeSubagent ?? (async (run: SubagentRunInfo, prompt: string) =>
    resumeInterruptedSubagent(run.sessionId, prompt));
  const notifySubagentParent = dependencies.notifySubagentParent ?? notifySubagentParentResult;
  const sendRestartMessage = dependencies.sendRestartMessage ?? (async (session, content) => {
    await session.inner.sendCustomMessage({
      customType: POD_RESTART_CUSTOM_TYPE,
      content,
      display: true,
    }, { triggerTurn: true });
  });
  const listBackgroundTasks = dependencies.listBackgroundTasks ?? (async () => {
    const sessions = await listAllSessions();
    return listStaleBackgroundTasks(sessions.map(({ id, path, cwd }) => ({ id, path, cwd })));
  });
  const writeBackgroundTask = dependencies.writeBackgroundTask ?? writeBackgroundTaskMetadata;
  const sendBackgroundTaskMessage = dependencies.sendBackgroundTaskMessage ?? (async (session, message, options) => {
    await session.inner.sendCustomMessage(message, options);
  });

  let resumed = 0;
  let runs: { path: string; record: ActiveRunRecord }[];
  try {
    runs = listRuns();
  } catch (error) {
    log.warn("[pi-web] could not read interrupted session journals:", error);
    return 0;
  }

  const candidates: { record: ActiveRunRecord; subagent: SubagentRunInfo | null }[] = [];
  for (const { record } of runs) {
    if (isOwnerAlive(record)) continue;
    removeRun(record.sessionId);
    if (!sessionFileExists(record.sessionFile)) {
      log.warn(`[pi-web] not resuming ${record.sessionId}: its session file is gone`);
      continue;
    }
    let subagent: SubagentRunInfo | null = null;
    try {
      subagent = readSubagent(record);
    } catch (error) {
      log.warn(
        `[pi-web] could not check ${record.sessionId} for subagent metadata:`,
        error instanceof Error ? error.message : error,
      );
    }
    if (subagent && (subagent.status === "completed" || subagent.status === "failed" || subagent.status === "aborted")) {
      continue;
    }
    candidates.push({ record, subagent });
  }

  const pendingSubagentNotifications: { sessionId: string; completion: Promise<SubagentRunInfo> }[] = [];
  for (const { record, subagent } of candidates) {
    if (!subagent) continue;
    try {
      const execution = await resumeSubagent(subagent, buildRestartMessage(reason));
      if (execution) {
        pendingSubagentNotifications.push({ sessionId: subagent.sessionId, completion: execution.completion });
      }
      resumed += 1;
    } catch (error) {
      log.error(
        `[pi-web] could not resume interrupted subagent ${record.sessionId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  for (const { record, subagent } of candidates) {
    if (subagent) continue;
    let session: ReturnType<typeof getSession>;
    try {
      session = getSession(record.sessionId);
      if (!session) {
        const started = await startSession(record.sessionId, record.sessionFile, record.cwd);
        session = started.session;
      }
    } catch (error) {
      log.error(
        `[pi-web] could not reopen interrupted session ${record.sessionId}:`,
        error instanceof Error ? error.message : error,
      );
      continue;
    }
    if (!session || !session.isAlive()) continue;
    // The user may have prompted it while the server was booting.
    if (session.isRunning()) continue;
    try {
      await session.waitUntilReady();
    } catch (error) {
      log.error(
        `[pi-web] could not prepare interrupted session ${record.sessionId}:`,
        error instanceof Error ? error.message : error,
      );
      continue;
    }
    if (typeof session.prepareMcpForRun === "function") {
      try {
        await session.prepareMcpForRun(AbortSignal.timeout(15_000));
      } catch {
        // Before-agent-start still connects MCP servers; do not lose the resume.
      }
    }
    if (!session.isAlive() || session.isRunning()) continue;
    const content = buildRestartMessage(reason);
    try {
      const completion = sendRestartMessage(session, content);
      void completion.catch((error) => {
        log.error(
          `[pi-web] auto-resume failed for ${record.sessionId}:`,
          error instanceof Error ? error.message : error,
        );
      });
      resumed += 1;
    } catch (error) {
      log.error(
        `[pi-web] auto-resume failed for ${record.sessionId}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  let recoveredTasks = 0;
  let backgroundTasks: RecoverableBackgroundTask[] = [];
  try {
    backgroundTasks = await listBackgroundTasks();
  } catch (error) {
    log.warn(
      "[pi-web] could not read interrupted background tasks:",
      error instanceof Error ? error.message : error,
    );
  }
  for (const task of backgroundTasks) {
    const wasRunning = task.metadata.status === "running";
    const metadata = wasRunning
      ? finalizeInterruptedBackgroundTask(task.metadata, reason)
      : task.metadata;
    // A terminal snapshot left with notified=false is historical: its process
    // already ended and re-waking the session on a later boot replays old work.
    // Repair the flag silently; only tasks still running when the pod died
    // represent work interrupted by this restart.
    const shouldNotify = wasRunning && metadata.notifyOnCompletion !== false;

    if (!shouldNotify) {
      if (metadata.notified !== true) {
        try {
          await writeBackgroundTask(task.metadataPath, { ...metadata, notified: true });
        } catch (error) {
          log.warn(
            `[pi-web] could not mark background task ${metadata.id} notified:`,
            error instanceof Error ? error.message : error,
          );
        }
      }
      continue;
    }

    if (wasRunning) {
      try {
        await writeBackgroundTask(task.metadataPath, metadata);
      } catch (error) {
        log.warn(
          `[pi-web] could not record interrupted background task ${metadata.id}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }

    let session: ReturnType<typeof getSession>;
    try {
      session = getSession(task.owner.id);
      if (!session || !session.isAlive()) {
        const started = await startSession(task.owner.id, task.owner.path, task.owner.cwd);
        session = started.session;
      }
    } catch (error) {
      log.error(
        `[pi-web] could not reopen session ${task.owner.id} for background task ${metadata.id}:`,
        error instanceof Error ? error.message : error,
      );
      continue;
    }
    if (!session || !session.isAlive()) continue;
    try {
      await session.waitUntilReady();
    } catch (error) {
      log.error(
        `[pi-web] could not prepare session ${task.owner.id} for background task ${metadata.id}:`,
        error instanceof Error ? error.message : error,
      );
      continue;
    }
    if (typeof session.prepareMcpForRun === "function") {
      try {
        await session.prepareMcpForRun(AbortSignal.timeout(15_000));
      } catch {
        // Sending the notification still lets the agent act on the durable result.
      }
    }
    if (!session.isAlive()) continue;

    const notification = buildBackgroundTaskNotification(metadata);
    try {
      await sendBackgroundTaskMessage(session, notification.message, notification.options);
    } catch (error) {
      log.error(
        `[pi-web] could not deliver interrupted background task ${metadata.id} to ${task.owner.id}:`,
        error instanceof Error ? error.message : error,
      );
      continue;
    }
    recoveredTasks += 1;
    try {
      await writeBackgroundTask(task.metadataPath, notification.message.details);
    } catch (error) {
      log.warn(
        `[pi-web] could not mark background task ${metadata.id} notified:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  // Deliver recovered subagent reports only after every parent restart message has been
  // dispatched, so a fast subagent cannot start its parent's turn before the pod-restart notice.
  for (const { sessionId, completion } of pendingSubagentNotifications) {
    void completion.then(
      async (run) => {
        try {
          await notifySubagentParent(run);
        } catch (error) {
          log.error(
            `[pi-web] could not deliver recovered subagent ${sessionId} result:`,
            error instanceof Error ? error.message : error,
          );
        }
      },
      (error) => {
        log.error(
          `[pi-web] recovered subagent ${sessionId} failed:`,
          error instanceof Error ? error.message : error,
        );
      },
    );
  }
  clearRestartState(agentDir);
  return resumed + recoveredTasks;
}

export function getRecoveryJournalPath(sessionId: string, agentDir = getAgentDir()): string {
  return getActiveRunPath(sessionId, agentDir);
}
