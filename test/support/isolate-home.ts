// Runs before every test file. Gives the file an empty home folder and a minimal environment, so
// tests never depend on the developer's own agent sessions or shell settings.
//
// It also fails a test that gets around that, in either of two ways:
// - it touches a real agent session store from inside the test process, even if the code under
//   test swallows the error;
// - it starts a child process whose HOME is missing (Node then falls back to the real home) or real,
//   or whose settings point at a real store.
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach } from "vitest";

/** Everything else in the environment is removed. A test that reads a new setting must add it here, or it is ignored. */
export const KEEP =
  /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TMPDIR|TMP|TEMP|TZ|HABAKI_TARBALL|HABAKI_REQUIRE_(?:PYTHON|EXAMPLES)|HABAKI_DOCS_NPM|HABAKI_DOCS_PYTHON|UPDATE_EXAMPLES|UPDATE_DOCS|NODE_ENV|NODE_V8_COVERAGE|TEST|MODE|DEV|PROD|SSR|BASE_URL|VITEST.*|TINYPOOL.*)$/i;

/**
 * Where agents keep sessions, relative to the home folder. These are the session folders themselves,
 * because agents also put programs on PATH and whole checkouts (`.codex/worktrees`) beside them.
 */
const STORES = [
  ".claude/projects", ".codex/sessions", ".factory/sessions", ".gemini/tmp", ".gemini/antigravity/brain",
  ".t3/userdata/providers", ".config/Cursor/User", "Library/Application Support/Cursor/User",
  ".local/share/opencode", ".local/state/habaki",
];
/** Settings that move a store, with the session folder inside it. */
const STORE_VARIABLES: Record<string, string> = {
  CLAUDE_CONFIG_DIR: "projects", CODEX_HOME: "sessions", FACTORY_HOME: "sessions", ANTIGRAVITY_HOME: "brain",
  GEMINI_CLI_HOME: "tmp", CURSOR_DATA_DIR: "", XDG_DATA_HOME: "opencode", XDG_STATE_HOME: "habaki",
};

// The account's home comes from the system, not from HOME, so it is still known if HOME was changed.
// Asking can fail in a container whose user has no account entry.
export const realHomes = [...new Set([() => os.homedir(), () => os.userInfo().homedir].flatMap((ask) => {
  try { return [path.resolve(ask())]; } catch { return []; }
}))];
const forbidden = new Set(realHomes.flatMap((home) => STORES.map((store) => path.join(home, store))));
for (const [name, inside] of Object.entries(STORE_VARIABLES)) {
  const value = process.env[name]?.trim();
  if (value) forbidden.add(path.resolve(value.replace(/^~(?=[\\/]|$)/, realHomes[0] ?? "~"), inside));
}

/** Kept only when HABAKI_DOCS_NPM asks the guide tests to install packages, which can need a proxy. */
const NETWORK = /^(?:HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS)$/i;

const home = fs.mkdtempSync(path.join(os.tmpdir(), "habaki-test-home-"));
for (const name of Object.keys(process.env)) {
  if (!KEEP.test(name) && !(process.env.HABAKI_DOCS_NPM && NETWORK.test(name))) delete process.env[name];
}
process.env.HOME = home;
process.env.USERPROFILE = home;

const violations: string[] = [];
const report = (message: string): never => {
  violations.push(message);
  throw new Error(message);
};

const isInside = (file: string, dir: string) => file === dir || file.startsWith(dir + path.sep);

function checkPath(target: unknown): void {
  const raw = target instanceof URL && target.protocol === "file:" ? fileURLToPath(target)
    : Buffer.isBuffer(target) ? target.toString() : target;
  if (typeof raw !== "string") return;
  const file = path.resolve(raw);
  for (const dir of forbidden) {
    if (isInside(file, dir)) report(`This test touched a real agent store: ${file}. Use a temporary folder instead.`);
  }
}

function checkChild(args: unknown[]): void {
  const options = args.slice(1).find((arg) => arg !== null && typeof arg === "object" && !Array.isArray(arg));
  const env = (options as { env?: NodeJS.ProcessEnv } | undefined)?.env ?? process.env;
  const childHome = process.platform === "win32" ? env.USERPROFILE : env.HOME;
  if (!childHome) {
    report(`This test started "${String(args[0])}" without HOME, so it would use the real home folder. Pass HOME in env.`);
  } else if (realHomes.includes(path.resolve(childHome))) {
    report(`This test started "${String(args[0])}" with the real home folder. Pass a temporary HOME in env.`);
  }
  for (const [name, inside] of Object.entries(STORE_VARIABLES)) {
    if (env[name]) checkPath(path.resolve(env[name], inside));
  }
}

/** Runs the check first. Functions that return a promise reject instead of throwing, as they normally would. */
function guard(target: object, names: string[], check: (args: unknown[]) => void, returnsPromise = false): void {
  const record = target as Record<string, unknown>;
  for (const name of names) {
    const original = record[name];
    if (typeof original !== "function") continue;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      if (returnsPromise) return new Promise((resolve) => { check(args); resolve(Reflect.apply(original, this, args)); });
      check(args);
      return Reflect.apply(original, this, args);
    };
    // Keeps extras such as the promisified version of execFile, which gets the same check.
    for (const key of Reflect.ownKeys(original)) {
      const extra = Object.getOwnPropertyDescriptor(original, key)!;
      const value: unknown = extra.value;
      if (typeof key === "symbol" && typeof value === "function") {
        extra.value = async (...args: unknown[]) => { check(args); return Reflect.apply(value, original, args); };
      }
      Object.defineProperty(wrapped, key, extra);
    }
    record[name] = wrapped;
  }
}

const reads = ["access", "lstat", "open", "opendir", "readFile", "readdir", "realpath", "stat"];
const writes = ["appendFile", "chmod", "mkdir", "rm", "unlink", "utimes", "writeFile"];
const both = ["copyFile", "cp", "rename", "symlink"];
const first = (args: unknown[]) => checkPath(args[0]);
const firstTwo = (args: unknown[]) => { checkPath(args[0]); checkPath(args[1]); };
const sync = (names: string[]) => names.map((name) => `${name}Sync`);
guard(fs.promises, [...reads, ...writes], first, true);
guard(fs.promises, both, firstTwo, true);
guard(fs, [...reads, ...writes, ...sync([...reads, ...writes]), "existsSync", "createReadStream", "createWriteStream"], first);
guard(fs, [...both, ...sync(both)], firstTwo);
guard(childProcess, ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"], checkChild);
syncBuiltinESMExports();

/** For the guard's own test: treat another folder as a real agent store until the returned function is called. */
export function forbidPath(dir: string): () => void {
  const resolved = path.resolve(dir);
  forbidden.add(resolved);
  return () => forbidden.delete(resolved);
}

/** Returns and clears what the guard has caught so far. */
export function takeViolations(): string[] {
  return violations.splice(0);
}

const failOnViolation = () => {
  const caught = takeViolations();
  if (caught.length > 0) throw new Error([...new Set(caught)].join("\n"));
};
afterEach(failOnViolation);
afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
  failOnViolation();
});
