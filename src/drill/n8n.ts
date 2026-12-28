import { plural, readJsonInput } from "../messages.js";
import { printable } from "../safe-text.js";

/**
 * Steps that stay inside n8n, with the newest major version that was read. Every other step is named, also one that this
 * list has never heard of, and a newer version, which may do more: a list of the dangerous ones would always have a gap.
 */
const HARMLESS = new Map<string, number>([
  ...Object.entries({
    aggregate: 1, compareDatasets: 2, crypto: 2, dateTime: 2, errorTrigger: 1, executeWorkflowTrigger: 1, filter: 2, html: 1, if: 2, itemLists: 3, limit: 1,
    manualTrigger: 1, markdown: 1, merge: 3, noOp: 1, removeDuplicates: 2, renameKeys: 1, respondToWebhook: 1, set: 3, sort: 1, splitInBatches: 3, splitOut: 1,
    stickyNote: 1, stopAndError: 1, summarize: 1, switch: 3, wait: 1, webhook: 2, xml: 1,
  }).map(([name, version]): [string, number] => [`n8n-nodes-base.${name}`, version]),
  ...Object.entries({
    agent: 3, chainLlm: 1, informationExtractor: 1, memoryBufferWindow: 1, outputParserAutofixing: 1, outputParserItemList: 1, outputParserStructured: 1,
    sentimentAnalysis: 1, textClassifier: 1, toolCalculator: 1, toolThink: 1,
  }).map(([name, version]): [string, number] => [`@n8n/n8n-nodes-langchain.${name}`, version]),
]);
const REQUESTS = new Map([["n8n-nodes-base.httpRequest", 4], ["n8n-nodes-base.httpRequestTool", 4], ["@n8n/n8n-nodes-langchain.toolHttpRequest", 1]]);
/** Options of a request that don't change where it goes. */
const REQUEST_OPTIONS = new Set(["allowUnauthorizedCerts", "batchInterval", "batchSize", "batching", "bodyContentCustomMimeType", "bodyContentType", "followAllRedirects",
  "followRedirect", "fullResponse", "ignoreResponseCode", "lowercaseHeaders", "pagination", "proxy", "queryParameterArrays", "redirect", "response",
  "sendCredentialsOnCrossOriginRedirect", "splitIntoItems", "timeout", "useQueryString", "webdavMethods"]);
/** The kinds of AI Agent that only use the steps connected to them. The SQL one has a database account of its own. */
const AGENTS = new Set([undefined, "conversationalAgent", "openAiFunctionsAgent", "planAndExecuteAgent", "reActAgent", "toolsAgent"]);
const WEBHOOK = "n8n-nodes-base.webhook";

interface Step { name: string; type: string; typeVersion?: unknown; disabled?: boolean; parameters?: Record<string, any> }
interface Workflow { nodes: Step[]; settings?: unknown; versionId?: unknown; activeVersionId?: unknown }

const isWorkflow = (value: any): value is Workflow => Array.isArray(value?.nodes) && value.nodes.length > 0
  && value.nodes.every((node: any) => typeof node?.name === "string" && typeof node.type === "string");

/** The address of a request has to begin with the one that drill sent to the webhook, or with drill's own fixed port. */
function goesToDrill(url: unknown, webhooks: Set<string>, port: number | undefined): boolean {
  if (typeof url !== "string") return false;
  const sent = /^=\s*\{\{\s*\$\((["'])(.+?)\1\)\.(?:first\(\)|last\(\)|item)\.json\.body\.base\s*\}\}(?:[/?]|$)/.exec(url);
  if (sent) return webhooks.has(sent[2]!);
  const typed = /^=?http:\/\/(?:127\.0\.0\.1|localhost|host\.docker\.internal):(\d+)(?:[/?]|$)/.exec(url);
  return port !== undefined && typed !== null && Number(typed[1]) === port;
}

const isGroup = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);
/** A setting that n8n works out while it runs. */
const isExpression = (value: unknown): boolean => typeof value === "string" && value.startsWith("=");

/** Why a request may reach something other than drill. Undefined when it can't. */
function strays({ parameters = {} }: Step, webhooks: Set<string>, port: number | undefined): string | undefined {
  const { url, authentication, options = {} } = parameters;
  if (typeof url === "string" && /^\s*\{\{/.test(url)) return "its address is plain text. Switch the field from Fixed to Expression";
  if (!goesToDrill(url, webhooks, port)) return "its address doesn't begin with the one from drill";
  if (authentication !== undefined && authentication !== "none") return "it uses an account. Set Authentication to None";
  // A whole group of settings can come from an expression, and then nobody can read it here.
  if (![options, options?.pagination ?? {}, options?.pagination?.pagination ?? {}].every(isGroup)) return "its options come from an expression";
  const other = Object.keys(options).find(name => !REQUEST_OPTIONS.has(name));
  if (other !== undefined) return `drill doesn't know its option ${other}`;
  if (/"(?:proxy|nextURL)":(?!""|null)/.test(JSON.stringify(options))) return "it has a proxy or a next page with an address of its own";
  return undefined;
}

/** What a step that is harmless as such can still be set to do. */
function reachesOut({ type, parameters = {} }: Step): string | undefined {
  const { mode, type: kind, agent, respondWith, options } = parameters;
  switch (type.split(".").at(-1)) {
    case "agent":
      return AGENTS.has(agent) ? undefined : "this kind of agent can use a database by itself";
    case "merge":
      return mode === "combineBySql" || isExpression(mode) ? "it runs SQL, which drill can't check" : undefined;
    case "sort":
    case "itemLists":
      return kind === "code" || isExpression(kind) ? "it runs code, which drill can't check" : undefined;
    case "respondToWebhook":
    case "webhook":
      // Nobody can read headers that come from an expression, so they count as such a reply too.
      if (![options ?? {}, options?.responseHeaders ?? {}].every(isGroup) || ![options?.responseHeaders?.entries ?? []].flat().every(isGroup)) {
        return "its reply comes from an expression, so drill can't see whether it sends your test on to another address";
      }
      // The test follows such a reply, as a browser does.
      return respondWith === "redirect" || isExpression(respondWith) || /"name":"(?:=|location")/i.test(JSON.stringify(options ?? {}))
        ? "its reply can send your test on to another address" : undefined;
    default:
      return undefined;
  }
}

/** Why this step may act for real. Undefined when it stays inside n8n or goes to drill. */
function mayAct(step: Step, webhooks: Set<string>, port: number | undefined): string | undefined {
  const kind = step.type.split(".").at(-1)!;
  const known = REQUESTS.get(step.type) ?? HARMLESS.get(step.type);
  if (known === undefined) return `it is a step of the type ${kind}. Drill can't stop it or tell what it does`;
  const { typeVersion = 1, parameters } = step;
  if (typeof typeVersion !== "number" || !(typeVersion < known + 1)) return `drill doesn't know this version of the type ${kind}`;
  if (parameters !== undefined && !isGroup(parameters)) return "drill can't read its settings";
  return REQUESTS.has(step.type) ? strays(step, webhooks, port) : reachesOut(step);
}

/**
 * Reads an exported n8n workflow and refuses it when a step may act for real. It only reads the file: whether n8n runs
 * this version of the workflow is up to the user.
 */
export async function checkWorkflow(file: string, allowed: string[], port?: number): Promise<void> {
  const value = await readJsonInput(file, "n8n workflow");
  // n8n's command line writes a list, also for a single workflow.
  const workflow: unknown = Array.isArray(value) && value.length === 1 ? value[0] : value;
  if (!isWorkflow(workflow)) throw new Error("web.workflow has to be one n8n workflow, saved as a file from its Version history.");
  // Steps that were copied and pasted into a file don't say which error workflow n8n starts.
  if (!isGroup(workflow.settings)) {
    throw new Error("Not started. The file in web.workflow has no settings, so drill can't see whether an error workflow would start. Copied steps aren't enough: download the whole workflow from its Version history.");
  }
  // Only n8n's command line and its API say which version runs. A file from the menu doesn't.
  if (workflow.activeVersionId && workflow.activeVersionId !== workflow.versionId) {
    throw new Error("Not started. n8n runs another version than the one in web.workflow. Publish the copy and export it again.");
  }
  for (const name of allowed) {
    if (!workflow.nodes.some(node => node.name === name)) throw new Error(`web.allowSteps names ${printable(name)}, which isn't in the workflow.`);
  }
  const active = workflow.nodes.filter(node => node.disabled !== true);
  const webhooks = new Set(active.filter(node => node.type === WEBHOOK).map(node => node.name));
  const real = active.filter(node => !allowed.includes(node.name)).flatMap(node => {
    const why = mayAct(node, webhooks, port);
    return why === undefined ? [] : [`"${printable(node.name)}": ${printable(why)}.`];
  });
  const alarm = workflow.settings.errorWorkflow;
  if (alarm && alarm !== "DEFAULT") real.push("Error workflow: n8n starts it when the copy fails, and this test makes the copy fail. Take it out in the copy's settings.");
  if (!real.length) return;
  const base = port === undefined ? `{{ $('${printable([...webhooks][0] ?? "Webhook")}').first().json.body.base }}` : `http://127.0.0.1:${port}`;
  throw new Error([
    `Not started. ${plural(real.length, "step")} in the workflow may act for real, each time that drill starts it. That is usually 4 times or more.`,
    ...real.map(line => `  - ${line}`),
    "What to do, in the copy and never in the original:",
    "  1. Deactivate each step in this list that the test doesn't need.",
    `  2. To send a request to drill, let its URL begin with ${base}`,
    "  3. Publish the copy, export it again and replace the old file. n8n runs what you published, not what you see in the editor. In its Version history, the top line has to say Published.",
    "If you have checked that a step may run for real, such as a chat model, put its name in web.allowSteps.",
  ].join("\n"));
}
