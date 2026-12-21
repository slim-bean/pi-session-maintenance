import { decodeKittyPrintable, isKeyRelease, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { formatStatus, sessionLabel, sessionLines, sessionsByDate } from "./format.ts";
import type { Capabilities } from "./protocol.ts";
import { coverage, workStages, workState, type HumanStatus } from "./session-status.ts";
import type { RecordState } from "./store.ts";
import { safeText } from "./text.ts";

const tabs = ["summary", "details", "sessions"] as const;
export type StatusTab = typeof tabs[number];
const tabLabel = { summary: "Summary", details: "Details", sessions: "Sessions" };
const tabSubtitle = {
  summary: "Current work, coverage and attention",
  details: "Ownership, stages, checkpoints, errors and cost",
  sessions: "Observed workspace sessions · saved ledger only",
};
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));
const clip = (text: string, width: number) => truncateToWidth(text, width, "…");
const pad = (text: string, width: number) => {
  const clipped = clip(text, width);
  return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
};
const plainLine = (text: string) => safeText(text).replace(/[\t\r\n\u2028\u2029]/g, " ")
  .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
const needsAttention = (r: RecordState) => r.error || r.reviewPending || r.pushPending || workStages.some(stage => r.errors?.[stage]);

/** Read-only snapshot browser. Neither navigation nor terminal repaint polls maintenance. */
export class StatusViewer {
  private status?: HumanStatus;
  private allSessions: RecordState[] = [];
  private sessions: RecordState[] = [];
  private attention = false;
  private now = 0;
  private selected = 0;
  private focus: "list" | "detail" = "list";
  private offset = 0;
  private closed = false;
  private error?: string;
  private layout?: { width: number; lines: string[] };
  private lastWidth = 0;
  private pageSize = 1;
  private initialPage?: number;

  constructor(private tui: { requestRender(): void; terminal?: { rows: number } }, private theme: Pick<Theme, "fg" | "bold">,
    private done: () => void, private snapshot: () => HumanStatus, private caps: Capabilities,
    private tab: StatusTab, page: number) {
    this.initialPage = page > 1 ? page : undefined; // first page already starts at index zero
    this.refresh();
  }

  private refresh() {
    try {
      const status = this.snapshot();
      this.allSessions = sessionsByDate(status.sessions);
      this.updateSelection();
      this.status = status;
      this.now = Date.now();
      this.error = undefined;
    } catch (error) {
      this.offset = 0;
      this.error = plainLine((error instanceof Error ? error.message : String(error)).slice(0, 512));
    }
    this.invalidate();
  }

  private updateSelection() {
    const path = this.session?.path;
    this.sessions = this.attention ? this.allSessions.filter(needsAttention) : this.allSessions;
    const index = path === undefined ? -1 : this.sessions.findIndex(r => r.path === path);
    this.selected = index < 0 ? clamp(this.selected, 0, this.sessions.length - 1) : index;
    // Don't silently switch the contents of a focused detail pane to another session.
    if (index < 0 && this.tab === "sessions") { this.focus = "list"; this.offset = 0; }
  }

  private get session() { return this.sessions[this.selected]; }
  private get browsingSessions() { return this.tab === "sessions" && this.error === undefined; }
  private get listing() { return this.browsingSessions && this.focus === "list"; }
  private get page() { return Math.floor(this.selected / this.pageSize) + 1; }
  private get pageCount() { return Math.max(1, Math.ceil(this.sessions.length / this.pageSize)); }

  private geometry(panelWidth: number, sessions = this.browsingSessions) {
    const rows = this.tui.terminal?.rows ?? 24;
    const height = Math.max(0, Math.min(42, rows > 2 ? rows - 2 : rows));
    const framed = panelWidth >= 8 && height >= 7;
    const width = panelWidth - (framed ? 4 : 0); // border and one inner space on each side
    const innerHeight = height - (framed ? 2 : 0);
    const showTabs = innerHeight >= 2;
    const showTitle = innerHeight >= 3;
    const showSubtitle = innerHeight >= 5;
    const showPanes = sessions && innerHeight >= 6;
    const footerRows = innerHeight >= 9 ? 3 : innerHeight >= 4 ? 1 : 0;
    const bodyHeight = innerHeight - Number(showTabs) - Number(showTitle) - Number(showSubtitle) - Number(showPanes) - footerRows;
    const split = sessions && width >= 90;
    const listWidth = split ? Math.min(84, Math.floor(width * .55)) : width;
    const detailWidth = split ? width - listWidth - 3 : width;
    return { height, framed, width, showTabs, showTitle, showSubtitle, showPanes, footerRows, bodyHeight, split, listWidth, detailWidth };
  }

  private content(width: number) {
    if (this.layout?.width === width) return this.layout.lines;
    let source: string[];
    if (this.error !== undefined) {
      source = [`Status snapshot unavailable. Press f or r to retry. ${this.error}`];
    } else if (this.browsingSessions) {
      source = this.session ? sessionLines(this.session, this.status!, this.caps, this.now, true) : ["No session selected."];
    } else {
      source = formatStatus(this.status!, this.caps, this.now, this.tab === "details" ? "details" : "summary", this.pageSize).split("\n");
    }
    // A malformed ledger string must not cause unbounded wrapping at narrow widths.
    const lines = source.slice(0, 256).flatMap(line => {
      const safe = plainLine(line.length > 1200 ? line.slice(0, 1199) + "…" : line);
      return wrapTextWithAnsi(safe, width).map(part => clip(part, width));
    });
    if (source.length > 256) lines.push(clip("… more output omitted", width));
    this.layout = { width, lines };
    return lines;
  }

  // The header and every record share cell widths. Reserve the remaining space for the session name.
  private tableRow(width: number, name: string, knowledge: string, summary: string, work: string) {
    if (width < 34) return clip(name, width);
    const workWidth = width >= 60 ? 14 : 0;
    const nameWidth = width - 24 - (workWidth ? workWidth + 2 : 0);
    return `${pad(name, nameWidth)}  ${pad(knowledge, 10)}  ${pad(summary, 10)}${workWidth ? `  ${pad(work, workWidth)}` : ""}`;
  }

  private renderList(width: number, height: number, headersVisible: boolean): string[] {
    if (!this.sessions.length) {
      const empty = this.attention ? "No sessions with recorded issues or pending work." : "No sessions observed by maintenance yet.";
      return wrapTextWithAnsi(empty, width);
    }
    const status = this.status!;
    const start = (this.page - 1) * this.pageSize;
    return this.sessions.slice(start, start + height).map((r, offset) => {
      const selected = this.selected === start + offset;
      const current = r.path === status.currentSession;
      const name = current ? status.currentSessionName ?? r.name : r.name;
      const label = `${selected ? ">" : " "}${current ? "*" : " "} ${plainLine(sessionLabel({ ...r, name }))}`;
      const work = new Set(workStages.flatMap(stage => workState(r, stage, status, this.caps) ?? []));
      if (r.error) work.add("blocked");
      const activity = work.size ? [...work].join(", ") : r.pushPending ? "push pending" : r.reviewPending ? "review pending" :
        needsAttention(r) ? "recorded issue" : "—";
      const cell = (stage: "review" | "summary") => {
        const state = coverage(r, stage).state;
        if (state === "never") {
          if (!(stage === "review" ? status.config.knowledge : status.config.summaries)) return "off";
          if (!(stage === "review" ? this.caps.memory : this.caps.summary)) return "not loaded";
        }
        return state === "needs-work" ? "needs work" : state;
      };
      const line = headersVisible ? this.tableRow(width, label, cell("review"), cell("summary"), activity) : label;
      return selected ? this.theme.bold(this.theme.fg("accent", line)) : line;
    });
  }

  private renderTabs(width: number) {
    const paint = (label: string, active: boolean) => active
      ? this.theme.bold(this.theme.fg("accent", `[${label}]`)) : this.theme.fg("muted", label);
    const labels = tabs.map((tab, i) => paint(`${i + 1} ${tabLabel[tab]}`, tab === this.tab)).join("   ");
    if (visibleWidth(labels) <= width) return labels;
    const active = paint(`${tabs.indexOf(this.tab) + 1} ${tabLabel[this.tab]}`, true);
    const compact = `${active}${this.theme.fg("muted", " · 1–3 tabs")}`;
    if (visibleWidth(compact) <= width) return compact;
    return width >= visibleWidth(active) ? active : tabs.map((tab, i) => paint(`${i + 1}`, tab === this.tab)).join(" ");
  }

  private renderFooter(rows: number, width: number, lineCount: number, bodyHeight: number, split: boolean) {
    if (!rows) return [];
    const action = this.tab === "sessions" && this.focus === "detail" ? "Esc back · q close" : "Esc/q close";
    const filter = `a ${this.attention ? "show all" : "attention"}`;
    const close = `f/r refresh · ${action}`;
    const short = this.browsingSessions ? `↑↓ · Tab ↵ a · f · q` : `↑↓ · 1–3 · f · q`;
    const page = `${this.attention ? "Attention · " : ""}Page ${this.page}/${this.pageCount}`;
    const range = lineCount ? `Lines ${this.offset + 1}–${Math.min(lineCount, this.offset + bodyHeight)}/${lineCount}` : "";
    const info = this.browsingSessions && (this.listing || split) ? [page, range].filter(Boolean).join(" · ") : range;
    const movement = this.browsingSessions
      ? `↑↓/jk ${this.listing ? "select" : "scroll"} · PgUp/Dn · Tab/←→/hl panes · Enter detail`
      : "↑↓/jk scroll · PgUp/Dn · Home/End";
    const help = this.browsingSessions ? `${filter} · ${close}` : close;
    const compact = this.browsingSessions ? `${page} · ${short}` : short;
    const fit = (full: string, compact: string) => visibleWidth(full) <= width ? full : compact;
    return (rows === 1 ? [fit(compact, short)] : [info, fit(movement, short), fit(help, `f/r · ${action}`)])
      .map(line => this.theme.fg("dim", line));
  }

  render(panelWidth: number): string[] {
    this.lastWidth = panelWidth;
    const g = this.geometry(panelWidth);
    if (panelWidth < 1 || g.height < 1) return [];
    // Use the Sessions tab's geometry even from Summary, so its page links match.
    const capacity = Math.max(1, this.geometry(panelWidth, true).bodyHeight);
    if (capacity !== this.pageSize) { this.pageSize = capacity; this.invalidate(); }
    if (this.initialPage !== undefined && this.status) {
      this.selected = (clamp(this.initialPage, 1, this.pageCount) - 1) * capacity;
      this.initialPage = undefined;
    }
    const edge = (s: string) => this.theme.fg("border", s);
    const columns = (left: string, right: string) => `${pad(left, g.listWidth)} ${edge("│")} ${pad(right, g.detailWidth)}`;
    const pane = (label: string, active: boolean) => active ? this.theme.bold(this.theme.fg("accent", `▸ ${label}`)) : this.theme.fg("dim", `  ${label}`);
    const left = this.listing || g.split ? this.renderList(g.listWidth, g.bodyHeight, g.showPanes) : [];
    const lines = !this.listing || g.split ? this.content(g.detailWidth) : [];
    if (lines.length) this.offset = clamp(this.offset, 0, lines.length - g.bodyHeight);
    const right = lines.slice(this.offset, this.offset + g.bodyHeight);
    const listHeading = this.tableRow(g.listWidth, pane("Sessions", this.listing), "Knowledge", "Summary", "Work");
    const detailHeading = pane("Session detail", !this.listing);
    const rows = [
      ...(g.showTitle ? [this.theme.bold("Maintenance status")] : []),
      ...(g.showSubtitle ? [this.theme.fg("muted", tabSubtitle[this.tab])] : []),
      ...(g.showTabs ? [this.renderTabs(g.width)] : []),
      ...(g.showPanes ? [g.split ? columns(listHeading, detailHeading) : this.listing ? listHeading : detailHeading] : []),
      ...Array.from({ length: g.bodyHeight }, (_, i) => g.split ? columns(left[i] ?? "", right[i] ?? "") : (this.listing ? left[i] : right[i]) ?? ""),
      ...this.renderFooter(g.footerRows, g.width, lines.length, g.bodyHeight, g.split),
    ];
    const panel = rows.map(row => g.framed ? `${edge("│")} ${pad(row, g.width)} ${edge("│")}` : pad(row, g.width));
    if (g.framed) {
      const rule = "─".repeat(panelWidth - 2);
      panel.unshift(edge(`╭${rule}╮`));
      panel.push(edge(`╰${rule}╯`));
    }
    return panel;
  }

  private switchTab(tab: StatusTab) {
    if (tab === this.tab) return;
    this.tab = tab;
    this.focus = "list";
    this.offset = 0;
    this.invalidate();
  }

  handleInput(data: string) {
    if (this.closed || isKeyRelease(data)) return;
    const key = decodeKittyPrintable(data) ?? data;
    const back = matchesKey(data, Key.escape);
    const inSession = this.tab === "sessions" && this.focus === "detail";
    if (key === "q" || matchesKey(data, Key.ctrl("c")) || (back && !inSession)) {
      this.closed = true;
      this.done();
      return;
    }
    const tabKey = matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab"));
    const left = key === "h" || matchesKey(data, Key.left);
    const right = key === "l" || matchesKey(data, Key.right);
    const directTab = /^[1-3]$/.test(key) ? tabs[Number(key) - 1] : undefined;
    if (key === "f" || key === "r") this.refresh();
    else if (back) this.focus = "list";
    else if (directTab) this.switchTab(directTab);
    else if (this.tab !== "sessions" && (tabKey || left || right)) {
      const step = left || matchesKey(data, Key.shift("tab")) ? -1 : 1;
      this.switchTab(tabs[(tabs.indexOf(this.tab) + step + tabs.length) % tabs.length]!);
    } else if (this.browsingSessions && key === "a") {
      this.attention = !this.attention;
      this.updateSelection();
      this.invalidate();
    } else if (this.browsingSessions && (tabKey || left || right || matchesKey(data, Key.enter))) {
      if (left || (tabKey && !this.listing)) this.focus = "list";
      else if (this.session) this.focus = "detail";
    } else {
      const listing = this.listing;
      const { bodyHeight, detailWidth } = this.geometry(this.lastWidth);
      const page = listing ? this.pageSize : Math.max(1, bodyHeight);
      const from = listing ? this.selected : this.offset;
      const end = listing ? this.sessions.length - 1 : detailWidth > 0 ? this.content(detailWidth).length - bodyHeight : Infinity;
      let to: number;
      if (key === "k" || matchesKey(data, Key.up)) to = from - 1;
      else if (key === "j" || matchesKey(data, Key.down)) to = from + 1;
      else if (matchesKey(data, Key.pageUp)) to = from - page;
      else if (matchesKey(data, Key.pageDown)) to = from + page;
      else if (matchesKey(data, Key.home)) to = 0;
      else if (matchesKey(data, Key.end)) to = end;
      else return;
      if (listing) {
        const selected = clamp(to, 0, end);
        if (selected !== this.selected) {
          this.selected = selected;
          this.offset = 0;
          this.invalidate();
        }
      } else this.offset = clamp(to, 0, end);
    }
    this.tui.requestRender();
  }

  invalidate() { this.layout = undefined; }
}
