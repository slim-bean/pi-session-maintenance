import type { Config } from "./config.ts";
import type { Coordinator } from "./coordinator.ts";
import type { Capabilities } from "./protocol.ts";
import { reviewReceiptMatches, type RecordState } from "./store.ts";

export type Status = ReturnType<Coordinator["status"]>;
export type HumanStatus = Status & { liveExecutorToken?: string; sessionRotation?: { pending: boolean; progress?: string } };
export type CoverageStage = "review" | "summary";
type WorkStage = keyof NonNullable<RecordState["errors"]>;
export const workStages = ["upgrade", "review", "summary", "push", "compact"] as const;

type CoverageState = "current" | "stale" | "needs-work" | "never" | "unknown" | "empty";
export function coverage(record: RecordState, stage: CoverageStage): { state: CoverageState; reason?: string } {
  if (record.entryCount === 0) return { state: "empty" };
  const receipt = record[stage];
  if (!receipt) return { state: "never" };
  if (receipt.hash !== record.hash) return { state: "stale", reason: "new conversation since last pass" };
  const check = stage === "review" ? record.reviewCheck : record.summaryCheck;
  if (check?.hash === record.hash) {
    if (stage === "review" && record.reviewPending) return { state: "needs-work", reason: "recorded re-review has not completed" };
    if (stage === "review" ? !reviewReceiptMatches(record, record.hash, check.key) : receipt.key !== check.key || !record.summaryCheck?.complete)
      return { state: "stale", reason: stage === "review" ? "last observed review key changed" : "summary cache or expected key changed" };
  }
  const issue = record.errors?.[stage];
  if (issue && issue.kind !== "deferred") return { state: "needs-work", reason: "unresolved failed check or attempt" };
  if (record.error) return { state: "unknown", reason: "source could not be read" };
  if (issue) return { state: "unknown", reason: "check or attempt deferred" };
  if (check?.hash === record.hash) return { state: "current" };
  return { state: "unknown", reason: "source matches; expected key not recorded for it" };
}

export function runningStage(record: RecordState, status: HumanStatus): string | undefined {
  if (status.running?.path === record.path && !status.running.bundle) return status.running.stage;
  if (status.liveExecutorToken && record.active?.owner === status.liveExecutorToken) return record.active.stage;
}

export function stageEnabled(stage: string, record: RecordState, status: Status, caps: Capabilities): boolean {
  const cfg = status.config;
  switch (stage) {
    case "upgrade": return cfg.upgrades && Boolean(caps.memory);
    case "review": return cfg.knowledge && Boolean(caps.memory);
    case "summary": return cfg.summaries && Boolean(caps.summary);
    case "push": return cfg.push && Boolean(caps.memory);
    case "compact": return cfg.compaction.enabled && record.path === status.currentSession;
    default: return false;
  }
}

export function parked(record: RecordState, stage: WorkStage, config: Config): boolean {
  const issue = record.errors?.[stage];
  if (!issue?.parked || issue.kind === "deferred" || issue.failures <= config.maxRetries) return false;
  // Match Coordinator.retrySettings; a stale fingerprint doesn't stop retries.
  const settings = stage === "summary" ? [config.summaryModel ?? record.summaryModel, config.modelTimeoutSeconds] :
    stage === "compact" ? [config.compaction, config.modelTimeoutSeconds] :
    [config.reviewModel ?? record.reviewModel, config.modelTimeoutSeconds, config.memoryOwnership, config.memoryGitIdentity ?? null, config.recoveryMaxTurns];
  return issue.parked.settings === JSON.stringify(settings);
}

export function workState(record: RecordState, stage: WorkStage, status: HumanStatus, caps: Capabilities) {
  if (runningStage(record, status) === stage) return "running";
  if (!stageEnabled(stage, record, status, caps)) return;
  const issue = record.errors?.[stage];
  if (!issue) return;
  if (issue.kind === "deferred") return "deferred";
  if (parked(record, stage, status.config)) return "parked";
  return issue.kind === "blocked" ? "blocked" : "failed";
}

export function coverageCounts(records: RecordState[], stage: CoverageStage) {
  const counts = { current: 0, stale: 0, "needs-work": 0, never: 0, unknown: 0, empty: 0 };
  for (const record of records) counts[coverage(record, stage).state]++;
  return counts;
}

/** Sessions, not jobs; different stages can put a session in multiple categories. */
export function workCounts(records: RecordState[], status: HumanStatus, caps: Capabilities) {
  const counts = { running: 0, deferred: 0, parked: 0, blocked: 0, failed: 0 };
  for (const record of records) {
    const states = new Set(workStages.map(stage => workState(record, stage, status, caps)));
    if (record.error) states.add("blocked");
    for (const state of states) if (state) counts[state]++;
  }
  return counts;
}
