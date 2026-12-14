export interface ActiveRun {
  sessionId: string;
  runId: string;
  controller: AbortController;
}

export function abortActiveAgentRun(
  active: ActiveRun | null,
  cancelledRuns: Set<string>,
  onAbort: (active: ActiveRun) => void,
): boolean {
  if (!active || cancelledRuns.has(active.runId)) return false;
  cancelledRuns.add(active.runId);
  active.controller.abort();
  onAbort(active);
  return true;
}
