import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync, readFileSync, realpathSync, unlinkSync, existsSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { Coordinator } from "../src/coordinator.ts";
import { parseConfig } from "../src/config.ts";
import { Store, reviewReceiptMatches } from "../src/store.ts";
import { formatStatus } from "../src/format.ts";

async function fixture(options: any = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "maintenance-flow-")));
  // Model a live process: synthetic heartbeats must not predate its real birth on non-Linux hosts.
  let clock = Math.ceil(Date.now() / 86_400_000) * 86_400_000 + 1000; let idle = true; let pending = false; let upgraded = options.upgraded ?? false; let tokens = 60000;
  const path = join(dir, "session.jsonl");
  const entries: any[] = [{ type: "message", id: "a", parentId: null, message: { role: "user", content: "a useful decision" } }];
  const save = (target = path) => writeFileSync(target, [{ type: "session", id: target, cwd: dir }, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n");
  save();
  const calls: string[] = [];
  const summaryCache = new Map<string, string>();
  const notifications: string[] = [];
  const footers: string[] = [];
  const ctx: any = { cwd: dir, isIdle: () => idle, hasPendingMessages: () => pending,
    getContextUsage: () => ({ tokens }), abort() {},
    sessionManager: { getSessionFile: () => path, getEntries: () => entries },
    ui: { setStatus(key: string, value: string) { if (key === "maintenance" && value !== undefined) footers.push(value); }, notify(text: string) { notifications.push(text); } },
    compact({ onComplete }: any) { calls.push("compact"); writeFileSync(path, JSON.stringify({ type: "compaction", summary: "metadata" }) + "\n", { flag: "a" }); onComplete(); },
  };
  const bus = { emit(channel: string, r: any) {
    if (channel === "pi-session-maintenance:capabilities:v1") {
      if (options.memory !== false) r.capabilities.memory = { protocol: 1, channel: "memory" };
      if (options.summary !== false) r.capabilities.summary = { protocol: 1, channel: "summary" };
      return;
    }
    if (r.operation === "status") {
      r.result = Promise.resolve(channel === "memory" ? { available: true, upgraded, key: "memory:1", orphanPolicy: options.orphanPolicy,
        repairPolicy: options.repairPolicy, ownershipProtocol: options.ownershipProtocol,
        ...options.memoryStatus?.(r, dir) } : { key: "summary:1", complete: summaryCache.get(r.path) === r.sourceHash }); return;
    }
    calls.push(r.operation);
    assert.equal(r.memoryOwnership, options.config?.memoryOwnership ?? "limited");
    assert.deepEqual(r.memoryGitIdentity, options.config?.memoryGitIdentity);
    assert.equal(r.modelTranscripts, options.config?.modelTranscripts ?? true);
    assert.equal(r.modelTimeoutMs, (options.config?.modelTimeoutSeconds ?? 600) * 1000);
    assert.equal(r.recoveryMaxTurns, options.config?.recoveryMaxTurns ?? 50);
    r.assertSource();
    r.result = Promise.resolve().then(() => {
      if (options.fail === r.operation) throw Object.assign(new Error("synthetic failure"), options.issue ?? {});
      if (r.operation === "health") return options.health(r, dir);
      if (r.operation === "upgrade") upgraded = true;
      if (r.operation === "run") summaryCache.set(r.path, r.sourceHash);
      r.onUsage({ cost: { total: options.cost ?? 0.01 } });
      return { key: channel === "memory" ? "memory:1" : "summary:1", complete: true };
    });
  } };
  const config = parseConfig({ idleSeconds: 1, stateDir: join(dir, "state"), compaction: { enabled: true, minTokens: 0 }, ...options.config }, dir);
  const store = new Store(config.stateDir, () => clock, undefined, options.probe);
  const c = new Coordinator(bus, store, config, () => clock);
  await c.attach(ctx);
  return { c, ctx, store, calls, dir, path, entries, save, notifications, footers, bus,
    set idle(v: boolean) { idle = v; }, set pending(v: boolean) { pending = v; }, set tokens(v: number) { tokens = v; },
    advance(ms = 2000) { clock += ms; }, async close() { await c.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("workspace health persists the resulting key once for the bundle, not per source", async () => {
  let healthKey = "before";
  const f = await fixture({ upgraded: true, summary: false,
    memoryStatus: (r: any, dir: string) => {
      const bundle = join(dir, "memory");
      assert.equal(r.workspaceHealthProtocol, 1);
      if (r.source) { assert.equal(r.knownHealthBundle, bundle); return { bundle }; }
      return { bundle, healthKey };
    },
    health: (r: any, dir: string) => {
      assert.equal(r.workspaceHealthProtocol, 1); assert.equal(r.bundle, join(dir, "memory"));
      assert.equal(r.source, undefined); assert.equal(r.sourceHash, undefined); assert.equal(r.path, undefined);
      assert.equal(r.model, undefined); // the archived source's pin cannot become the workspace model
      r.onUsage({ cost: { total: 0.02 } });
      return { complete: true, key: healthKey = "after" };
    }, config: { compaction: { enabled: false } } });
  try {
    const archive = join(f.dir, "archive.jsonl"); f.save(archive); f.c.enqueue(archive);
    unlinkSync(f.path); f.entries.length = 0;
    const archivedRecord = f.store.get(archive)!;
    archivedRecord.reviewModel = "retired/archive-pin";
    f.store.put(archivedRecord);
    f.advance(); await f.c.tick();
    assert.deepEqual(f.calls, ["health"]);
    assert.equal(f.store.get(archive)!.review, undefined);
    assert.equal(f.store.get(f.path)!.review, undefined);
    const [health] = f.c.status().workspaceHealth!;
    assert.equal(health.receipt?.key, "after");
    assert.equal(health.healthKey, "after");
    assert.equal(health.active, undefined);
    assert.equal(f.store.spent(), 0.02);
    const reopened = new Store(f.c.config.stateDir);
    try { assert.equal(reopened.getHealth(f.dir, health.bundle)?.receipt?.key, "after"); }
    finally { reopened.close(); }
    f.advance(); await f.c.tick();
    assert.deepEqual(f.calls, ["health", "review"]);
    f.entries.push({ type: "message", id: "a", parentId: null, message: { role: "user", content: "open saved conversation" } });
    f.save(); f.c.enqueue(f.path);
    f.advance(); await f.c.tick();
    assert.deepEqual(f.calls, ["health", "review", "review"]);
  } finally { await f.close(); }
});

test("source-free manual health and workspace push run with no conversation or backlog", async () => {
  const f = await fixture({ upgraded: true, summary: false,
    config: { push: true, reviewModel: "configured/workspace-model", compaction: { enabled: false } },
    memoryStatus: (_r: any, dir: string) => ({ bundle: join(dir, "memory"), healthKey: "health:1" }),
    health: (r: any) => { assert.equal(r.source, undefined); assert.equal(r.model, "configured/workspace-model");
      return { complete: true, key: "health:1" }; },
  });
  try {
    unlinkSync(f.path); f.entries.length = 0;
    f.ctx.sessionManager.getSessionFile = () => undefined;
    await f.c.attach(f.ctx);
    assert.match(await f.c.runNow(), /Started health/);
    while (f.c.status().running) await new Promise(resolve => setImmediate(resolve));
    const emit = f.bus.emit.bind(f.bus);
    f.bus.emit = (channel, r) => {
      if (r.operation === "push") { assert.equal(r.source, undefined); assert.equal(r.bundle, join(f.dir, "memory")); }
      return emit(channel, r);
    };
    f.advance(); await f.c.tick();
    assert.deepEqual(f.calls, ["health", "push"]);
    assert.equal(f.store.get(f.path)?.review, undefined);
    assert.equal(f.store.get(f.path)?.retired, true);
    assert.deepEqual(f.c.status().sessions, []);
    assert.equal(f.c.status().workspaceHealth![0].pushPending, false);
  } finally { await f.close(); }
});

test("parked health and parked source review do not prevent the other from running", async () => {
  for (const fail of ["health", "review"] as const) {
    let healthKey: string | undefined = fail === "health" ? "first" : undefined;
    const f = await fixture({ upgraded: true, fail, summary: false,
      config: { maxRetries: 0, compaction: { enabled: false } },
      memoryStatus: (_r: any, dir: string) => ({ bundle: join(dir, "memory"), healthKey }),
      health: () => ({ complete: true, key: healthKey }),
    });
    try {
      f.advance(); await f.c.tick();
      assert.deepEqual(f.calls, [fail]);
      healthKey ??= "second";
      f.advance(3600_000); await f.c.tick();
      assert.deepEqual(f.calls, [fail, fail === "health" ? "review" : "health"]);
      f.advance(3600_000); await f.c.tick();
      assert.equal(f.calls.length, 2);
      if (fail === "health") assert.ok(f.c.status().workspaceHealth![0].issue?.parked);
      else assert.ok(f.store.get(f.path)!.errors?.review?.parked);
    } finally { await f.close(); }
  }
});

test("incomplete workspace checkpoints retain backoff and alternate with source work", async () => {
  const options = { upgraded: true, summary: false,
    config: { maxRetries: 0, compaction: { enabled: false } },
    memoryStatus: (_r: any, dir: string) => ({ bundle: join(dir, "memory"), healthKey: "health:1" }),
    health: () => ({ complete: false, key: "health:1" }),
  };
  const f = await fixture(options);
  try {
    f.advance(); await f.c.tick();
    const get = () => f.c.status().workspaceHealth![0];
    assert.equal(get().receipt, undefined);
    assert.equal(get().issue?.kind, "deferred");
    assert.equal(get().issue?.failures, 0);
    f.advance(65_000); await f.c.tick();
    assert.deepEqual(f.calls, ["health", "review"]);
    options.health = () => ({ complete: true, key: "health:1" });
    f.advance(65_000); await f.c.tick();
    assert.equal(get().receipt?.key, "health:1");
    assert.equal(get().issue, undefined);
    assert.equal(f.c.status().resolvedIssues[0].stage, "health");
  } finally { await f.close(); }
});

test("workspace health respects the daily budget and keeps the executor leased until cancellation settles", async () => {
  let request: any;
  let resolveHealth!: (value: unknown) => void;
  const release = new Promise(resolve => { resolveHealth = resolve; });
  const f = await fixture({ upgraded: true, summary: false,
    config: { dailyBudget: 0.02, compaction: { enabled: false } },
    memoryStatus: (_r: any, dir: string) => ({ bundle: join(dir, "memory"), healthKey: "health:1" }),
    health: (r: any) => { request = r; return release; },
  });
  try {
    f.store.account(0.02);
    f.advance(); await f.c.tick();
    assert.deepEqual(f.calls, []);
    f.advance(86400_000);
    const run = f.c.tick();
    while (!request) await new Promise(resolve => setImmediate(resolve));
    assert.equal(request.maxCost, 0.02);
    f.c.activity();
    assert.equal(request.signal.aborted, true);
    assert.ok(f.store.owns(`executor:${f.dir}`));
    assert.equal(f.c.status().workspaceHealth![0].active?.stage, "health");
    resolveHealth({ complete: true, key: "health:1" });
    await run;
    assert.equal(f.store.owns(`executor:${f.dir}`), false);
    assert.equal(f.c.status().workspaceHealth![0].receipt, undefined);
  } finally { resolveHealth({ complete: false }); await f.close(); }
});

test("source-based adapters still run even if they reject a source-free preflight", async () => {
  const f = await fixture({ upgraded: true, summary: false,
    config: { compaction: { enabled: false } },
    memoryStatus: (r: any) => { if (!r.source) throw new Error("Source required"); return {}; },
  });
  try {
    f.advance(); await f.c.tick();
    assert.deepEqual(f.calls, ["review"]);
    assert.deepEqual(f.c.status().workspaceHealth, []);
    assert.equal(f.store.get(f.path)!.errors?.upgrade, undefined);
  } finally { await f.close(); }
});

test("legacy review equivalence is exact; pending source repairs still get admission", async () => {
  let pending = false;
  const f = await fixture({ upgraded: true, summary: false, config: { compaction: { enabled: false } },
    memoryStatus: () => ({ reviewPending: pending }) });
  try {
    const record = f.store.get(f.path)!;
    const oldKey = `memory:1:health-2026-11-30-${"a".repeat(64)}`;
    record.review = { hash: record.hash, key: oldKey, at: f.c.now() };
    f.store.put(record);
    assert.equal(reviewReceiptMatches(record, record.hash, "memory:1"), true);
    assert.equal(reviewReceiptMatches(record, "another-hash", "memory:1"), false);
    assert.equal(reviewReceiptMatches({ ...record, errors: { review: { failures: 1, retryAt: 0, error: "pending" } } }, record.hash, "memory:1"), false);
    assert.equal(reviewReceiptMatches({ ...record, review: { ...record.review, key: oldKey + "\n" } }, record.hash, "memory:1"), false);
    f.advance(); await f.c.tick();
    assert.deepEqual(f.calls, []);
    assert.equal(f.store.get(f.path)?.review?.key, oldKey);
    assert.deepEqual(f.store.get(f.path)?.reviewCheck, { hash: record.hash, key: "memory:1" });
    pending = true;
    f.advance(65_000); await f.c.tick();
    assert.deepEqual(f.calls, ["review"]);
    f.advance(65_000); await f.c.tick();
    assert.deepEqual(f.calls, ["review", "review"]); // pending overrides even an exact receipt
  } finally { await f.close(); }
});

test("reused-PID ownership no longer blocks rotation, immediate admission or peer/executor gates", async () => {
  const f = await fixture({ upgraded: true, config: { compaction: { enabled: false } },
    probe: () => ({ incarnation: "current", startedAt: 50_000 }) });
  try {
    const insertLease = (key: string) => f.store.db.prepare("INSERT OR REPLACE INTO leases(key,token,pid,host,heartbeat,incarnation) VALUES(?,?,?,?,?,?)")
      .run(key, "previous-process", process.pid, hostname(), 10, "old");
    insertLease("session:" + f.path);
    insertLease("executor:" + f.dir);
    f.store.db.prepare("INSERT INTO participants(token,cwd,pid,host,busy,incarnation,heartbeat) VALUES(?,?,?,?,?,?,?)")
      .run("previous-process", f.dir, process.pid, hostname(), 1, "old", 10);
    f.advance(); await f.c.tick();
    assert.equal(f.c.status().ownsSession, true);
    assert.equal(f.c.status().peerBusy, false);
    assert.ok(f.store.get(f.path)!.review);
    // Insert another stale executor after normal work released the first one.
    insertLease("executor:" + f.dir);
    assert.equal(f.c.rotationBlocker(), undefined);
    const ticket = f.c.prepareRotation(); assert.ok(ticket); assert.equal(ticket.check(), undefined); ticket.release();
    insertLease("executor:" + f.dir);
    assert.match(await f.c.runNow(), /Started summary/);
  } finally { await f.close(); }
});

test("picker deletion retires even the last archive, preserving receipts for restore", async () => {
  const f = await fixture({ upgraded: true });
  try {
    const archive = join(f.dir, "archive.jsonl"); f.save(archive); f.c.enqueue(archive);
    unlinkSync(f.path); f.entries.length = 0;
    f.advance(); await f.c.tick();
    const receipt = f.store.get(archive)!.review;
    assert.ok(receipt);
    const original = readFileSync(archive);
    unlinkSync(archive);
    f.advance(); await f.c.tick();
    assert.ok(!f.c.status().sessions.some(r => r.path === archive));
    assert.deepEqual(f.store.get(archive)!.review, receipt);
    assert.deepEqual(f.calls, ["review"]);
    writeFileSync(archive, original); f.c.enqueue(archive);
    f.advance(); await f.c.tick();
    assert.deepEqual(f.calls, ["review", "run"]);
  } finally { await f.close(); }
});

test("missing directory, corrupt file and live peer are not picker deletions", async () => {
  const f = await fixture({ memory: false, summary: false });
  const peer = new Store(f.store.dir);
  try {
    const missing = join(f.dir, "gone", "session.jsonl");
    const owned = join(f.dir, "owned.jsonl"), corrupt = join(f.dir, "corrupt.jsonl");
    f.store.put({ ...f.store.get(f.path)!, path: missing });
    for (const path of [owned, corrupt]) { f.save(path); f.c.enqueue(path); }
    assert.ok(peer.claim("session:" + owned));
    unlinkSync(owned); writeFileSync(corrupt, "broken");
    f.advance(); await f.c.tick();
    assert.equal(f.store.records(f.dir).length, 4);
    peer.release("session:" + owned);
    f.advance(); await f.c.tick();
    assert.equal(f.store.records(f.dir).length, 3);
    assert.ok(f.store.get(owned)?.retired);
  } finally { peer.close(); await f.close(); }
});

test("an unsaved foreground session can maintain saved backlog without saving or compacting itself", async () => {
  for (const manual of [false, true]) {
    const f = await fixture({ upgraded: true });
    try {
      const archive = join(f.dir, "archive.jsonl"); f.save(archive); f.c.enqueue(archive);
      unlinkSync(f.path); f.entries.length = 0;
      if (manual) {
        assert.match(await f.c.runNow(), /Started review/);
        await new Promise(resolve => setTimeout(resolve, 10));
      } else {
        await f.c.tick(); assert.deepEqual(f.calls, []);
        f.advance(); await f.c.tick();
      }
      assert.deepEqual(f.calls, ["review"]);
      assert.ok(f.store.get(archive)!.review);
      f.advance(); await f.c.tick();
      assert.deepEqual(f.calls, ["review", "run"]);
      assert.ok(f.store.get(archive)!.summary);
      await f.c.tick();
      assert.equal(existsSync(f.path), false);
      assert.equal(f.store.get(f.path)!.review, undefined);
      assert.ok(!f.calls.includes("compact"));
    } finally { await f.close(); }
  }
});

test("an unsaved session with no saved backlog reports no work without creating a source", async () => {
  const f = await fixture();
  try {
    unlinkSync(f.path); f.entries.length = 0;
    assert.match(await f.c.runNow(), /no saved conversation or queued backlog/);
    f.advance(); await f.c.tick();
    assert.deepEqual(f.calls, []); assert.equal(existsSync(f.path), false);
  } finally { await f.close(); }
});

test("unchanged idle sources avoid repeated adapter status, but source/config changes and expiry recheck", async () => {
  const f = await fixture({ upgraded: true, summary: false, config: { knowledge: false, compaction: { enabled: false } } });
  let status = 0; let workspaceStatus = 0;
  const emit = f.bus.emit.bind(f.bus);
  f.bus.emit = (channel, request) => {
    if (request.operation === "status") request.source ? status++ : workspaceStatus++;
    return emit(channel, request);
  };
  try {
    f.advance(); await f.c.tick(); assert.deepEqual([status, workspaceStatus], [1, 0]);
    for (let i = 0; i < 10; i++) { f.advance(); await f.c.tick(); }
    assert.deepEqual([status, workspaceStatus], [1, 0]);
    f.entries.push({ type: "message", message: { role: "user", content: "changed source" } });
    f.save(); await f.c.tick(); assert.deepEqual([status, workspaceStatus], [2, 0]);
    f.c.config.push = true; await f.c.tick(); assert.deepEqual([status, workspaceStatus], [3, 1]);
    f.advance(61000); await f.c.tick(); assert.deepEqual([status, workspaceStatus], [4, 2]);
  } finally { await f.close(); }
});

test("compaction watchdog uses the configured deadline and reports timeout instead of a generic provider abort", async () => {
  const f = await fixture({ memory: false, summary: false, config: { modelTimeoutSeconds: 1, compaction: { enabled: true, minTokens: 0 } } });
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    f.ctx.compact = ({ onError }: any) => { f.ctx.abort = () => onError(new Error("Request aborted")); };
    f.advance(); await f.c.tick();
    assert.match(f.store.get(f.path)!.errors!.compact!.error, /Compaction timed out after 1s/);
  } finally { clearTimeout(keepAlive); await f.close(); }
});

test("idle flow upgrades, reviews, summarizes, compacts once; resumed conversation becomes dirty", async () => {
  const f = await fixture();
  try {
    await f.c.tick(); assert.deepEqual(f.calls, []);
    f.advance();
    for (let i = 0; i < 5; i++) await f.c.tick();
    assert.deepEqual(f.calls, ["upgrade", "review", "run", "compact"]);
    const before = readFileSync(f.path, "utf8");
    await f.c.tick(); assert.equal(readFileSync(f.path, "utf8"), before);
    f.entries.push({ type: "compaction", summary: "metadata" });
    f.entries.push({ type: "message", id: "b", parentId: "a", message: { role: "user", content: "a correction" } });
    f.save(); f.c.activity(); await f.c.tick(); assert.equal(f.calls.length, 4);
    f.advance(); await f.c.tick(); assert.equal(f.calls.at(-1), "review");
  } finally { await f.close(); }
});

test("policy changes re-admit orphan-only saved plans, while strict mode keeps their blocker", async () => {
  for (const policy of ["strict", "advisory"]) {
    const f = await fixture({ upgraded: true, summary: false, orphanPolicy: policy, config: { compaction: { enabled: false } } });
    try {
      const r = f.store.get(f.path)!;
      r.errors = { review: { failures: 27, retryAt: f.c.now() + 3600_000, error: "Memory validation failed; planned changes retained for retry: " + JSON.stringify({
        ok: false, exitCode: 1, validation: { bundle_path: join(f.dir, "knowledge"), is_conformant: true, gate_passed: false,
          errors: [], warnings: [], gate_findings: [], broken_links: null, orphans: ["one", "two"], stale_count: 0 } }) } };
      f.store.put(r); f.advance(); await f.c.tick();
      if (policy === "advisory") { assert.deepEqual(f.calls, ["review"]); assert.ok(f.store.get(f.path)!.review); }
      else { assert.deepEqual(f.calls, []); assert.equal(f.store.get(f.path)!.review, undefined); assert.equal(f.footers.at(-1), "🧹 block 1 → status"); }
    } finally { await f.close(); }
  }
});

test("new repair authority re-admits legacy validation plans without receipts or erasing attempt history", async () => {
  for (const [repairPolicy, alreadyAutomatic] of [[undefined, false], [1, false], [1, true]] as const) {
    const f = await fixture({ upgraded: true, summary: false, repairPolicy, fail: "review",
      issue: { maintenanceIssue: 1, kind: "blocked", code: "memory-validation", detail: { repair: { automatic: true, status: "blocked" } } },
      config: { compaction: { enabled: false } } });
    try {
      const record = f.store.get(f.path)!;
      record.errors = { review: { kind: "blocked", code: "memory-validation", resource: join(f.dir, "knowledge"),
        failures: 27, attempts: 27, retryAt: f.c.now() + 3600_000, error: "Validation failed; saved plan retained",
        detail: alreadyAutomatic ? { repair: { automatic: true, status: "blocked" } } : undefined } };
      f.store.put(record); f.advance(); await f.c.tick();
      assert.equal(f.store.get(f.path)!.review, undefined);
      assert.deepEqual(f.calls, repairPolicy === 1 && !alreadyAutomatic ? ["review"] : []);
      assert.equal(f.store.get(f.path)!.errors!.review!.failures, repairPolicy === 1 && !alreadyAutomatic ? 28 : 27);
    } finally { await f.close(); }
  }
});

test("full ownership requires an advertised compatible adapter; no silent limited fallback", async () => {
  for (const ownershipProtocol of [undefined, 1]) {
    const f = await fixture({ upgraded: true, summary: false, ownershipProtocol,
      config: { recoveryMaxTurns: 75, memoryOwnership: "full", memoryGitIdentity: { name: "Authorized Agent", email: "agent@example.invalid" }, compaction: { enabled: false } } });
    try {
      f.advance(); await f.c.tick();
      if (ownershipProtocol === 1) assert.deepEqual(f.calls, ["review"]);
      else { assert.deepEqual(f.calls, []); assert.equal(f.store.get(f.path)!.errors!.upgrade!.code, "memory-ownership-adapter"); }
    } finally { await f.close(); }
  }
});

test("full ownership re-admits prior limited automatic-repair blockers without discarding their counters", async () => {
  const f = await fixture({ upgraded: true, summary: false, repairPolicy: 1, ownershipProtocol: 1,
    config: { memoryOwnership: "full", compaction: { enabled: false } } });
  try {
    const record = f.store.get(f.path)!;
    record.errors = { review: { failures: 9, attempts: 9, retryAt: f.c.now() + 3600_000, error: "Structural repair cannot change governance", code: "memory-validation", kind: "blocked",
      detail: { repair: { automatic: true, status: "blocked" } } } };
    f.store.put(record); f.advance(); await f.c.tick(); assert.deepEqual(f.calls, ["review"]); assert.ok(f.store.get(f.path)!.review);
  } finally { await f.close(); }
});

test("rotation shares ownership, idle, tool-pairing, workspace executor and settings gates without depending on model budget", async () => {
  const f = await fixture({ memory: false, summary: false, config: { compaction: { enabled: false } } });
  const peer = new Store(f.c.config.stateDir, f.c.now);
  try {
    assert.match(f.c.rotationBlocker()!, /idle interval/); f.advance(); assert.equal(f.c.rotationBlocker(), undefined);
    f.idle = false; assert.match(f.c.rotationBlocker()!, /foreground/); f.idle = true;
    peer.claim("executor:" + f.dir); assert.match(f.c.rotationBlocker()!, /executor/); peer.release("executor:" + f.dir);
    f.ctx.mode = "tui"; f.ctx.ui.getEditorText = () => "unfinished draft"; assert.match(f.c.rotationBlocker()!, /draft/);
    f.ctx.ui.getEditorText = () => "";
    f.ctx.sessionManager.getBranch = () => [{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "pending", name: "read", arguments: {} }] } }];
    assert.match(f.c.rotationBlocker()!, /unresolved/); f.ctx.sessionManager.getBranch = () => f.entries;
    f.store.account(f.c.config.dailyBudget); assert.equal(f.c.rotationBlocker(), undefined);
    const lease = f.c.prepareRotation()!; assert.ok(lease); assert.equal(lease.check(), undefined); assert.equal(f.c.prepareRotation(), undefined);
    f.c.activity(); assert.match(lease.check()!, /activity changed/); lease.release(); lease.release();
  } finally { peer.close(); await f.close(); }
});

test("missing optional packages skip their stages; archives never compact", async () => {
  const f = await fixture({ memory: false });
  try {
    const archive = join(f.dir, "archive.jsonl"); f.save(archive); f.c.enqueue(archive);
    f.advance(); for (let i = 0; i < 5; i++) await f.c.tick();
    assert.deepEqual(f.calls, ["run", "compact", "run"]);
    assert.equal(readFileSync(archive, "utf8").includes("compaction"), false);
  } finally { await f.close(); }
});

test("footer refreshes live state after an executor leaves, even before idle eligibility", async () => {
  const f = await fixture({ memory: false, summary: false, config: { compaction: { enabled: false } } });
  const peer = new Store(f.c.config.stateDir, f.c.now);
  try {
    assert.equal(peer.claim("executor:" + f.dir), true);
    f.advance(); await f.c.tick();
    assert.equal(f.footers.at(-1), `🧹 slot #${process.pid}`);
    peer.release("executor:" + f.dir);
    f.c.activity();
    assert.equal(f.footers.at(-1), "🧹 idle 1s");
    f.idle = false; f.c.activity();
    assert.equal(f.footers.at(-1), "🧹 busy");
    f.idle = true; f.c.settled(); f.advance(); await f.c.tick();
    assert.equal(f.footers.at(-1), "🧹 ready");
    assert.ok(f.footers.every((text) => !text.includes("maintenance ·") && !text.includes("another maintenance executor")));
  } finally { peer.close(); await f.close(); }
});

test("pending input, suspension, off and ownership observers never run work", async () => {
  const f = await fixture();
  const otherStore = new Store(f.c.config.stateDir);
  const other = new Coordinator(f.bus, otherStore, f.c.config);
  try {
    await other.attach(f.ctx); other.requestRun(); await other.tick(); assert.deepEqual(f.calls, []);
    assert.ok(f.notifications.some((text) => text.includes("another pi")));
    f.advance(); f.pending = true; await f.c.tick(); assert.deepEqual(f.calls, []);
    f.pending = false; f.c.suspend(100); f.advance(); await f.c.tick(); assert.deepEqual(f.calls, []);
    f.c.resume(); f.advance(); f.c.off(); await f.c.tick(); assert.deepEqual(f.calls, []);
    f.c.on(); f.advance(); await f.c.tick(); assert.equal(f.calls[0], "upgrade");
  } finally { await other.close(); await f.close(); }
});

test("failed knowledge does not prevent summaries; daily budget bounds further model work", async () => {
  const f = await fixture({ fail: "review", config: { dailyBudget: 0.02, compaction: { enabled: false } } });
  try {
    f.advance(); await f.c.tick(); await f.c.tick(); await f.c.tick();
    assert.deepEqual(f.calls, ["upgrade", "review", "run"]);
    assert.match(f.store.get(f.path)!.errors!.review!.error, /synthetic/);
    await f.c.tick(); assert.equal(f.calls.length, 3);
  } finally { await f.close(); }
});

test("routine typed deferrals wait without incrementing error counts", async () => {
  const f = await fixture({ upgraded: true, summary: false, fail: "review",
    issue: { maintenanceIssue: 1, kind: "deferred", code: "bundle-lock", resource: "shared-bundle" },
    config: { compaction: { enabled: false } } });
  try {
    f.advance(); await f.c.tick();
    const issue = f.store.get(f.path)!.errors!.review!;
    assert.equal(issue.kind, "deferred"); assert.equal(issue.failures, 0);
    assert.equal(f.footers.at(-1), "🧹 wait 1 auto");
  } finally { await f.close(); }
});

test("repeated failures park at maxRetries; settings changes, manual retry or new content re-admit one attempt", async () => {
  const f = await fixture({ upgraded: true, summary: false, fail: "review", config: { maxRetries: 2, compaction: { enabled: false } } });
  const reviews = () => f.calls.filter(c => c === "review").length;
  try {
    for (let i = 0; i < 8; i++) { f.advance(3600_000); await f.c.tick(); }
    let issue = f.store.get(f.path)!.errors!.review!;
    assert.equal(reviews(), 3); assert.equal(issue.failures, 3); assert.ok(issue.parked); // first try + 2 retries
    // Raising the limit or changing a stage setting re-admits exactly one attempt.
    await f.c.configure(parseConfig({ idleSeconds: 1, stateDir: join(f.dir, "state"), maxRetries: 2, modelTimeoutSeconds: 900, compaction: { enabled: false } }, f.dir));
    assert.equal(f.c.config.modelTimeoutSeconds, 900);
    for (let i = 0; i < 4; i++) { f.advance(3600_000); await f.c.tick(); }
    assert.equal(reviews(), 4);
    // Manual retry grants one more attempt without erasing history.
    assert.match(await f.c.runNow(), /Started review/); await new Promise(r => setTimeout(r, 5));
    issue = f.store.get(f.path)!.errors!.review!;
    assert.equal(reviews(), 5); assert.equal(issue.attempts, 5); assert.ok(issue.parked);
    for (let i = 0; i < 4; i++) { f.advance(3600_000); await f.c.tick(); }
    assert.equal(reviews(), 5);
    // New conversation content clears the stale failure entirely.
    f.entries.push({ type: "message", id: "b", parentId: "a", message: { role: "user", content: "new evidence" } });
    f.save(); f.advance(3600_000); await f.c.tick();
    assert.equal(reviews(), 6); assert.equal(f.store.get(f.path)!.errors!.review!.failures, 1);
  } finally { await f.close(); }
});

test("changing recoveryMaxTurns re-admits a parked memory job without erasing failure history", async () => {
  const options = { upgraded: true, summary: false, fail: "review", config: { maxRetries: 0, recoveryMaxTurns: 50, compaction: { enabled: false } } };
  const f = await fixture(options);
  try {
    f.advance(); await f.c.tick();
    assert.ok(f.store.get(f.path)!.errors!.review!.parked);
    options.config.recoveryMaxTurns = 75;
    await f.c.configure(parseConfig({ ...f.c.config, recoveryMaxTurns: 75 }, f.dir));
    f.advance(3600_000); await f.c.tick();
    assert.equal(f.calls.filter(c => c === "review").length, 2);
    assert.equal(f.store.get(f.path)!.errors!.review!.attempts, 2);
    f.advance(3600_000); await f.c.tick();
    assert.equal(f.calls.filter(c => c === "review").length, 2);
  } finally { await f.close(); }
});

test("deferrals between failures neither count nor reset the retry limit", async () => {
  let deferred = false;
  const f = await fixture({ upgraded: true, summary: false, fail: "review", config: { maxRetries: 1, compaction: { enabled: false } },
    get issue() { return deferred ? { maintenanceIssue: 1, kind: "deferred", code: "bundle-lock", resource: "b" } : {}; } });
  try {
    f.advance(); await f.c.tick(); assert.equal(f.store.get(f.path)!.errors!.review!.failures, 1);
    deferred = true; f.advance(3600_000); await f.c.tick();
    assert.equal(f.store.get(f.path)!.errors!.review!.failures, 1);
    deferred = false; f.advance(3600_000); await f.c.tick();
    assert.ok(f.store.get(f.path)!.errors!.review!.parked);
  } finally { await f.close(); }
});

test("manual retry clears only delay and retains history without interrupting an active turn", async () => {
  const f = await fixture({ upgraded: true, summary: false, fail: "review", config: { compaction: { enabled: false } } });
  try {
    f.advance(); await f.c.tick();
    const first = f.store.get(f.path)!.errors!.review!;
    assert.equal(first.attempts, 1); assert.ok(first.lastAttemptAt);
    f.idle = false; f.c.retry(); await new Promise((r) => setTimeout(r, 0));
    assert.equal(f.calls.length, 1); assert.equal(f.store.get(f.path)!.errors!.review!.retryAt, 0);
    f.idle = true; f.c.retry();
    for (let i = 0; i < 20 && f.store.get(f.path)!.errors!.review!.attempts !== 2; i++) await new Promise((r) => setTimeout(r, 1));
    assert.equal(f.store.get(f.path)!.errors!.review!.attempts, 2);
    assert.equal(f.store.get(f.path)!.errors!.review!.firstAttemptAt, first.firstAttemptAt);
  } finally { await f.close(); }
});

test("foreground cancellation retains ownership until the actual background operation exits", async () => {
  const f = await fixture({ memory: false, config: { compaction: { enabled: false } } });
  let started!: () => void; let finish!: () => void;
  const ready = new Promise<void>((r) => { started = r; });
  const done = new Promise<void>((r) => { finish = r; });
  const original = f.bus.emit;
  f.bus.emit = (channel, r) => {
    if (channel === "summary" && r.operation === "run") {
      r.result = (async () => { started(); await done; r.signal.throwIfAborted(); return { key: "summary:1", complete: true }; })();
    } else original(channel, r);
  };
  try {
    f.advance(); const tick = f.c.tick(); await ready; f.c.activity();
    assert.equal(f.store.owns("executor:" + f.dir), true);
    assert.equal(f.store.get(f.path)!.summary, undefined);
    finish(); await tick;
    assert.equal(f.store.owns("executor:" + f.dir), false);
    assert.equal(f.store.get(f.path)!.summary, undefined);
  } finally { finish(); await f.close(); }
});

test("default maintenance models are pinned, rather than changing with foreground model switches", async () => {
  const f = await fixture({ memory: false, config: { compaction: { enabled: false } } });
  try {
    f.ctx.model = { provider: "fake", id: "first" };
    f.advance(); await f.c.tick();
    assert.equal(f.store.get(f.path)!.summaryModel, "fake/first");
    f.ctx.model = { provider: "fake", id: "second" };
    await f.c.tick();
    assert.equal(f.store.get(f.path)!.summaryModel, "fake/first");
    assert.deepEqual(f.calls, ["run"]);
  } finally { await f.close(); }
});

test("another window can preempt owned background work and see its progress", async () => {
  const f = await fixture({ memory: false, config: { compaction: { enabled: false } } });
  const peerStore = new Store(f.c.config.stateDir, f.c.now);
  const peer = new Coordinator(f.bus, peerStore, f.c.config, f.c.now);
  let started!: () => void; let finish!: () => void;
  const ready = new Promise<void>((r) => { started = r; });
  const done = new Promise<void>((r) => { finish = r; });
  const original = f.bus.emit;
  f.bus.emit = (channel, r) => {
    if (channel === "summary" && r.operation === "run") {
      r.result = (async () => { r.onProgress("summary in progress"); started(); await done; r.signal.throwIfAborted(); return { key: "summary:1", complete: true }; })();
    } else original(channel, r);
  };
  try {
    await peer.attach(f.ctx);
    f.advance(); const tick = f.c.tick(); await ready;
    assert.equal(peerStore.get(f.path)!.active!.progress, "summary in progress");
    peer.activity(); f.c.poll();
    assert.equal(f.store.owns("executor:" + f.dir), true);
    finish(); await tick;
    assert.equal(f.store.get(f.path)!.summary, undefined);
    assert.equal(peerStore.get(f.path)!.active, undefined);
  } finally { finish(); await peer.close(); await f.close(); }
});

test("leaving a session queues content written since its last maintenance tick", async () => {
  const f = await fixture();
  try {
    const before = f.store.get(f.path)!.hash;
    f.entries.push({ type: "message", id: "new", message: { role: "user", content: "last topic before /new" } });
    f.save();
    await f.c.close();
    const reopened = new Store(f.c.config.stateDir);
    assert.notEqual(reopened.get(f.path)!.hash, before);
    assert.equal(reopened.records(f.dir).length, 1);
    assert.equal(reopened.lease("session:" + f.path), undefined);
    reopened.close();
    assert.deepEqual(f.calls, []);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test("an open settings menu holds maintenance, including budget compaction", async () => {
  const f = await fixture({ config: { compaction: { enabled: true, minTokens: 0, budgetTokens: 50000 } } });
  const release = f.c.holdForSettings();
  try {
    f.advance(); f.c.requestRun(); await f.c.tick(); assert.deepEqual(f.calls, []);
    release(); f.c.requestRun(); await f.c.tick(); assert.deepEqual(f.calls, ["compact"]);
  } finally { release(); await f.close(); }
});

test("compaction refuses a stale in-memory view and budget compaction takes priority", async () => {
  const f = await fixture({ config: { compaction: { enabled: true, minTokens: 0, budgetTokens: 50000 } } });
  try {
    await f.c.tick(); assert.deepEqual(f.calls, ["compact"]);
    f.entries.push({ type: "message", id: "extra", message: { role: "user", content: "unflushed" } });
    await f.c.tick(); assert.equal(f.calls.length, 1);
    assert.match(f.store.get(f.path)!.errors!.compact!.error, /in-memory/);
  } finally { await f.close(); }
});

test("manual admission starts immediately before idle/poll delay and returns without waiting for the model", async () => {
  const f = await fixture({ memory: false, config: { compaction: { enabled: false }, idleSeconds: 600 } });
  let finish!: () => void;
  const done = new Promise<void>(r => { finish = r; });
  const original = f.bus.emit;
  f.bus.emit = (channel, r) => {
    if (channel === "summary" && r.operation === "run") {
      f.calls.push("run");
      r.onProgress("summary: 1/3 sections");
      r.result = done.then(() => ({ key: "summary:1", complete: true }));
    } else original(channel, r);
  };
  try {
    const admission = await f.c.runNow(); assert.match(admission, /Started summary immediately/);
    assert.deepEqual(f.calls, ["run"]); assert.equal(f.c.status().running!.stage, "summary");
    assert.match(f.c.status().running!.transcript, /runs.*jsonl$/);
    const live = f.c.status().running!;
    const row = f.store.get(f.path)!;
    row.errors = { summary: { failures: 11, retryAt: 40000, lastAttemptAt: 500, error: "previous failure",
      parked: { at: 500, settings: "previous policy" }, kind: "error", code: "operation-failed" } };
    f.store.put(row);
    const stateBefore = f.store.get(f.path);
    const controlBefore = f.store.control(f.dir);
    assert.ok((await f.c.retry()).includes(`summary is already running since ${new Date(live.started).toISOString()}`));
    assert.equal(f.c.status().running!.runId, live.runId);
    assert.deepEqual(f.store.get(f.path), stateBefore);
    assert.deepEqual(f.store.control(f.dir), controlBefore);
    finish(); await f.c.cancel();
  } finally { finish(); await f.close(); }
});

test("manual admission reports foreground, suspension, budget, ownership and settings blockers", async () => {
  const f = await fixture({ memory: false, config: { compaction: { enabled: false } } });
  const peerStore = new Store(f.c.config.stateDir, f.c.now);
  try {
    f.idle = false; assert.match(await f.c.runNow(), /foreground/); assert.deepEqual(f.calls, []);
    f.idle = true; f.c.suspend(100); assert.match(await f.c.runNow(), /suspended/);
    f.c.resume(); f.c.off(); assert.match(await f.c.runNow(), /off/); f.c.on();
    const release = f.c.holdForSettings(); assert.match(await f.c.runNow(), /settings/); release();
    peerStore.claim("executor:" + f.dir); assert.match(await f.c.runNow(), /workspace executor/);
    peerStore.release("executor:" + f.dir);
    f.store.account(5); assert.match(await f.c.runNow(), /daily model budget/); assert.deepEqual(f.calls, []);
  } finally { peerStore.close(); await f.close(); }
});

test("manual admission clears retry delay without erasing attempts and reports actual adapter prerequisites", async () => {
  const f = await fixture({ upgraded: true, summary: false, fail: "review", config: { compaction: { enabled: false } } });
  try {
    f.advance(); await f.c.tick(); const before = f.store.get(f.path)!.errors!.review!;
    assert.match(await f.c.runNow(), /Started review/);
    await f.c.cancel();
    assert.equal(f.store.get(f.path)!.errors!.review!.firstAttemptAt, before.firstAttemptAt);
    const emit = f.bus.emit;
    f.bus.emit = (channel, request) => {
      if (channel === "memory" && request.operation === "status") request.result = Promise.reject(Object.assign(new Error("No configured model/auth"),
        { maintenanceIssue: 1, kind: "blocked", code: "model-auth", resource: "fake/missing-auth" }));
      else emit(channel, request);
    };
    assert.match(await f.c.runNow(), /model-auth.*No configured model\/auth/);
  } finally { await f.close(); }
});

test("fresh healthy status retires old binary/upgrade blockers without new work or erased history", async () => {
  const f = await fixture({ upgraded: true, summary: false, config: { compaction: { enabled: false } } });
  try {
    const r = f.store.get(f.path)!;
    r.review = { hash: r.hash, key: "memory:1", at: f.c.now() };
    r.errors = { upgrade: { failures: 5529, retryAt: f.c.now() + 3600000, kind: "error", code: "operation-failed",
      error: "okf binary not found. Set OKF_BIN, restore this package's bin/ directory, or put okf on PATH." } };
    f.store.put(r);
    const reply = await f.c.runNow();
    assert.match(reply, /up to date/); assert.doesNotMatch(reply, /okf binary not found/);
    assert.deepEqual(f.calls, []); assert.equal(f.store.get(f.path)!.errors?.upgrade, undefined);
    const history = f.store.resolvedIssues(f.dir); assert.equal(history.length, 1);
    assert.equal(history[0].issue.failures, 5529); assert.equal(history[0].issue.lastAttemptAt, undefined);
    assert.equal(history[0].evidence.upgraded, true);
    assert.deepEqual(f.store.get(f.path)!.review, r.review);
  } finally { await f.close(); }
});

test("confirmed bundle upgrade completion archives named parked errors before the next stage", async () => {
  const f = await fixture({ upgraded: true, summary: false, config: { compaction: { enabled: false } } });
  const bundle = join(f.dir, "knowledge");
  const original = f.bus.emit;
  f.bus.emit = (channel, r) => {
    original(channel, r);
    if (channel === "memory" && r.operation === "status") r.result = r.result.then((status: any) => ({ ...status, bundle }));
  };
  try {
    const archive = join(f.dir, "archive.jsonl"); f.save(archive); f.c.enqueue(archive);
    const row = f.store.get(archive)!;
    const issue = { failures: 11, attempts: 11, retryAt: 60_000, lastAttemptAt: f.c.now(), kind: "blocked" as const,
      resource: bundle, code: "memory-external", error: "Recovery checkpoint exceeds 8 MiB capacity",
      parked: { at: f.c.now(), settings: "parked" } };
    row.errors = { upgrade: issue }; f.store.put(row);
    f.advance(); await f.c.tick();
    assert.deepEqual(f.calls, ["review"]); // returned before scanning archive
    assert.equal(f.store.get(archive)!.errors?.upgrade, undefined);
    assert.equal(f.store.get(archive)!.review, undefined);
    assert.deepEqual(f.store.resolvedIssues(f.dir)[0].issue, issue);
    const text = formatStatus(f.c.status(), { memory: { protocol: 1, channel: "memory" } }, f.c.now());
    assert.match(text, /Issues: 0 errors · 0 blockers/);
    assert.match(text, /Recently resolved issues[\s\S]*Recovery checkpoint exceeds 8 MiB capacity/);
    assert.doesNotMatch(f.footers.at(-1)!, /block|err/);
  } finally { await f.close(); }
});

test("successful stage archives its own old parked error and stores real coverage", async () => {
  const f = await fixture({ upgraded: true, summary: false, config: { compaction: { enabled: false } } });
  try {
    const row = f.store.get(f.path)!;
    row.errors = { review: { failures: 11, retryAt: 60_000, lastAttemptAt: f.c.now(), kind: "error", code: "operation-failed", error: "previous failure" } };
    f.store.put(row);
    f.advance(61_000); await f.c.tick();
    assert.equal(f.store.resolvedIssues(f.dir)[0].issue.failures, 11);
    assert.equal(f.store.get(f.path)!.errors?.review, undefined);
    assert.equal(f.store.get(f.path)!.review?.hash, row.hash);
    assert.doesNotMatch(f.footers.at(-1)!, /err/);
  } finally { await f.close(); }
});

test("binary recovery does not manufacture completed upgrades; current lookup failures stay active", async () => {
  const f = await fixture({ upgraded: false, summary: false, config: { compaction: { enabled: false } } });
  try {
    const r = f.store.get(f.path)!;
    r.errors = { upgrade: { failures: 10, retryAt: f.c.now() + 3600000,
      error: "okf binary not found. Set OKF_BIN, restore this package's bin/ directory, or put okf on PATH." } };
    f.store.put(r);
    assert.match(await f.c.runNow(), /Started upgrade/); await f.c.cancel();
    assert.equal(f.store.resolvedIssues(f.dir)[0].evidence.upgraded, false);
    assert.equal(f.store.get(f.path)!.review, undefined);
    const emit = f.bus.emit;
    f.bus.emit = (channel, request) => {
      if (channel === "memory" && request.operation === "status") request.result = Promise.reject(Object.assign(new Error("Current binary lookup is failing"),
        { maintenanceIssue: 1, kind: "blocked", code: "okf-binary", resource: "/loaded/package" }));
      else emit(channel, request);
    };
    assert.match(await f.c.runNow(), /Current binary lookup is failing/);
    assert.equal(f.store.get(f.path)!.errors!.upgrade!.code, "okf-binary");
    assert.equal(f.store.resolvedIssues(f.dir).length, 1);
  } finally { await f.close(); }
});

test("run transcripts retain cancellation events and do not change the source JSONL", async () => {
  const f = await fixture({ memory: false, config: { compaction: { enabled: false } } });
  let finish!: () => void; const done = new Promise<void>(r => { finish = r; });
  const original = f.bus.emit;
  f.bus.emit = (channel, r) => {
    if (channel === "summary" && r.operation === "run") {
      r.onModelEvent({ type: "start", provider: "fake", model: "offline", systemPrompt: "system", messages: [{ role: "user", content: "input", timestamp: Date.now() }] });
      r.onModelEvent({ type: "delta", channel: "text", delta: "partial output" });
      r.result = done.then(() => { r.signal.throwIfAborted(); return { key: "summary:1", complete: true }; });
    } else original(channel, r);
  };
  try {
    const source = readFileSync(f.path, "utf8"); await f.c.runNow(); const file = f.c.status().running!.transcript;
    f.c.activity(); finish(); await f.c.cancel();
    assert.match(readFileSync(file, "utf8"), /partial output/); assert.match(readFileSync(file, "utf8"), /cancelled/);
    assert.equal(readFileSync(f.path, "utf8"), source);
  } finally { finish(); await f.close(); }
});
