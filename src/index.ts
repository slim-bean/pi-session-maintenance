import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfigWithSource, parseConfig, duration } from "./config.ts";
import { Coordinator } from "./coordinator.ts";
import { Store } from "./store.ts";
import { discover } from "./protocol.ts";
import { formatSessions, formatSettings, formatStatus, timeSpan } from "./format.ts";
import { editSettings, saveSettings, settingsText, settingsFile } from "./settings.ts";
import { findRun, listRuns, runText } from "./runs.ts";
import { RunViewer } from "./viewer.ts";
import { HistoryViewer } from "./history.ts";
import { StatusViewer } from "./status-viewer.ts";
import { safeText } from "./text.ts";
import { passiveCommand, passiveTerminalInput } from "./passive-input.ts";
import { DailyRotation } from "./rotation.ts";

export default function maintenance(pi: ExtensionAPI) {
  let coordinator: Coordinator | undefined;
  let ctx: ExtensionContext | undefined;
  let error: string | undefined;
  let terminalInput: (() => void) | undefined;
  let transition: Promise<void> = Promise.resolve();
  let monitorOpen = false;
  let closeMonitor: (() => void) | undefined;
  const rotation = new DailyRotation(pi, () => coordinator && ctx ? { coordinator, context: ctx, monitorOpen } : undefined);
  const status = (c: Coordinator) => ({ ...c.status(), sessionRotation: rotation.status() });
  const close = async () => {
    rotation.close();
    closeMonitor?.(); closeMonitor = undefined; monitorOpen = false;
    terminalInput?.(); terminalInput = undefined;
    await coordinator?.close(); coordinator = undefined;
  };
  pi.on("session_start", async (_event, nextCtx) => {
    transition = transition.then(async () => {
      await close(); ctx = nextCtx; error = undefined;
      try {
        if (!nextCtx.isProjectTrusted()) throw new Error("Maintenance requires a trusted working directory");
        const loaded = loadConfigWithSource(nextCtx.cwd);
        const config = loaded.config;
        const capabilities = discover(pi.events);
        const installed = new Set(pi.getAllTools().map((tool) => tool.name));
        if (config.summaries && installed.has("session_summarize") && !capabilities.summary) throw new Error("Update pi-session-search and reload: the installed package has no maintenance adapter");
        if ((config.knowledge || config.upgrades) && installed.has("memory_search") && !capabilities.memory) throw new Error("Update pi-okf-agent-memory and reload: the installed package has no maintenance adapter");
        coordinator = new Coordinator(pi.events, new Store(config.stateDir), config);
        await coordinator.attach(nextCtx, loaded.source);
        coordinator.setRotationGate(() => rotation.poll());
        if (nextCtx.mode === "tui") terminalInput = nextCtx.ui.onTerminalInput((data) => {
          if (!monitorOpen && !passiveTerminalInput(nextCtx.ui.getEditorText(), data)) coordinator?.activity();
          return undefined;
        });
        coordinator.start(); rotation.start();
      } catch (e) {
        error = (e as Error).message; await close();
        nextCtx.ui.notify(`Session maintenance setup failed: ${error}`, "error");
      }
    });
    await transition;
  });
  pi.on("input", (event) => { if (!passiveCommand(event.text)) coordinator?.activity(); });
  pi.on("agent_start", () => { coordinator?.activity(); });
  pi.on("agent_settled", () => { coordinator?.settled(); rotation.start(); });
  pi.on("session_before_switch", () => rotation.beforeSwitch());
  pi.on("session_shutdown", async () => { await transition; await close(); ctx = undefined; });
  const requireCoordinator = () => {
    if (!coordinator) throw new Error(error ?? "Session maintenance is not initialized");
    return coordinator;
  };
  const withMonitor = async (commandCtx: ExtensionContext, show: () => Promise<void>) => {
    if (monitorOpen) { commandCtx.ui.notify("Maintenance monitor is already open.", "info"); return; }
    monitorOpen = true;
    try { await show(); }
    finally { closeMonitor = undefined; monitorOpen = false; }
  };
  const inspectRun = async (commandCtx: ExtensionContext, history = false, id?: string) => {
    const c = requireCoordinator();
    await withMonitor(commandCtx, async () => {
      if (coordinator !== c) return;
      if (id && !findRun(c.config.stateDir, commandCtx.cwd, id)) throw new Error("Unknown run ID in this workspace; use /maintenance history.");
      if (commandCtx.mode !== "tui") {
        if (history && !id) {
          const runs = listRuns(c.config.stateDir, commandCtx.cwd);
          commandCtx.ui.notify(safeText(runs.slice(0, 30).map(r => `${r.id} — ${r.stage} ${r.status} — ${new Date(r.started).toLocaleString()}`).join("\n") || "No maintenance history yet."), "info");
        } else {
          const run = findRun(c.config.stateDir, commandCtx.cwd, id);
          commandCtx.ui.notify(run ? safeText(runText(run)).slice(-12000) : "No maintenance transcripts yet.", "info");
        }
        return;
      }
      await commandCtx.ui.custom<void>((tui, theme, _keys, done) => {
        const viewer = history ? new HistoryViewer(tui, theme, () => done(), c.config.stateDir, commandCtx.cwd, id)
          : new RunViewer(tui, theme, () => done(), c.config.stateDir, commandCtx.cwd, id);
        closeMonitor = () => { viewer.dispose(); done(); };
        return viewer;
      });
    });
  };
  pi.registerShortcut("ctrl+alt+m", { description: "Watch maintenance without interrupting it", handler: async commandCtx => {
    const runtimeAtEntry = coordinator;
    try { await inspectRun(commandCtx); } catch (error) { if (coordinator === runtimeAtEntry) commandCtx.ui.notify(safeText((error as Error).message), "error"); }
  } });
  const descriptions: Record<string, string> = {
    status: "Show recorded coverage and work; --details for diagnostics, --sessions [page] for all observed sessions", settings: "Edit workspace settings interactively",
    watch: "Passively follow background output (Ctrl+Alt+M)", history: "Browse runs and results in a two-pane TUI; Enter views the session",
    run: "Start now or report the blocker; clear retry backoff", cancel: "Stop local work and suspend the workspace",
    suspend: "Pause for a duration, e.g. 30m", resume: "Clear workspace suspension and begin a fresh idle interval",
    off: "Disable this workspace", on: "Enable maintenance and clear workspace suspension",
    retry: "Nudge idle work; report a running stage without changing it", backfill: "Queue one saved session from this workspace",
    rotate: "Rotate an overdue daily session at a safe idle boundary (requires opt-in)",
    help: "Show commands and examples",
  };
  const values = Object.keys(descriptions);
  const help = () => "Session maintenance commands\n" + values.map((v) => `/maintenance ${v} — ${descriptions[v]}`).join("\n") +
    "\n\nExamples: /maintenance suspend 30m · /maintenance settings · /maintenance backfill /path/to/session.jsonl";
  pi.registerCommand("maintenance", {
    description: "Manage session maintenance and rotation (see /maintenance help)",
    getArgumentCompletions(prefix) {
      const parts = prefix.trimStart().split(/\s+/);
      if (parts.length === 2 && parts[0] === "status") {
        const flags = [{ label: "--details", description: "Show full maintenance diagnostics" },
          { label: "--sessions", description: "Browse observed sessions (optional page number)" }];
        const matches = flags.filter(flag => flag.label.startsWith(parts[1])).map(flag => ({ ...flag, value: `status ${flag.label}` }));
        return matches.length ? matches : null;
      }
      if (parts.length === 2 && parts[0] === "settings" && "show".startsWith(parts[1])) {
        return [{ value: "settings show", label: "show", description: "Inspect settings without editing" }];
      }
      if (parts.length !== 1) return null;
      const matches = values.filter((v) => v.startsWith(parts[0]))
        .map((value) => ({ value, label: value, description: descriptions[value] }));
      return matches.length ? matches : null;
    },
    async handler(args, commandCtx) {
      const runtimeAtEntry = coordinator;
      try {
        const [requested = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
        if (requested === "help") { commandCtx.ui.notify(help(), "info"); return; }
        const c = requireCoordinator();
        const action = requested === "logs" ? "history" : requested; // compatibility alias, not advertised
        if (action === "rotate") {
          const message = await rotation.execute(commandCtx, rest[0]);
          // Successful replacement invalidates the original context. Its fresh
          // withSession callback reports completion; only report non-switch results here.
          if (coordinator === c) commandCtx.ui.notify(safeText(message), "info");
          return;
        }
        if (action === "rotation-restore") { await rotation.restore(commandCtx); return; } // internal command, not a model request
        if (action === "status") {
          const [flag, pageArg] = rest;
          const sessions = flag === "--sessions" && rest.length <= 2 && (pageArg === undefined || /^[1-9][0-9]*$/.test(pageArg));
          if (rest.length && !sessions && !(flag === "--details" && rest.length === 1)) {
            commandCtx.ui.notify("Usage: /maintenance status [--details | --sessions [page]]", "warning"); return;
          }
          const snapshot = () => {
            const executor = c.store.lease(`executor:${commandCtx.cwd}`);
            const liveExecutorToken = executor && c.store.isLive(executor) ? executor.token : undefined;
            return { ...status(c), liveExecutorToken };
          };
          const caps = discover(pi.events), view = sessions ? "sessions" : flag === "--details" ? "details" : "summary";
          const page = pageArg === undefined ? 1 : Number(pageArg);
          if (commandCtx.mode !== "tui") {
            commandCtx.ui.notify(view === "sessions" ? formatSessions(snapshot(), caps, page) : formatStatus(snapshot(), caps, Date.now(), view), "info");
            return;
          }
          await withMonitor(commandCtx, async () => {
            if (!Number.isSafeInteger(page)) throw new Error("Session page must be a safe positive integer.");
            await commandCtx.ui.custom<void>((tui, theme, _keys, done) => {
              const viewer = new StatusViewer(tui, theme, () => done(), snapshot, caps, view, page);
              closeMonitor = () => done();
              return viewer;
            }, { overlay: true, overlayOptions: { width: "96%", maxHeight: "96%", margin: 1, anchor: "center" } });
          });
        }
        else if (action === "watch" || action === "history") await inspectRun(commandCtx, action === "history", rest[0]);
        else if (action === "settings") {
          if (!commandCtx.hasUI || rest[0] === "show") { commandCtx.ui.notify(formatSettings(c.config, commandCtx.cwd), "info"); return; }
          if (rest.length) throw new Error("Use /maintenance settings to edit, or /maintenance settings show to inspect.");
          const baseline = c.config;
          const fingerprint = JSON.stringify(baseline);
          const fileBefore = settingsText(commandCtx.cwd);
          const assertCurrent = () => {
            if (coordinator !== c || c.config !== baseline || JSON.stringify(c.config) !== fingerprint) throw new Error("Maintenance settings/session changed while the menu was open. Reopen settings; nothing was saved.");
          };
          const release = c.holdForSettings();
          try {
            if (c.status().control?.disabled || (c.status().control?.paused_until ?? 0) > Date.now()) {
              commandCtx.ui.notify("A workspace off/suspension override is active. Editing other settings preserves it; /maintenance on or resume clears it.", "info");
            }
            const draft = await editSettings(commandCtx, baseline, assertCurrent);
            if (!draft) { commandCtx.ui.notify("Settings cancelled; no configuration changes saved.", "info"); return; }
            const apply = transition.then(async () => {
              assertCurrent(); await c.cancel(); assertCurrent();
              saveSettings(commandCtx.cwd, draft, fileBefore);
              await c.configure(draft, { kind: "workspace-file", file: settingsFile(commandCtx.cwd) });
              rotation.reset();
              if (!draft.enabled) c.off();
              else if (!baseline.enabled) c.on();
            });
            transition = apply.then(() => {}, () => {});
            await apply;
            commandCtx.ui.notify(`Settings saved to ${settingsFile(commandCtx.cwd)} and applied here. No reload needed in this instance; other open pi instances load them on /reload.`, "info");
          } finally { release(); }
        }
        else if (action === "run" || action === "retry") {
          const admission = await c.runNow();
          if (coordinator === c) commandCtx.ui.notify(safeText(admission), "info");
        }
        else if (action === "cancel") { await c.cancel(); c.suspend(c.config.idleSeconds); commandCtx.ui.notify(`Local work stopped; workspace suspended for ${timeSpan(c.config.idleSeconds)}. Other windows are asked to stop too. Completed checkpoints remain.`, "info"); }
        else if (action === "suspend") {
          const text = rest[0] ?? (commandCtx.hasUI ? await commandCtx.ui.input("Suspend maintenance for how long? (e.g. 30m, 2h)", "30m") : "30m");
          if (text === undefined) return;
          if (coordinator !== c) throw new Error("Session changed; retry suspension in the current session");
          const seconds = duration(text.trim() || "30m"); c.suspend(seconds);
          commandCtx.ui.notify(`Workspace maintenance paused for ${timeSpan(seconds)}. In-flight work is asked to stop; checkpoints remain. /maintenance resume clears the pause.`, "info");
        }
        else if (action === "resume") { c.resume(); commandCtx.ui.notify(`Workspace suspension/off cleared. ${c.config.enabled ? `Maintenance resumes after ${timeSpan(c.config.idleSeconds)} idle.` : "Maintenance is still disabled in settings."}`, "info"); }
        else if (action === "off") { c.off(); commandCtx.ui.notify("Maintenance disabled for this workspace. In-flight work is asked to stop; /maintenance on enables it again.", "info"); }
        else if (action === "on") { c.on(); commandCtx.ui.notify(`Maintenance enabled in this runtime; workspace overrides cleared. Work starts after ${timeSpan(c.config.idleSeconds)} idle.`, "info"); }
        else if (action === "backfill") {
          const path = rest.length ? rest.join(" ") : commandCtx.hasUI ? await commandCtx.ui.input("Saved session JSONL path (current workspace only)", "/path/to/session.jsonl") : undefined;
          if (!path) { if (!commandCtx.hasUI) throw new Error("Provide a path: /maintenance backfill /path/to/session.jsonl"); return; }
          if (coordinator !== c) throw new Error("Session changed; retry backfill in the current session");
          c.enqueue(path.trim()); commandCtx.ui.notify("Saved session queued. Its conversation stays read-only; archives are never compacted.", "info");
        }
        else throw new Error(`Unknown maintenance action: ${action}\n\n${help()}`);
      } catch (e) { if (coordinator === runtimeAtEntry) commandCtx.ui.notify(safeText((e as Error).message), "error"); }
    },
  });
  // Trusted host configuration, not an LLM tool. Hosts own their deployment defaults.
  pi.events.on("pi-session-maintenance:control:v1", (data) => {
    const r = data as { protocol: number; operation: string; settings?: unknown; seconds?: number; result?: Promise<unknown> };
    r.result = transition.then(async () => {
      if (r.protocol !== 1) throw new Error("Unsupported maintenance control protocol");
      const c = requireCoordinator();
      if (r.operation === "configure") {
        const config = parseConfig(r.settings, ctx!.cwd);
        await c.configure(config); rotation.reset();
      } else if (r.operation === "suspend") c.suspend(duration(String(r.seconds ?? 1800)));
      else if (r.operation === "resume") c.resume();
      else if (r.operation === "cancel") await c.cancel();
      else if (r.operation === "run" || r.operation === "retry") {
        const admission = await c.runNow(); return { ...status(c), admission };
      } else if (r.operation !== "status") throw new Error("Unknown maintenance control operation");
      return status(coordinator!);
    });
    transition = r.result.then(() => {}, () => {});
  });
}
