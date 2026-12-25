import { configureHttpDispatcher, readHttpIdleTimeoutMs } from "@/lib/http-dispatcher";
import { closeAllAgentEventStreams } from "@/lib/agent-event-stream";

export function registerNodeInstrumentation(): void {
  // The pi CLI applies settings' `httpIdleTimeoutMs` to the same undici
  // body/header timeouts, so a Web UI session gets the timeout the user
  // configured. Without it the built-in five minutes aborts a provider stream
  // that stays quiet for longer, which a CLI session tolerates.
  configureHttpDispatcher(readHttpIdleTimeoutMs());

  // In production Next 16 answers SIGINT/SIGTERM with server.close() and waits
  // for every connection to end, without a timeout. SSE streams only end when
  // the client disconnects, so close them here or the process never exits.
  const shutdownStreams = () => closeAllAgentEventStreams();
  process.on("SIGINT", shutdownStreams);
  process.on("SIGTERM", shutdownStreams);

  // Next evaluates a route's code on its first request, so the first
  // /api/sessions used to pay for importing the whole pi SDK, seconds on
  // Windows (#964). Start that import now, unawaited so register() stays fast:
  // it overlaps the browser opening, and the routes reuse Node's cached module.
  // A failure is left for the routes' own import to report.
  import("@earendil-works/pi-coding-agent").catch(() => {});

  scheduleInterruptedSessionRecovery();
}

let recoveryScheduled = false;

function readRecoveryDelayMs(): number {
  const raw = process.env.PI_WEB_AUTO_RESUME_DELAY_MS?.trim();
  if (!raw) return 2_500;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 60_000 ? Math.floor(parsed) : 2_500;
}

/** After a reboot, continue sessions whose run was in flight when the old process died. */
function scheduleInterruptedSessionRecovery(): void {
  if (recoveryScheduled) return;
  recoveryScheduled = true;
  if (["1", "true", "yes"].includes((process.env.PI_WEB_DISABLE_AUTO_RESUME ?? "").trim().toLowerCase())) return;
  const timer = setTimeout(() => {
    void import("./lib/session-recovery")
      .then(({ recoverInterruptedSessions }) => recoverInterruptedSessions())
      .catch((error) => {
        console.error("[pi-web] auto-resume failed:", error instanceof Error ? error.message : error);
      });
  }, readRecoveryDelayMs());
  timer.unref();
}
