import { basename } from "node:path";
import { homedir } from "node:os";
import { describeConfigSource, type Config } from "./config.ts";
import type { Capabilities } from "./protocol.ts";
import type { RecordState } from "./store.ts";
import { groupedIssues, recoveryCase } from "./issues.ts";
import { nextSteps } from "./guidance.ts";
import { coverage, coverageCounts, parked, runningStage, stageEnabled, workCounts, workStages, workState, type CoverageStage, type HumanStatus } from "./session-status.ts";

export type { Status } from "./session-status.ts";
const clean = (text: string, max = 200) => {
  const value = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
};
export const prettyPath = (path: string) => path === homedir() ? "~" : path.startsWith(homedir() + "/") ? "~" + path.slice(homedir().length) : path;
export function timeSpan(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.ceil(seconds))}s`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.round(seconds / 360) / 10}h`;
  return `${Math.round(seconds / 8640) / 10}d`;
}
export const money = (n: number) => `$${n.toFixed(n > 0 && n < 0.01 ? 4 : 2)}`;
const onOff = (value: boolean) => value ? "on" : "off";
const names: Record<string, string> = { health: "Workspace health", upgrade: "OKF upgrade", review: "Knowledge review", summary: "Search summary", run: "Search summary", push: "Knowledge push", compact: "Compaction" };
export const stageName = (stage: string) => names[stage] ?? clean(stage);
export function sessionLabel(record: Pick<RecordState, "name" | "path" | "id">): string {
  if (record.name) return clean(record.name, 100);
  const date = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})/.exec(basename(record.path));
  const id = record.id.length > 12 ? record.id.slice(0, 8) : record.id;
  return date ? `${date[1]} ${date[2]}:${date[3]} · ${clean(id, 30)}` : clean(basename(record.path), 100);
}
const stageStatus = (enabled: boolean, available: unknown) => !enabled ? "off" : !available ? "package not loaded" : "on";
const sessionDate = (path: string) => /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:[-.]\d{3})?Z)(?:_|\.jsonl$)/.exec(basename(path))?.[1]?.replace(/T(\d{2})-(\d{2})-(\d{2})(?:[-.](\d{3}))?Z/, (_, h, m, s, ms) => `T${h}:${m}:${s}.${ms ?? "000"}Z`);
const date = (at: number) => Number.isFinite(new Date(at).getTime()) ? new Date(at).toISOString() : "unknown";
function coverageText(record: RecordState, stage: CoverageStage, config: Config, caps: Capabilities, now: number): string {
  const isReview = stage === "review";
  const { state, reason } = coverage(record, stage);
  const label = { current: "current at last check", stale: "stale", "needs-work": isReview ? "needs re-review" : "needs a new summary", never: "never completed", unknown: "freshness unknown", empty: "no conversation yet" }[state];
  const receipt = record[stage];
  const setting = isReview ? config.reviewModel : config.summaryModel;
  const pinned = isReview ? record.reviewModel : record.summaryModel;
  const model = setting ? `${clean(setting)} (configured)` : pinned ? `${clean(pinned)} (session pin)` : "automatic (not pinned)";
  const availability = stageStatus(isReview ? config.knowledge : config.summaries, isReview ? caps.memory : caps.summary);
  return `${label}${reason ? ` (${reason})` : ""}${receipt ? `; last success ${timeSpan(Math.max(0, now - receipt.at) / 1000)} ago` : ""} · model: ${model}${availability !== "on" ? ` · ${availability}` : ""}`;
}
export function sessionLines(r: RecordState, status: HumanStatus, caps: Capabilities, now: number, showPath = false): string[] {
  const name = r.path === status.currentSession ? status.currentSessionName ?? r.name : r.name;
  const lines = [`• ${sessionLabel({ ...r, name })}${r.path === status.currentSession ? " (foreground session)" : ""}`];
  if (showPath) lines.push(`  Session date (filename): ${sessionDate(r.path) ?? "unknown"} · last observed: ${date(r.seen)}`,
    `  Path: ${JSON.stringify(r.path).replace(/[\u007f-\u009f]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).slice(0, 1024)}`);
  lines.push(`  Knowledge: ${coverageText(r, "review", status.config, caps, now)}`, `  Summary: ${coverageText(r, "summary", status.config, caps, now)}`);
  const active = runningStage(r, status);
  if (active) lines.push(`  Running: ${stageName(active)}${r.active ? ` · PID ${r.active.pid}: ${clean(r.active.progress, 160)}` : ""}`);
  if (r.path === status.currentSession && status.config.compaction.enabled && r.compact) lines.push(`  Last compaction: ${timeSpan(Math.max(0, now - r.compact.at) / 1000)} ago`);
  if (r.pushPending) lines.push(`  Push pending (recorded)${stageEnabled("push", r, status, caps) ? "" : " · push off or package not loaded"}`);
  if (r.error) lines.push(`  Source: ${clean(r.error, 240)}`);
  for (const stage of workStages) {
    const issue = r.errors?.[stage];
    if (!issue) continue;
    const state = workState(r, stage, status, caps) ?? "recorded issue (stage off or package not loaded)";
    const retry = state === "running" ? "previous check" : state === "parked" ? "automatic retry stopped" : issue.retryAt > now ? `retry in ${timeSpan((issue.retryAt - now) / 1000)}` : "no recorded backoff";
    const checked = issue.lastAttemptAt === undefined ? "last check time not recorded" : `last checked ${timeSpan(Math.max(0, now - issue.lastAttemptAt) / 1000)} ago`;
    lines.push(`  ${stageName(stage)} ${state === "failed" ? "error" : state}, ${retry}: ${clean(issue.message ?? issue.error, 240)} · ${checked}`);
  }
  return lines;
}
const coverageLegend = "Saved ledger only. Current means source and expected key matched at the last recorded check, not a live check. Models show current selection, not necessarily the model of a past receipt.";
export const sessionPageSize = 8;
// Stable across scheduler polls: `seen` and active state change, paths don't.
export const sessionsByDate = (rows: RecordState[]) => [...rows].sort((a, b) => (sessionDate(b.path) ?? "").localeCompare(sessionDate(a.path) ?? "") || a.path.localeCompare(b.path));
export function formatSessions(status: HumanStatus, caps: Capabilities, page = 1, now = Date.now()): string {
  const pageSize = sessionPageSize;
  const records = sessionsByDate(status.sessions);
  const pages = Math.max(1, Math.ceil(records.length / pageSize));
  if (!Number.isSafeInteger(page) || page < 1 || page > pages) throw new Error(`Session page must be a whole number from 1 to ${pages}. Use /maintenance status --sessions [page].`);
  const start = (page - 1) * pageSize;
  const rows = records.slice(start, start + pageSize);
  return [`Observed workspace sessions · page ${page}/${pages} · ${rows.length ? `${start + 1}–${start + rows.length} of ` : ""}${records.length}`,
    coverageLegend, ...(rows.length ? rows.flatMap(r => ["", ...sessionLines(r, status, caps, now, true)]) : ["No sessions observed by maintenance yet."]),
    ...(page > 1 ? [`Previous: /maintenance status --sessions ${page - 1}`] : []),
    ...(page < pages ? [`Next: /maintenance status --sessions ${page + 1}`] : []),
  ].join("\n");
}
export function formatStatus(status: HumanStatus, caps: Capabilities, now = Date.now(), view: "summary" | "details" = "details", sessionsPerPage = sessionPageSize): string {
  const cfg = status.config;
  const suspended = (status.control?.paused_until ?? 0) > now;
  const off = !cfg.enabled || Boolean(status.control?.disabled);
  const mode = off ? "off" : suspended ? "suspended" : "enabled";
  const records = status.sessions.map((r) => r.path === status.currentSession && status.currentSessionName ? { ...r, name: status.currentSessionName } : r).sort((a, b) => Number(b.path === status.currentSession) - Number(a.path === status.currentSession) || Number(Boolean(runningStage(b, status))) - Number(Boolean(runningStage(a, status))) || b.seen - a.seen);
  const label = (path: string) => {
    const record = records.find((r) => r.path === path);
    return record ? sessionLabel(record) : clean(basename(path), 100);
  };
  const healthJobs = status.workspaceHealth ?? [];
  const peerHealth = healthJobs.find(h => status.liveExecutorToken && h.active?.owner === status.liveExecutorToken);
  const active = status.running ?? peerHealth?.active ?? records.find(r => runningStage(r, status))?.active;
  let state: string;
  if (status.running) state = `${stageName(status.running.stage)} in progress — ${status.running.bundle ? clean(prettyPath(status.running.bundle)) : label(status.running.path)}`;
  else if (active) state = `Recorded worker in another window: ${stageName(active.stage)}`;
  else if (off) state = status.control?.disabled ? "Disabled for this workspace (/maintenance on to resume)" : "Disabled in settings";
  else if (suspended) state = `Paused for ${timeSpan((status.control!.paused_until - now) / 1000)} (until ${new Date(status.control!.paused_until).toLocaleTimeString()})`;
  else if (!status.ownsSession && status.owner) state = "Observer — another pi process handles this session";
  else if (status.foregroundBusy || status.peerBusy) state = "Waiting for foreground work to finish";
  else if (status.spentToday >= cfg.dailyBudget) state = "Daily model budget reached; retries resume when the UTC day changes";
  else if (status.idleRemainingSeconds > 0) state = `Waiting for idle — eligible in ${timeSpan(status.idleRemainingSeconds)}`;
  else state = "Ready for maintenance";
  const stages = [
    `upgrades ${!cfg.upgrades ? "off" : caps.memory ? "on" : "not loaded"}`,
    `knowledge ${!cfg.knowledge ? "off" : caps.memory ? "on" : "not loaded"}`,
    `summaries ${!cfg.summaries ? "off" : caps.summary ? "on" : "not loaded"}`,
    `compaction ${onOff(cfg.compaction.enabled)}`, `push ${!cfg.push ? "off" : caps.memory ? "on" : "not loaded"}`,
  ];
  const owner = status.owner ? status.ownsSession ? `this pi process (PID ${status.owner.pid})` : `PID ${status.owner.pid} on ${clean(status.owner.host)}` : "not claimed yet";
  const work = workCounts(records, status, caps);
  const countLine = (stage: CoverageStage) => {
    const counts = coverageCounts(records, stage);
    const availability = stage === "review" ? stageStatus(cfg.knowledge, caps.memory) : stageStatus(cfg.summaries, caps.summary);
    const pending = counts.stale + counts["needs-work"];
    const action = stage === "review" ? "re-review" : pending === 1 ? "a new summary" : "new summaries";
    return `${stageName(stage)} (${availability}): ${counts.current} current at last check · ${pending} ${pending === 1 ? "needs" : "need"} ${action} · ${counts.never} never completed` +
      (counts.unknown ? ` · ${counts.unknown} freshness unknown` : "") + (counts.empty ? ` · ${counts.empty} empty` : "");
  };
  const counts = [`Recorded coverage (${records.length} observed sessions)`, countLine("review"), countLine("summary")];
  const workStates = Object.entries(work).filter(([, n]) => n !== 0).map(([state, n]) => `${n} ${state}`);
  if (workStates.length) counts.push(`Session work: ${workStates.join(" · ")}`);
  const pushes = records.filter(r => r.pushPending).length;
  if (pushes) counts.push(`${pushes} recorded pending pushes (${stageStatus(cfg.push, caps.memory)})`);
  for (const h of healthJobs.slice(0, view === "summary" ? 2 : 8)) {
    const live = status.running?.bundle === h.bundle ? status.running.stage : peerHealth === h ? h.active?.stage : undefined;
    const result = live ? `${stageName(live)} running` : h.issue ? `${h.issue.kind ?? "error"}: ${clean(h.issue.message ?? h.issue.error, 160)}` :
      h.receipt?.key === h.healthKey ? "current at last check" : "due at last check";
    counts.push(`Workspace health (${clean(prettyPath(h.bundle))}): ${result}${h.pushIssue ? ` · push: ${clean(h.pushIssue.message ?? h.pushIssue.error, 120)}` : h.pushPending ? " · push pending" : ""}`);
    if (view === "details" && h.receipt) counts.push(`  Last successful bundle check: ${date(h.receipt.at)}`);
  }
  const issueRecords = records.map(r => ({ ...r, errors: Object.fromEntries(workStages.flatMap(stage => {
    const issue = r.errors?.[stage];
    return issue ? [[stage, parked(r, stage, cfg) ? issue : { ...issue, parked: undefined }]] : [];
  })) }));
  const groups = groupedIssues(issueRecords, (stage, r) => stageEnabled(stage, r, status, caps));
  if (view === "summary") {
    const ago = (at: number) => `${timeSpan(Math.max(0, now - at) / 1000)} ago`;
    const lines = [`Session maintenance · ${mode}`, `Now: ${state}`];
    if (status.running) {
      const run = status.running;
      lines.push(`  ${clean(status.progress || stageName(run.stage), 140)} · last event ${ago(run.lastEvent)}`);
      if (run.stage === "review" || run.stage === "upgrade" || run.stage === "push") {
        const record = records.find(r => r.path === run.path);
        const recovery = recoveryCase(record?.errors?.[run.stage]?.detail);
        if (/recovery/i.test(status.progress)) lines.push(`  Last recorded recovery progress: ${recovery?.lastProgressAt ?? "unknown"}`);
      }
    }
    const latestReview = records.reduce((at, r) => Math.max(at, r.review?.at ?? 0), 0);
    lines.push(...counts);
    if (latestReview) lines.push(`Last completed review: ${ago(latestReview)}.`);
    const attention = groups.filter(g => g.kind !== "deferred").sort((a, b) => Number(Boolean(b.parked)) - Number(Boolean(a.parked)));
    const pages = attention.length ? sessionsByDate(records) : [];
    for (const g of attention.slice(0, 2)) {
      const stopped = g.parked && g.attempts > cfg.maxRetries;
      lines.push(`Attention: ${stopped ? "Automatic retries stopped" : g.kind === "blocked" ? "Blocked" : "Last attempt failed"} (${[...g.stages].map(stageName).join(", ")}). ${clean(g.message.replace(/^Autonomous recovery encountered an execution\/provider failure and will retry automatically:\s*/, ""), 160)}`);
      const i = pages.findIndex(r => g.paths.has(r.path));
      if (i >= 0) lines.push(`  ${sessionLabel(pages[i]!)}${g.paths.size > 1 ? ` (+${g.paths.size - 1} other sessions)` : ""} · /maintenance status --sessions ${Math.floor(i / sessionsPerPage) + 1}`);
    }
    if (attention.length > 2) lines.push(`  ${attention.length - 2} more issues in details.`);
    lines.push("Inspect:", ...(active ? ["  /maintenance watch — follow the running job"] : []), "  /maintenance history — inspect past attempts", "  /maintenance status --sessions [page] — browse all observed sessions", "  /maintenance status --details — settings, per-session work and failure reasons");
    return lines.join("\n");
  }
  const advisoryNotes = new Map<string, { at: number; message: string }>();
  for (const r of records) {
    const detail = r.review?.detail as { bundle?: string; advisories?: { code: string; message: string }[] } | undefined;
    if (!r.review || !Array.isArray(detail?.advisories)) continue;
    for (const note of detail.advisories) {
      if (typeof note?.message !== "string" || typeof note.code !== "string") continue;
      const key = JSON.stringify([detail.bundle ?? r.cwd, note.code]);
      if ((advisoryNotes.get(key)?.at ?? -1) <= r.review.at) advisoryNotes.set(key, { at: r.review.at, message: note.message });
    }
  }
  const lines = [
    `Session maintenance · ${mode}`, `State: ${state}`, `Owner: ${owner}`,
    `Stages: ${stages.join(" · ")}`,
    `Memory ownership: ${cfg.memoryOwnership === "full" ? "full — agent-owned recovery; no human approval" : "limited — structural repair"}`,
    `Recovery turn limit: ${cfg.recoveryMaxTurns} model turns per opportunity (cost budgets still apply)`,
    `Schedule: after ${timeSpan(cfg.idleSeconds)} idle · check every ${timeSpan(cfg.pollSeconds)}`,
    `Daily session rotation: ${cfg.sessionRotation.enabled ? `on · YYYY-MM-DD · ${cfg.sessionRotation.timeZone}${status.sessionRotation?.progress ? ` · ${clean(status.sessionRotation.progress)}` : ""}` : "off"}`,
    `Model call / compaction timeout: ${timeSpan(cfg.modelTimeoutSeconds)} · automatic retries: up to ${cfg.maxRetries} per failing job`,
    `Budget: ${money(status.spentToday)} / ${money(cfg.dailyBudget)} today · ${money(cfg.maxCostPerCycle)} per opportunity (approx.)`,
    ...counts,
    `Issues: ${groups.filter((g) => g.kind === "error").length} errors · ${groups.filter((g) => g.kind === "blocked").length} blockers · ${groups.filter((g) => g.kind === "deferred").length} waiting`,
  ];
  if (status.configSource) lines.push(`Configuration: ${clean(describeConfigSource(status.configSource), 500)}`);
  if (status.resolvedIssues?.length) lines.push(`Resolved issues: ${status.resolvedIssues.length} recent archived record(s); original errors/counters retained in state.db.`);
  if (status.progress && status.progress !== "waiting for idle") lines.push(`Latest: ${clean(status.progress, 240)}`);
  if (status.running?.transcript) lines.push(`Transcript: ${clean(prettyPath(status.running.transcript), 500)}`,
    `Inspect: /maintenance watch · last event ${timeSpan(Math.max(0, now - status.running.lastEvent) / 1000)} ago`);
  if (groups.length) {
    lines.push("", "Unresolved maintenance issues (last recorded checks; shared resources counted once)");
    for (const g of groups.slice(0, 8)) {
      const kind = g.kind === "deferred" ? "Waiting" : g.kind === "blocked" ? "Blocked" : "Error";
      // A raised maxRetries re-admits immediately; settings changes are confirmed by the next attempt.
      const parked = Boolean(g.parked) && g.attempts > cfg.maxRetries;
      const retry = parked ? "automatic retry stopped" : g.retryAt > now ? `retry in ${timeSpan((g.retryAt - now) / 1000)}` : "retry eligible";
      lines.push(`• ${kind}: ${clean(g.message, 240)}`);
      lines.push(`  ${prettyPath(g.resource)} · affects ${g.paths.size} session(s) · ${retry}`);
      const recovery = recoveryCase(g.detail);
      if (recovery) {
        lines.push(`  Recovery case: ${clean(prettyPath(recovery.path), 500)}`);
        lines.push(`  Case attempts: ${recovery.attempts ?? "unknown"} · model: ${clean(recovery.model ?? "unknown")} · last recorded progress: ${clean(recovery.lastProgressAt ?? "not recorded")}`);
        if (recovery.cause) lines.push(`  Cause: ${clean(recovery.cause, 240)}`);
      }
      if (g.attempts > 0) {
        const history = g.legacyHistory ? `Recorded unsuccessful checks: up to ${g.attempts} for an affected job (legacy history).` :
          g.attempts === 1 ? "First unsuccessful check; no retry recorded yet." : `${g.attempts} unsuccessful checks for an affected job; already retried ${g.attempts - 1} time(s).`;
        lines.push(`  History: ${history}${g.lastAttemptAt !== undefined ? ` Last check ${timeSpan(Math.max(0, now - g.lastAttemptAt) / 1000)} ago.` : " Last check time not recorded."}`);
      } else lines.push("  History: no attempt history recorded for this condition.");
      const guidance = nextSteps({ ...g, parked: parked ? g.parked : 0 });
      lines.push(`  Next: ${guidance.intervention === "needed" ? "Action needed before this can pass." : guidance.intervention === "suggested" ? "Investigation recommended; repeated retries have not resolved it." : "No intervention required yet."}`);
      for (const action of guidance.actions.slice(0, 6)) lines.push(`    ${clean(action, 400)}`);
      if (guidance.actions.length > 6) lines.push("    More findings remain in memory_validate.");
      const modelWork = [...g.stages].some((stage) => stage !== "push" && stage !== "source");
      if (parked) lines.push(`  Automatic retry: stopped after ${g.attempts} unsuccessful checks (limit: ${cfg.maxRetries} retries). Resumes when the conversation changes, the stage's model/timeout/ownership/recovery-limit settings change, or maxRetries is raised.`);
      else if (off) lines.push("  Automatic retry: paused while maintenance is off; /maintenance on enables it.");
      else if (suspended) lines.push(`  Automatic retry: after the pause ends (${timeSpan((status.control!.paused_until - now) / 1000)}), at a safe idle window.`);
      else if (modelWork && status.spentToday >= cfg.dailyBudget) lines.push("  Automatic retry: after the UTC daily budget resets (or an approved budget increase), at safe idle.");
      else if (status.foregroundBusy || status.peerBusy) {
        lines.push(`  Automatic retry: at a safe idle window after foreground work finishes; normal idle delay is ${timeSpan(cfg.idleSeconds)} (${retry}).${guidance.intervention === "needed" ? " Retrying alone cannot repair this prerequisite." : ""}`);
      } else {
        const wait = Math.max(0, (g.retryAt - now) / 1000, status.idleRemainingSeconds);
        lines.push(`  Automatic retry: ${wait > 0 ? `eligible in ${timeSpan(wait)}, then at` : "at the next"} safe idle window.${guidance.intervention === "needed" ? " Retrying alone cannot repair this prerequisite." : ""}`);
      }
      lines.push(`  Retry now: /maintenance retry ${parked ? "grants one more attempt" : "removes backoff"} immediately at the earliest safe idle window${status.owner && !status.ownsSession ? `; run it in owner PID ${status.owner.pid}'s window` : ""}. Active turns are not interrupted.`);
    }
    if (groups.length > 8) lines.push(`… ${groups.length - 8} more distinct issues`);
  }
  if (status.resolvedIssues?.length) {
    lines.push("", "Recently resolved issues (historical; not counted above)");
    for (const entry of status.resolvedIssues.slice(0, 4)) {
      lines.push(`• ${stageName(entry.stage)} · ${label(entry.path)} · resolved ${timeSpan(Math.max(0, now - entry.at) / 1000)} ago: ${clean(entry.issue.message ?? entry.issue.error, 200)}`);
    }
  }
  if (advisoryNotes.size) {
    lines.push("", "Last validation advisories (do not block commits)");
    for (const note of [...advisoryNotes.values()].slice(0, 4)) lines.push(`• ${clean(note.message, 240)}`);
  }
  if (records.length) {
    lines.push("", "Recent sessions");
    for (const r of records.slice(0, 8)) lines.push(...sessionLines(r, status, caps, now));
    if (records.length > 8) lines.push(`… ${records.length - 8} more observed sessions. See /maintenance status --sessions [page].`);
    lines.push(coverageLegend);
  }
  lines.push("", "/maintenance settings · suspend 30m · run · retry");
  return lines.join("\n");
}
export function formatSettings(cfg: Config, cwd: string): string {
  return [
    "Maintenance settings", `File: ${prettyPath(cwd + "/.pi/maintenance.json")}`,
    `Enabled: ${onOff(cfg.enabled)} · Idle delay: ${timeSpan(cfg.idleSeconds)} · Poll interval: ${timeSpan(cfg.pollSeconds)}`,
    `OKF upgrades: ${onOff(cfg.upgrades)} · Knowledge review: ${onOff(cfg.knowledge)} · Search summaries: ${onOff(cfg.summaries)}`,
    `Memory ownership: ${cfg.memoryOwnership === "full" ? "full — autonomous tool-capable recovery" : "limited — structural repair only"}`,
    `Recovery turn limit: ${cfg.recoveryMaxTurns} model turns per opportunity (cost budgets still apply)`,
    `Memory Git identity: ${cfg.memoryGitIdentity ? clean(`${cfg.memoryGitIdentity.name} <${cfg.memoryGitIdentity.email}>`) : "existing Git configuration (no invented identity)"}`,
    `Review model: ${cfg.reviewModel ? clean(cfg.reviewModel) : "automatic (pinned per session)"}`,
    `Summary model: ${cfg.summaryModel ? clean(cfg.summaryModel) : "automatic (pinned per session)"}`,
    `Model budget: ${money(cfg.maxCostPerCycle)} per opportunity · ${money(cfg.dailyBudget)} per UTC day (approx.)`,
    `Compaction: ${onOff(cfg.compaction.enabled)} · Idle floor: ${cfg.compaction.minTokens.toLocaleString()} tokens · Between-turn budget: ${cfg.compaction.budgetTokens?.toLocaleString() ?? "off"}`,
    `Daily session rotation: ${onOff(cfg.sessionRotation.enabled)} · Calendar time zone: ${cfg.sessionRotation.timeZone} · Name: YYYY-MM-DD`,
    `Push to configured upstream: ${onOff(cfg.push)}`,
    `Model call / compaction timeout: ${timeSpan(cfg.modelTimeoutSeconds)} · Automatic retry limit: ${cfg.maxRetries} per failing job`,
    `Private model transcripts: ${onOff(cfg.modelTranscripts)} · /maintenance watch · /maintenance history`,
    `Private state: ${prettyPath(cfg.stateDir)} (change requires reload)`,
  ].join("\n");
}
