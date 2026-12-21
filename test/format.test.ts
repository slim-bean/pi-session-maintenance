import assert from "node:assert/strict";
import { test } from "node:test";
import { parseConfig } from "../src/config.ts";
import { formatSessions, formatStatus, formatSettings, timeSpan, type Status } from "../src/format.ts";
import type { Capabilities } from "../src/protocol.ts";
import { normalizeRecord } from "../src/issues.ts";

const now = Date.UTC(2026, 9, 3, 12);
const caps: Capabilities = { memory: { protocol: 1, channel: "memory" }, summary: { protocol: 1, channel: "summary" } };
function status(): Status {
  return { enabled: true, currentSession: "/workspace/current.jsonl", currentSessionName: "Database comparison",
    ownsSession: true, foregroundBusy: false, peerBusy: false, idleRemainingSeconds: 120,
    owner: { key: "session", token: "private-owner-token", host: "local", pid: 1234, heartbeat: now },
    running: null, compactStarted: undefined, progress: "waiting for idle",
    control: { paused_until: 0, disabled: 0, cancel_seq: 4, last_activity: now }, spentToday: .03,
    configSource: { kind: "programmatic" }, resolvedIssues: [],
    config: parseConfig({}, "/workspace"), sessions: [{ path: "/workspace/current.jsonl", cwd: "/workspace", id: "abc", hash: "new", seen: now, retryAt: 0, failures: 0,
      name: "old title", entryCount: 3, review: { hash: "old", key: "m", at: now - 600_000 }, summary: { hash: "new", key: "s", at: now - 60_000 } }] };
}
test("human status shows ownership, delays, names, coverage and budgets without raw JSON/tokens", () => {
  const text = formatStatus(status(), caps, now);
  assert.match(text, /eligible in 2m/); assert.match(text, /this pi process \(PID 1234\)/);
  assert.match(text, /Database comparison \(foreground session\)/);
  assert.match(text, /new conversation since last pass/); assert.match(text, /Summary: freshness unknown.*last success 1m ago/);
  assert.match(text, /\$0\.03 \/ \$5\.00 today/);
  assert.doesNotMatch(text, /private-owner-token|cancel_seq|"sessions"|old title/);
});
test("off, suspension, observers, absent packages and errors have clear messages", () => {
  const s = status(); s.control!.paused_until = now + 1800_000; s.enabled = false;
  assert.match(formatStatus(s, caps, now), /Paused for 30m/);
  s.control!.disabled = 1; assert.match(formatStatus(s, caps, now), /Disabled for this workspace/);
  s.control!.disabled = 0; s.control!.paused_until = 0; s.ownsSession = false;
  assert.match(formatStatus(s, {}, now), /Observer/); assert.match(formatStatus(s, {}, now), /package not loaded/);
  s.sessions[0]!.errors = { summary: { failures: 1, retryAt: now + 30_000, error: "provider unavailable\nretry later\u001b[31m" } };
  const text = formatStatus(s, caps, now);
  assert.match(text, /Search summary error, retry in 30s: provider unavailable retry later/);
  assert.equal(text.includes("\u001b"), false);
});
test("coverage list is bounded and disabled compaction is described in settings", () => {
  const s = status();
  for (let i = 0; i < 30; i++) s.sessions.push({ ...s.sessions[0]!, path: `/workspace/archive-${i}.jsonl`, name: `Archive ${i}` });
  const text = formatStatus(s, caps, now);
  assert.equal(text.split("\n").filter((l) => l.startsWith("• ")).length, 8);
  assert.match(text, /23 more observed sessions/);
  const settings = formatSettings(s.config, "/workspace");
  assert.match(settings, /Compaction: off/); assert.match(settings, /Between-turn budget: off/);
  assert.match(settings, /Review model: automatic/);
  assert.equal(timeSpan(1800), "30m"); assert.equal(timeSpan(7200), "2h");
});
test("legacy output-limit failures get specific guidance; parked jobs say retries stopped and how to resume", () => {
  const s = status();
  s.sessions[0]!.errors = { review: { failures: 85, attempts: 85, retryAt: now + 1000_000, lastAttemptAt: now - 60_000,
    kind: "error", code: "operation-failed", error: "Review stopped: length", message: "Review stopped: length", parked: { at: now, settings: "[null,600,\"limited\",null,50]" } } };
  s.sessions = s.sessions.map(r => normalizeRecord(r));
  const text = formatStatus(s, caps, now);
  assert.match(text, /output-token limit/); assert.match(text, /splits a failing review section/);
  assert.match(text, /Automatic retry: stopped after 85 unsuccessful checks \(limit: 10 retries\)/);
  assert.match(text, /grants one more attempt/); assert.doesNotMatch(text, /Automatic retry: eligible|retry in/);
  s.config = parseConfig({ maxRetries: 100 }, "/workspace"); // a raised limit re-admits
  assert.doesNotMatch(formatStatus(s, caps, now), /Automatic retry: stopped/);
});

test("15 matching source receipts: one parked re-review is not current or never reviewed", () => {
  const s = status();
  const key = "policy:native-1:provider/model:ownership-full";
  const reviewCheck = { hash: "new", key };
  const prototype = { ...s.sessions[0]!, reviewCheck, review: { ...reviewCheck, at: now } };
  s.sessions = Array.from({ length: 15 }, (_, i) => ({ ...prototype, path: `/workspace/reviewed-${i}.jsonl` }));
  // A clean legacy daily-health suffix must not make an otherwise current receipt stale.
  s.sessions[1]!.review = { ...prototype.review, key: `${key}:health-2026-10-02-${"a".repeat(64)}` };
  s.sessions[0]!.errors = { review: { failures: 12, error: "Re-review failed after key check", kind: "error", retryAt: now + 60_000,
    parked: { at: now, settings: JSON.stringify([null, 600, "limited", null, 50]) } } };
  const text = formatStatus(s, caps, now, "summary");
  assert.match(text, /Knowledge review \(on\): 14 current at last check · 1 needs re-review · 0 never completed/);
  assert.match(text, /Session work: 1 parked/);
  assert.match(formatSessions(s, caps, 1, now), /needs re-review.*unresolved failed check or attempt/);
  assert.match(formatSessions(s, caps, 1, now), /Knowledge review parked, automatic retry stopped: Re-review failed after key check/);
});

test("a bundle health failure is visible without making a reviewed session stale or parked", () => {
  const s = status(); const row = s.sessions[0]!;
  row.reviewCheck = { hash: row.hash, key: "source-review" };
  row.review = { ...row.reviewCheck, at: now };
  s.workspaceHealth = [{ cwd: row.cwd, bundle: "/workspace/knowledge", healthKey: "today", issue: {
    kind: "blocked", code: "memory-validation", error: "Broken bundle link", retryAt: 0, failures: 1,
  } }];
  const text = formatStatus(s, caps, now, "summary");
  assert.match(text, /1 current at last check · 0 need re-review/);
  assert.match(text, /Workspace health \(\/workspace\/knowledge\): blocked: Broken bundle link/);
  assert.doesNotMatch(text, /Session work:.*blocked/);
});

test("coverage counts do not equate unobserved keys or non-live work to current", () => {
  const s = status();
  const a = s.sessions[0]!;
  s.sessions = [
    { ...a, review: { hash: a.hash, key: "reviewed", at: now }, active: { owner: "dead", pid: 1, stage: "review", started: now, progress: "recorded" } },
    { ...a, path: "b.jsonl", review: undefined, errors: { review: { failures: 0, kind: "deferred", retryAt: now + 100, error: "Waiting" } } },
    { ...a, path: "c.jsonl", entryCount: 0 },
    { ...a, path: "d.jsonl", active: { owner: "live", pid: 1234, stage: "summary", started: now, progress: "running" } },
  ];
  const text = formatStatus({ ...s, liveExecutorToken: "live" }, caps, now, "summary");
  assert.match(text, /Knowledge review \(on\): 0 current at last check · 1 needs re-review · 1 never completed · 1 freshness unknown · 1 empty/);
  assert.match(text, /Session work: 1 running · 1 deferred/);
  assert.doesNotMatch(text, /Recorded worker.*Knowledge review/);
});

test("all observed sessions have stable pages, archived paths and model origin", () => {
  const s = status();
  s.config.reviewModel = "provider/explicit";
  const a = s.sessions[0]!;
  s.sessions = Array.from({ length: 17 }, (_, i) => ({ ...a, name: `Archive ${i + 1}`, summaryModel: "provider/pinned",
    path: `/workspace/2026-10-${String(i + 1).padStart(2, "0")}T01-02-03-456Z_archive.jsonl`, seen: now + i }));
  const expected = [["Archive 17", 8], ["Archive 9", 8], ["Archive 1", 1]] as const;
  for (let p = 1; p <= 3; p++) {
    const out = formatSessions(s, caps, p, now);
    assert.match(out, new RegExp(`page ${p}/3`));
    assert.equal(out.match(/^• /gm)?.length, expected[p - 1]![1]);
    assert.match(out, new RegExp(`^• ${expected[p - 1]![0]}$`, "m"));
  }
  const last = formatSessions(s, caps, 3, now);
  assert.match(last, /Session date \(filename\): 2026-10-01T01:02:03\.456Z/);
  assert.match(last, /Path: "\/workspace\/2026-10-01T01-02-03-456Z_archive\.jsonl"/);
  assert.match(last, /provider\/explicit \(configured\)/);
  assert.match(last, /provider\/pinned \(session pin\)/);
  assert.match(last, /Previous: \/maintenance status --sessions 2/);
  assert.doesNotMatch(last, /Next:/);
  assert.throws(() => formatSessions(s, caps, 4, now), /whole number from 1 to 3/);
  assert.throws(() => formatSessions(s, caps, 1.5, now), /whole number/);
});

test("expected-key mismatch and an incomplete re-review are different evidence", () => {
  const s = status();
  const a = s.sessions[0]!;
  s.sessions = [
    { ...a, path: "a.jsonl", review: { hash: a.hash, key: "old policy", at: now }, reviewCheck: { hash: a.hash, key: "new policy" } },
    { ...a, path: "b.jsonl", review: { hash: a.hash, key: "same", at: now }, reviewCheck: { hash: a.hash, key: "same" }, reviewPending: true },
    { ...a, path: "c.jsonl", review: { hash: a.hash, key: "same", at: now }, reviewCheck: { hash: "older source", key: "same" }, reviewPending: true },
  ];
  assert.match(formatStatus(s, caps, now, "summary"), /Knowledge review \(on\): 0 current at last check · 2 need re-review · 0 never completed · 1 freshness unknown/);
  const page = formatSessions(s, caps, 1, now);
  assert.match(page, /stale \(last observed review key changed\)/);
  assert.match(page, /needs re-review \(recorded re-review has not completed\)/);
});
