/**
 * What each agent framework and instrumentation library calls things.
 *
 * The same tool call is described with different attribute names and payload wrappers by
 * OpenTelemetry GenAI, OpenInference, OpenLLMetry, LangSmith, Langfuse and the Vercel AI SDK.
 * Everything that knows about those differences lives here, so capture, the file loader and the
 * normalizer agree on what a tool call is. docs/support-matrix.md lists what was run.
 */

import { exceedsNestingDepth } from "./depth.js";
import { integerOf, parseJson } from "./exact-json.js";

type Attributes = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function firstString(attrs: Attributes, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function firstPresent(attrs: Attributes, keys: string[]): unknown {
  for (const key of keys) {
    if (attrs[key] !== undefined && attrs[key] !== null) return attrs[key];
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Python literals
// ---------------------------------------------------------------------------

/**
 * Reads a Python dict, list or tuple written with repr(), such as {'ok': True, 'id': None}.
 * CrewAI and some LangChain tools record results this way. Data only: names, calls and object
 * reprs are rejected, so a result this cannot read completely stays unreadable.
 */
export function parsePythonLiteral(source: string): { value: unknown } | undefined {
  let at = 0;
  const fail = (): never => {
    throw new SyntaxError("Not a Python literal");
  };
  const space = () => {
    while (/\s/.test(source[at] ?? "")) at++;
  };
  const readString = (): string => {
    const quote = source[at++];
    let out = "";
    for (;;) {
      const ch = source[at++];
      if (ch === undefined || ch === "\n") fail();
      if (ch === quote) return out;
      if (ch !== "\\") {
        out += ch;
        continue;
      }
      const esc = source[at++] ?? "";
      const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"' };
      const width = { x: 2, u: 4, U: 8 }[esc];
      if (esc in simple) out += simple[esc];
      else if (width) {
        const hex = source.slice(at, at + width);
        if (hex.length !== width || !/^[0-9a-fA-F]+$/.test(hex) || parseInt(hex, 16) > 0x10ffff) fail();
        out += String.fromCodePoint(parseInt(hex, 16));
        at += width;
      } else fail();
    }
  };
  const readItems = (close: string): unknown[] => {
    const items: unknown[] = [];
    at++;
    for (;;) {
      space();
      if (source[at] === close) {
        at++;
        return items;
      }
      items.push(readValue());
      space();
      if (source[at] === ",") at++;
      else if (source[at] !== close) fail();
    }
  };
  const readValue = (): unknown => {
    space();
    const ch = source[at];
    if (ch === "'" || ch === '"') return readString();
    if (ch === "[") return readItems("]");
    if (ch === "(") return readItems(")");
    if (ch === "{") {
      const entries: Array<[string, unknown]> = [];
      at++;
      for (;;) {
        space();
        if (source[at] === "}") {
          at++;
          return Object.fromEntries(entries);
        }
        const key = readValue();
        if (typeof key !== "string" && typeof key !== "number") fail();
        space();
        if (source[at++] !== ":") fail();
        entries.push([String(key), readValue()]);
        space();
        if (source[at] === ",") at++;
        else if (source[at] !== "}") fail();
      }
    }
    const word = /^(?:True|False|None|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)(?![\w.(])/.exec(source.slice(at, at + 64))?.[0];
    if (!word) return fail();
    at += word.length;
    if (word === "True") return true;
    if (word === "False") return false;
    if (word === "None") return null;
    return integerOf(word);
  };
  try {
    const value = readValue();
    space();
    return at === source.length ? { value } : undefined;
  } catch {
    // Includes a stack overflow on absurdly nested input.
    return undefined;
  }
}

/** Parses text that holds a whole JSON or Python object or list. Other text is returned as it is. */
function parseDataText(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
  try {
    return parseJson(trimmed);
  } catch {
    return parsePythonLiteral(trimmed)?.value ?? value;
  }
}

// ---------------------------------------------------------------------------
// Span types
// ---------------------------------------------------------------------------

export type SpanType = "TOOL" | "GENERATION" | "AGENT" | "SPAN" | "EVENT";

const GENERATION_OPERATIONS = new Set(["chat", "text_completion", "generate_content"]);
/** Structure around the work. These can name a model and still not be a model call. */
const STRUCTURE_OPERATIONS = new Set([
  "agent_step", "chain", "create_agent", "execute_task", "handoff", "invoke_workflow",
]);

/** True for spans that move control between agents. They run no tool. */
export function isHandoff(attrs: Attributes, name: string): boolean {
  return attrs["gen_ai.operation.name"] === "handoff" ||
    // OpenInference labels OpenAI Agents SDK handoffs TOOL, without a tool name.
    (text(attrs["openinference.span.kind"]).toUpperCase() === "TOOL" && !attrs["tool.name"] && /^handoff to /i.test(name));
}

/** Decides what one OTLP span recorded. An explicit kind always wins over the presence of a model name. */
export function classifySpan(attrs: Attributes, name: string): SpanType {
  const operation = text(attrs["gen_ai.operation.name"]);
  const aiSdk = text(attrs["ai.operationId"]);
  const kinds = ["langfuse.observation.type", "openinference.span.kind", "traceloop.span.kind", "langsmith.span.kind"]
    .map(key => text(attrs[key]).toUpperCase());
  if (isHandoff(attrs, name)) return "SPAN";
  if (operation === "execute_tool" || kinds.includes("TOOL") || aiSdk === "ai.toolCall") return "TOOL";
  // OpenInference for LangChain labels every run with "agent" in its name AGENT, such as a tool called assign_agent.
  if (kinds[1] === "AGENT" && attrs["tool.name"]) return "TOOL";
  if (GENERATION_OPERATIONS.has(operation) || kinds.includes("GENERATION") || kinds.includes("LLM") || /\.do(?:Generate|Stream)$/.test(aiSdk)) {
    return "GENERATION";
  }
  if (operation === "invoke_agent" || kinds.includes("AGENT") || /^ai\.(?:generate|stream)(?:Text|Object)$/.test(aiSdk)) return "AGENT";
  if (STRUCTURE_OPERATIONS.has(operation) || kinds.includes("CHAIN")) return "SPAN";
  if (attrs["gen_ai.request.model"] || attrs["langfuse.observation.model.name"] || attrs["llm.model_name"] || attrs["llm.request.model"]) {
    return "GENERATION";
  }
  return kinds[0] === "EVENT" ? "EVENT" : "SPAN";
}

/**
 * A LangGraph node. OpenInference and Langfuse label it AGENT when its name contains "agent", such
 * as "agent_tools", although it is only a step of the graph.
 */
export function isGraphNode(attrs: Attributes, name: string): boolean {
  const nested = parseDataText(attrs["metadata"]);
  const node = (isRecord(nested) ? nested["langgraph_node"] : undefined) ??
    firstPresent(attrs, ["langgraph_node", "langfuse.observation.metadata.langgraph_node"]);
  return name !== "" && text(node).replace(/^"(.*)"$/, "$1") === name;
}

/** Names that make an otherwise untyped span a tool call. */
export function looksLikeToolSpan(attrs: Attributes, name: string): boolean {
  return Boolean(firstString(attrs, ["gen_ai.tool.name", "tool.name", "toolName", "ai.toolCall.name"])) ||
    name === "anthropic.tool_use" || ["mcp__", "tool:", "tool."].some(prefix => name.startsWith(prefix));
}

/** The span only defines an agent. Nothing ran, so on its own it is not a case. */
export function isAgentDefinition(attrs: Attributes): boolean {
  return attrs["gen_ai.operation.name"] === "create_agent";
}

export function toolSpanName(attrs: Attributes): string | undefined {
  return firstString(attrs, ["gen_ai.tool.name", "tool.name", "toolName", "ai.toolCall.name", "traceloop.entity.name"]);
}

const CALL_ID_KEYS = [
  "gen_ai.tool.call.id", "ai.toolCall.id", "tool_call.id", "toolCallId", "tool_use_id", "call_id", "tool_call_id", "lc_tool_call_id",
  "traceloop.association.properties.lc_tool_call_id", "langfuse.observation.metadata.tool_call_id",
];

/** The model's ID for this call, which ties the request to the tool that ran. */
export function toolSpanCallId(attrs: Attributes, output: unknown): string | undefined {
  const direct = firstString(attrs, CALL_ID_KEYS);
  // Langfuse stores metadata values as JSON text.
  if (direct) return direct.replace(/^"(.*)"$/, "$1");
  const nested = parseDataText(attrs["metadata"]);
  return (isRecord(nested) ? firstString(nested, ["lc_tool_call_id", "tool_call_id"]) : undefined) ??
    langChainToolMessage(parseDataText(output))?.callId ??
    firstString(llamaIndexToolCall(parseDataText(output)) ?? {}, ["tool_id"]);
}

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

const JSON_SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "object", "array", "null"]);

/** tool.parameters holds arguments in some exporters and the tool's JSON Schema in most. */
function isJsonSchema(value: unknown): boolean {
  const schema = parseDataText(value);
  if (!isRecord(schema)) return false;
  if (schema["type"] === "object" && isRecord(schema["properties"])) return true;
  const fields = Object.values(schema);
  return fields.length > 0 && fields.every(field =>
    isRecord(field) && ([field["type"]].flat().every(type => JSON_SCHEMA_TYPES.has(type as string)) || "anyOf" in field || "$ref" in field) &&
    !("value" in field));
}

/** Rebuilds [{role, content, tool_calls}] from OpenInference's llm.input_messages.0.message.role style keys. */
function flattenedMessages(attrs: Attributes, prefix: string): unknown[] | undefined {
  const messages: Array<Record<string, unknown>> = [];
  for (const [key, value] of Object.entries(attrs)) {
    if (!key.startsWith(prefix)) continue;
    const match = /^(\d{1,5})\.message\.(role|content|tool_call_id|tool_calls\.(\d{1,5})\.tool_call\.(id|function\.name|function\.arguments))$/
      .exec(key.slice(prefix.length));
    if (!match) continue;
    const message = (messages[Number(match[1])] ??= {});
    if (match[3] === undefined) {
      message[match[2]!] = value;
      continue;
    }
    const calls = (message["tool_calls"] ??= []) as Array<Record<string, unknown>>;
    const call = (calls[Number(match[3])] ??= { type: "function", function: {} });
    if (match[4] === "id") call["id"] = value;
    else (call["function"] as Record<string, unknown>)[match[4]!.slice("function.".length)] = value;
  }
  const found = messages.filter(Boolean);
  return found.length ? found : undefined;
}

const MESSAGE_DATA_RE = /"(?:role|messages|generations|tool_calls|content|choices|candidates|output)"\s*:/;

function modelMessages(attrs: Attributes, value: unknown, prefix: string): unknown {
  // Prefer the recorded payload. LlamaIndex and others record only object reprs there.
  if (value !== undefined && (typeof value !== "string" || MESSAGE_DATA_RE.test(value))) return value;
  return flattenedMessages(attrs, prefix) ?? value;
}

function aiSdkResponse(attrs: Attributes): unknown {
  const calls = parseDataText(attrs["ai.response.toolCalls"]);
  const body = firstPresent(attrs, ["ai.response.text", "ai.response.object"]);
  if (!Array.isArray(calls)) return body;
  return [{
    role: "assistant",
    parts: [
      ...(body === undefined ? [] : [{ type: "text", content: body }]),
      ...calls.filter(isRecord).map(call => ({
        type: "tool_call", id: call["toolCallId"], name: call["toolName"], arguments: call["input"] ?? call["args"],
      })),
    ],
  }];
}

/** Picks the attributes that hold a span's input and output. */
export function spanPayloads(type: SpanType, attrs: Attributes): { input: unknown; output: unknown } {
  const parameters = attrs["tool.parameters"];
  const input = firstPresent(attrs, ["gen_ai.tool.call.arguments", "ai.toolCall.args", "ai.toolCall.input", "tool.arguments"]) ??
    (parameters !== undefined && !isJsonSchema(parameters) ? parameters : undefined) ??
    firstPresent(attrs, [
      "gen_ai.input.messages", "ai.prompt.messages", "langfuse.observation.input", "input.value", "ai.prompt",
      "traceloop.entity.input", "gen_ai.task.input", "gen_ai.prompt",
    ]);
  const output = firstPresent(attrs, [
    "gen_ai.tool.call.result", "ai.toolCall.result", "ai.toolCall.output", "gen_ai.output.messages", "langfuse.observation.output", "output.value",
  ]) ?? aiSdkResponse(attrs) ?? firstPresent(attrs, ["traceloop.entity.output", "gen_ai.task.output", "gen_ai.completion"]);
  if (type !== "GENERATION") return { input: input ?? null, output: output ?? null };
  return {
    input: modelMessages(attrs, input, "llm.input_messages.") ?? null,
    output: modelMessages(attrs, output, "llm.output_messages.") ?? null,
  };
}

/** LlamaIndex's ToolCallResult event: the request and the result in one record. */
function llamaIndexToolCall(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) && isRecord(value["tool_kwargs"]) && "tool_id" in value && "tool_output" in value ? value : undefined;
}

/** The payload of a LangChain ToolMessage in any of the ways LangChain, LangSmith and Langfuse write it. */
function langChainToolMessage(value: unknown, wrappers = 2): { content: unknown; callId?: string; isError: boolean } | undefined {
  if (!isRecord(value)) return undefined;
  const constructor = value["lc"] === 1 && isRecord(value["kwargs"]) ? value["kwargs"] : undefined;
  const isTool = constructor
    ? Array.isArray(value["id"]) && value["id"].at(-1) === "ToolMessage"
    : value["type"] === "tool";
  const message = constructor ?? (isRecord(value["data"]) ? value["data"] : value);
  if (isTool && "content" in message && "tool_call_id" in message) {
    return {
      content: message["content"],
      ...(typeof message["tool_call_id"] === "string" ? { callId: message["tool_call_id"] } : {}),
      isError: message["status"] === "error",
    };
  }
  return wrappers > 0 && Object.keys(value).every(key => key === "output" || key === "kwargs")
    ? langChainToolMessage(value["output"], wrappers - 1) : undefined;
}

/** Removes the framework's wrapper from recorded tool arguments. Unknown shapes are returned unchanged. */
export function unwrapToolInput(value: unknown): unknown {
  if (!isRecord(value)) return value;
  // OpenLLMetry for LangChain: { input_str, inputs, metadata, ... }
  if ("input_str" in value && isRecord(value["inputs"])) return value["inputs"];
  const keys = Object.keys(value);
  // LlamaIndex and Langfuse @observe: { args: [], kwargs: { ... } }
  if (isRecord(value["kwargs"]) && keys.every(key => key === "args" || key === "kwargs") &&
      (value["args"] === undefined || (Array.isArray(value["args"]) && value["args"].length === 0))) {
    return value["kwargs"];
  }
  // LangSmith: string input that is itself the argument object, as text.
  if (keys.length === 1 && typeof value["input"] === "string") {
    const parsed = parseDataText(value["input"]);
    if (isRecord(parsed)) return parsed;
  }
  return value;
}

/** Removes the framework's wrapper from a recorded tool result. Unknown shapes are returned unchanged. */
export function unwrapToolOutput(value: unknown): { value: unknown; isError: boolean } {
  const message = langChainToolMessage(value);
  if (message) return { value: parseDataText(message.content), isError: message.isError };
  if (!isRecord(value)) return { value, isError: false };
  const result = llamaIndexToolCall(value)?.["tool_output"] ?? value;
  if (isRecord(result) && "raw_output" in result && "raw_input" in result && "tool_name" in result) {
    return { value: parseDataText(result["raw_output"]), isError: result["is_error"] === true };
  }
  // OpenLLMetry's LangChain callback adds its own display settings: { output, kwargs: { name, color, ... } }
  if (isRecord(value["output"]) && isRecord(value["kwargs"]) && typeof value["kwargs"]["name"] === "string" && Object.keys(value).length === 2) {
    return { value: value["output"], isError: false };
  }
  // LangSmith wraps any result that is not an object: { output: "..." }
  if (typeof value["output"] === "string" && Object.keys(value).length === 1) {
    const parsed = parseDataText(value["output"]);
    if (typeof parsed !== "string") return { value: parsed, isError: false };
  }
  return { value, isError: false };
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

const LANGCHAIN_ROLES: Record<string, string> = {
  ai: "assistant", AIMessageChunk: "assistant", human: "user", system: "system", tool: "tool",
};

/** Turns a LangChain or Vercel AI SDK message into the shape used by the model APIs. */
function canonicalMessage(value: unknown): unknown {
  if (!isRecord(value)) return value;
  let message = value;
  let kind = text(value["type"]);
  if (value["lc"] === 1 && isRecord(value["kwargs"])) {
    message = value["kwargs"];
    const className = Array.isArray(value["id"]) ? text(value["id"].at(-1)) : "";
    kind = text(message["type"]) || className.replace(/Message(?:Chunk)?$/, "").toLowerCase();
  } else if (isRecord(value["data"]) && kind in LANGCHAIN_ROLES) {
    message = value["data"];
  }
  const role = LANGCHAIN_ROLES[kind];
  if (role && message["role"] === undefined && "content" in message) message = { ...message, role };

  const calls = message["tool_calls"];
  if (Array.isArray(calls) && calls.some(call => isRecord(call) && !call["function"] && typeof call["name"] === "string")) {
    return {
      ...message,
      tool_calls: calls.map(call => isRecord(call) && !call["function"]
        ? { id: call["id"], type: "function", function: { name: call["name"], arguments: call["args"] } }
        : call),
    };
  }

  const content = message["content"];
  if (Array.isArray(content) && content.some(part => isRecord(part) && (part["type"] === "tool-call" || part["type"] === "tool-result"))) {
    return {
      role: message["role"],
      parts: content.filter(isRecord).map(part => {
        if (part["type"] === "tool-call") {
          return { type: "tool_call", id: part["toolCallId"], name: part["toolName"], arguments: part["input"] ?? part["args"] };
        }
        if (part["type"] !== "tool-result") return part;
        const output = part["output"] ?? part["result"];
        const typed = isRecord(output) && typeof output["type"] === "string" && "value" in output ? output : undefined;
        return {
          type: "tool_call_response",
          id: part["toolCallId"],
          response: typed ? typed["value"] : output,
          is_error: part["isError"] === true || text(typed?.["type"]).startsWith("error-"),
        };
      }),
    };
  }
  return message;
}

/** Messages may be nested one level, one list per prompt in a batch. */
export function canonicalMessages(values: unknown[]): unknown[] {
  return values.flatMap(value => Array.isArray(value) ? value.map(canonicalMessage) : [canonicalMessage(value)]);
}

/** LangChain's LLMResult: { generations: [[{ message }]] }. */
export function langChainGenerations(value: Record<string, unknown>): unknown[] | undefined {
  if (!Array.isArray(value["generations"])) return undefined;
  return value["generations"].flat().map(item =>
    isRecord(item) && item["message"] !== undefined ? canonicalMessage(item["message"]) : item);
}

// ---------------------------------------------------------------------------
// Calls the model asked for that are not tool calls, or never ran
// ---------------------------------------------------------------------------

/** Tools that only carry the agent's structured answer. PydanticAI lists them on each model request. */
export function outputToolNames(attrs: Attributes): string[] {
  const request = parseDataText(attrs["model_request_parameters"]);
  const tools = isRecord(request) ? request["output_tools"] : undefined;
  return Array.isArray(tools) ? tools.flatMap(tool => isRecord(tool) && typeof tool["name"] === "string" ? [tool["name"]] : []) : [];
}

/** The framework's own statement that it did not run a requested call, or only read an answer from it. */
export function saysNotExecuted(result: unknown): boolean {
  return typeof result === "string" && /^(?:Tool not executed - |Returning structured response: )/.test(result);
}

/**
 * Message history that a framework records on the agent span when the run ends. The last tool
 * messages appear only here, because no model call follows them.
 */
export function agentHistory(attrs: Attributes, output: unknown): unknown[] {
  const pydantic = parseDataText(attrs["pydantic_ai.all_messages"]);
  if (Array.isArray(pydantic)) return canonicalMessages(pydantic);
  // Too deep for JSON.stringify. The depth check that follows normalizing names the trace.
  if (exceedsNestingDepth(output)) return [];
  const marker = "Returning structured response: ";
  if (typeof output === "string" ? !output.includes(marker) : !JSON.stringify(output ?? null).includes(marker)) return [];
  const state = parseDataText(output);
  if (!isRecord(state)) return [];
  const messages = isRecord(state["outputs"]) ? state["outputs"]["messages"] : state["messages"];
  return Array.isArray(messages) ? canonicalMessages(messages) : [];
}
