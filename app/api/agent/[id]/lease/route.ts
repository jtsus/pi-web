import { NextResponse } from "next/server";
import { getRpcSession } from "@/lib/rpc-manager";
import { hasUnsettledSubagentRun } from "@/lib/subagent-runtime";

const HOLDER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// POST /api/agent/[id]/lease?holder=<page id> - Report activity for a hidden page.
// Keep the endpoint and holder validation for older clients. This is only a probe:
// it never starts a runtime, resets its idle timer or prevents eviction.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const holder = new URL(req.url).searchParams.get("holder");
  if (!holder || !HOLDER_PATTERN.test(holder)) {
    return NextResponse.json({ error: "holder must be 1-64 letters, digits, - or _" }, { status: 400 });
  }
  const session = getRpcSession(id);
  const live = session?.isAlive() ? session : null;
  return NextResponse.json({
    success: true,
    // A run, a queued prompt, a `!` command or a compaction (isRunning()).
    running: live?.isRunning() ?? false,
    // An extension dialog waiting for an answer.
    awaitingInput: live?.isAwaitingInput() ?? false,
    // A subagent under this session, at any depth, whose end starts a turn here.
    subagentsActive: hasUnsettledSubagentRun(id),
  }, { headers: { "Cache-Control": "no-store" } });
}
