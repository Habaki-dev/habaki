// Writes a made-up home folder full of coding-agent sessions, for measuring how habaki copes with a
// heavy user's machine. Every byte is synthetic. Nothing is read from the real home folder.
//
//   node test/support/make-agent-home.mjs /tmp/big-home --mb 4000 --recent 5
//
// --mb      total size, split across the Claude Code, Codex, Gemini CLI, OpenCode and Cursor stores
// --recent  sessions per store that ended in the last week; the rest ended 30 to 400 days ago
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const filler = "const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);\n";
const block = (bytes) => filler.repeat(Math.ceil(bytes / filler.length)).slice(0, bytes);

/** Returns the number of sessions written per store. */
export function makeAgentHome(home, { megabytes = 50, recent = 5, nowMs = Date.now() } = {}) {
  mkdirSync(home, { recursive: true });
  if (readdirSync(home).length > 0) throw new Error(`Refusing to write into "${home}": it is not empty.`);
  const TURNS = 40;
  const OUTPUT_BYTES = 12_000;
  const sessionBytes = TURNS * (OUTPUT_BYTES + 600);
  const perStore = Math.max(recent, Math.ceil((megabytes * 1e6) / 5 / sessionBytes));
  const output = block(OUTPUT_BYTES);
  const endMs = (i) =>
    i < recent ? nowMs - 2 * HOUR - i * HOUR : nowMs - 30 * DAY - ((i - recent) % 370) * DAY - (i % 24) * HOUR;
  const iso = (ms) => new Date(ms).toISOString();
  const command = (i, t) => `git log --oneline -n ${1 + ((i + t) % 9)} -- src/module-${t % 7}.ts | head -n 20`;
  const save = (file, text, ms) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    utimesSync(file, ms / 1000, ms / 1000);
  };

  for (let i = 0; i < perStore; i++) {
    const end = endMs(i);
    const start = end - TURNS * 10_000;
    const at = (t, ms = 0) => iso(start + t * 10_000 + ms);

    const claude = [{ type: "user", sessionId: `made-up-cc-${i}`, cwd: "/work/app", timestamp: at(0),
      message: { role: "user", content: `Look into module ${i % 7}` } }];
    const codex = [
      { timestamp: at(0), type: "session_meta", payload: { id: `made-up-cx-${i}`, cwd: "/work/app" } },
      { timestamp: at(0), type: "turn_context", payload: { model: "gpt-5-codex" } },
      { timestamp: at(0), type: "response_item", payload: { type: "message", role: "user",
        content: [{ type: "input_text", text: `Look into module ${i % 7}` }] } },
    ];
    const gemini = { sessionId: `made-up-gm-${i}`, startTime: at(0), lastUpdated: iso(end), messages: [
      { id: "u0", type: "user", timestamp: at(0), content: `Look into module ${i % 7}` }] };
    for (let t = 0; t < TURNS; t++) {
      claude.push(
        { type: "assistant", sessionId: `made-up-cc-${i}`, uuid: `a${t}`, timestamp: at(t, 100), message: {
          id: `m${t}`, role: "assistant", model: "claude-sonnet-4-5", usage: { input_tokens: 900, output_tokens: 80 },
          content: [{ type: "tool_use", id: `tu${t}`, name: "Bash", input: { command: command(i, t) } }] } },
        { type: "user", sessionId: `made-up-cc-${i}`, uuid: `r${t}`, timestamp: at(t, 900), message: {
          role: "user", content: [{ type: "tool_result", tool_use_id: `tu${t}`, content: output }] } });
      codex.push(
        { timestamp: at(t, 100), type: "response_item", payload: { type: "function_call", call_id: `cx${t}`,
          name: "exec_command", arguments: JSON.stringify({ cmd: command(i, t) }) } },
        { timestamp: at(t, 900), type: "response_item", payload: { type: "function_call_output",
          call_id: `cx${t}`, output } });
      gemini.messages.push({ id: `g${t}`, type: "gemini", timestamp: at(t, 100), content: "Checking.",
        model: "gemini-2.5-pro", toolCalls: [{ id: `gt${t}`, name: "run_shell_command", status: "success",
          args: { command: command(i, t) }, timestamp: at(t, 900), result: output }] });
    }
    const jsonl = (rows) => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
    save(path.join(home, ".claude/projects", `-work-app-${i % 12}`, `made-up-cc-${i}.jsonl`), jsonl(claude), end);
    save(path.join(home, ".codex/sessions", iso(start).slice(0, 10).replaceAll("-", "/"), `rollout-${i}.jsonl`), jsonl(codex), end);
    save(path.join(home, ".gemini/tmp", `project-${i % 12}`, "chats", `session-${i}.json`), JSON.stringify(gemini), end);
  }

  mkdirSync(path.join(home, ".local/share/opencode"), { recursive: true });
  const opencode = new DatabaseSync(path.join(home, ".local/share/opencode/opencode.db"));
  opencode.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, tokens_input INT,
      tokens_output INT, tokens_cache_read INT, tokens_cache_write INT, time_created INT, time_updated INT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INT, time_created INT, time_updated INT, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INT, type TEXT, call_id TEXT, time_created INT, time_updated INT, data TEXT);
    CREATE INDEX message_session ON session_message (session_id);
    CREATE INDEX part_session ON session_part (session_id); BEGIN`);
  const addSession = opencode.prepare("INSERT INTO session_v2 VALUES (?, '/work/app', 'made up', 'gpt-5', 0, 0, 0, 0, ?, ?)");
  const addMessage = opencode.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)");
  const addPart = opencode.prepare("INSERT INTO session_part VALUES (?, ?, ?, 'tool', ?, ?, ?, ?)");

  const cursorDir = process.platform === "darwin" ? "Library/Application Support/Cursor" : ".config/Cursor";
  mkdirSync(path.join(home, cursorDir, "User/globalStorage"), { recursive: true });
  const cursor = new DatabaseSync(path.join(home, cursorDir, "User/globalStorage/state.vscdb"));
  cursor.exec("CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB); BEGIN");
  const addRow = cursor.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)");

  for (let i = 0; i < perStore; i++) {
    const end = endMs(i);
    const start = end - TURNS * 10_000;
    const ses = `ses_made_up_${i}`;
    addSession.run(ses, start, end);
    addMessage.run(`${ses}-u`, ses, "user", 0, start, start, JSON.stringify({ text: `Look into module ${i % 7}` }));
    const bubbles = [{ type: 1, bubbleId: "u" }];
    addRow.run(`bubbleId:made-up-cu-${i}:u`, JSON.stringify({ type: 1, bubbleId: "u", text: `Look into module ${i % 7}`, createdAt: iso(start) }));
    for (let t = 0; t < TURNS; t++) {
      const ms = start + t * 10_000;
      addMessage.run(`${ses}-${t}`, ses, "assistant", t + 1, ms, ms + 900, "{}");
      addPart.run(`${ses}-${t}`, ses, t, `oc${t}`, ms, ms + 900, JSON.stringify({ type: "tool", tool: "bash", callID: `oc${t}`,
        state: { status: "completed", input: { command: command(i, t) }, output, time: { start: ms, end: ms + 900 } } }));
      bubbles.push({ type: 2, bubbleId: `b${t}` });
      addRow.run(`bubbleId:made-up-cu-${i}:b${t}`, JSON.stringify({ type: 2, bubbleId: `b${t}`, text: "", createdAt: iso(ms),
        toolFormerData: { name: "run_terminal_cmd", toolCallId: `cu${t}`, status: "completed",
          params: JSON.stringify({ command: command(i, t) }), result: JSON.stringify({ output }) } }));
    }
    addRow.run(`composerData:made-up-cu-${i}`, JSON.stringify({ composerId: `made-up-cu-${i}`, name: "made up",
      createdAt: start, lastUpdatedAt: end, fullConversationHeadersOnly: bubbles }));
  }
  for (const db of [opencode, cursor]) {
    db.exec("COMMIT");
    db.close();
  }
  return perStore;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [home, ...rest] = process.argv.slice(2);
  const flag = (name, fallback) => (rest.includes(name) ? Number(rest[rest.indexOf(name) + 1]) : fallback);
  if (!home || home.startsWith("--")) {
    console.error("Usage: node test/support/make-agent-home.mjs <empty-dir> [--mb 4000] [--recent 5]");
    process.exit(1);
  }
  const sessions = makeAgentHome(path.resolve(home), { megabytes: flag("--mb", 4000), recent: flag("--recent", 5) });
  console.log(`Wrote ${sessions} made-up sessions per store to ${path.resolve(home)}`);
}
