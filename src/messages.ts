import { readFile } from "node:fs/promises";
import { ZodError } from "zod";

/** Keep parser excerpts and rejected input values out of user-facing errors. */
export function describeError(error: unknown): string {
  if (error instanceof ZodError) {
    return error.issues.map(issue => {
      const field = issue.path.join(".") || "input";
      // Zod 4 combines the enum and literal issues from Zod 3 into invalid_value.
      // Render only the schema's choices. Default messages can quote private input.
      const code: string = issue.code;
      if (code === "unrecognized_keys") return `${field} contains an unknown field.`;
      const choices = code === "invalid_value" && "values" in issue ? issue.values
        : code === "invalid_enum_value" && "options" in issue ? issue.options
        : code === "invalid_literal" && "expected" in issue ? [issue.expected] : undefined;
      if (Array.isArray(choices)) {
        return choices.length === 1 ? `${field} must be ${JSON.stringify(choices[0])}.`
          : `${field} must be one of ${choices.join(", ")}.`;
      }
      if (code === "invalid_type" && (("received" in issue && issue.received === "undefined") ||
          issue.message.endsWith("received undefined"))) return `${field} is required.`;
      return `${field}: ${issue.message}`;
    }).join(" ");
  }
  if (error instanceof SyntaxError && /JSON/.test(error.message)) return "Invalid JSON. Check the input file for syntax errors.";
  if (error instanceof Error && "code" in error) {
    const file = "path" in error ? `"${error.path}"` : "the requested path";
    if (error.code === "ENOENT") return `Could not find ${file}. Check the path and try again.`;
    if (error.code === "EACCES") return `Permission denied for ${file}. Check the file and directory permissions.`;
    if (error.code === "EISDIR") return `Expected a file, but ${file} is a directory.`;
  }
  return error instanceof Error ? error.message : String(error);
}

export async function readJsonInput(file: string, label: string): Promise<unknown> {
  const raw = await readFile(file, "utf8");
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in ${label} "${file}". Check the file for syntax errors.`);
  }
}

/** "1 run", "2 runs", "1,204 runs". */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** A reply can contain an apostrophe, so quote it the way a shell needs. */
export const quoteArg = (arg: string) => /^[a-zA-Z0-9._/@:+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;

/** Names of fields in a sentence. Without quotes, "got the wrong to" reads like a typo. */
export const quoted = (names: string[]): string => names.map(name => `"${name}"`).join(" and ");
