import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync } from "fs";
import { join } from "path";
import { writePrivateFileAtomicSync } from "./atomic-file";

export const ACTIVE_RUN_DIR_NAME = "pi-web-active-runs";
const ACTIVE_RUN_VERSION = 1;

export interface ActiveRunRecord {
  version: 1;
  sessionId: string;
  sessionFile: string;
  cwd: string;
  startedAt: string;
  ownerPid: number;
  ownerStartTime: string | null;
}

export interface ListedActiveRun {
  path: string;
  record: ActiveRunRecord;
}

function sessionJournalName(sessionId: string): string {
  return `${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
}

export function getActiveRunDir(agentDir = getAgentDir()): string {
  return join(agentDir, ACTIVE_RUN_DIR_NAME);
}

export function getActiveRunPath(sessionId: string, agentDir = getAgentDir()): string {
  return join(getActiveRunDir(agentDir), sessionJournalName(sessionId));
}

/** Linux `/proc/<pid>/stat` field 22, used to tell a recycled pid from the original process. */
export function readProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(") ");
    if (close < 0) return null;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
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

export function isActiveRunOwnerAlive(record: ActiveRunRecord): boolean {
  if (!isPidAlive(record.ownerPid)) return false;
  if (!record.ownerStartTime) return true;
  const currentStart = readProcessStartTime(record.ownerPid);
  return currentStart !== null && currentStart === record.ownerStartTime;
}

export function parseActiveRunRecord(value: unknown): ActiveRunRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as Partial<ActiveRunRecord>;
  if (
    entry.version !== ACTIVE_RUN_VERSION
    || typeof entry.sessionId !== "string" || !entry.sessionId
    || typeof entry.sessionFile !== "string" || !entry.sessionFile
    || typeof entry.cwd !== "string" || !entry.cwd
    || typeof entry.startedAt !== "string" || !entry.startedAt
    || typeof entry.ownerPid !== "number" || !Number.isInteger(entry.ownerPid)
    || !(entry.ownerStartTime === null || typeof entry.ownerStartTime === "string")
  ) return null;
  return {
    version: ACTIVE_RUN_VERSION,
    sessionId: entry.sessionId,
    sessionFile: entry.sessionFile,
    cwd: entry.cwd,
    startedAt: entry.startedAt,
    ownerPid: entry.ownerPid,
    ownerStartTime: entry.ownerStartTime,
  };
}

/**
 * Record that this RPC session has a run in flight. The file is removed on
 * `agent_settled`; a pod restart can then start any session whose file remains.
 */
export function recordActiveRun(input: {
  sessionId: string;
  sessionFile: string;
  cwd: string;
  startedAt?: string;
  agentDir?: string;
}): ActiveRunRecord | null {
  if (!input.sessionId || !input.sessionFile || !input.cwd) return null;
  const agentDir = input.agentDir ?? getAgentDir();
  const record: ActiveRunRecord = {
    version: ACTIVE_RUN_VERSION,
    sessionId: input.sessionId,
    sessionFile: input.sessionFile,
    cwd: input.cwd,
    startedAt: input.startedAt ?? new Date().toISOString(),
    ownerPid: process.pid,
    ownerStartTime: readProcessStartTime(process.pid),
  };
  try {
    mkdirSync(getActiveRunDir(agentDir), { recursive: true, mode: 0o700 });
    writePrivateFileAtomicSync(getActiveRunPath(record.sessionId, agentDir), `${JSON.stringify(record)}\n`);
    return record;
  } catch (error) {
    console.warn(
      `[pi-web] could not record active run for ${record.sessionId}:`,
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

/**
 * Remove the journal only when this process still owns it. A replacement
 * wrapper that already started a new run keeps its own journal.
 */
export function clearActiveRun(
  sessionId: string,
  options: { agentDir?: string; ownerPid?: number; ownerStartTime?: string | null } = {},
): void {
  const agentDir = options.agentDir ?? getAgentDir();
  const path = getActiveRunPath(sessionId, agentDir);
  if (!existsSync(path)) return;
  try {
    const record = parseActiveRunRecord(JSON.parse(readFileSync(path, "utf8")));
    const ownerPid = options.ownerPid ?? process.pid;
    if (record && record.ownerPid !== ownerPid) return;
    const ownerStartTime = options.ownerStartTime === undefined
      ? readProcessStartTime(ownerPid)
      : options.ownerStartTime;
    if (record && ownerStartTime && record.ownerStartTime && record.ownerStartTime !== ownerStartTime) return;
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    console.warn(
      `[pi-web] could not clear active run for ${sessionId}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

/** Session deletion removes its journal regardless of who wrote it. */
export function removeActiveRunForSession(sessionId: string, agentDir = getAgentDir()): void {
  try {
    rmSync(getActiveRunPath(sessionId, agentDir), { force: true });
  } catch {
    // Best effort: a leftover journal whose file is gone is already skipped.
  }
}

export function listActiveRuns(agentDir = getAgentDir()): ListedActiveRun[] {
  const dir = getActiveRunDir(agentDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const runs: ListedActiveRun[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      const record = parseActiveRunRecord(JSON.parse(readFileSync(path, "utf8")));
      if (record) runs.push({ path, record });
    } catch {
      // A malformed journal is not evidence of a resumable run.
    }
  }
  return runs.sort((left, right) => left.record.startedAt.localeCompare(right.record.startedAt));
}
