import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { parseConfig } from "../src/config.ts";
import type { HumanStatus } from "../src/session-status.ts";
import { StatusViewer, type StatusTab } from "../src/status-viewer.ts";
import type { RecordState } from "../src/store.ts";

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text,
  bg() { assert.fail("Status should not paint a custom-message background"); } };
const caps = { memory: { protocol: 1 as const, channel: "offline" } };
const cwd = "/workspace";
const now = Date.UTC(2026, 9, 3, 12);
const key = {
  up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", pageUp: "\x1b[5~", pageDown: "\x1b[6~",
  end: "\x1b[F", home: "\x1b[H", enter: "\r", esc: "\x1b", tab: "\t", backTab: "\x1b[Z",
};
function row(day: number): RecordState {
  const id = String(day).padStart(2, "0");
  return { path: `${cwd}/2026-10-${id}T12-00-00Z_source-${id}.jsonl`, name: `Session ${id}`, id, cwd,
    seen: now, hash: "source", entryCount: 3, retryAt: 0, failures: 0 };
}
function fixture(initial: StatusTab = "summary", page = 1, height = 24, skin: typeof theme = theme) {
  const tui = { terminal: { rows: height }, requestRender() { renders++; } };
  let renders = 0; let reads = 0; let closes = 0;
  let failure: Error | undefined;
  const status: HumanStatus = { enabled: true, currentSession: undefined, currentSessionName: undefined,
    ownsSession: true, foregroundBusy: false, peerBusy: false, idleRemainingSeconds: 120, owner: null, running: null,
    compactStarted: undefined, progress: "waiting for idle", control: null, spentToday: .01,
    configSource: { kind: "programmatic" }, resolvedIssues: [], config: parseConfig({}, cwd), sessions: Array.from({ length: 15 }, (_, i) => row(i + 1)) };
  const view = new StatusViewer(tui, skin, () => closes++, () => {
    reads++;
    if (failure) throw failure;
    return structuredClone(status);
  }, caps, initial, page);
  return { status, tui, view, fail: (error?: Error) => { failure = error; }, text: (width = 120) => view.render(width).join("\n"),
    send: (...keys: string[]) => keys.forEach(input => view.handleInput(input)), counts: () => ({ reads, renders, closes }) };
}

test("summary and details use the status formatter and scroll without reading again", () => {
  const f = fixture("summary", 1, 12);
  assert.match(f.text(), /\[1 Summary\]/);
  assert.match(f.text(), /Now: Waiting for idle/);
  const beginning = f.text();
  f.send("j");
  assert.doesNotMatch(f.text(), /Session maintenance · /);
  f.send("k");
  assert.equal(f.text(), beginning);
  f.send("\x1b[50;1u"); // Kitty 2 press
  assert.match(f.text(), /\[2 Details\]/);
  assert.match(f.text(), /Owner:/);
  f.send(key.pageDown);
  assert.doesNotMatch(f.text(), /Owner:/);
  f.send(key.end);
  assert.match(f.text(), /maintenance settings/);
  f.send(key.home);
  assert.match(f.text(), /Owner:/);
  f.send(key.backTab);
  assert.match(f.text(), /\[1 Summary\]/);
  f.send(key.backTab);
  assert.match(f.text(), /\[3 Sessions\]/);
  assert.equal(f.counts().reads, 1);
});

test("normal terminals show a full rectangle with separate title, subtitle and numbered tabs", () => {
  const f = fixture();
  for (const [width, terminalRows, expectedRows] of [[80, 24, 22], [120, 32, 30], [160, 60, 42]] as const) {
    f.tui.terminal.rows = terminalRows;
    for (const tab of ["1", "2", "3"]) {
      f.send(tab);
      const lines = f.view.render(width);
      assert.equal(lines.length, expectedRows);
      assert.equal(lines[0], `╭${"─".repeat(width - 2)}╮`);
      assert.match(lines[1]!, /^│ Maintenance status/);
      assert.match(lines[2]!, /^│ (Current work|Ownership|Observed workspace sessions)/);
      assert.match(lines[3]!, /1 Summary.*2 Details.*3 Sessions/);
      assert.match(lines[3]!, new RegExp(`\\[${tab} `));
      assert.equal(lines.at(-1), `╰${"─".repeat(width - 2)}╯`);
      for (const line of lines.slice(1, -1)) { assert.match(line, /^│ .* │$/); assert.equal(visibleWidth(line), width); }
    }
  }
  assert.equal(f.counts().reads, 1);
});

test("page size follows usable modal rows; resizing keeps the selected session", () => {
  const f = fixture("sessions", 1, 24); // 13 list rows once headers, frame and footer are reserved
  assert.match(f.text(), /Page 1\/2/);
  assert.match(f.text(), /Session 03/);
  assert.doesNotMatch(f.text(), /Session 02/);
  f.send(key.pageDown);
  assert.match(f.text(), />  Session 02/);
  f.tui.terminal.rows = 40;
  assert.match(f.text(), /Page 1\/1/);
  assert.match(f.text(), />  Session 02/);
  f.tui.terminal.rows = 16; // five per page
  assert.match(f.text(), /Page 3\/3/);
  assert.match(f.text(), />  Session 02/);
  f.send(key.pageUp);
  assert.match(f.text(), />  Session 07/);
  assert.equal(f.counts().reads, 1);
});

test("wide sessions show details immediately and route movement to the focused pane", () => {
  const f = fixture("sessions", 2, 19); // eight available list rows
  const header = f.text().split("\n").find(line => line.includes("▸ Sessions"))!;
  assert.match(header, /Sessions\s+Knowledge\s+Summary\s+Work\s+│\s+Session detail/);
  assert.match(f.text(), /Page 2\/2/);
  const row = f.text().split("\n").find(line => line.includes(">  Session 07"))!;
  assert.equal(row.indexOf("never"), header.indexOf("Knowledge"));
  assert.equal(row.indexOf("not loaded"), header.indexOf("Summary"));
  assert.match(f.text(), /source-07\.jsonl/);
  assert.doesNotMatch(f.text(), /Session 08/);
  f.send(key.pageUp, "j");
  assert.match(f.text(), /^│ >  Session 14/m);
  assert.match(f.text(), /source-14\.jsonl/);
  f.send(key.tab);
  assert.match(f.text(), /Work\s+│ ▸ Session detail/);
  f.send(key.end);
  assert.doesNotMatch(f.text(), /Session date/);
  assert.match(f.text(), /loaded\s+│/);
  assert.match(f.text(), /^│ >  Session 14/m);
  f.send(key.backTab, key.up);
  assert.match(f.text(), /^│ >  Session 15/m);
  assert.match(f.text(), /source-15\.jsonl/);
  f.send(key.right);
  assert.match(f.text(), /▸ Session detail/);
  f.send(key.left);
  assert.match(f.text(), /▸ Sessions/);
  f.send("l", "h");
  assert.match(f.text(), /▸ Sessions/);
  assert.equal(f.counts().reads, 1);
});

test("narrow sessions switch between single panes; Escape goes back and q always closes", () => {
  const f = fixture("sessions");
  const text = () => f.text(80);
  assert.match(text(), /▸ Sessions/);
  assert.doesNotMatch(text(), /Session detail|source-15\.jsonl/);
  f.send("\x1b[13;1:3u"); // Kitty Enter release
  assert.match(text(), /▸ Sessions/);
  f.send(key.enter);
  assert.match(text(), /▸ Session detail/);
  assert.match(text(), /source-15\.jsonl/);
  assert.match(text(), /Knowledge: never completed/);
  assert.doesNotMatch(text(), /Session 14/);
  assert.match(f.text(120), /Work\s+│ ▸ Session detail/);
  assert.match(text(), /▸ Session detail/);
  f.send("\x1b[27;1:3u"); // Kitty Escape release
  assert.match(text(), /▸ Session detail/);
  assert.match(text(), /Esc back · q close/);
  f.send(key.esc);
  assert.match(text(), /^│ >  Session 15/m);
  assert.equal(f.counts().closes, 0);
  f.send(key.tab);
  assert.match(text(), /▸ Session detail/);
  f.send("q", key.esc);
  assert.equal(f.counts().closes, 1);

  const list = fixture("sessions");
  list.send(key.esc, key.esc);
  assert.equal(list.counts().closes, 1);
});

test("explicit refresh follows the exact path across inserts, including while detail is focused", () => {
  const f = fixture("sessions");
  f.send(key.down);
  f.status.sessions.push(row(16));
  f.status.sessions[13] = { ...f.status.sessions[13]!, name: "Renamed" };
  f.send("\x1b[102;1:3u"); // Kitty f release
  assert.match(f.text(), /^│ >  Session 14/m);
  assert.equal(f.counts().reads, 1);
  f.send("\x1b[102;1u"); // Kitty f press
  assert.match(f.text(), /^│ >  Renamed/m);
  f.send(key.enter);
  f.status.sessions.push(row(17));
  f.send("r");
  assert.match(f.text(), /▸ Session detail/);
  assert.match(f.text(), /source-14\.jsonl/);
  f.fail(new Error("ledger busy\x1b[2J"));
  f.send("f");
  assert.match(f.text(), /Status snapshot unavailable/);
  assert.doesNotMatch(f.text(), /\x1b/);
  f.fail(); f.send("f");
  assert.match(f.text(), /source-14\.jsonl/);
  f.status.sessions = f.status.sessions.filter(r => r.id !== "14");
  f.send("f");
  assert.match(f.text(), /▸ Sessions/);
  assert.doesNotMatch(f.text(), /▸ Session detail|Renamed|source-14\.jsonl/);
  assert.equal(f.counts().reads, 6);
});

test("refresh preserves detail scroll for an unchanged path", () => {
  const f = fixture("sessions", 1, 12);
  const text = () => f.text(60);
  f.send(key.enter);
  assert.match(text(), /Session date/);
  f.send(key.end);
  assert.match(text(), /package not loaded/);
  assert.doesNotMatch(text(), /Session date/);
  f.status.sessions.push(row(16));
  f.send("f");
  assert.match(text(), /package not loaded/);
  assert.doesNotMatch(text(), /Session date/);
  f.send(key.home);
  assert.match(text(), /• Session 15/);
});

test("attention finds parked work across pages, excludes clean rows, and handles empty results", () => {
  const f = fixture("sessions");
  const text = () => f.text(80);
  f.status.sessions[0]!.errors = { review: { kind: "error", failures: 15, error: "retry limit", retryAt: 0,
    parked: { at: now, settings: "[null,600,\"limited\",null,50]" } } };
  f.status.sessions[1]!.reviewPending = true;
  f.status.sessions[2]!.error = "source unavailable";
  f.status.sessions[3]!.pushPending = true;
  f.status.sessions[4]!.review = { hash: "source", key: "review", at: now };
  f.status.sessions[4]!.reviewCheck = { hash: "source", key: "review" };
  f.send("f");
  assert.match(text(), /a attention/);
  assert.doesNotMatch(text(), /Session 01/);
  f.send("a");
  assert.match(text(), /Attention · Page 1\/1/);
  assert.match(text(), /a show all/);
  assert.match(text(), /Session 01\s+never\s+not loaded\s+parked/);
  assert.match(text(), /Session 02\s+never\s+not loaded\s+review pending/);
  assert.match(text(), /Session 03\s+never\s+not loaded\s+blocked/);
  assert.match(text(), /Session 04\s+never\s+not loaded\s+push pending/);
  assert.doesNotMatch(text(), /Session 05|Session 15/);
  f.send(key.end, key.enter);
  assert.match(text(), /automatic retry stopped/);
  f.status.sessions = [row(2)];
  f.send("f", key.enter);
  assert.match(text(), /No sessions with recorded issues or pending work/);
  f.send("a");
  assert.match(text(), /Session 02/);
  assert.equal(f.counts().reads, 3);
});

test("ANSI-themed list and wrapped detail fit short and narrow terminals without raw controls", () => {
  const skin = { ...theme, fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`, bold: (text: string) => `\x1b[1m${text}\x1b[22m` };
  const f = fixture("sessions", 1, 7, skin);
  f.status.sessions = [{ ...row(15), name: "🧹日本語\x1b]8;;evil\x07\u202e" + "字".repeat(300),
    path: cwd + "/" + "🛰️".repeat(300) + "\x1b[2J\n\t.jsonl" }];
  f.send("f");
  const check = () => {
    for (const height of [1, 2, 3, 6, 9, 12, 24, 40]) {
      f.tui.terminal.rows = height;
      for (const width of [1, 2, 8, 18, 37, 64, 93, 94, 160]) {
        const lines = f.view.render(width);
        assert.ok(lines.length > 0 && lines.length <= height, `${width}x${height}`);
        for (const line of lines) {
          assert.equal(visibleWidth(line), width, `${width}x${height}: ${line}`);
          // Ignore only trusted SGR emitted by the theme and by truncateToWidth.
          assert.doesNotMatch(line.replace(/\x1b\[(?:0|1|22|36|39)m/g, ""), /[\x00-\x1f\x7f-\x9f\u202e]/);
        }
      }
    }
  };
  check();
  f.send(key.enter);
  check();
  f.tui.terminal.rows = 6;
  f.text(18); f.send(key.end);
  assert.match(f.text(18), /loaded/);
  f.send(key.home);
  assert.match(f.text(18), /Session|日本語/);
  f.send(key.esc);
  f.status.sessions = [];
  f.send("f", key.enter);
  assert.match(f.text(), /No sessions observed/);
});
