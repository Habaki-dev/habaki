/**
 * Files that Arize Phoenix writes. Its REST API, Python client, `px` command and download button give the same spans in
 * different wrappers. Phoenix takes attributes apart and moves the span's kind out of them, so this puts both back
 * and hands the spans to the OpenTelemetry reader. docs/support-matrix.md says which versions were run.
 */
import { parseTimestampNs } from "./normalizer.js";

type Fields = Record<string, unknown>;

const isRecord = (value: unknown): value is Fields => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** One span as GET /v1/projects/<name>/spans, get_spans(), `px` and "JSONL" in the download dialog give it. */
const isSpan = (value: unknown): value is Fields => isRecord(value) && isRecord(value["context"]) && isRecord(value["attributes"]) &&
  typeof value["context"]["trace_id"] === "string" && typeof value["context"]["span_id"] === "string" && "span_kind" in value && "start_time" in value;

/** One span as the same address with /otlpv1 and "OTLP JSON" give it: OpenTelemetry's fields, in snake_case. */
const isOtlpSpan = (value: unknown): value is Fields =>
  isRecord(value) && typeof value["trace_id"] === "string" && typeof value["span_id"] === "string" && "start_time_unix_nano" in value;

/** One answer of the REST API, saved as it came. An answer with no spans is one too. */
const isPage = (value: unknown): value is { data: unknown[]; next_cursor: unknown } =>
  isRecord(value) && Array.isArray(value["data"]) && "next_cursor" in value && value["data"].every(span => isSpan(span) || isOtlpSpan(span));

/** One file of `px trace list <folder>`. */
const isTrace = (value: unknown): value is { spans: unknown[] } =>
  isRecord(value) && typeof value["traceId"] === "string" && Array.isArray(value["spans"]) && value["spans"].every(isSpan);

const isDownload = (value: unknown): value is { resource_spans: unknown[] } => isRecord(value) && Array.isArray(value["resource_spans"]);

export const isPhoenixExport = (value: unknown): value is Fields => isSpan(value) || isPage(value) || isTrace(value) || isDownload(value);

function spansIn(item: unknown): unknown[] {
  if (isPage(item)) return item.data;
  if (isTrace(item)) return item.spans;
  if (!isDownload(item)) return [item];
  const inside = (list: unknown[], field: string) => list.flatMap(entry => {
    const found = isRecord(entry) ? entry[field] : undefined;
    return Array.isArray(found) ? found as unknown[] : [undefined];
  });
  return inside(inside(item.resource_spans, "scope_spans"), "spans");
}

/** The number of a span in Phoenix's database, from an `id` ("Span:15") or a cursor ("Span:15" or "15:..."), both in base64. */
const rowOf = (id: unknown): string | undefined =>
  typeof id === "string" ? /^(?:Span:)?(\d+)(?::|$)/.exec(Buffer.from(id, "base64").toString("latin1"))?.[1] : undefined;

/**
 * Phoenix gives at most 1,000 spans at a time, newest first. A cut file has lost the start of a run, such as a lookup
 * or a first write, so a rule or a check must not rest on it. Each cursor names the first span of the next page.
 */
function assertComplete(items: unknown[]): void {
  const pages = items.filter(isPage);
  const open = pages.filter(page => page.next_cursor !== null);
  if (!open.length) return;
  const rows = new Set(pages.flatMap(page => page.data).map(span => rowOf((span as Fields)["id"])).filter(row => row !== undefined));
  const missing = rows.size ? open.some(page => !rows.has(rowOf(page.next_cursor) ?? "")) : open.length === pages.length;
  if (missing) throw new Error("Incomplete Phoenix export. A page with a next_cursor is not followed by the next page.");
}

const PARTS_RE = /^(tool\.parameters|metadata)\.(.+)$/;

/** Phoenix stores the JSON in these two attributes as one attribute for each value: tool.parameters.order_id. */
function rebuilt(attributes: Fields): Fields {
  const kept: Fields = {};
  const whole: Fields = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value === null || value === undefined) continue;
    const parts = PARTS_RE.exec(key);
    if (!parts || parts[1]! in attributes) {
      kept[key] = value;
      continue;
    }
    let at = (whole[parts[1]!] ??= Object.create(null)) as Fields;
    const path = parts[2]!.split(".");
    for (const name of path.slice(0, -1)) at = (isRecord(at[name]) ? at[name] : (at[name] = Object.create(null))) as Fields;
    at[path.at(-1)!] = value;
  }
  // Taken apart, `{}` and a name with a dot are lost. The recorded input still has them.
  if (typeof kept["input.value"] === "string" && /^\s*\{/.test(kept["input.value"])) delete whole["tool.parameters"];
  return { ...kept, ...Object.fromEntries(Object.entries(whole).map(([key, value]) => [key, withLists(value)])) };
}

/** `{0: a, 1: b}` was a list. */
function withLists(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const entries = Object.entries(value);
  return entries.every(([key], i) => key === String(i)) ? entries.map(([, inner]) => withLists(inner))
    : Object.fromEntries(entries.map(([key, inner]) => [key, withLists(inner)]));
}

const nanos = (time: unknown): string | undefined => typeof time === "string" ? parseTimestampNs(time)?.toString() : undefined;

function fromSpan(span: Fields): Fields {
  const context = span["context"] as Fields;
  const attributes = rebuilt(span["attributes"] as Fields);
  const kind = span["span_kind"];
  if (typeof kind === "string" && kind !== "UNKNOWN") attributes["openinference.span.kind"] ??= kind;
  return {
    traceId: context["trace_id"], spanId: context["span_id"], parentSpanId: span["parent_id"], name: span["name"],
    startTimeUnixNano: nanos(span["start_time"]), endTimeUnixNano: nanos(span["end_time"]),
    status: { code: span["status_code"], message: span["status_message"] || undefined },
    attributes: Object.entries(attributes).map(([key, value]) => ({ key, value })),
  };
}

/** `{string_value: "x", int_value: null, ...}` to `{stringValue: "x"}`. */
function fromOtlpValue(value: unknown): unknown {
  if (!isRecord(value)) return undefined;
  const [field, held] = Object.entries(value).find(([, inner]) => inner !== null) ?? [];
  if (!field) return undefined;
  if (field === "array_value") {
    const values = isRecord(held) && Array.isArray(held["values"]) ? held["values"] : [];
    return { arrayValue: { values: values.map(fromOtlpValue) } };
  }
  return { [field.replace(/_v/, "V")]: held };
}

function fromOtlpSpan(span: Fields): Fields {
  const attributes = Array.isArray(span["attributes"]) ? span["attributes"].filter(isRecord) : [];
  return {
    traceId: span["trace_id"], spanId: span["span_id"], parentSpanId: span["parent_span_id"], name: span["name"],
    startTimeUnixNano: span["start_time_unix_nano"], endTimeUnixNano: span["end_time_unix_nano"], status: span["status"],
    attributes: attributes.map(({ key, value }) => ({ key, value: fromOtlpValue(value) })).filter(({ value }) => value !== undefined),
  };
}

/** The spans of all records in one file, as an OpenTelemetry export in the order in which they started. */
export function phoenixToOtlp(items: unknown[], options: { strictEvaluation?: boolean } = {}): Fields {
  if (options.strictEvaluation) assertComplete(items);
  const found = new Map<string, Fields>();
  for (const span of items.flatMap(spansIn)) {
    const read = isSpan(span) ? fromSpan(span) : isOtlpSpan(span) ? fromOtlpSpan(span) : undefined;
    if (!read) {
      if (options.strictEvaluation) throw new Error("Unrecognized evaluation record in a Phoenix export.");
      continue;
    }
    // Phoenix keeps one span for each ID, so a second one is the same span from another page or download.
    found.set(`${read["traceId"]} ${read["spanId"]}`, read);
  }
  const at = (span: Fields, field: string) => BigInt(String(span[field] ?? 0).replace(/\D.*$/, "") || 0);
  const spans = [...found.values()].reverse().sort((a, b) =>
    Number(at(a, "startTimeUnixNano") - at(b, "startTimeUnixNano")) || Number(at(a, "endTimeUnixNano") - at(b, "endTimeUnixNano")));
  return { resourceSpans: [{ scopeSpans: [{ spans }] }] };
}
