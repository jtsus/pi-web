import { createAgentEventStream } from "@/lib/agent-event-stream";
import { hasObservedAgentRuntime } from "@/lib/agent-runtime-observation";
import { resolveSessionPath } from "@/lib/session-reader";

export const dynamic = "force-dynamic";

// GET /api/agent/[id]/events - SSE stream of agent events
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (req.signal.aborted) return new Response(null, { status: 204 });

  // A saved session can be observed while cold. A published runtime can also
  // be observed before it writes a file (e.g. an explicit new-session command).
  if (!hasObservedAgentRuntime(id)) {
    const filePath = await resolveSessionPath(id);
    if (req.signal.aborted) return new Response(null, { status: 204 });
    if (!filePath && !hasObservedAgentRuntime(id)) {
      return new Response("Session not found", { status: 404 });
    }
  }

  const stream = createAgentEventStream(req, id);

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
