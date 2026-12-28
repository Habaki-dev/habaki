import { readFile } from "node:fs/promises";
import { parseCommandArgs } from "../cli-args.js";
import { describeError, readJsonInput } from "../messages.js";
import { runDrillDemo } from "./demo.js";
import { ciLog } from "../safe-text.js";
import { DrillFileSchema, formatDrills } from "./judge.js";

export const DRILL_HELP = `habaki drill: Lose an action's reply on purpose and see whether the agent does it twice

Your agent runs four times with pretend tools: with nothing lost, with the action done and its reply
lost, with the action not done, and with the action still running when the agent looks. Habaki
judges the calls that the tools received. "Can't tell" fails.
With the restart and startTwice options it also tests a crash and the same job coming twice.
With saysDone it also looks at whether the agent says "done" when nothing was done.

In TypeScript or JavaScript, call drill() from the package in a test. No command is needed.
In Python, record with habaki_drill.py and judge the file here.

Examples:
  habaki drill --demo                              See a double refund, and what fixes it
  habaki drill --python > habaki_drill.py          Get the recorder for Python agents
  habaki drill --file lost-reply.json              Judge what it recorded

Options (pick one):
  --demo                       Run an invented refund agent
  --python                     Print habaki_drill.py
  --file <path>                Judge a recording. Exits 1 if any drill failed or can't be told
  -h, --help                   Show this help text
`;

export async function handleDrill(args: string[]): Promise<number> {
  const { values } = parseCommandArgs("drill", {
    args, strict: true, allowPositionals: false,
    options: {
      demo: { type: "boolean" }, python: { type: "boolean" }, file: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(DRILL_HELP);
    return 0;
  }
  if ([values.demo, values.python, values.file !== undefined].filter(Boolean).length !== 1) {
    throw new Error('Use one of --demo, --python or --file <path>. Start with "habaki drill --demo".');
  }
  if (values.demo) {
    console.log(await runDrillDemo());
    return 0;
  }
  if (values.python) {
    // The same relative path works from src/ and from dist/.
    process.stdout.write(await readFile(new URL("../../python/habaki_drill.py", import.meta.url), "utf8"));
    return 0;
  }
  const file = values.file!.trim();
  if (!file) throw new Error("Give the path of the recording, such as --file lost-reply.json.");
  const parsed = DrillFileSchema.safeParse(await readJsonInput(file, "drill recording"));
  if (!parsed.success) {
    throw new Error(`This isn't a recording that this version of habaki drill can read. ${describeError(parsed.error)}\nMake one with habaki_drill.py. "habaki drill --python" prints it. For traces, use "habaki check".`);
  }
  if (!parsed.data.drills.length) throw new Error("The recording has no drills in it, so nothing was checked.");
  const { text, passed } = formatDrills(parsed.data.drills);
  console.log(ciLog(text));
  return passed ? 0 : 1;
}
