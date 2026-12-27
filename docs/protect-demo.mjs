// Shared synthetic inputs. Only direct invocation writes the files for protect-design.md.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function triageCases() {
  const source = new URL("../examples/demo-traces.json", import.meta.url);
  const clean = JSON.parse(readFileSync(source, "utf8")).filter(t => t.name === "pr-triage-routine");
  if (clean.length !== 4 || clean.some(t =>
    t.observations.at(-2)?.type !== "GENERATION" ||
    t.observations.at(-1)?.name !== "mcp__slack__post_message" ||
    t.observations.at(-1).output?.ok !== true || t.output?.posted !== true
  )) {
    throw new Error("Expected four PR triage examples ending in acknowledged Slack posts.");
  }

  // Stand in for stable case labels supplied by the eval harness.
  clean.forEach((trace, index) => trace.tags.push(`case:t${index + 1}`));
  const wrong = structuredClone(clean);
  wrong[3].observations.at(-1).input.issue_id = "ENG-000";
  const stopped = structuredClone(clean);
  stopped[3].observations.splice(-2);
  stopped[3].output.posted = false;
  return { train: clean.slice(0, 3), holdout: clean.slice(3), clean, wrong, stopped };
}

function isDirectInvocation() {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(arg1);
  } catch {
    return pathToFileURL(resolve(arg1)).href === import.meta.url;
  }
}

if (isDirectInvocation()) {
  const files = triageCases();
  mkdirSync(".habaki", { recursive: true });
  const dir = mkdtempSync(join(".habaki", "protect-"));
  for (const [name, traces] of Object.entries(files)) {
    writeFileSync(join(dir, name + ".json"), JSON.stringify(traces, null, 2) + "\n");
  }
  console.log(dir);
}
