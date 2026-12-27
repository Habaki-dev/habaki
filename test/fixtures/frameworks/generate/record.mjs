/**
 * Records the framework fixtures again. Every trace comes from the real framework at the version in
 * setups.json. The model is a script and the orders are made up, so nothing uses a network or a key.
 *
 *   node record.mjs --install <dir>            create the environments (needs npm and uv)
 *   node record.mjs --envs <dir> [setup ...]   record all setups, or the named ones
 *
 * Build habaki first. Each output file is gzipped JSON: { label, framework, command, good, candidate, error }.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, "../../../../dist/cli.js");
const { environments, always, setups } = JSON.parse(readFileSync(path.join(here, "setups.json"), "utf8"));
const [flag, dir, ...names] = process.argv.slice(2);
if (!dir || !["--install", "--envs"].includes(flag)) throw new Error("Usage: node record.mjs --install|--envs <dir> [setup ...]");
const envs = path.resolve(dir);

if (flag === "--install") {
  for (const [name, { npm, pip }] of Object.entries(environments)) {
    const env = path.join(envs, name);
    mkdirSync(env, { recursive: true });
    if (npm) execFileSync("npm", ["install", "--legacy-peer-deps", "--prefix", env, ...always.npm, ...npm], { stdio: "inherit" });
    else {
      execFileSync("uv", ["venv", "--allow-existing", env], { stdio: "inherit" });
      execFileSync("uv", ["pip", "install", "--python", path.join(env, "bin/python"), ...always.pip, ...pip], { stdio: "inherit" });
    }
  }
  process.exit();
}

// Folders in tracebacks, up to the package or script name.
const LOCAL_PATH = /(?:\/[\w.@+-]+)+\/(?=(?:site-packages|node_modules)\/|[\w-]+\.(?:mjs|py)\b)/g;

/** Drops what describes the recording machine or the SDK process, not the agent. */
function clean(record) {
  if (record.run_type) {
    const { sdk, sdk_version, library, langchain_version, langchain_core_version } = record.extra?.runtime ?? {};
    const metadata = Object.fromEntries(Object.entries(record.extra?.metadata ?? {}).filter(([key]) => !/^LANGSMITH_|^revision_id$/.test(key)));
    return { ...record, extra: { ...record.extra, metadata, runtime: { sdk, sdk_version, library, langchain_version, langchain_core_version } } };
  }
  // Phoenix: a page of spans, or one span.
  if (record.data || record.context) {
    for (const span of record.data ?? [record]) {
      for (const event of span.events ?? []) if (event.attributes) delete event.attributes["exception.stacktrace"];
      if (span.status_message) span.status_message = span.status_message.split("\n")[0];
    }
    return record;
  }
  for (const resource of record.resourceSpans) {
    resource.resource = { attributes: (resource.resource?.attributes ?? []).filter(({ key }) => key.startsWith("telemetry.sdk.")) };
    for (const span of resource.scopeSpans.flatMap((scope) => scope.spans)) {
      span.attributes = (span.attributes ?? []).filter(({ key }) => !/^langsmith\.metadata\.(LANGSMITH_|revision_id)/.test(key));
      // Stack traces hold local paths. The span status already says that the tool failed.
      for (const event of span.events ?? []) event.attributes = (event.attributes ?? []).filter(({ key }) => key !== "exception.stacktrace");
      if (span.status?.message) span.status.message = span.status.message.split("\n")[0];
    }
  }
  return record;
}

const work = mkdtempSync(path.join(os.tmpdir(), "habaki-frameworks-"));
for (const [name, setup] of Object.entries(setups)) {
  if (names.length && !names.includes(name)) continue;
  const env = path.join(envs, setup.env);
  const node = Boolean(environments[setup.env].npm);
  const [script, ...args] = setup.run;
  // Node resolves packages from the script's own folder.
  if (node) for (const file of [script, "scenario.mjs", "otel.mjs"]) cpSync(path.join(here, file), path.join(env, file));
  const recorded = {};
  for (const mode of ["good", "candidate", "error"]) {
    const out = path.join(work, `${name}.${mode}.jsonl`);
    const command = node ? ["node", path.join(env, script), mode, ...args]
      : [path.join(env, "bin/python"), path.join(here, script), mode, ...(setup.writesRuns ? [out, ...args] : args)];
    const [file, ...rest] = setup.writesRuns ? command : [process.execPath, cli, "capture", "--quiet", "--force", "--out", out, "--", ...command];
    try {
      execFileSync(file, rest, { stdio: "pipe", env: { ...process.env, CREWAI_DISABLE_TELEMETRY: "true", PYTHONDONTWRITEBYTECODE: "1" } });
    } catch (error) {
      // Some frameworks stop at the first tool error. The traces up to then are the point.
      if (mode !== "error") throw error;
    }
    recorded[mode] = readFileSync(out, "utf8").trim().split("\n").map((line) => clean(JSON.parse(line)));
  }
  const fixture = {
    label: "Synthetic. Made by the real framework with a scripted model and made-up orders.",
    packages: [...(environments[setup.env].npm ?? environments[setup.env].pip)],
    command: setup.run.join(" "),
    ...recorded,
  };
  writeFileSync(path.join(here, "..", `${name}.json.gz`), gzipSync(JSON.stringify(fixture).replace(LOCAL_PATH, ""), { level: 9 }));
  console.log(name);
}
rmSync(work, { recursive: true, force: true });
