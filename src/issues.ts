import type { RecordState, WorkspaceHealthState } from "./store.ts";
export type IssueKind = "deferred" | "blocked" | "error";
export interface Issue {
  failures: number; retryAt: number; error: string;
  attempts?: number; firstAttemptAt?: number; lastAttemptAt?: number;
  kind?: IssueKind; code?: string; resource?: string; detail?: unknown; message?: string;
  /** Automatic retries stopped at maxRetries under these stage settings (see Coordinator.retrySettings). */
  parked?: { at: number; settings: string };
}
export interface Classified { kind: IssueKind; code: string; resource?: string; message: string; detail?: unknown }
export function maintenanceIssue(kind: IssueKind, code: string, resource: string, message: string): Error {
  return Object.assign(new Error(message), { maintenanceIssue: 1, kind, code, resource });
}
const LEGACY_MISSING_BINARY = "okf binary not found. Set OKF_BIN, restore this package's bin/ directory, or put okf on PATH.";
export const isBinaryIssue = (issue: Issue) => issue.code === "okf-binary" || issue.error === LEGACY_MISSING_BINARY;
/** Narrow compatibility reader for our old serialized validation errors, not fuzzy error suppression. */
function legacyValidation(message: string): Classified | undefined {
  const prefix = "Memory validation failed; planned changes retained for retry: ";
  if (!message.startsWith(prefix)) return;
  try {
    const result = JSON.parse(message.slice(prefix.length));
    const v = result.validation;
    if (result.ok !== false || !v || typeof v.bundle_path !== "string" || typeof v.is_conformant !== "boolean" || typeof v.gate_passed !== "boolean" ||
      ![v.errors, v.warnings, v.gate_findings].every(Array.isArray) ||
      ![v.orphans, v.broken_links].every((a) => a === null || Array.isArray(a))) return;
    const isolationOnly = result.exitCode === 1 && v.is_conformant && !v.gate_passed &&
      !v.errors.length && !v.warnings.length && !v.gate_findings.length && !v.broken_links?.length &&
      Array.isArray(v.orphans) && v.orphans.length > 0 && (v.stale_count === undefined || v.stale_count === 0);
    return { kind: "blocked", code: isolationOnly ? "orphan-policy-legacy" : "memory-validation", resource: v.bundle_path,
      message: isolationOnly ? "Knowledge review was blocked by the previous strict orphan policy; its saved plan remains pending." : "Knowledge-bundle validation is blocked; saved plans remain pending.", detail: result };
  } catch { return; }
}
export function classify(error: unknown): Classified {
  const e = error as { maintenanceIssue?: unknown; kind?: unknown; code?: unknown; resource?: unknown; message?: unknown; detail?: unknown } | null;
  const message = typeof e?.message === "string" ? e.message : String(error);
  if (e?.maintenanceIssue === 1 && ["deferred", "blocked", "error"].includes(e.kind as string) && typeof e.code === "string") {
    return { kind: e.kind as IssueKind, code: e.code, resource: typeof e.resource === "string" ? e.resource : undefined, message, detail: e.detail };
  }
  if (message === LEGACY_MISSING_BINARY) return { kind: "blocked", code: "okf-binary", message };
  // Older adapters reported capacity failures as exact plain messages; recognize only those.
  if (/^(?:Review|Maintenance|Summary model) stopped: length$/.test(message)) return { kind: "error", code: "model-output-limit", message };
  if (/^Model call timed out after \d+(?:\.\d+)?s$/.test(message)) return { kind: "error", code: "model-timeout", message };
  return legacyValidation(message) ?? { kind: "error", code: "operation-failed", message };
}
export function normalizeRecord(record: RecordState): RecordState {
  for (const issue of Object.values(record.errors ?? {})) {
    if (!issue) continue;
    if (issue.error === LEGACY_MISSING_BINARY && issue.code !== "okf-binary") {
      issue.kind = "blocked"; issue.code = "okf-binary"; issue.resource = record.cwd;
      continue; // preserve original counters/error/backoff; provenance was not recorded historically
    }
    if (issue.code === "operation-failed") {
      const legacy = classify(new Error(issue.error)).code;
      if (legacy === "model-output-limit" || legacy === "model-timeout") issue.code = legacy; // display/guidance only; counters and backoff unchanged
    }
    if (issue.kind && ["deferred", "blocked", "error"].includes(issue.kind)) continue;
    const result = classify(new Error(issue.error));
    issue.kind = result.kind; issue.code = result.code; issue.resource = result.resource; issue.detail = result.detail; issue.message = result.message;
    // Keep the original error/counters/backoff; classification never completes or drops work.
  }
  return record;
}
/** Optional adapter diagnostics; older adapters may report only the path. */
export function recoveryCase(detail: unknown) {
  const r = (detail as { recovery?: Record<string, unknown> } | undefined)?.recovery;
  if (!r) return;
  const path = r.casePath ?? r.pendingRepair;
  if (typeof path !== "string" || !path) return;
  const progress = typeof r.lastProgressAt === "number" ? new Date(r.lastProgressAt) : undefined;
  return { path, attempts: typeof r.attempts === "number" ? r.attempts : undefined,
    model: typeof r.model === "string" ? r.model : undefined, lastProgressAt: progress && Number.isFinite(progress.valueOf()) ? progress.toISOString() : typeof r.lastProgressAt === "string" ? r.lastProgressAt : undefined,
    cause: typeof r.cause === "string" ? r.cause : undefined };
}
export interface IssueGroup { kind: IssueKind; code: string; resource: string; message: string; paths: Set<string>; stages: Set<string>; retryAt: number; detail?: unknown; attempts: number; lastAttemptAt?: number; legacyHistory: boolean; parked?: number }
export function groupedIssues(records: RecordState[], enabled: (stage: string, r: RecordState) => boolean = () => true, workspaceHealth: WorkspaceHealthState[] = []): IssueGroup[] {
  const groups = new Map<string, IssueGroup>();
  const add = (cwd: string, path: string | undefined, issue: Issue, stage: string, bundle?: string) => {
    const info = issue.kind ? { kind: issue.kind, code: issue.code ?? "operation-failed", resource: issue.resource, message: issue.message ?? issue.error, detail: issue.detail } : classify(new Error(issue.error));
    const resource = info.resource ?? (info.code === "okf-binary" ? cwd : bundle ?? path ?? cwd);
    const key = JSON.stringify([info.kind, info.code, resource, recoveryCase(info.detail)?.path]);
    let group = groups.get(key);
    if (!group) { group = { kind: info.kind, code: info.code, resource, message: info.message, paths: new Set(), stages: new Set(), retryAt: issue.retryAt, detail: info.detail, attempts: issue.attempts ?? issue.failures, lastAttemptAt: issue.lastAttemptAt, legacyHistory: issue.attempts === undefined, parked: 0 }; groups.set(key, group); }
    if (issue.parked) group.parked = (group.parked ?? 0) + 1;
    if (path) group.paths.add(path);
    group.stages.add(stage); group.retryAt = Math.min(group.retryAt, issue.retryAt);
    group.attempts = Math.max(group.attempts, issue.attempts ?? issue.failures);
    if ((issue.lastAttemptAt ?? 0) >= (group.lastAttemptAt ?? 0) && issue.lastAttemptAt !== undefined) {
      group.lastAttemptAt = issue.lastAttemptAt; group.detail = info.detail; group.message = info.message;
    }
    group.legacyHistory ||= issue.attempts === undefined;
  };
  for (const record of records) {
    if (record.error) add(record.cwd, record.path, { failures: 0, retryAt: 0, error: record.error, kind: "blocked", code: "source-unavailable", resource: record.path }, "source");
    for (const [stage, issue] of Object.entries(record.errors ?? {})) if (issue && enabled(stage, record)) add(record.cwd, record.path, issue, stage);
  }
  for (const health of workspaceHealth) {
    if (health.issue) add(health.cwd, undefined, health.issue, "health", health.bundle);
    if (health.pushIssue) add(health.cwd, undefined, health.pushIssue, "push", health.bundle);
  }
  return [...groups.values()];
}
