import { readFileSync } from "node:fs";

// Reads steps out of our workflow files so tests run the real scripts, not copies.
// Relies on the layout those files share: steps start at 6 spaces and are separated by a blank line.

export interface WorkflowStep {
  script: string;
  /** The step's env block, with expressions left as written. */
  env: Record<string, string>;
}

export function workflowJob(file: string, job: string): string {
  const jobs = readFileSync(file, "utf8").split(/^jobs:\n/m)[1]!;
  const start = jobs.search(new RegExp(`^  ${job}:\\n`, "m"));
  if (start === -1) throw new Error(`No job "${job}" in ${file}`);
  const rest = jobs.slice(start);
  const next = rest.slice(1).search(/^ {2}(?:[\w-]+:|#)/m);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

export function workflowStep(file: string, job: string, name: string): WorkflowStep {
  const text = workflowJob(file, job);
  const start = text.indexOf(`      - name: ${name}\n`);
  if (start === -1) throw new Error(`No step "${name}" in ${file}`);
  const step = text.slice(start).split(/\n\n {6}(?=[-#])/)[0]!;
  const env: Record<string, string> = {};
  for (const [, key, value] of step.split(/^ {8}run: /m)[0]!.matchAll(/^ {10}([A-Z][A-Z0-9_]*): (.*)$/gm)) env[key!] = value!.replace(/^"(.*)"$/, "$1");
  const script = step.split(/^ {8}run: \|\n/m)[1] ?? step.match(/^ {8}run: (.*)$/m)?.[1];
  if (script === undefined) throw new Error(`Step "${name}" has no script`);
  return { env, script: script.replace(/^ {10}/gm, "") };
}
