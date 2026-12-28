import { NextResponse } from "next/server";
import { buildIndexedSessionContext, buildSessionContext, resolveSessionPath } from "@/lib/session-reader";
import { getRpcSession, getRpcSessionLeafIdOnDisk, getSdkRpcSession } from "@/lib/rpc-manager";
import { withIndexedTranscript } from "@/lib/transcript-index";
import { attachTranscriptNotices, readSessionTranscriptNotices } from "@/lib/transcript-notices-server";
import type { SessionEntry } from "@/lib/types";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const url = new URL(req.url);
  const leafId = url.searchParams.get("leafId") ?? undefined;
  const deferThinking = url.searchParams.has("deferThinking");
  const deferToolResultImages = url.searchParams.has("deferMedia");
  // `tail` caps the ancestor chain returned (default 50); `before` rewinds the
  // walk start to an older entry so the client can page upward without
  // re-fetching the whole active branch.
  const rawTail = Number(url.searchParams.get("tail"));
  const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
  const before = url.searchParams.get("before") ?? undefined;

  try {
    // `before` is the oldest entry already on the client; fetch its ancestors
    // only (excludeLeaf) so prepending the page does not duplicate `before`.
    const options = { deferThinking, deferToolResultImages, tail, excludeLeaf: Boolean(before), sessionId: id };
    const sdk = getSdkRpcSession(id);
    if (sdk?.isAlive()) {
      const sm = sdk.inner.sessionManager;
      const entries = sm.getEntries() as unknown as SessionEntry[];
      const activeLeaf = leafId ?? sm.getLeafId();
      const notices = readSessionTranscriptNotices({
        entries, cwd: sm.getHeader()?.cwd ?? "", leafId: activeLeaf, models: sdk.inner.modelRuntime,
      });
      const context = attachTranscriptNotices(buildSessionContext(entries, before ?? activeLeaf, options), notices);
      return NextResponse.json({ context, tail, before: before ?? null });
    }

    const rpc = getRpcSession(id);
    const filePath = (rpc?.isAlive() && rpc.sessionFile) || await resolveSessionPath(id);
    const context = filePath ? withIndexedTranscript(filePath, (index, bytes) => {
      const diskLeaf = getRpcSessionLeafIdOnDisk(id);
      const activeLeaf = leafId ?? (diskLeaf === undefined ? index.entries.at(-1)?.id ?? null : diskLeaf);
      const notices = readSessionTranscriptNotices({ entries: index.entries, cwd: index.header.cwd, leafId: activeLeaf });
      return attachTranscriptNotices(buildIndexedSessionContext(index, bytes, before ?? activeLeaf, options), notices);
    }) : null;
    if (context) return NextResponse.json({ context, tail, before: before ?? null });
    if (rpc && "getTransientInfo" in rpc && rpc.getTransientInfo(true)) {
      return NextResponse.json({ context: buildSessionContext([], null, options), tail, before: before ?? null });
    }
    return NextResponse.json({ error: "Session not found" }, { status: 404 });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
