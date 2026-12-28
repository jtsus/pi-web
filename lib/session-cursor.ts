import { statSync } from "node:fs";

interface SessionCursor {
  path: string;
  stamp: string;
  leafId: string | null;
  /** The original tree target, which can be a user entry just after the leaf. */
  targetId?: string;
}

const MAX_COLD_CURSORS = 1024;
const key = Symbol.for("pi-web.coldSessionCursors");
const globals = globalThis as Record<PropertyKey, unknown>;
const cursors = (globals[key] ??= new Map<string, SessionCursor>()) as Map<string, SessionCursor>;

export function sessionFileStamp(path: string): string | undefined {
  try {
    const info = statSync(path);
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch {
    return undefined;
  }
}

/** Carry a tree selection over idle eviction without retaining any transcript entries. */
export function rememberSessionCursor(id: string, path: string, leafId: string | null, targetId?: string): void {
  cursors.delete(id);
  const stamp = sessionFileStamp(path);
  if (!stamp) return;
  while (cursors.size >= MAX_COLD_CURSORS) cursors.delete(cursors.keys().next().value!);
  cursors.set(id, { path, stamp, leafId, targetId });
}

export function getSessionCursor(id: string, path?: string): SessionCursor | undefined {
  const cursor = cursors.get(id);
  if (!cursor) return;
  if ((path && path !== cursor.path) || sessionFileStamp(cursor.path) !== cursor.stamp) {
    cursors.delete(id);
    return;
  }
  return cursor;
}

export function clearSessionCursor(id: string): void {
  cursors.delete(id);
}
