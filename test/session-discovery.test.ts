import { utimesSync } from "node:fs";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctorCheck } from "../src/analyze/doctor.js";
import { emptyConfig } from "../src/config.js";
import { loadTracesFromCursor, loadTracesFromGeminiCli, loadTracesFromOpenCode } from "../src/ingest/extra-local-agents.js";
import { loadTracesFromAntigravity, loadTracesFromFactoryDroid } from "../src/ingest/factory-antigravity.js";
import { loadTracesFromClaudeCode, loadTracesFromCodex } from "../src/ingest/local-agents.js";
import { makeAgentHome } from "./support/make-agent-home.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = Date.now();
const recent = new Date(now - HOUR).toISOString();
let dir: string;

beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "habaki-discovery-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n");

/** One session per store that says it was active an hour ago. */
const stores = [
  { name: "Claude Code", load: loadTracesFromClaudeCode, file: "projects/app/s.jsonl", text: jsonl([
    { type: "user", sessionId: "s", timestamp: recent, message: { role: "user", content: "hello" } },
    { type: "assistant", sessionId: "s", timestamp: recent, message: { id: "m", role: "assistant", content: [{ type: "text", text: "hi" }] } },
  ]) },
  { name: "Codex", load: loadTracesFromCodex, file: "sessions/s.jsonl", text: jsonl([
    { timestamp: recent, type: "session_meta", payload: { id: "s", cwd: "/work" } },
    { timestamp: recent, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] } },
  ]) },
  { name: "Gemini CLI", load: loadTracesFromGeminiCli, file: "tmp/p/chats/session-s.json", text: JSON.stringify({
    sessionId: "s", startTime: recent, lastUpdated: recent, messages: [
      { id: "1", type: "user", timestamp: recent, content: "hello" }, { id: "2", type: "gemini", timestamp: recent, content: "hi" }],
  }) },
  { name: "OpenCode export", load: loadTracesFromOpenCode, file: "s.json", text: JSON.stringify({
    info: { id: "ses_s", time: { created: now - HOUR, updated: now - HOUR } },
    messages: [{ info: { id: "m", role: "user", time: { created: now - HOUR } }, parts: [{ type: "text", text: "hello" }] }],
  }) },
  { name: "Cursor export", load: loadTracesFromCursor, file: "s.json", text: JSON.stringify({
    composerId: "s", createdAt: now - HOUR, lastUpdatedAt: now - HOUR, conversation: [{ type: 1, text: "hello" }],
  }) },
  { name: "Antigravity", load: loadTracesFromAntigravity, file: "brain/s.jsonl", text: jsonl([
    { type: "USER_INPUT", step_index: 0, source: "USER_EXPLICIT", status: "DONE", created_at: recent, content: "hello" },
  ]) },
  { name: "Factory Droid", load: loadTracesFromFactoryDroid, file: "sessions/p/s.jsonl", text: jsonl([
    { type: "session_start", id: "s", title: "hello", cwd: "/work" },
    { type: "message", id: "1", timestamp: recent, message: { role: "user", content: [{ type: "text", text: "hello" }] } },
  ]) },
];

describe("sessions older than --since", () => {
  it.each(stores)("$name: skips a file last written before the window without reading it", async ({ load, file, text }) => {
    const full = path.join(dir, file);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, text);
    const find = async (mtimeMs: number, since?: string) => {
      await utimes(full, mtimeMs / 1000, mtimeMs / 1000);
      const { traces, filesScanned } = await load({ rootPath: dir, since, nowMs: now }, emptyConfig());
      return { sessions: traces.length, filesScanned };
    };
    // The contents are recent, so leaving the session out shows that they were never read.
    expect(await find(now - 30 * DAY, "14d")).toEqual({ sessions: 0, filesScanned: 1 });
    expect(await find(now - 30 * DAY)).toEqual({ sessions: 1, filesScanned: 1 });
    // npm dates every file 1985. A placeholder like that says nothing about the contents.
    expect(await find(Date.UTC(1985, 9, 26), "14d")).toEqual({ sessions: 1, filesScanned: 1 });
    // A file written just before the window may still hold activity inside it.
    expect(await find(now - 14 * DAY - HOUR, "14d")).toEqual({ sessions: 1, filesScanned: 1 });
  });

  it("OpenCode storage folders: goes by the newest of the session and its messages", async () => {
    const old = (now - 30 * DAY) / 1000;
    const save = async (file: string, value: unknown) => {
      const full = path.join(dir, "storage", file);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, JSON.stringify(value));
      return full;
    };
    const session = await save("session/p/ses_s.json", { id: "ses_s", time: { created: now - 30 * DAY, updated: now - 30 * DAY } });
    const message = await save("message/ses_s/m.json", { id: "m", role: "user", time: { created: now - HOUR } });
    await save("part/m/p.json", { id: "p", type: "text", text: "hello" });
    const count = async () => (await loadTracesFromOpenCode({ rootPath: dir, since: "14d", nowMs: now }, emptyConfig())).traces.length;
    await utimes(session, old, old);
    expect(await count()).toBe(1);
    await utimes(message, old, old);
    expect(await count()).toBe(0);
  });

  it("OpenCode database: keeps an old session that has a recent message", async () => {
    const db = new DatabaseSync(path.join(dir, "opencode.db"));
    db.exec(`CREATE TABLE session_v2 (id TEXT, directory TEXT, title TEXT, model TEXT, tokens_input INT, tokens_output INT,
        tokens_cache_read INT, tokens_cache_write INT, time_created INT, time_updated INT);
      CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INT, time_created INT, time_updated INT, data TEXT)`);
    const old = now - 30 * DAY;
    for (const [id, messageMs] of [["ses_old", old], ["ses_resumed", now - HOUR]] as const) {
      db.prepare("INSERT INTO session_v2 VALUES (?, '/work', '', 'gpt-5', 0, 0, 0, 0, ?, ?)").run(id, old, old);
      db.prepare("INSERT INTO session_message VALUES (?, ?, 'user', 0, ?, ?, ?)").run(`${id}-m`, id, messageMs, messageMs, JSON.stringify({ text: "hello" }));
    }
    db.close();
    const ids = async (since?: string) =>
      (await loadTracesFromOpenCode({ rootPath: dir, since, nowMs: now }, emptyConfig())).traces.map((t) => t.traceId).sort();
    expect(await ids("14d")).toEqual(["ses_resumed"]);
    expect(await ids()).toEqual(["ses_old", "ses_resumed"]);
  });

  /** Saves chats of two messages each. `updated` is the date on the chat, and `last` the date of its last message. */
  const saveCursorChats = (chats: Array<{ id: string; updated?: number; last?: number }>) => {
    const db = new DatabaseSync(path.join(dir, "state.vscdb"));
    db.exec("CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");
    const add = db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)");
    for (const { id, updated, last } of chats) {
      add.run(`composerData:${id}`, JSON.stringify({ composerId: id, lastUpdatedAt: updated,
        fullConversationHeadersOnly: [{ type: 1, bubbleId: "b1" }, { type: 2, bubbleId: "b2" }] }));
      add.run(`bubbleId:${id}:b1`, JSON.stringify({ type: 1, bubbleId: "b1", text: `question from ${id}` }));
      add.run(`bubbleId:${id}:b2`, JSON.stringify({ type: 2, bubbleId: "b2", text: "answer", ...(last ? { createdAt: new Date(last).toISOString() } : {}) }));
    }
    add.run("composerData:deleted", null);
    db.close();
    // A chat with no dates at all goes by the file's.
    utimesSync(path.join(dir, "state.vscdb"), (now - HOUR) / 1000, (now - HOUR) / 1000);
  };
  /** Loads the chats and reports which first messages were read on the way. */
  const loadCursor = async (options: { since?: string; limit?: number }) => {
    const parse = vi.spyOn(JSON, "parse");
    const { bundles } = await loadTracesFromCursor({ rootPath: dir, nowMs: now, ...options }, emptyConfig());
    const read = parse.mock.calls.flatMap(([text]) => /question from (\w+)/.exec(String(text))?.[1] ?? []);
    parse.mockRestore();
    return { ids: bundles.map((b) => b.traceId), read, bundles };
  };

  it("Cursor database: leaves old chats unread, and keeps chats whose own date is missing or behind", async () => {
    const old = now - 30 * DAY;
    saveCursorChats([
      { id: "old", updated: old, last: old }, { id: "undated" }, { id: "new", updated: now - HOUR, last: now - HOUR },
      { id: "behind", updated: old, last: now - 2 * HOUR }, { id: "nodate", last: now - 3 * HOUR },
    ]);
    const { ids, read, bundles } = await loadCursor({ since: "14d" });
    expect(ids).toEqual(["new", "behind", "nodate", "undated"]);
    expect(read).not.toContain("old");
    expect(JSON.stringify(bundles.find((b) => b.traceId === "undated")!.input)).toContain("question from undated");
    expect((await loadCursor({})).ids).toHaveLength(5);
  });

  it("Cursor database: reads chats newest first and stops at the limit", async () => {
    // Reading every chat before applying the limit ran out of memory on a 4 GB database.
    saveCursorChats([3, 1, 4, 2, 5].map((n) => ({ id: `chat${n}`, updated: now - n * HOUR, last: now - n * HOUR })));
    const { ids, read } = await loadCursor({ since: "14d", limit: 2 });
    expect(ids).toEqual(["chat1", "chat2"]);
    expect([...new Set(read)]).toEqual(["chat1", "chat2"]);
  });

  it("doctor finds the recent sessions in every store of a home folder full of old ones", async () => {
    const home = path.join(dir, "home");
    makeAgentHome(home, { megabytes: 50, recent: 3 });
    const report = await runDoctorCheck({ since: "7d", cwd: dir, env: {
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      CODEX_HOME: path.join(home, ".codex"),
      GEMINI_CLI_HOME: path.join(home, ".gemini"),
      XDG_DATA_HOME: path.join(home, ".local/share"),
      CURSOR_DATA_DIR: path.join(home, process.platform === "darwin" ? "Library/Application Support/Cursor" : ".config/Cursor"),
    } });
    expect(report.agents.filter((a) => a.found).map((a) => [a.source, a.recentSessions]).sort()).toEqual([
      ["claude_code", 3], ["codex", 3], ["cursor", 3], ["gemini_cli", 3], ["opencode", 3],
    ]);
  });
});
