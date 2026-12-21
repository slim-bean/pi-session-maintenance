import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dirname, join, resolve } from "node:path";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { describeConfigSource, type Config, type ConfigSource } from "./config.ts";
import { hash, projectEntries, snapshot, type Snapshot } from "./source.ts";
import { discover, invoke, type Bus, type Outcome, type TaskRequest } from "./protocol.ts";
import { Store, reviewReceiptMatches, type RecordState, type WorkspaceHealthState } from "./store.ts";
import { unresolvedTools } from "./pairing.ts";
import { formatFooter, type FooterState } from "./footer.ts";
import { classify, groupedIssues, isBinaryIssue, maintenanceIssue, type Issue } from "./issues.ts";
import { RunLog, type ModelEvent } from "./runs.ts";
import { safeText } from "./text.ts";
import { SnapshotCache } from "./snapshot-cache.ts";

type SourceStage = "upgrade" | "review" | "summary" | "push" | "compact";
type Stage = SourceStage | "health";
type WorkspaceStage = "health" | "push";
const workspaceIssue = (stage: WorkspaceStage) => stage === "health" ? "issue" : "pushIssue";
export class Coordinator {
  private ctx?: ExtensionContext;
  private snapshots = new SnapshotCache();
  private current?: string;
  private lastActivity: number;
  private force = false;
  private localHolds = 0;
  private running?: { stage: Stage; path: string; bundle?: string; abort: AbortController; promise: Promise<void>; cancelSeq: number; log: RunLog; started: number; lastEvent: number };
  private admission?: (message: string) => void;
  private animation?: ReturnType<typeof setInterval>;
  private footerState?: FooterState;
  private preferSource = false;
  private frame = 0;
  private tickRunning = false;
  private nextInspection = 0;
  private inspectedFingerprint?: string;
  private generation = 0;
  private closed = false;
  private closing?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private rotationGate?: () => boolean;
  private compactStart?: number;
  private progress = "waiting for idle";
  private footerError = false;
  private lastFooter?: string;
  private configSource: ConfigSource = { kind: "programmatic" };
  constructor(readonly bus: Bus, readonly store: Store, public config: Config, readonly now = Date.now) {
    this.lastActivity = now();
  }
  async attach(ctx: ExtensionContext, configSource?: ConfigSource) {
    if (configSource) this.configSource = configSource;
    this.generation++;
    await this.cancel("Session changed or maintenance runtime reinitialized");
    this.snapshots.clear();
    if (this.current) {
      if (existsSync(this.current)) this.store.observe(snapshot(this.current));
      this.store.release("session:" + this.current);
    }
    this.ctx = ctx; this.lastFooter = undefined;
    this.store.presence(ctx.cwd, !ctx.isIdle() || ctx.hasPendingMessages());
    const path = ctx.sessionManager.getSessionFile();
    this.current = path ? (existsSync(path) ? realpathSync(path) : resolve(path)) : undefined;
    this.lastActivity = this.now();
    if (this.current) {
      if (existsSync(this.current)) this.store.observe(snapshot(this.current));
      const previous = this.store.lease("session:" + this.current);
      if (!this.store.claim("session:" + this.current)) ctx.ui.notify("Session maintenance is owned by another pi process. This instance observes only; ordinary pi writes are not locked.", "warning");
      else if (previous && previous.token !== this.store.owner) ctx.ui.notify(`Recovered maintenance ownership from stopped local PID ${previous.pid}. Durable checkpoints retained.`, "warning");
    }
    this.render();
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try { this.poll(); this.render(); void this.tick().catch((error) => this.report(error)); }
      catch (error) { this.report(error); }
    }, this.config.pollSeconds * 1000);
    this.timer.unref?.();
  }
  poll() {
    if (this.closed || !this.ctx) return;
    this.store.heartbeat();
    this.store.presence(this.ctx.cwd, this.localHolds > 0 || !this.ctx.isIdle() || this.ctx.hasPendingMessages());
    if (this.running && this.store.control(this.ctx.cwd).cancel_seq !== this.running.cancelSeq) {
      this.running.abort.abort(new Error("Foreground activity in another pi window takes priority"));
      if (this.running.stage === "compact") this.ctx.abort();
    }
  }
  activity() {
    this.generation++;
    if (this.ctx && !this.closed) this.store.interrupt(this.ctx.cwd);
    this.lastActivity = this.now(); this.force = false;
    this.running?.abort.abort(new Error("Foreground activity takes priority"));
    if (this.running?.stage === "compact") this.ctx?.abort();
    this.render();
  }
  settled() { this.generation++; this.lastActivity = this.now(); this.render(); }
  private compactKey() {
    const branch = this.ctx!.sessionManager.getBranch?.() ?? this.ctx!.sessionManager.getEntries();
    return `native:1:${hash([this.config.compaction, projectEntries(branch)])}`;
  }
  private report(error: unknown) {
    if (this.closed) return;
    this.progress = error instanceof Error ? error.message : String(error);
    this.footerError = true;
    try { this.render(); }
    catch { this.ctx?.ui.setStatus("maintenance", "🧹 err → status"); }
  }
  private enabled(): boolean {
    if (!this.ctx) return false;
    const c = this.store.control(this.ctx.cwd);
    return this.config.enabled && !c.disabled && c.paused_until <= this.now();
  }
  private idle(): boolean {
    return Boolean(!this.localHolds && this.ctx?.isIdle() && !this.ctx.hasPendingMessages() &&
      !this.store.otherBusy(this.ctx.cwd) &&
      (this.force || this.now() - Math.max(this.lastActivity, this.store.control(this.ctx.cwd).last_activity) >= this.config.idleSeconds * 1000));
  }
  private budgetDue(): boolean {
    if (!this.config.compaction.enabled || this.config.compaction.budgetTokens === undefined) return false;
    const tokens = this.ctx?.getContextUsage()?.tokens;
    return tokens !== null && tokens !== undefined && tokens >= this.config.compaction.budgetTokens;
  }
  setRotationGate(check: () => boolean) { this.rotationGate = check; }
  async tick() {
    if (this.closed || this.tickRunning) return;
    // Rotation queues a command outside this tick; awaiting a native switch here
    // would deadlock session_shutdown against closeOnce's tick drain.
    if (this.rotationGate?.()) return;
    this.tickRunning = true;
    const generation = this.generation;
    const cancelSeq = this.ctx ? this.store.control(this.ctx.cwd).cancel_seq : 0;
    try {
      this.poll();
      if (!this.ctx || this.running || !this.enabled()) { this.render(); return; }
      // A previous owner may have exited. No heartbeat-age takeover of a live PID.
      if (this.current && !this.store.owns("session:" + this.current)) {
        const previous = this.store.lease("session:" + this.current);
        if (!this.store.claim("session:" + this.current)) { this.progress = "observer · owned by another pi process"; this.render(); return; }
        if (previous) this.ctx.ui.notify(`Maintenance owner PID ${previous.pid} stopped; this instance has taken over.`, "warning");
      }
      if (this.localHolds || !this.ctx.isIdle() || this.ctx.hasPendingMessages() || this.store.otherBusy(this.ctx.cwd) || (!this.idle() && !this.budgetDue())) return;
      // Heartbeats/foreground admission still run every poll. Expensive adapter
      // status and full transcript scans need not repeat for unchanged sources.
      const inspectionFingerprint = hash([this.config, this.current, this.ctx.model?.provider, this.ctx.model?.id,
        await Promise.all(this.store.records(this.ctx.cwd).map(async record => {
          try { const s = await stat(record.path); return [record.path, s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]; }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT" && !this.closed && generation === this.generation)
              this.retireMissingArchive(record);
            return [record.path, "unavailable"];
          }
        }))]);
      // Retiring the last archive must not block source-free workspace health or push.
      if (!this.force && this.now() < this.nextInspection && this.inspectedFingerprint === inspectionFingerprint) return;
      if (generation !== this.generation || this.closed || !this.idle() && !this.budgetDue()) return;
      // A newly opened foreground session may not exist on disk yet. Its
      // absence must not prevent maintenance of already-saved workspace archives.
      const s = this.current && existsSync(this.current) ? await this.snapshots.read(this.current) : undefined;
      if (generation !== this.generation || this.closed || !this.enabled() || !this.idle() && !this.budgetDue()) return;
      const activeRecord = s ? this.store.observe(s) : undefined;
      this.footerError = false;
      if (!this.store.claim("executor:" + this.ctx.cwd)) { this.progress = "another maintenance executor is active"; this.render(); return; }
      try {
        if (s && activeRecord && this.budgetDue() && this.due(activeRecord, "compact") &&
            (activeRecord.compact?.hash !== s.hash || activeRecord.compact.key !== this.compactKey())) {
          await this.execute("compact", s, undefined, cancelSeq);
          return;
        }
        if (!this.idle()) return;
        const caps = discover(this.bus);
        if (!(caps.memory && (this.config.knowledge || this.config.upgrades || this.config.push)) &&
            !(caps.summary && this.config.summaries) && !this.config.compaction.enabled) {
          this.progress = "no enabled stage has an installed adapter; enable maintenance stages or install their packages"; return;
        }
        // Start with current session, then the explicitly observed/backfilled queue.
        const records = this.store.records(this.ctx.cwd).sort((a, b) => Number(b.path === this.current) - Number(a.path === this.current) || a.seen - b.seen);
        const completedBundles = new Set<string>();
        const inspectedHealth = new Set<string>();
        let knownHealthBundle: string | undefined;
        let deferredWorkspace: { stage: WorkspaceStage; channel: string; health: WorkspaceHealthState } | undefined;
        const discoverWorkspace = (status: Outcome) => {
          const bundle = status.bundle;
          if (!caps.memory || !status.available || !bundle || inspectedHealth.has(bundle) ||
              (this.config.memoryOwnership === "full" && status.ownershipProtocol !== 1)) return;
          const healthKey = typeof status.healthKey === "string" && status.healthKey ? status.healthKey : undefined;
          let health = this.store.getHealth(this.ctx!.cwd, bundle);
          if (!healthKey && !health) return; // old adapters don't advertise health
          inspectedHealth.add(bundle);
          if (healthKey) {
            knownHealthBundle ??= bundle;
            if (healthKey !== health?.healthKey) {
              health = { ...health, cwd: this.ctx!.cwd, bundle, healthKey };
              this.store.putHealth(health);
            }
          }
          if (!health) return;
          const stage = health.pushPending && this.config.push && this.workspaceDue(health, "push") ? "push" :
            healthKey && status.upgraded && this.config.knowledge && health.receipt?.key !== healthKey &&
            this.workspaceDue(health, "health") && this.store.spent() < this.config.dailyBudget ? "health" : undefined;
          if (stage) deferredWorkspace ??= { stage, channel: caps.memory.channel, health };
        };
        const stillAdmissible = () => generation === this.generation && !this.closed && this.idle() && this.enabled() &&
          this.store.control(this.ctx!.cwd).cancel_seq === cancelSeq;
        if (caps.memory && (this.config.knowledge || this.config.push)) {
          let status: Outcome | undefined;
          // An old adapter can reject a source-free status request. Its normal
          // source preflight below remains authoritative for source stages.
          try { status = await invoke(this.bus, caps.memory.channel, this.request("status", undefined, new AbortController().signal, this.config.reviewModel)); }
          catch { /* no workspace capability proven */ }
          if (!stillAdmissible()) return;
          if (status) discoverWorkspace(status);
          if (deferredWorkspace && !this.preferSource) {
            const { stage, channel, health } = deferredWorkspace;
            await this.execute(stage, undefined, channel, cancelSeq, health); return;
          }
        }
        let sawSource = false;
        const anySaved = s || records.some(record => existsSync(record.path));
        for (const record of anySaved ? records : []) {
          if (this.closed || !this.idle() || !this.enabled()) break;
          let source: Snapshot;
          try {
            source = await this.snapshots.read(record.path);
            if (generation !== this.generation || this.closed || !this.idle() || !this.enabled()) return;
            if (source.cwd !== this.ctx.cwd) throw new Error("Saved-session working directory changed; refused out-of-scope maintenance");
          }
          catch (error) {
            record.error = `source unavailable: ${(error as Error).message}`;
            this.store.put(record); this.progress = record.error; continue;
          }
          if (!source.entries.length) continue;
          sawSource = true;
          const current = this.store.observe(source);
          const leaseKey = "session:" + source.path;
          if (!this.store.claim(leaseKey)) continue;
          try {
            const activeModel = this.ctx.model ? `${this.ctx.model.provider}/${this.ctx.model.id}` : undefined;
            current.reviewModel ??= activeModel; current.summaryModel ??= activeModel;
            this.store.put(current);
            let memoryStatus: Outcome | undefined;
            let summaryStatus: Outcome | undefined;
            const statusRequest = (model?: string) => this.request("status", source, new AbortController().signal, model);
            if (caps.memory && (this.config.knowledge || this.config.upgrades || this.config.push)) {
              try { memoryStatus = await invoke(this.bus, caps.memory.channel, { ...statusRequest(this.config.reviewModel ?? current.reviewModel), workspaceHealthProtocol: 1, knownHealthBundle }); }
              catch (error) { this.fail(current, "upgrade", error); }
            }
            if (memoryStatus?.available && this.config.memoryOwnership === "full" && memoryStatus.ownershipProtocol !== 1) {
              this.fail(current, "upgrade", maintenanceIssue("blocked", "memory-ownership-adapter", source.cwd,
                "Full memory ownership requires an updated OKF adapter advertising ownershipProtocol:1; update/reload the deployed package."));
              memoryStatus = undefined; // never silently fall back to limited authority
            }
            if (memoryStatus?.available === false) this.fail(current, "upgrade", maintenanceIssue("blocked", "memory-bundle", source.cwd,
              "No knowledge bundle is available; run /memory-setup before memory maintenance."));
            if (memoryStatus?.orphanPolicy === "advisory") {
              for (const stage of ["review", "upgrade"] as const) {
                const issue = current.errors?.[stage];
                if (issue?.code !== "orphan-policy-legacy") continue;
                // Re-admit a saved plan after a proven policy change; not a completion receipt.
                issue.kind = "deferred"; issue.code = "validation-policy-changed"; issue.retryAt = 0;
                issue.message = "Validation policy updated; saved plan queued for revalidation and Git finalization.";
                this.store.put(current);
              }
            }
            if (memoryStatus?.repairPolicy === 1) {
              for (const stage of ["review", "upgrade"] as const) {
                const issue = current.errors?.[stage];
                if (issue?.code !== "memory-validation" || ((issue.detail as any)?.repair?.automatic === true &&
                    !(this.config.memoryOwnership === "full" && (issue.detail as any)?.ownership !== "full"))) continue;
                // New adapter authority re-admits old blocked plans, not completed
                // receipts. Keep their diagnostic/counters until real repair evidence.
                issue.kind = "deferred"; issue.code = "memory-repair-pending"; issue.retryAt = 0;
                issue.message = "Automatic structural repair is now available; saved plan queued for repair and validation.";
                this.store.put(current);
              }
            }
            if (generation !== this.generation || this.closed || !this.idle() || this.store.control(this.ctx.cwd).cancel_seq !== cancelSeq) return;
            if (memoryStatus?.available === true) {
              if (typeof memoryStatus.key === "string" && memoryStatus.key) {
                current.reviewCheck = { hash: source.hash, key: memoryStatus.key };
                current.reviewPending = memoryStatus.reviewPending === true || undefined;
                this.store.put(current);
              }
              const upgrade = current.errors?.upgrade;
              if (upgrade && (isBinaryIssue(upgrade) || memoryStatus.upgraded === true)) this.store.resolveIssue(current, "upgrade",
                { adapter: caps.memory?.channel, available: true, upgraded: memoryStatus.upgraded, key: memoryStatus.key,
                  reason: memoryStatus.upgraded ? "Fresh adapter status confirms installed upgrades are complete" : "Fresh adapter status confirms binary lookup/contract is healthy" });
              // Upgrade completion is bundle-wide. Reconcile saved failures for
              // this exact bundle now, even if a current-session stage starts
              // before the scan reaches the other sessions. Never guess the
              // bundle for records with missing or different resources.
              const bundle = memoryStatus.bundle;
              if (memoryStatus.upgraded === true && typeof bundle === "string" && bundle && !completedBundles.has(bundle)) {
                completedBundles.add(bundle);
                for (const other of records) {
                  if (other.path !== current.path && other.errors?.upgrade?.resource === bundle) this.store.resolveIssue(other, "upgrade", {
                    adapter: caps.memory?.channel, available: true, upgraded: true, bundle,
                    reason: "Fresh adapter status confirms upgrades are complete for this bundle",
                  });
                }
              }
              const review = current.errors?.review;
              if (review && isBinaryIssue(review)) this.store.resolveIssue(current, "review",
                { adapter: caps.memory?.channel, available: true, key: memoryStatus.key, reason: "Fresh adapter status confirms binary lookup/contract is healthy" });
              if (this.config.memoryOwnership === "full" && memoryStatus.ownershipProtocol === 1) {
                for (const stage of ["review", "upgrade", "push"] as const) {
                  const issue = current.errors?.[stage];
                  const detail = issue?.detail as any;
                  if (!issue || issue.kind === "deferred" || detail?.ownership === "full" || detail?.admissionOwnership === "full") continue;
                  // New standing authority gets one immediate admission, not a
                  // fabricated success or an endless reset of full-worker backoff.
                  issue.detail = { ...(detail && typeof detail === "object" ? detail : { previousDetail: detail }), admissionOwnership: "full",
                    previousIssue: { kind: issue.kind, code: issue.code, message: issue.message ?? issue.error } };
                  issue.kind = "deferred"; issue.code = "memory-recovery-pending"; issue.retryAt = 0;
                  issue.message = "Full memory ownership is now available; prior limited-authority failure queued for autonomous recovery.";
                  this.store.put(current);
                }
              }
            }
            const due = (stage: SourceStage) => this.due(current, stage);
            if (caps.memory && memoryStatus?.available && !memoryStatus.upgraded && this.config.upgrades && due("upgrade")) {
              await this.execute("upgrade", source, caps.memory.channel, cancelSeq); return;
            }
            if (caps.memory && memoryStatus?.available && current.pushPending && this.config.push && due("push")) {
              await this.execute("push", source, caps.memory.channel, cancelSeq); return;
            }
            if (memoryStatus) discoverWorkspace(memoryStatus);
            if (deferredWorkspace && !this.preferSource) {
              const { stage, channel, health } = deferredWorkspace;
              await this.execute(stage, undefined, channel, cancelSeq, health); return;
            }
            if (caps.memory && memoryStatus?.available && memoryStatus.upgraded && this.config.knowledge && due("review") &&
                (current.errors?.review || !reviewReceiptMatches(current, source.hash, memoryStatus.key))) {
              await this.execute("review", source, caps.memory.channel, cancelSeq); return;
            }
            if (caps.summary && this.config.summaries && due("summary")) {
              try { summaryStatus = await invoke(this.bus, caps.summary.channel, statusRequest(this.config.summaryModel ?? current.summaryModel)); }
              catch (error) { this.fail(current, "summary", error); }
              if (generation !== this.generation || this.closed || !this.idle() || this.store.control(this.ctx.cwd).cancel_seq !== cancelSeq) return;
              if (typeof summaryStatus?.key === "string" && summaryStatus.key) {
                current.summaryCheck = { hash: source.hash, key: summaryStatus.key, complete: summaryStatus.complete === true };
                this.store.put(current);
              }
              if (summaryStatus?.complete === true && current.summary?.hash === source.hash && current.summary.key === summaryStatus.key) {
                this.store.resolveIssue(current, "summary", { adapter: caps.summary.channel, sourceHash: source.hash,
                  key: summaryStatus.key, reason: "Fresh adapter status confirms the saved summary is ready and its receipt matches" });
              }
              if (summaryStatus && (summaryStatus.complete === false || current.summary?.hash !== source.hash || current.summary.key !== summaryStatus.key)) {
                await this.execute("summary", source, caps.summary.channel, cancelSeq); return;
              }
            }
            if (source.path === this.current && this.config.compaction.enabled && due("compact") &&
                (current.compact?.hash !== source.hash || current.compact.key !== this.compactKey())) {
              const tokens = this.ctx.getContextUsage()?.tokens;
              if (tokens !== null && tokens !== undefined && tokens >= this.config.compaction.minTokens) {
                await this.execute("compact", source, undefined, cancelSeq); return;
              }
            }
          } finally { if (source.path !== this.current) this.store.release(leaseKey); }
        }
        if (deferredWorkspace && stillAdmissible()) {
          const { stage, channel, health } = deferredWorkspace;
          await this.execute(stage, undefined, channel, cancelSeq, health); return;
        }
        const health = this.store.workspaceHealth(this.ctx.cwd);
        const groups = this.issueGroups(this.store.records(this.ctx.cwd), health);
        this.progress = groups.length ? `${groups.length} distinct maintenance issue(s); /maintenance status` :
          !sawSource && !health.length ? "no saved conversation or queued backlog to maintain" : "up to date";
        this.force = false;
        this.inspectedFingerprint = inspectionFingerprint;
        this.nextInspection = this.now() + 60_000;
      } finally { this.store.release("executor:" + this.ctx.cwd); this.render(); }
    } finally { this.tickRunning = false; this.render(); }
  }
  private request(operation: TaskRequest["operation"], s: Snapshot | undefined, signal: AbortSignal, model?: string, log?: RunLog, bundle?: string): TaskRequest {
    let cycleCost = 0;
    const context = this.ctx!, cwd = s?.cwd ?? context.cwd, generation = this.generation, config = this.config;
    const cancelSeq = this.store.control(cwd).cancel_seq;
    return {
      protocol: 1, operation, context, cwd,
      ...(s ? { path: s.path, sourceHash: s.hash, source: s } : { workspaceHealthProtocol: 1, bundle }),
      workDir: join(this.config.stateDir, "work"), model, modelTimeoutMs: this.config.modelTimeoutSeconds * 1000, recoveryMaxTurns: this.config.recoveryMaxTurns,
      memoryOwnership: this.config.memoryOwnership, memoryGitIdentity: this.config.memoryGitIdentity, modelTranscripts: this.config.modelTranscripts,
      maxCost: Math.min(this.config.maxCostPerCycle, Math.max(0, this.config.dailyBudget - this.store.spent())), signal,
      assertSource: () => {
        signal.throwIfAborted();
        if (!s) {
          if (this.ctx !== context || config !== this.config || generation !== this.generation || this.closed || this.localHolds || !this.enabled() ||
              !context.isIdle() || context.hasPendingMessages() || this.store.otherBusy(cwd) ||
              this.store.control(cwd).cancel_seq !== cancelSeq || !this.store.owns("executor:" + cwd)) {
            throw maintenanceIssue("deferred", "workspace-changed", bundle ?? cwd, "Workspace admission changed; waiting for idle maintenance ownership.");
          }
          return;
        }
        const fresh = snapshot(s.path);
        if (!this.enabled() || (this.running && this.store.control(this.ctx!.cwd).cancel_seq !== this.running.cancelSeq) || !this.store.owns("session:" + s.path) || fresh.hash !== s.hash || fresh.id !== s.id || fresh.cwd !== s.cwd) throw maintenanceIssue("deferred", "source-changed", s.path, "Source changed, maintenance suspended, or ownership lost; waiting for a safe snapshot.");
      },
      onEvent: log ? (type, detail) => { log.event(type, detail); if (this.running?.log === log) this.running.lastEvent = this.now(); } : undefined,
      onModelEvent: log ? (event: ModelEvent) => {
        log.model(event);
        if (this.running?.log === log) this.running.lastEvent = this.now();
      } : undefined,
      onUsage: (usage) => {
        const cost = usage?.cost?.total ?? 0;
        this.store.account(cost); cycleCost += cost;
        log?.event("usage", usage);
        if (cycleCost >= this.config.maxCostPerCycle || this.store.spent() >= this.config.dailyBudget) {
          // Complete the current response/checkpoint; no second model call is admitted.
          this.progress = "cost budget reached; completed work retained";
        }
      },
      onProgress: (text) => {
        log?.progress(text);
        if (this.running && this.running.log === log) this.running.lastEvent = this.now();
        this.progress = text;
        if (bundle) {
          const health = this.store.getHealth(cwd, bundle);
          if (health?.active?.owner === this.store.owner) { health.active.progress = text; this.store.putHealth(health); }
        } else if (s) {
          const record = this.store.get(s.path);
          if (record?.active?.owner === this.store.owner) { record.active.progress = text; this.store.put(record); }
        }
        this.render();
      },
    };
  }
  private async execute(stage: Stage, source: Snapshot | undefined, channel: string | undefined, cancelSeq: number, workspace?: WorkspaceHealthState) {
    if (!this.ctx) return;
    const workspaceStage = stage === "health" || stage === "push" ? stage : undefined;
    if (workspace ? !workspaceStage || source : !source || stage === "health") throw new Error("Invalid maintenance work scope");
    const path = workspace?.bundle ?? source!.path;
    const cwd = workspace?.cwd ?? source!.cwd;
    if (stage !== "push" && this.store.spent() >= this.config.dailyBudget) {
      this.progress = "daily model budget reached"; return;
    }
    if (stage === "compact") {
      const branch = this.ctx.sessionManager.getBranch?.() ?? this.ctx.sessionManager.getEntries();
      const blocker = path !== this.current || hash(projectEntries(this.ctx.sessionManager.getEntries())) !== source!.hash
        ? maintenanceIssue("deferred", "stale-context", path, "Compaction deferred: in-memory and saved conversation differ")
        : unresolvedTools(branch) ? maintenanceIssue("deferred", "tool-pairing", path, "Compaction deferred: unresolved tool calls on the current context branch") : undefined;
      if (blocker) { this.fail(this.store.get(path)!, stage, blocker); return; }
    }
    // Adapters check auth only when they need a NEW model call. Cached plans/summaries
    // and Git finalization must remain usable without paying for or authorizing another call.
    const pinned = source && this.store.get(path);
    const model = stage === "summary" ? this.config.summaryModel ?? pinned?.summaryModel : this.config.reviewModel ?? pinned?.reviewModel;
    const fail = (error: unknown) => {
      if (workspace && workspaceStage) {
        const health = this.store.getHealth(workspace.cwd, workspace.bundle)!;
        const field = workspaceIssue(workspaceStage);
        health[field] = this.nextIssue(stage, health[field], this.workspaceRetrySettings(), error, health.bundle);
        this.store.putHealth(health);
      } else if (stage !== "health") this.fail(this.store.get(path)!, stage, error);
    };
    const manual = Boolean(this.admission);
    const abort = new AbortController();
    const started = this.now();
    let log: RunLog;
    try {
      log = new RunLog(this.config.stateDir, { stage, source: path, sourceHash: source?.hash, bundle: workspace?.bundle,
        cwd, owner: this.store.owner, pid: process.pid, started }, this.now, this.config.modelTranscripts);
    } catch (error) {
      fail(maintenanceIssue("error", "transcript-storage", this.config.stateDir,
        `Could not create a private maintenance transcript: ${(error as Error).message}`)); return;
    }
    this.preferSource = Boolean(workspace);
    this.progress = `${stage} · ${path.split("/").at(-1)}`;
    this.force = false;
    const promise = Promise.resolve().then(async () => {
      try {
        abort.signal.throwIfAborted();
        if (this.closed || this.localHolds || !this.enabled() || this.ctx!.hasPendingMessages() || !this.ctx!.isIdle() || this.store.control(this.ctx!.cwd).cancel_seq !== cancelSeq) {
          log.finish("cancelled", "Admission changed before work began"); return;
        }
        if (stage === "compact") {
          // Never compact a stale in-memory session (e.g. another window wrote it).
          if (path !== this.current || hash(projectEntries(this.ctx!.sessionManager.getEntries())) !== source!.hash) throw maintenanceIssue("deferred", "stale-context", path, "Compaction deferred: in-memory and saved conversation differ");
          const branch = this.ctx!.sessionManager.getBranch?.() ?? this.ctx!.sessionManager.getEntries();
          if (unresolvedTools(branch)) throw maintenanceIssue("deferred", "tool-pairing", path, "Compaction deferred: unresolved tool calls on the current context branch");
          if (this.ctx!.hasPendingMessages() || !this.ctx!.isIdle()) return;
          const before = source!.hash;
          const key = this.compactKey();
          this.compactStart = this.now();
          let timedOut = false;
          const timeoutMs = this.config.modelTimeoutSeconds * 1000;
          log.event("deadline", { timeoutMs, operation: "native compaction" });
          const watchdog = setTimeout(() => { timedOut = true; this.ctx?.abort(); }, timeoutMs);
          watchdog.unref?.();
          try {
            await new Promise<void>((resolve, reject) => {
              this.ctx!.compact({
                onComplete: (result) => {
                  try { this.store.account(result?.usage?.cost.total ?? 0); resolve(); }
                  catch (error) { reject(error); }
                },
                onError: error => reject(timedOut ? new Error(`Compaction timed out after ${this.config.modelTimeoutSeconds}s`)
                  : abort.signal.aborted ? abort.signal.reason : error),
              });
            });
          } finally { clearTimeout(watchdog); }
          this.compactStart = undefined;
          if (timedOut) throw new Error(`Compaction timed out after ${this.config.modelTimeoutSeconds}s`);
          abort.signal.throwIfAborted();
          const record = this.store.get(path)!;
          record.compact = { hash: before, key, at: this.now() };
          this.store.put(record);
          this.store.resolveIssue(record, stage, { runId: log.id, sourceHash: before, reason: "Native compaction completed" });
          log.event("compaction", { source: path, beforeHash: before }); log.finish("complete");
        } else {
          const operation = stage === "summary" ? "run" : stage;
          const request = this.request(operation, source, abort.signal, model, log, workspace?.bundle);
          if (stage !== "summary") request.workspaceHealthProtocol = 1;
          if (workspace) request.assertWorkspace = request.assertSource; // checks workspace controls, never a conversation
          request.assertSource();
          const outcome = await invoke(this.bus, channel!, request);
          abort.signal.throwIfAborted();
          if (workspace && workspaceStage) {
            request.assertSource();
            if (outcome.available === false || outcome.bundle !== undefined && outcome.bundle !== workspace.bundle) {
              throw maintenanceIssue("deferred", "memory-bundle-changed", workspace.bundle, "Workspace bundle changed during maintenance; rechecking status.");
            }
            const health = this.store.getHealth(workspace.cwd, workspace.bundle)!;
            if (outcome.complete === true) {
              if (workspaceStage === "health") {
                if (typeof outcome.key !== "string" || !outcome.key) throw new Error("Completed workspace health requires a resulting key");
                health.healthKey = outcome.key;
                health.receipt = { key: outcome.key, at: this.now(), detail: outcome.detail };
                if (this.config.push) health.pushPending = true;
              } else health.pushPending = false;
              this.store.finishHealth(health, workspaceStage, { adapter: channel, runId: log.id, bundle: workspace.bundle,
                key: outcome.key, reason: "Workspace stage completed successfully" });
            } else fail(maintenanceIssue("deferred", "memory-checkpoint-pending", workspace.bundle, "Workspace checkpoint saved; more work pending."));
            log.event("outcome", outcome); log.finish(outcome.complete === true ? "complete" : "checkpoint");
            this.progress = `${stage} ${outcome.complete === true ? "complete" : "checkpoint saved; more work pending"}`;
            return;
          }
          if (stage === "health") throw new Error("Workspace health requires a bundle");
          // Finalization can succeed for an old snapshot; never label new content reviewed.
          const record = this.store.get(path)!;
          if (outcome.complete && (stage === "review" || stage === "summary")) {
            record[stage] = { hash: source!.hash, key: outcome.key, at: this.now(), detail: outcome.detail };
            if (stage === "review") delete record.reviewPending;
            else record.summaryCheck = { hash: source!.hash, key: outcome.key, complete: true };
          }
          if ((stage === "review" || stage === "upgrade") && this.config.push) record.pushPending = true;
          if (stage === "push") record.pushPending = false;
          if (!outcome.complete && outcome.available !== false) {
            if (stage === "review" && record.reviewPending) {
              // The adapter explicitly advertised a repair, not normal review churn.
              // Preserve its attempts/backoff history until the real completion.
              this.fail(record, stage, maintenanceIssue("deferred", "memory-recovery-pending", outcome.bundle ?? record.errors?.review?.resource ?? cwd,
                "Source review repair checkpoint saved; more work pending."));
            } else delete record.errors?.[stage];
          }
          this.store.put(record);
          if (outcome.complete && outcome.available !== false) this.store.resolveIssue(record, stage, {
            adapter: channel, runId: log.id, sourceHash: source!.hash, key: outcome.key, reason: "Stage completed successfully",
          });
          log.event("outcome", outcome); log.finish(outcome.complete ? "complete" : "checkpoint");
          this.progress = `${stage} ${outcome.complete ? "complete" : "checkpoint saved; more work pending"}`;
        }
      } catch (caught) {
        const error = abort.signal.aborted ? abort.signal.reason ?? caught : caught;
        this.compactStart = undefined;
        try {
          log.event(abort.signal.aborted ? "cancelled" : "error", abort.signal.aborted
            ? { reason: error instanceof Error ? error.message : String(error), elapsedMs: this.now() - started } : classify(error));
          log.finish(abort.signal.aborted ? "cancelled" : "error", error instanceof Error ? error.message : String(error));
        } catch { this.footerError = true; } // storage failure must not erase the original blocker or leak ownership
        if (!abort.signal.aborted) {
          fail(error);
          if (manual && !this.closed) this.ctx?.ui.notify(safeText(`Maintenance ${stage} stopped: ${(error as Error).message}. /maintenance status shows the blocker; /maintenance history retains the run.`), "warning");
        } else this.progress = "interrupted; pending work retained";
      }
    });
    this.running = { stage, path, bundle: workspace?.bundle, abort, promise, cancelSeq, log, started, lastEvent: started };
    const active = { stage, owner: this.store.owner, pid: process.pid, started: this.now(), progress: this.progress };
    if (workspace) { workspace.active = active; this.store.putHealth(workspace); }
    else { const claimed = this.store.get(path)!; claimed.active = active; this.store.put(claimed); }
    this.render();
    this.admission?.(`Started ${stage} immediately. /maintenance watch follows progress. Transcript: ${log.file}`);
    this.admission = undefined;
    try { await promise; } finally {
      if (workspace) {
        const health = this.store.getHealth(workspace.cwd, workspace.bundle);
        if (health?.active?.owner === this.store.owner) { delete health.active; this.store.putHealth(health); }
      } else {
        const record = this.store.get(path);
        if (record?.active?.owner === this.store.owner) { delete record.active; this.store.put(record); }
      }
      this.running = undefined; this.render();
    }
  }
  /** Settings whose change can plausibly cure a repeated failure; a change re-admits a parked job once. */
  private retrySettings(stage: SourceStage, record: Pick<RecordState, "summaryModel" | "reviewModel">): string {
    const c = this.config;
    return JSON.stringify(stage === "summary" ? [c.summaryModel ?? record.summaryModel, c.modelTimeoutSeconds] :
      stage === "compact" ? [c.compaction, c.modelTimeoutSeconds] :
      [c.reviewModel ?? record.reviewModel, c.modelTimeoutSeconds, c.memoryOwnership, c.memoryGitIdentity ?? null, c.recoveryMaxTurns]);
  }
  /** Parked: automatic retries exhausted under unchanged settings. Source edits clear issues (Store.observe);
   * /maintenance retry clears the park for one more attempt; raising maxRetries re-admits too. */
  private parked(record: RecordState, stage: SourceStage): boolean {
    const issue = record.errors?.[stage];
    return Boolean(issue?.parked && issue.kind !== "deferred" && issue.failures > this.config.maxRetries &&
      issue.parked.settings === this.retrySettings(stage, record));
  }
  private due(record: RecordState, stage: SourceStage): boolean {
    return !this.parked(record, stage) && (record.errors?.[stage]?.retryAt ?? 0) <= this.now();
  }
  private workspaceRetrySettings(): string {
    const model = this.ctx?.model;
    return this.retrySettings("review", { reviewModel: model && `${model.provider}/${model.id}` });
  }
  private workspaceDue(health: WorkspaceHealthState, stage: WorkspaceStage): boolean {
    const issue = health[workspaceIssue(stage)];
    return !(issue?.parked && issue.kind !== "deferred" && issue.failures > this.config.maxRetries &&
      issue.parked.settings === this.workspaceRetrySettings()) && (issue?.retryAt ?? 0) <= this.now();
  }
  private fail(record: RecordState, stage: SourceStage, error: unknown) {
    (record.errors ??= {})[stage] = this.nextIssue(stage, record.errors?.[stage], this.retrySettings(stage, record), error);
    this.store.put(record);
  }
  private nextIssue(stage: Stage, old: Issue | undefined, settings: string, error: unknown, resource?: string): Issue {
    const info = classify(error);
    // Deferrals neither count nor reset: alternating error/wait cycles still reach maxRetries.
    const failures = (old?.failures ?? 0) + (info.kind === "deferred" ? 0 : 1);
    const delay = info.kind === "deferred" ? Math.max(5000, this.config.pollSeconds * 1000) : Math.min(3600_000, 30_000 * 2 ** Math.min(failures - 1, 7));
    const parked = info.kind !== "deferred" && failures > this.config.maxRetries ? { at: this.now(), settings } : undefined;
    this.progress = `${stage} ${info.kind}: ${info.message}${parked ? ` (automatic retries stopped after ${failures} failures)` : ""}`;
    return { failures, retryAt: this.now() + delay, error: info.message,
      kind: info.kind, code: info.code, resource: info.resource ?? resource, detail: info.detail, message: info.message,
      attempts: (old?.attempts ?? old?.failures ?? 0) + 1,
      firstAttemptAt: old ? old.firstAttemptAt : this.now(), lastAttemptAt: this.now(), ...(parked ? { parked } : {}) };
  }
  holdForSettings(): () => void {
    this.localHolds++;
    this.activity(); this.poll();
    let released = false;
    return () => {
      if (released) return;
      released = true; this.localHolds--;
      if (!this.closed) { this.lastActivity = this.now(); this.poll(); this.render(); }
    };
  }
  /** Rotation uses the same ownership/idle gates but is independent of paid-work budgets. */
  rotationBlocker(ownHold = false): string | undefined {
    if (this.closed || !this.ctx || !this.current) return "no active saved-session path";
    if (!this.enabled()) return "maintenance is off or suspended";
    if (!this.store.owns("session:" + this.current)) return "another process owns this session";
    if (this.localHolds > (ownHold ? 1 : 0)) return "settings or another session transition holds maintenance";
    if (this.running || this.tickRunning) return "maintenance work is active";
    if (!this.ctx.isIdle() || this.ctx.hasPendingMessages() || this.store.otherBusy(this.ctx.cwd)) return "foreground/peer work or queued input is active";
    if (!this.force && this.now() - Math.max(this.lastActivity, this.store.control(this.ctx.cwd).last_activity) < this.config.idleSeconds * 1000) return "waiting for the configured idle interval";
    if (this.ctx.mode === "tui" && this.ctx.ui.getEditorText().trim()) return "an unsent editor draft is present";
    const branch = this.ctx.sessionManager.getBranch?.() ?? this.ctx.sessionManager.getEntries();
    if (unresolvedTools(branch)) return "unresolved tool calls are present";
    if (existsSync(this.current) && snapshot(this.current).hash !== hash(projectEntries(this.ctx.sessionManager.getEntries()))) return "saved and in-memory conversation differ";
    const executor = this.store.lease("executor:" + this.ctx.cwd);
    if (executor && executor.token !== this.store.owner && this.store.isLive(executor)) return "another workspace executor is active";
    return undefined;
  }
  prepareRotation(): { check(): string | undefined; release(): void } | undefined {
    if (this.rotationBlocker() || !this.store.claim("executor:" + this.ctx!.cwd)) return undefined;
    this.localHolds++;
    const generation = this.generation, current = this.current, cwd = this.ctx!.cwd;
    const cancelSeq = this.store.control(cwd).cancel_seq;
    let released = false;
    return {
      check: () => released || this.closed || generation !== this.generation || current !== this.current || this.store.control(cwd).cancel_seq !== cancelSeq
        ? "session, configuration or foreground activity changed" : this.rotationBlocker(true),
      release: () => {
        if (released) return; released = true; this.localHolds--;
        if (!this.closed) { this.store.release("executor:" + cwd); this.render(); }
      },
    };
  }
  requestRun() { this.force = true; }
  private issueGroups(records: RecordState[], health: WorkspaceHealthState[]) {
    return groupedIssues(records, (stage, record) => stage === "review" ? this.config.knowledge :
      stage === "summary" ? this.config.summaries : stage === "upgrade" ? this.config.upgrades :
      stage === "push" ? this.config.push : this.config.compaction.enabled && record.path === this.current,
      health.map(h => ({ ...h, issue: this.config.knowledge ? h.issue : undefined, pushIssue: this.config.push ? h.pushIssue : undefined })));
  }
  /** Manual run/retry share immediate admission, not a poll timer or an idle countdown. */
  async runNow(): Promise<string> {
    if (this.closed || !this.ctx) return "Blocked: maintenance runtime is closed.";
    const c = this.store.control(this.ctx.cwd);
    const foreign = (key: string) => {
      const lease = this.store.lease(key);
      return lease && lease.token !== this.store.owner && this.store.isLive(lease) ? lease : undefined;
    };
    const owner = this.current ? foreign("session:" + this.current) : undefined;
    const executor = foreign("executor:" + this.ctx.cwd);
    const running = this.running ?? (executor && [...this.store.records(this.ctx.cwd), ...this.store.workspaceHealth(this.ctx.cwd)]
      .find(r => r.active?.owner === executor.token)?.active);
    if (running) {
      const since = new Date(running.started).toISOString();
      return `${safeText(running.stage)} is already running since ${since}. Left the run and retry state unchanged. /maintenance watch follows progress.`;
    }
    if (this.tickRunning) return "A maintenance admission check is already in progress. Retry state left unchanged.";
    // An observer must not rewrite another executor's live record just to ask for work.
    if (!owner && !executor) this.store.clearBackoff(this.ctx.cwd);
    const blocker = !this.config.enabled || c.disabled ? "maintenance is off; use /maintenance on" :
      c.paused_until > this.now() ? "workspace is suspended; use /maintenance resume" :
      this.localHolds ? "the settings editor holds maintenance" :
      owner ? `PID ${owner.pid} owns this session; run the command in that window` :
      !this.ctx.isIdle() || this.ctx.hasPendingMessages() ? "foreground work or queued input is active" :
      this.store.otherBusy(this.ctx.cwd) ? "foreground work is active in another window" :
      executor ? `PID ${executor.pid} owns the workspace executor; use /maintenance watch` : undefined;
    if (blocker) {
      this.force = false;
      return `Blocked: ${blocker}. ${owner || executor ? "Other owner's state left unchanged" : "Retry backoff cleared"}; checkpoints retained.\nConfiguration: ${describeConfigSource(this.configSource)}`;
    }
    this.force = true;
    let respond!: (message: string) => void;
    const response = new Promise<string>(resolve => { respond = resolve; this.admission = resolve; });
    void this.tick().then(() => {
      if (this.admission !== respond) return;
      const records = this.store.records(this.ctx!.cwd);
      const issues = this.issueGroups(records, this.store.workspaceHealth(this.ctx!.cwd));
      const unavailable = records.filter(record => record.error?.startsWith("source unavailable:"));
      const budget = this.store.spent() >= this.config.dailyBudget;
      const detail = issues.length ? issues.map(i => `${i.code}: ${i.message}`).join("; ") :
        budget ? "daily model budget reached; wait for the UTC reset or adjust the budget" :
        unavailable.length ? unavailable.map(record => record.error).join("; ") : this.progress;
      this.admission(`No work started: ${detail}. /maintenance status shows coverage and prerequisites.\nConfiguration: ${describeConfigSource(this.configSource)}`);
      this.admission = undefined; this.force = false;
    }, error => {
      if (this.admission === respond) { respond(`Blocked: ${(error as Error).message}`); this.admission = undefined; this.force = false; }
      this.report(error);
    });
    return response;
  }
  async cancel(reason = "Maintenance cancelled by command") {
    this.running?.abort.abort(new Error(reason));
    if (this.running?.stage === "compact") this.ctx?.abort();
    this.render();
    await this.running?.promise;
  }
  suspend(seconds: number) {
    if (!this.ctx) return;
    const c = this.store.control(this.ctx.cwd);
    this.store.setControl(this.ctx.cwd, this.now() + seconds * 1000, Boolean(c.disabled));
    this.activity(); this.render();
  }
  resume() { if (this.ctx) { this.store.setControl(this.ctx.cwd, 0, false); this.lastActivity = this.now(); this.render(); } }
  off() { if (this.ctx) { this.store.setControl(this.ctx.cwd, 0, true); this.activity(); this.render(); } }
  on() { this.config.enabled = true; this.resume(); }
  retry() { return this.runNow(); }
  // Pi's /resume picker removes the JSONL without notifying extensions. Recheck
  // under the session lease; a missing mount or dangling symlink isn't deletion.
  private retireMissingArchive(record: RecordState) {
    const key = "session:" + record.path;
    if (record.path === this.current || this.store.owns(key) || !this.store.claim(key)) return;
    try {
      try {
        if (!statSync(dirname(record.path)).isDirectory()) return;
      } catch { return; }
      try { lstatSync(record.path); return; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return; }
      const fresh = this.store.get(record.path);
      if (fresh && fresh.id === record.id && fresh.cwd === record.cwd)
        this.store.put({ ...fresh, retired: true });
    } finally { this.store.release(key); }
  }

  enqueue(path: string) {
    const s = snapshot(path);
    if (!this.ctx || s.cwd !== this.ctx.cwd) throw new Error("Backfill is limited to the current session working directory");
    this.store.observe(s);
  }
  async configure(config: Config, source: ConfigSource = { kind: "host" }) {
    if (config.stateDir !== this.config.stateDir) throw new Error("Changing stateDir requires reload");
    await this.cancel("Maintenance settings changed");
    if (this.closed) throw new Error("Maintenance runtime changed while applying settings");
    clearInterval(this.timer); this.timer = undefined;
    this.config = config; this.configSource = source;
    this.activity(); this.start(); this.render();
  }
  status() {
    const ctx = this.ctx;
    const control = ctx ? this.store.control(ctx.cwd) : null;
    return { enabled: this.enabled(), currentSession: this.current, currentSessionName: ctx?.sessionManager.getSessionName?.(),
      ownsSession: this.current ? this.store.owns("session:" + this.current) : false,
      foregroundBusy: ctx ? this.localHolds > 0 || !ctx.isIdle() || ctx.hasPendingMessages() : false,
      peerBusy: ctx ? this.store.otherBusy(ctx.cwd) : false,
      idleRemainingSeconds: this.force ? 0 : Math.max(0, Math.ceil((Math.max(this.lastActivity, control?.last_activity ?? 0) + this.config.idleSeconds * 1000 - this.now()) / 1000)),
      owner: this.current ? this.store.lease("session:" + this.current) : null,
      running: this.running ? { stage: this.running.stage, path: this.running.path, ...(this.running.bundle && { bundle: this.running.bundle }), transcript: this.running.log.file,
        runId: this.running.log.id, started: this.running.started, lastEvent: this.running.lastEvent } : null,
      compactStarted: this.compactStart, progress: this.progress,
      control, spentToday: this.store.spent(), config: this.config, configSource: this.configSource,
      sessions: ctx ? this.store.records(ctx.cwd) : [],
      ...(ctx && { workspaceHealth: this.store.workspaceHealth(ctx.cwd) }),
      resolvedIssues: ctx ? this.store.resolvedIssues(ctx.cwd) : [] };
  }
  private render() {
    if (!this.ctx || this.closed) return;
    const now = this.now();
    const c = this.store.control(this.ctx.cwd);
    const owner = this.current ? this.store.lease("session:" + this.current) : undefined;
    const executor = this.store.lease("executor:" + this.ctx.cwd);
    const foregroundBusy = !this.ctx.isIdle() || this.ctx.hasPendingMessages();
    // No source-file parsing, capability probes or model calls on the render path.
    // Query receipts only while idle, not on every foreground keystroke.
    const records = !foregroundBusy && !this.running ? this.store.records(this.ctx.cwd) : [];
    const health = !foregroundBusy && !this.running ? this.store.workspaceHealth(this.ctx.cwd) : [];
    const groups = this.issueGroups(records, health);
    const peer = executor && executor.token !== this.store.owner && this.store.isLive(executor)
      ? [...records, ...health].find(r => r.active?.owner === executor.token)?.active : undefined;
    this.footerState = {
      enabled: this.config.enabled && !c.disabled, pausedUntil: c.paused_until, now,
      running: this.running ? { stage: this.running.stage, progress: this.progress, stopping: this.running.abort.signal.aborted, started: this.running.started }
        : peer ? { stage: peer.stage, progress: peer.progress, stopping: false, started: peer.started } : undefined,
      observerPid: owner && owner.token !== this.store.owner && this.store.isLive(owner) ? owner.pid : undefined,
      settingsOpen: this.localHolds > 0, foregroundBusy, peerBusy: this.store.otherBusy(this.ctx.cwd),
      executorPid: executor && executor.token !== this.store.owner && this.store.isLive(executor) ? executor.pid : undefined,
      savedSession: Boolean(this.current || health.length), budgetReached: this.store.spent() >= this.config.dailyBudget,
      recoveryStalled: groups.some(g => g.code === "memory-recovery-stalled"),
      errors: Math.max(this.footerError ? 1 : 0, groups.filter((g) => g.kind === "error").length),
      blockers: groups.filter((g) => g.kind === "blocked").length,
      deferrals: groups.filter((g) => g.kind === "deferred").length,
      idleRemainingSeconds: this.force ? 0 : Math.max(0, Math.ceil((Math.max(this.lastActivity, c.last_activity) + this.config.idleSeconds * 1000 - now) / 1000)),
    };
    this.drawFooter();
    if (this.footerState.running && this.ctx.mode === "tui" && !this.animation) {
      this.animation = setInterval(() => {
        try { this.frame++; this.running?.log.flush(); this.drawFooter(); }
        catch (error) { this.running?.abort.abort(error); this.report(error); }
      }, 150);
      this.animation.unref?.();
    } else if (!this.footerState.running) { clearInterval(this.animation); this.animation = undefined; }
  }
  private drawFooter() {
    if (!this.ctx || this.closed || !this.footerState) return;
    const text = formatFooter({ ...this.footerState, now: this.now(), frame: this.frame });
    if (text !== this.lastFooter) { this.ctx.ui.setStatus("maintenance", text); this.lastFooter = text; }
  }
  async close() {
    this.closing ??= this.closeOnce();
    await this.closing;
  }
  private async closeOnce() {
    this.closed = true;
    this.snapshots.clear();
    clearInterval(this.timer); this.timer = undefined;
    clearInterval(this.animation); this.animation = undefined;
    await this.cancel("Maintenance runtime shutting down or reloading");
    // tick can be in a read-only adapter preflight, not yet reflected in running.
    while (this.tickRunning) await new Promise((resolve) => setTimeout(resolve, 5));
    if (this.current && existsSync(this.current)) {
      try { this.store.observe(snapshot(this.current)); }
      catch (error) { this.ctx?.ui.notify(`Could not queue the closing session: ${(error as Error).message}`, "warning"); }
    }
    this.ctx?.ui.setStatus("maintenance", undefined);
    this.store.close();
  }
}
