import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

const rate = z.number().finite().nonnegative();
const priceFile = z.object({
  models: z.array(z.object({
    match: z.string().trim().min(1).transform(s => s.toLowerCase()),
    input: rate,
    output: rate,
    cache_read: rate,
    cache_write: rate,
    cache_write_1h: rate.optional(),
  })).min(1),
});

export type PriceRule = z.infer<typeof priceFile>["models"][number];

/** Agent Telemetry / CLIProxyAPI rates. File order breaks ties and the first
 * definition of a key wins. Never include the raw file or parser errors in reports. */
export async function loadPriceRules(files?: string[], cwd = process.cwd()): Promise<PriceRule[]> {
  const paths = files ?? ["prices.json", "prices.defaults.json"].map(f => path.join(cwd, ".habaki", f));
  const rules = new Map<string, PriceRule>();
  for (const file of paths) {
    if (!files) {
      try { await lstat(file); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
    }
    const contents = await readFile(file, "utf8");
    let parsed: unknown;
    try { parsed = JSON.parse(contents); }
    catch { throw new Error("Invalid price catalog JSON. Check --prices or .habaki/prices.json."); }
    const result = priceFile.safeParse(parsed);
    if (!result.success) {
      throw new Error("Invalid price catalog. Each model needs match, input, output, cache_read and cache_write. Rates must be finite and nonnegative.");
    }
    for (const rule of result.data.models) {
      if (!rules.has(rule.match)) rules.set(rule.match, rule);
    }
  }
  return [...rules.values()].sort((a, b) => b.match.length - a.match.length);
}

/** Normalize provider and reasoning labels for pricing only. */
export function catalogModelName(raw: string): string {
  let model = raw.trim().toLowerCase();
  if (model.startsWith("custom:")) {
    model = model.slice(7).replace(/-?\(proxy\)(?:-0)?/g, "").trim();
    const claude = /^(opus|sonnet|haiku)-5\.5|^(fable)-5\.2/.exec(model);
    if (claude) return "claude-" + claude[0].replace(".", "-");
    const alias = model.match(/gemini-4-(?:neon|argon|carbon|hydrogen)|gpt-6\.[23]-astra/);
    return alias?.[0] ?? model;
  }
  model = model.slice(model.lastIndexOf("/") + 1).split("#")[0]!;
  model = model.replace(/(claude-(?:opus|sonnet|haiku|fable)-5)\.(\d+)/, "$1-$2");
  if (model.startsWith("gemini-")) model = model.replace(/(?:-(?:xhigh|high|medium|low|tiered))+$/, "");
  return model;
}
