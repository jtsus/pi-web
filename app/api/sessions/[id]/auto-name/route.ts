import { NextResponse } from "next/server";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { generateSessionTitle } from "@/lib/session-title";
import { getRpcSession, startRpcSession } from "@/lib/rpc-manager";
import { invalidateSessionListCache, resolveSessionPath } from "@/lib/session-reader";

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;

  try {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const existing = getRpcSession(id);
    const { session } = existing?.isAlive()
      ? { session: existing }
      : await startRpcSession(id, filePath, undefined);

    if (!("inner" in session)) {
      return NextResponse.json({ error: "Automatic titles require the Pi SDK backend. You can still rename this session." }, { status: 409 });
    }

    const result = await session.withRuntimeInUse(async () => {
      await session.waitUntilReady();
      const title = await generateSessionTitle(session.inner as unknown as AgentSession);
      if (!session.isAlive()) throw new Error("The session was closed while its title was being generated. Please try again.");
      session.inner.setSessionName(title.title);
      invalidateSessionListCache();
      return title;
    });
    return NextResponse.json({ title: result.title, usage: result.usage ?? null });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : String(error) },
      { status: 500 },
    );
  }
}
