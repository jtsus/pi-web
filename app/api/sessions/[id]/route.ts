import { NextResponse } from "next/server";
import { existsSync, statSync } from "fs";
import {
  attachSessionProjectInfo,
  openSessionManager,
  resolveSessionPath,
  resolveSessionIdByPath,
  invalidateSessionListCache,
  invalidateSessionManagerCache,
  buildSessionContext,
  buildIndexedSessionContext,
  buildIndexedSessionTree,
} from "@/lib/session-reader";
import { getRpcSession, getRpcSessionLeafIdOnDisk, getSdkRpcSession } from "@/lib/rpc-manager";
import { projectTreeForResponse, toSummaryTree } from "@/lib/project-tree";
import { computeSessionTotalActiveMs } from "@/lib/session-timing";
import { computeSessionStats } from "@/lib/session-stats";
import { startServerPerf } from "@/lib/perf";
import { computeSessionRevision } from "@/lib/session-revision";
import type { SessionEntry } from "@/lib/types";
import {
  readSubagentRun, readSubagentSessionResources,
  SUBAGENT_META_TYPE, SUBAGENT_RESULT_TYPE, SUBAGENT_STATUS_TYPE,
} from "@/lib/subagents";
import { readSessionToolSelection, TOOL_SELECTION_TYPE } from "@/lib/session-tool-selection";
import { readIndexedSubagentEntry, readIndexedToolSelectionEntry, withIndexedTranscript } from "@/lib/transcript-index";
import { jsonResponse } from "@/lib/json-response";
import { deleteSessions } from "@/lib/session-delete";
import { attachTranscriptNotices, readSessionTranscriptNotices } from "@/lib/transcript-notices-server";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const perf = startServerPerf("GET /api/sessions/[id]");
  try {
    perf?.span("resolve");
    const rpc = getRpcSession(id);
    const searchParams = new URL(req.url).searchParams;
    const force = searchParams.get("force") === "1";

    // A live wrapper only reflects the appends pi-web itself made. When another
    // pi process (the TUI) writes the same session file, the in-memory index
    // stays stale. Only probe on ?force=1 (session mount / page refresh): two
    // processes writing one JSONL is unsupported, so post-turn reads must not
    // scan disk. Eviction is idle-only; mid-run the wrapper owns the write path.
    const wrapperRebuilt = Boolean(force && rpc?.isAlive() && rpc.evictIfDiskAhead());
    const sdk = !wrapperRebuilt ? getSdkRpcSession(id) : undefined;
    const liveSdk = sdk?.isAlive() ? sdk : undefined;
    const liveRpc = !wrapperRebuilt && rpc?.isAlive() ? rpc : undefined;
    const filePath = rpc?.sessionFile || await resolveSessionPath(id) || "";
    const summaryTree = !liveSdk || searchParams.get("tree") === "summary";
    const rawTail = Number(searchParams.get("tail"));
    const options = {
      deferThinking: searchParams.has("deferThinking"),
      deferToolResultImages: searchParams.has("deferMedia"),
      tail: Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50,
      sessionId: id,
    };
    perf?.span("open");

    let snapshot;
    if (liveSdk) {
      const sm = liveSdk.inner.sessionManager;
      const entries = sm.getEntries() as unknown as SessionEntry[];
      const leafId = sm.getLeafId();
      const header = sm.getHeader();
      const projected = projectTreeForResponse(sm.getTree());
      const tree = summaryTree ? toSummaryTree(projected) : projected;
      perf?.span("tree");
      const notices = readSessionTranscriptNotices({
        entries, cwd: header?.cwd ?? "", leafId, models: liveSdk.inner.modelRuntime,
      });
      const context = attachTranscriptNotices(buildSessionContext(entries, leafId, options), notices);
      perf?.span("context");
      const firstUser = entries.find((entry) => entry.type === "message" && entry.message.role === "user");
      const content = firstUser?.type === "message" && firstUser.message.role === "user" ? firstUser.message.content : "";
      let modified = header?.timestamp ?? new Date().toISOString();
      try { modified = statSync(filePath).mtime.toISOString(); } catch { /* use header timestamp */ }
      snapshot = {
        header, modified, leafId, tree, context, name: sm.getSessionName(),
        firstMessage: typeof content === "string" ? content : content.find((block) => block.type === "text")?.text,
        stats: computeSessionStats(entries), totalActiveMs: computeSessionTotalActiveMs(entries),
        subagent: header ? readSubagentRun(entries, header.id, filePath) : null,
        toolNames: readSubagentSessionResources(entries)?.tools ?? readSessionToolSelection(entries),
        snapshotRevision: computeSessionRevision({
          filePath, sourceId: `runtime:${liveSdk.inner.sessionId}${notices ? "+notices" : ""}`,
          entryCount: entries.length, latestEntryId: entries.at(-1)?.id ?? null, leafId,
        }),
      };
    } else {
      snapshot = filePath ? withIndexedTranscript(filePath, (index, bytes) => {
        const diskLeaf = getRpcSessionLeafIdOnDisk(id);
        const leafId = diskLeaf === undefined ? index.entries.at(-1)?.id ?? null : diskLeaf;
        const tree = buildIndexedSessionTree(index);
        perf?.span("tree");
        const notices = readSessionTranscriptNotices({ entries: index.entries, cwd: index.header.cwd, leafId });
        const context = attachTranscriptNotices(buildIndexedSessionContext(index, bytes, leafId, options), notices);
        perf?.span("context");

        const subagentEntries: SessionEntry[] = [];
        const meta = index.custom.get(SUBAGENT_META_TYPE)?.[0];
        if (meta) {
          subagentEntries.push(readIndexedSubagentEntry(bytes, meta));
          const status = index.custom.get(SUBAGENT_STATUS_TYPE)?.at(-1);
          const result = index.custom.get(SUBAGENT_RESULT_TYPE)?.at(-1);
          const lifecycle = (status?.start ?? -1) > (result?.start ?? -1) ? status : result;
          if (lifecycle) subagentEntries.push(readIndexedSubagentEntry(bytes, lifecycle));
        }
        const toolNames = readSubagentSessionResources(subagentEntries)?.tools
          ?? readSessionToolSelection((index.custom.get(TOOL_SELECTION_TYPE) ?? [])
            .map((row) => readIndexedToolSelectionEntry(bytes, row)));
        return {
          header: index.header, modified: index.modified, name: index.name, firstMessage: index.firstMessage,
          leafId, tree, context, stats: index.stats, totalActiveMs: index.totalActiveMs,
          subagent: readSubagentRun(subagentEntries, index.header.id, filePath), toolNames,
          snapshotRevision: computeSessionRevision({
            // Include the indexed descriptor's identity, not just the path's stat:
            // an atomic rewrite can replace the path while the old fd stays valid.
            filePath, sourceId: `disk:${index.stamp}${notices ? "+notices" : ""}`,
            entryCount: index.entries.length, latestEntryId: index.entries.at(-1)?.id ?? null, leafId,
          }),
        };
      }) : null;
    }
    perf?.span("stats");

    if (!snapshot) {
      // Bolt can be live before pi writes its first durable turn.
      const transient = liveRpc && "getTransientInfo" in liveRpc ? liveRpc.getTransientInfo(true) : undefined;
      if (!transient) return NextResponse.json({ error: "Session not found" }, { status: 404 });
      const response = jsonResponse(req, {
        sessionId: id, filePath, info: (await attachSessionProjectInfo([transient]))[0],
        leafId: null, tree: [], treeFormat: "summary", snapshotRevision: null,
        context: buildSessionContext([], null, options), stats: computeSessionStats([]), totalActiveMs: 0,
      });
      return perf?.attach(response) ?? response;
    }

    const { header, modified, name, firstMessage, leafId, tree, context, stats, totalActiveMs,
      snapshotRevision, subagent, toolNames } = snapshot;
    const parentSessionId = header?.parentSession ? await resolveSessionIdByPath(header.parentSession) : undefined;
    const info = header ? (await attachSessionProjectInfo([{
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name,
      created: header.timestamp,
      modified,
      messageCount: stats.totalMessages,
      firstMessage: firstMessage || "(no messages)",
      parentSessionId,
      ...(subagent
        ? { relation: { kind: "subagent" as const, parentSessionId: subagent.parentSessionId, profile: subagent.profile, description: subagent.description, status: liveRpc?.isRunning() ? "running" as const : subagent.status } }
        : header.parentSession
          ? { relation: { kind: "fork" as const, ...(parentSessionId ? { originSessionId: parentSessionId } : {}) } }
          : {}),
      transient: !filePath || !existsSync(filePath),
    }]))[0] : null;

    const response = jsonResponse(req, {
      sessionId: id, filePath, info, leafId, tree, snapshotRevision, context, stats, totalActiveMs,
      ...(summaryTree ? { treeFormat: "summary" as const } : {}),
      ...(toolNames !== undefined ? { toolNames } : {}),
      ...(wrapperRebuilt ? { wrapperRebuilt: true } : {}),
    });
    return perf?.attach(response) ?? response;
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// PATCH /api/sessions/[id]  body: { name: string }
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { name } = await req.json() as { name?: string };
    if (typeof name !== "string") {
      return NextResponse.json({ error: "name is required" }, { status: 400 });
    }
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // PATCH writes via appendSessionInfo — open fresh, bypassing the cache.
    const sm = openSessionManager(filePath, { mutable: true });
    sm.appendSessionInfo(name.trim());
    invalidateSessionManagerCache(filePath);
    invalidateSessionListCache();
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// DELETE /api/sessions/[id] - the session and the subagent sessions below it (lib/session-delete.ts).
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { missing } = await deleteSessions([id]);
    if (missing.length > 0) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
