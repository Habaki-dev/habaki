import type { LocateFilter } from "./analyze/locate.js";
import { createInterface } from "node:readline/promises";
import path from "node:path";
import type { ScanReport } from "./ir/workflow.js";
import { buildExecutiveBrief } from "./emit/brief.js";
import { parseLocalAgentList } from "./ingest/local-all.js";
import { describeError } from "./messages.js";
import { printableLines } from "./safe-text.js";

export interface InteractiveMenuCallbacks {
  /** Resolves to false when no browser could be opened. The callback then says where the file is. */
  openHtml: (htmlPath: string) => Promise<boolean>;
  runLocate: (filter: LocateFilter) => void;
  runDoctor: () => Promise<number>;
  runDemoOpen: () => Promise<number>;
  runShowcase: () => Promise<number>;
  runProtectDemo?: () => Promise<number>;
  runSchemaAuditArgs: (args: string[]) => Promise<number>;
  runInitFromReport: (report: ScanReport, outPath: string) => Promise<void>;
  runCustomProfileScan: (agentFlag: string, dirPath: string) => Promise<number>;
  bundledDemoCatalogPath: string;
  color: boolean;
}

function ansi(text: string, code: string, enabled: boolean): string {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

/**
 * Interactive guided action menu shown on bare `habaki` or explicit --interactive in a TTY
 * (never in CI or pipes).
 */
export async function runInteractivePostScanMenu(
  report: ScanReport,
  htmlPath: string,
  cb: InteractiveMenuCallbacks,
): Promise<void> {
  const color = cb.color;
  const bold = (t: string) => ansi(t, "1", color);
  const dim = (t: string) => ansi(t, "2", color);
  const cyan = (t: string) => ansi(t, "36", color);
  const green = (t: string) => ansi(t, "32", color);

  const brief = buildExecutiveBrief(report);
  const hasSessions = report.summary.tracesClosed > 0;
  const topLocate = brief.actions.find((a) => a.locateFilter);

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    while (true) {
      console.log("");
      console.log(bold(hasSessions ? "What would you like to do next?" : "What would you like to do?"));
      if (hasSessions) {
        console.log(`  ${cyan("[1]")} Open the interactive HTML report in your browser ${dim("(default)")}`);
        console.log(topLocate
          ? `  ${cyan("[2]")} Find the session behind the top result ${dim(`(${topLocate.headline})`)}`
          : `  ${cyan("[2]")} Search this scan for errors or truncated outputs`);
        console.log(`  ${cyan("[3]")} Check installed agents and profile folders ${dim("(habaki doctor)")}`);
        console.log(`  ${cyan("[4]")} Grade MCP tool schemas for size and safety annotations (A–F) ${dim("(habaki schema-audit)")}`);
        console.log(`  ${cyan("[5]")} Create a starter habaki.config.json policy & pricing file`);
        console.log(`  ${cyan("[6]")} Watch habaki catch four broken runs ${dim("(habaki showcase)")}`);
        if (cb.runProtectDemo) {
          console.log(`  ${cyan("[7]")} Run the skipped-Slack-post CI walkthrough ${dim("(habaki protect --demo)")}`);
        }
        console.log(`  ${dim("[q]")} Quit`);
      } else {
        console.log(`  ${cyan("[1]")} Watch habaki catch four broken runs ${dim("(habaki showcase)")}`);
        console.log(`  ${cyan("[2]")} Look for coding agent sessions in another folder`);
        console.log(`  ${cyan("[3]")} Check which folders habaki looks in ${dim("(habaki doctor)")}`);
        console.log(`  ${cyan("[4]")} Grade MCP tool definitions ${dim("(habaki schema-audit)")}`);
        console.log(`  ${cyan("[5]")} Open a sample session report ${dim("(habaki demo --open)")}`);
        console.log(`  ${dim("[q]")} Quit`);
      }

      let rawChoice: string;
      try {
        rawChoice = (await rl.question(`\nChoice ${dim("[1]")}: `)).trim().toLowerCase();
      } catch {
        // EOF / Ctrl+C
        break;
      }

      if (rawChoice === "q" || rawChoice === "quit" || rawChoice === "exit") {
        break;
      }
      const choice = rawChoice === "" ? "1" : rawChoice;

      if (!hasSessions) {
        if (choice === "1") {
          console.log("");
          await cb.runShowcase();
          // Its last lines are the next steps. Another menu would push them off the screen.
          break;
        }
        if (choice === "3") {
          console.log("");
          await cb.runDoctor();
          continue;
        }
        if (choice === "2") {
          const agentRaw = (
            await rl.question(
              `Agent ${dim("(claude-code, codex, factory-droid, antigravity, gemini-cli, opencode, cursor)")} ${dim("[claude-code]")}: `,
            )
          )
            .trim()
            .toLowerCase();
          let agentFlag: string;
          try {
            const [agent] = parseLocalAgentList(agentRaw || "claude-code");
            agentFlag = `--${agent!.replaceAll("_", "-")}`;
          } catch {
            console.log(dim("habaki doesn't know that agent. Pick one from the list."));
            continue;
          }
          const dirRaw = (await rl.question(`Profile or sessions path ${dim("(e.g. ~/.claude-work)")}: `)).trim();
          if (!dirRaw) {
            console.log(dim("Cancelled. No path entered."));
            continue;
          }
          console.log("");
          if (!await finished(cb.runCustomProfileScan(agentFlag, dirRaw))) continue;
          break;
        }
        if (choice === "4") {
          await finished(promptSchemaAudit(rl, cb, dim));
          continue;
        }
        if (choice === "5") {
          console.log("");
          await cb.runDemoOpen();
          break;
        }
        console.log(dim(`Unknown option "${choice}". Choose 1 to 5, or q.`));
        continue;
      }

      // Sessions found menu
      if (choice === "1") {
        if (await cb.openHtml(htmlPath)) console.log(green(`Opened ${htmlPath} in your default browser.`));
        break;
      }
      if (choice === "2") {
        console.log("");
        cb.runLocate(topLocate?.locateFilter ?? { error: "any", truncated: true });
        continue;
      }
      if (choice === "3") {
        console.log("");
        await cb.runDoctor();
        continue;
      }
      if (choice === "4") {
        await finished(promptSchemaAudit(rl, cb, dim));
        continue;
      }
      if (choice === "5") {
        const destRaw = (await rl.question(`Write policy config to ${dim("[./habaki.config.json]")}: `)).trim();
        const dest = destRaw || "habaki.config.json";
        await cb.runInitFromReport(report, path.resolve(dest));
        continue;
      }
      if (choice === "6") {
        console.log("");
        await cb.runShowcase();
        continue;
      }
      if (choice === "7" && cb.runProtectDemo) {
        console.log("");
        await cb.runProtectDemo();
        continue;
      }
      console.log(dim(`Unknown option "${choice}". Choose 1 to ${cb.runProtectDemo ? 7 : 6}, or q.`));
    }
  } finally {
    rl.close();
  }
}

/** A mistyped path prints its error and returns to the menu instead of ending the session. */
async function finished(work: Promise<unknown>): Promise<boolean> {
  try {
    await work;
    return true;
  } catch (error) {
    console.error(printableLines(`Error: ${describeError(error)}`));
    return false;
  }
}

async function promptSchemaAudit(
  rl: ReturnType<typeof createInterface>,
  cb: InteractiveMenuCallbacks,
  dim: (t: string) => string,
): Promise<void> {
  const input = (
    await rl.question(
      `MCP stdio command, https:// URL, or catalog JSON path ${dim("(press Enter for bundled demo catalog)")}: `,
    )
  ).trim();
  console.log("");
  if (!input) {
    await cb.runSchemaAuditArgs(["--catalog", cb.bundledDemoCatalogPath]);
    return;
  }
  if (/^https?:\/\//i.test(input)) {
    await cb.runSchemaAuditArgs(["--mcp-url", input]);
  } else if (input.endsWith(".json") && !input.includes(" ")) {
    await cb.runSchemaAuditArgs(["--catalog", input]);
  } else {
    await cb.runSchemaAuditArgs(["--mcp-cmd", input]);
  }
}
