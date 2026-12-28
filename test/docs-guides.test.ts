import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Runs the guides the way a reader would: every page from top to bottom, in its own folder.
//
//   ```js title="agent.mjs"          saved as that file (add "append" to add to it)
//   ```bash                          run. A failing command fails the test
//   <!-- exit 1 -->                  before a bash block: it must exit with this code
//   <!-- output -->                  before a text block: these lines must appear, in this order, in
//                                    what the last bash block printed. A "..." line skips any number.
//                                    Indentation is ignored
//   <!-- output with "text" -->      the same, but the block is exactly the paragraph that has this text.
//                                    UPDATE_DOCS=1 rewrites it: UPDATE_DOCS=1 npx vitest run test/docs-guides.test.ts
//   <!-- output of `cmd` with "text" -->  the same, for a command that the page only runs later
//   <!-- own agent -->               before a bash block: run in another project, whose "npm run eval" sends
//                                    OpenTelemetry traces of four good runs. "protect" gets --approve,
//                                    because nobody is there to type "y"
//   <!-- not run: reason -->         before a bash block: skipped
//   <!-- needs python -->            before a bash block: run only when HABAKI_DOCS_PYTHON is the bin
//                                    folder of a virtual environment with the page's packages
//   <!-- needs npm packages -->      before a bash block: run only when HABAKI_DOCS_NPM is set, because
//                                    it downloads packages
const repo = process.cwd();
const PYTHON_BIN = process.env.HABAKI_DOCS_PYTHON;
// These two install habaki themselves, so they start from an empty folder.
const installs = ["README.md", "docs/quickstart.md"];
const pages = [
  "README.md",
  "docs/quickstart.md",
  "docs/protect-design.md",
  "docs/cost-per-completion.md",
  "docs/evaluation-suite.md",
  "docs/evaluation-pilot.md",
  "docs/trace-export-cookbook.md",
  ...["docs/tutorials", "docs/traces", "docs/ci"].flatMap((dir) =>
    existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".md")).sort().map((name) => `${dir}/${name}`) : []),
];

interface Block { line: number; lang: string; title?: string; append: boolean; note: string; text: string }

function blocksOf(source: string): Block[] {
  const lines = source.split("\n");
  const blocks: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^( *)```(\S*)(.*)$/.exec(lines[i]!);
    if (!open) continue;
    let above = i - 1;
    while (above >= 0 && lines[above]!.trim() === "") above--;
    const note = /^<!--\s*(.*?)\s*-->$/.exec(lines[above]?.trim() ?? "")?.[1] ?? "";
    const start = i + 1;
    for (i = start; i < lines.length && lines[i]!.trim() !== "```"; i++);
    blocks.push({
      line: start,
      lang: open[2]!,
      title: /title="([^"]+)"/.exec(open[3]!)?.[1],
      append: /\bappend\b/.test(open[3]!),
      note,
      text: lines.slice(start, i).map((line) => line.slice(open[1]!.length)).join("\n") + "\n",
    });
  }
  return blocks;
}

function missingLine(expected: string, printed: string): string | undefined {
  const have = printed.split("\n").map((line) => line.trim());
  let at = 0;
  let skipping = true;
  for (const line of expected.trim().split("\n").map((l) => l.trim())) {
    if (line === "...") { skipping = true; continue; }
    if (line === "" && skipping) continue;
    const found = skipping ? have.indexOf(line, at) : have[at] === line ? at : -1;
    if (found < 0) return line || "(blank line)";
    at = found + 1;
    skipping = false;
  }
  return undefined;
}

/** The blank-line-separated part of the output that contains this text, without shared indentation or trailing space. */
function paragraphWith(text: string, printed: string): string {
  const found = printed.split(/\n[ \t]*\n/).filter((part) => part.includes(text));
  expect(found, `one paragraph with "${text}" in:\n${printed}`).toHaveLength(1);
  return found[0]!.replace(/^\n+/, "").trimEnd() + "\n";
}

/** Stands in for a reader's own evals: a lookup and a refund in each of four runs, sent as OTLP over HTTP. */
const OWN_EVALS = `
const id = (n, size) => n.toString(16).padStart(size, "0");
const text = (key, value) => ({ key, value: { stringValue: value } });
const spans = [1, 2, 3, 4].flatMap((n) => {
  const at = (ms) => String((1766400000000 + n * 1000 + ms) * 1e6);
  const span = (k, name, from, to, attributes) => ({
    traceId: id(n, 32), spanId: id(n * 10 + k, 16), ...(k ? { parentSpanId: id(n * 10, 16) } : {}),
    name, kind: 1, startTimeUnixNano: at(from), endTimeUnixNano: at(to), attributes, status: {},
  });
  const tool = (k, name, input, output) => span(k, "execute_tool " + name, k * 100, k * 100 + 50, [
    text("gen_ai.operation.name", "execute_tool"), text("gen_ai.tool.name", name),
    text("gen_ai.tool.call.arguments", JSON.stringify(input)), text("gen_ai.tool.call.result", JSON.stringify(output)),
  ]);
  return [
    span(0, "refund", 0, 400, [
      { key: "tag.tags", value: { arrayValue: { values: [{ stringValue: "case:t" + n }] } } },
      text("input.value", JSON.stringify({ order: "100" + n })),
    ]),
    tool(1, "orders_lookup", { order: "100" + n }, { charge_id: "ch_a8" + n }),
    tool(2, "refunds_create", { charge_id: "ch_a8" + n }, { ok: true }),
  ];
});
const reply = await fetch(process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: "evals" }, spans }] }] }),
});
if (!reply.ok) throw new Error("capture answered " + reply.status);
`;

let root: string;
let tarball: string;
let project: string;

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "habaki-docs-"));
  mkdirSync(path.join(root, "home"));
  const env = { ...process.env, HOME: path.join(root, "home"), npm_config_update_notifier: "false" };
  tarball = path.join(root, execFileSync("npm", ["pack", "--offline", "--silent", "--pack-destination", root], { env, encoding: "utf8" }).trim());
  // Pages other than the quickstart start from a copy of this folder, where habaki is already installed.
  project = path.join(root, "project");
  mkdirSync(project);
  writeFileSync(path.join(project, "package.json"), JSON.stringify({ private: true }));
  // The package file itself isn't here, because someone who followed the README doesn't have it in this folder.
  execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tarball], { cwd: project, env });
  // Readers come from the quickstart, which leaves these behind. protect refuses to replace review/, and
  // capture refuses to replace good.jsonl, so a page that saves its own has to start with a new folder.
  mkdirSync(path.join(project, "review"));
  writeFileSync(path.join(project, "good.jsonl"), "");
}, 60_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

function run(script: string, cwd: string, state: string, installed: boolean): Promise<{ code: number; text: string }> {
  const wrapped = [
    `trap 'code=$?; export -p > "${state}/env"; pwd > "${state}/cwd"; exit $code' EXIT`,
    `[ -f "${state}/env" ] && . "${state}/env"`,
    `cd "$(cat "${state}/cwd" 2>/dev/null || echo "${cwd}")"`,
    "exec 2>&1",
    "set -aeo pipefail", // -a keeps variables for the page's next block
    script,
  ].join("\n");
  const PATH = [
    ...(PYTHON_BIN ? [PYTHON_BIN] : []), ...(installed ? [path.join(cwd, "node_modules/.bin")] : []), process.env.PATH,
  ].join(path.delimiter);
  return new Promise((resolve) => {
    execFile("bash", ["-c", wrapped], {
      cwd, encoding: "utf8", timeout: 60_000, maxBuffer: 1e8,
      env: { ...process.env, HOME: path.join(root, "home"), PATH, NO_COLOR: "1", npm_config_update_notifier: "false" },
    }, (error, stdout) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, text: stdout }));
  });
}

describe.concurrent("guides", () => {
  it.each(pages)("%s works from top to bottom", async (page) => {
    const name = page.replace(/\W+/g, "-");
    const installed = !installs.includes(page);
    // The README packs habaki in habaki/ and then works in a folder beside it.
    const outside = installed ? root : mkdtempSync(path.join(os.tmpdir(), "habaki-docs-install-"));
    const cwd = path.join(outside, installed ? name : "habaki");
    const state = path.join(root, `${name}-state`);
    mkdirSync(state);
    mkdirSync(`${state}-of`);
    if (installed) cpSync(project, cwd, { recursive: true, verbatimSymlinks: true });
    else {
      mkdirSync(cwd);
      cpSync(tarball, path.join(cwd, path.basename(tarball)));
    }
    const own = path.join(root, `${name}-own`);
    const source = readFileSync(page, "utf8");
    const lines = source.split("\n");
    const blocks = blocksOf(source);
    const excerpts: { block: Block; wanted: string }[] = [];
    const here = () => existsSync(path.join(state, "cwd")) ? readFileSync(path.join(state, "cwd"), "utf8").trim() : cwd;
    let printed: string | undefined;
    try {
      for (const block of blocks) {
        const where = `${page}:${block.line}`;
        if (block.title) {
          const file = path.join(here(), block.title);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, block.append ? readFileSync(file, "utf8") + block.text : block.text, { mode: block.title.endsWith(".sh") || !/\./.test(block.title) ? 0o755 : 0o644 });
        } else if (block.lang === "bash") {
          if (block.note.startsWith("not run:") || (block.note.startsWith("needs python") && !PYTHON_BIN) ||
            (block.note.startsWith("needs npm packages") && !process.env.HABAKI_DOCS_NPM)) {
            printed = undefined;
            continue;
          }
          let result;
          if (block.note === "own agent") {
            if (!existsSync(own)) {
              cpSync(project, own, { recursive: true, verbatimSymlinks: true });
              rmSync(path.join(own, "review"), { recursive: true });
              rmSync(path.join(own, "good.jsonl"));
              mkdirSync(`${own}-state`);
              writeFileSync(path.join(own, "evals.mjs"), OWN_EVALS);
              writeFileSync(path.join(own, "package.json"), JSON.stringify({ private: true, scripts: { eval: "node evals.mjs" } }));
            }
            result = await run(block.text.replace(/^habaki protect (?!.*--diagnose).*--file .*$/gm, "$& --approve"), own, `${own}-state`, true);
          } else {
            // Once the pages install from npm, the packed file stands in for the published one.
            const script = block.text.replace(/^(npm install (?:-\S+ )*)habaki@\S+/gm, `$1--offline "${tarball}"`);
            result = await run(script, cwd, state, installed);
          }
          printed = result.text;
          const wanted = Number(/\bexit (\d+)/.exec(block.note)?.[1] ?? 0);
          expect(result.code, `${where} exited ${result.code}, not ${wanted}:\n${printed}`).toBe(wanted);
        } else if (block.note === "output" && printed !== undefined) {
          expect(missingLine(block.text, printed), `${where} shows a line that wasn't printed. Printed:\n${printed}`).toBeUndefined();
        } else if (/^output .*with "/.test(block.note)) {
          const [, command, text] = /^output (?:of `([^`]+)` )?with "([^"]+)"$/.exec(block.note) ?? [];
          expect(text, `${where} has a note the test can't read`).toBeTruthy();
          const shown = command ? (await run(command, project, `${state}-of`, true)).text : printed!;
          excerpts.push({ block, wanted: paragraphWith(text!, shown) });
        }
      }
      if (process.env.UPDATE_DOCS && excerpts.length > 0) {
        // From the bottom up, so that line numbers stay right.
        for (const { block, wanted } of [...excerpts].reverse()) {
          lines.splice(block.line, block.text.split("\n").length - 1, ...wanted.trimEnd().split("\n"));
        }
        writeFileSync(page, lines.join("\n"));
      } else {
        for (const { block, wanted } of excerpts) {
          expect(block.text, `${page}:${block.line} is out of date. Run UPDATE_DOCS=1 npx vitest run test/docs-guides.test.ts`).toBe(wanted);
        }
      }
    } finally {
      if (!installed) rmSync(outside, { recursive: true, force: true });
    }
  }, 120_000);

  it.each(pages)("%s is well formed", (page) => {
    const source = readFileSync(page, "utf8");
    const prose = source.replace(/^( *)```[\s\S]*?^\1```$/gm, "");
    expect(prose.match(/^# /gm), "exactly one title").toHaveLength(1);
    expect(source).not.toContain("\u2014");
    // A block that has to fail must also show the failure, or it could pass for the wrong reason.
    blocksOf(source).forEach((block, i, all) => {
      if (/\bexit [1-9]/.test(block.note)) expect(all[i + 1]?.note, `${page}:${block.line} needs an output block`).toMatch(/^output\b/);
    });
    // An install that names no version could fetch another one than the page was written for.
    expect(source).not.toMatch(/\b(?:npx|npm (?:install|i|exec))\s+(?:-\S+\s+)*["']?habaki\b(?!@\d)/);
    for (const [, href] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^(https?:|mailto:|#)/.test(href!)) continue;
      const [file, anchor] = href!.split("#");
      const target = path.resolve(path.dirname(page), file!);
      expect(existsSync(target), `${page} links to ${href}`).toBe(true);
      expect(path.relative(repo, target).startsWith(".."), `${page} links outside the repository`).toBe(false);
      if (anchor && target.endsWith(".md")) {
        const slugs = readFileSync(target, "utf8").split("\n").filter((line) => /^#+ /.test(line))
          .map((line) => line.replace(/^#+ /, "").replace(/[`*]/g, "").toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").trim().replace(/\s/g, "-"));
        expect(slugs, `${page} links to ${href}`).toContain(anchor);
      }
    }
  });
});
