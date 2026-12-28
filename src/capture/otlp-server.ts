import { spawn, type StdioOptions } from "node:child_process";
import { constants as fsConstants, existsSync } from "node:fs";
import { lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { parseJson } from "../ingest/exact-json.js";
import { classifySpan, looksLikeToolSpan } from "../ingest/span-conventions.js";

export const DEFAULT_MAX_OTLP_PAYLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB
export const DEFAULT_MAX_OTLP_CAPTURE_BYTES = 100 * 1024 * 1024; // 100 MiB

const MAX_PROTO_DEPTH = 32;

export interface OtlpLoopbackReceiverOptions {
  outPath: string;
  overwrite?: boolean;
  /** Maximum compressed and decompressed HTTP request body size in bytes (default: 25 MiB). */
  maxPayloadBytes?: number;
  /** Maximum aggregate bytes written across all captured payloads (default: 100 MiB). */
  maxCaptureBytes?: number;
  /** Defer creating/truncating outPath until the first valid payload is written (path is still validated upfront). */
  lazyOpen?: boolean;
}

export interface OtlpCaptureStats {
  outPath: string;
  payloadsCaptured: number;
  rejectedRequests: number;
  writeErrors: number;
  bytesWritten: number;
  traceCount: number;
  spanCount: number;
  toolSpanCount: number;
}

export interface OtlpLoopbackReceiver {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly endpoint: string;
  readonly tracesEndpoint: string;
  readonly outPath: string;
  stats(): OtlpCaptureStats;
  close(): Promise<OtlpCaptureStats>;
}

export interface CaptureOtlpTracesOptions {
  outPath: string;
  command: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Also take the traces that the Langfuse SDKs send. */
  langfuse?: boolean;
  overwrite?: boolean;
  maxPayloadBytes?: number;
  maxCaptureBytes?: number;
  stdio?: StdioOptions;
}

export interface CaptureOtlpTracesResult extends OtlpCaptureStats {
  exitCode: number;
}

function errorCode(error: unknown): string {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validates `outPath` upfront without creating or truncating the file:
 * - Rejects empty paths and "-".
 * - Refuses symlinks (including dangling symlinks), directories, and non-regular files.
 * - Refuses existing files unless `overwrite: true`.
 */
async function validateSafeOutputPath(outPath: string, overwrite: boolean): Promise<string> {
  if (!outPath || !outPath.trim() || outPath === "-") {
    throw new Error('Invalid output path. Supply an explicit local file path (not "-").');
  }

  const resolvedPath = path.resolve(outPath);

  let existing: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    existing = await lstat(resolvedPath);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") {
      throw new Error("Could not inspect output path. Check directory permissions and try again.");
    }
  }

  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error("Refusing to write through a symbolic link. Choose a regular local file path.");
    }
    if (existing.isDirectory()) {
      throw new Error("Output path is a directory, not a file.");
    }
    if (!existing.isFile()) {
      throw new Error("Output path must be a regular local file.");
    }
    if (!overwrite) {
      throw new Error("Output file already exists. Pass --force (or overwrite: true) to replace it.");
    }
  }

  return resolvedPath;
}

/**
 * Safely opens a local output file for private (`0o600`) writing:
 * - Refuses symlinks (including dangling symlinks) via `lstat` AND `O_NOFOLLOW`.
 * - Refuses overwriting an existing file unless `overwrite: true`.
 * - Enforces `0o600` permissions via `fchmod`.
 */
async function openSafeOutputFile(outPath: string, overwrite: boolean): Promise<{
  resolvedPath: string;
  handle: FileHandle;
}> {
  const resolvedPath = await validateSafeOutputPath(outPath, overwrite);
  const parentDir = path.dirname(resolvedPath);
  if (parentDir && parentDir !== ".") {
    await mkdir(parentDir, { recursive: true });
  }

  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const flags = overwrite
    ? fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | noFollow
    : fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow;

  let handle: FileHandle;
  try {
    handle = await open(resolvedPath, flags, 0o600);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ELOOP") {
      throw new Error("Refusing to write through a symbolic link. Choose a regular local file path.");
    }
    if (code === "EEXIST") {
      throw new Error("Output file already exists. Pass --force (or overwrite: true) to replace it.");
    }
    if (code === "EISDIR") {
      throw new Error("Output path is a directory, not a file.");
    }
    if (code === "EACCES" || code === "EROFS") {
      throw new Error("Cannot write output file (permission denied or read-only filesystem).");
    }
    throw new Error("Could not open output file for writing.");
  }

  try {
    await handle.chmod(0o600);
  } catch {
    // Non-POSIX filesystems may ignore chmod; open mode already requested 0o600.
  }

  return { resolvedPath, handle };
}

/* ── Zero-dependency wire-format OTLP Protobuf decoder (ExportTraceServiceRequest) ── */

class ProtoReader {
  private pos = 0;

  constructor(
    private readonly buf: Buffer,
    private readonly end: number = buf.length,
  ) {}

  eof(): boolean {
    return this.pos >= this.end;
  }

  readVarintBigInt(): bigint {
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) {
        throw new Error("Truncated protobuf varint.");
      }
      const byte = this.buf[this.pos++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result;
      }
      shift += 7n;
    }
    throw new Error("Protobuf varint exceeds 64 bits.");
  }

  readVarintNumber(): number {
    const v = this.readVarintBigInt();
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error("Protobuf varint exceeds safe integer range.");
    }
    return Number(v);
  }

  readTag(): { fieldNumber: number; wireType: number } {
    const tag = this.readVarintBigInt();
    const wireType = Number(tag & 7n);
    const fieldNumber = Number(tag >> 3n);
    if (fieldNumber <= 0 || !Number.isSafeInteger(fieldNumber)) {
      throw new Error("Invalid protobuf field number.");
    }
    return { fieldNumber, wireType };
  }

  readBytesSlice(): Buffer {
    const len = this.readVarintNumber();
    if (len < 0 || this.pos + len > this.end) {
      throw new Error("Truncated protobuf length-delimited field.");
    }
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  readString(): string {
    return this.readBytesSlice().toString("utf8");
  }

  readFixed64UIntString(): string {
    if (this.pos + 8 > this.end) {
      throw new Error("Truncated protobuf fixed64 field.");
    }
    const val = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    return val.toString();
  }

  readDouble(): number {
    if (this.pos + 8 > this.end) {
      throw new Error("Truncated protobuf double field.");
    }
    const val = this.buf.readDoubleLE(this.pos);
    this.pos += 8;
    return val;
  }

  skipField(wireType: number): void {
    switch (wireType) {
      case 0:
        this.readVarintBigInt();
        return;
      case 1:
        if (this.pos + 8 > this.end) throw new Error("Truncated protobuf 64-bit field.");
        this.pos += 8;
        return;
      case 2: {
        const len = this.readVarintNumber();
        if (len < 0 || this.pos + len > this.end) {
          throw new Error("Truncated protobuf length-delimited field.");
        }
        this.pos += len;
        return;
      }
      case 5:
        if (this.pos + 4 > this.end) throw new Error("Truncated protobuf 32-bit field.");
        this.pos += 4;
        return;
      default:
        throw new Error(`Unsupported protobuf wire type ${wireType}.`);
    }
  }
}

function decodeAnyValue(buf: Buffer, depth: number): Record<string, unknown> {
  if (depth > MAX_PROTO_DEPTH) {
    throw new Error("Protobuf AnyValue nesting depth exceeded.");
  }
  const reader = new ProtoReader(buf);
  let value: Record<string, unknown> = {};
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      value = { stringValue: reader.readString() };
    } else if (fieldNumber === 2 && wireType === 0) {
      value = { boolValue: reader.readVarintBigInt() !== 0n };
    } else if (fieldNumber === 3 && wireType === 0) {
      value = { intValue: BigInt.asIntN(64, reader.readVarintBigInt()).toString() };
    } else if (fieldNumber === 4 && wireType === 1) {
      value = { doubleValue: reader.readDouble() };
    } else if (fieldNumber === 5 && wireType === 2) {
      value = { arrayValue: decodeArrayValue(reader.readBytesSlice(), depth + 1) };
    } else if (fieldNumber === 6 && wireType === 2) {
      value = { kvlistValue: decodeKeyValueList(reader.readBytesSlice(), depth + 1) };
    } else if (fieldNumber === 7 && wireType === 2) {
      value = { bytesValue: reader.readBytesSlice().toString("base64") };
    } else {
      reader.skipField(wireType);
    }
  }
  return value;
}

function decodeArrayValue(buf: Buffer, depth: number): { values: Array<Record<string, unknown>> } {
  if (depth > MAX_PROTO_DEPTH) {
    throw new Error("Protobuf ArrayValue nesting depth exceeded.");
  }
  const reader = new ProtoReader(buf);
  const values: Array<Record<string, unknown>> = [];
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      values.push(decodeAnyValue(reader.readBytesSlice(), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }
  return { values };
}

function decodeKeyValue(buf: Buffer, depth: number): { key: string; value: Record<string, unknown> } {
  const reader = new ProtoReader(buf);
  let key = "";
  let value: Record<string, unknown> = {};
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      key = reader.readString();
    } else if (fieldNumber === 2 && wireType === 2) {
      value = decodeAnyValue(reader.readBytesSlice(), depth + 1);
    } else {
      reader.skipField(wireType);
    }
  }
  return { key, value };
}

function decodeKeyValueList(
  buf: Buffer,
  depth: number,
): { values: Array<{ key: string; value: Record<string, unknown> }> } {
  if (depth > MAX_PROTO_DEPTH) {
    throw new Error("Protobuf KeyValueList nesting depth exceeded.");
  }
  const reader = new ProtoReader(buf);
  const values: Array<{ key: string; value: Record<string, unknown> }> = [];
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      values.push(decodeKeyValue(reader.readBytesSlice(), depth + 1));
    } else {
      reader.skipField(wireType);
    }
  }
  return { values };
}

function decodeResource(buf: Buffer): Record<string, unknown> {
  const reader = new ProtoReader(buf);
  const attributes: Array<{ key: string; value: Record<string, unknown> }> = [];
  let droppedAttributesCount: number | undefined;
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      attributes.push(decodeKeyValue(reader.readBytesSlice(), 0));
    } else if (fieldNumber === 2 && wireType === 0) {
      droppedAttributesCount = reader.readVarintNumber();
    } else {
      reader.skipField(wireType);
    }
  }
  return {
    attributes,
    ...(droppedAttributesCount !== undefined ? { droppedAttributesCount } : {}),
  };
}

function decodeInstrumentationScope(buf: Buffer): Record<string, unknown> {
  const reader = new ProtoReader(buf);
  let name = "";
  let version = "";
  const attributes: Array<{ key: string; value: Record<string, unknown> }> = [];
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      name = reader.readString();
    } else if (fieldNumber === 2 && wireType === 2) {
      version = reader.readString();
    } else if (fieldNumber === 3 && wireType === 2) {
      attributes.push(decodeKeyValue(reader.readBytesSlice(), 0));
    } else {
      reader.skipField(wireType);
    }
  }
  return {
    ...(name ? { name } : {}),
    ...(version ? { version } : {}),
    ...(attributes.length > 0 ? { attributes } : {}),
  };
}

function decodeSpanStatus(buf: Buffer): Record<string, unknown> {
  const reader = new ProtoReader(buf);
  let message: string | undefined;
  let code: number | undefined;
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 2 && wireType === 2) {
      message = reader.readString();
    } else if (fieldNumber === 3 && wireType === 0) {
      code = reader.readVarintNumber();
    } else {
      reader.skipField(wireType);
    }
  }
  return {
    ...(code !== undefined ? { code } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function decodeSpan(buf: Buffer): Record<string, unknown> {
  const reader = new ProtoReader(buf);
  let traceId = "";
  let spanId = "";
  let traceState: string | undefined;
  let parentSpanId: string | undefined;
  let name = "";
  let kind: number | undefined;
  let startTimeUnixNano: string | undefined;
  let endTimeUnixNano: string | undefined;
  const attributes: Array<{ key: string; value: Record<string, unknown> }> = [];
  let status: Record<string, unknown> | undefined;

  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      traceId = reader.readBytesSlice().toString("hex");
    } else if (fieldNumber === 2 && wireType === 2) {
      spanId = reader.readBytesSlice().toString("hex");
    } else if (fieldNumber === 3 && wireType === 2) {
      traceState = reader.readString();
    } else if (fieldNumber === 4 && wireType === 2) {
      const hex = reader.readBytesSlice().toString("hex");
      if (hex) parentSpanId = hex;
    } else if (fieldNumber === 5 && wireType === 2) {
      name = reader.readString();
    } else if (fieldNumber === 6 && wireType === 0) {
      kind = reader.readVarintNumber();
    } else if (fieldNumber === 7 && wireType === 1) {
      startTimeUnixNano = reader.readFixed64UIntString();
    } else if (fieldNumber === 8 && wireType === 1) {
      endTimeUnixNano = reader.readFixed64UIntString();
    } else if (fieldNumber === 9 && wireType === 2) {
      attributes.push(decodeKeyValue(reader.readBytesSlice(), 0));
    } else if (fieldNumber === 15 && wireType === 2) {
      status = decodeSpanStatus(reader.readBytesSlice());
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    traceId,
    spanId,
    ...(traceState ? { traceState } : {}),
    ...(parentSpanId ? { parentSpanId } : {}),
    name,
    ...(kind !== undefined ? { kind } : {}),
    ...(startTimeUnixNano !== undefined ? { startTimeUnixNano } : {}),
    ...(endTimeUnixNano !== undefined ? { endTimeUnixNano } : {}),
    ...(attributes.length > 0 ? { attributes } : {}),
    ...(status ? { status } : {}),
  };
}

function decodeScopeSpans(buf: Buffer): Record<string, unknown> {
  const reader = new ProtoReader(buf);
  let scope: Record<string, unknown> | undefined;
  const spans: Array<Record<string, unknown>> = [];
  let schemaUrl: string | undefined;

  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      scope = decodeInstrumentationScope(reader.readBytesSlice());
    } else if (fieldNumber === 2 && wireType === 2) {
      spans.push(decodeSpan(reader.readBytesSlice()));
    } else if (fieldNumber === 3 && wireType === 2) {
      schemaUrl = reader.readString();
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(scope ? { scope } : {}),
    spans,
    ...(schemaUrl ? { schemaUrl } : {}),
  };
}

function decodeResourceSpans(buf: Buffer): Record<string, unknown> {
  const reader = new ProtoReader(buf);
  let resource: Record<string, unknown> | undefined;
  const scopeSpans: Array<Record<string, unknown>> = [];
  let schemaUrl: string | undefined;

  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      resource = decodeResource(reader.readBytesSlice());
    } else if (fieldNumber === 2 && wireType === 2) {
      scopeSpans.push(decodeScopeSpans(reader.readBytesSlice()));
    } else if (fieldNumber === 3 && wireType === 2) {
      schemaUrl = reader.readString();
    } else {
      reader.skipField(wireType);
    }
  }

  return {
    ...(resource ? { resource } : {}),
    scopeSpans,
    ...(schemaUrl ? { schemaUrl } : {}),
  };
}

/**
 * Decodes a binary protobuf OTLP `ExportTraceServiceRequest` into standard OTLP JSON.
 */
export function decodeOtlpProtobufTraces(buf: Buffer): Record<string, unknown> {
  const reader = new ProtoReader(buf);
  const resourceSpans: Array<Record<string, unknown>> = [];
  while (!reader.eof()) {
    const { fieldNumber, wireType } = reader.readTag();
    if (fieldNumber === 1 && wireType === 2) {
      resourceSpans.push(decodeResourceSpans(reader.readBytesSlice()));
    } else {
      reader.skipField(wireType);
    }
  }
  return { resourceSpans };
}

/**
 * Validates that an OTLP ExportTraceServiceRequest payload has valid arrays and
 * non-empty `traceId` and `spanId` strings on every span so strict ingestion never fails later.
 */
function validateOtlpPayload(parsed: unknown): string | null {
  if (!isPlainObject(parsed) || !Array.isArray(parsed["resourceSpans"])) {
    return "Invalid OTLP payload. Expected a JSON object containing a resourceSpans array.";
  }
  for (const rs of parsed["resourceSpans"]) {
    if (!isPlainObject(rs)) {
      return "Invalid OTLP payload. Each resourceSpans entry must be an object.";
    }
    const scopeSpans = rs["scopeSpans"];
    if (!Array.isArray(scopeSpans)) {
      return "Invalid OTLP payload. Each resourceSpans entry must include a scopeSpans array.";
    }
    for (const ss of scopeSpans) {
      if (!isPlainObject(ss)) {
        return "Invalid OTLP payload. Each scopeSpans entry must be an object.";
      }
      const spans = ss["spans"];
      if (!Array.isArray(spans)) {
        return "Invalid OTLP payload. Each scopeSpans entry must include a spans array.";
      }
      for (const sp of spans) {
        if (!isPlainObject(sp)) {
          return "Invalid OTLP payload. Each span must be an object.";
        }
        const traceId = sp["traceId"];
        const spanId = sp["spanId"];
        if (typeof traceId !== "string" || !traceId.trim() || typeof spanId !== "string" || !spanId.trim()) {
          return "Invalid OTLP span. Every span must include a non-empty string traceId and spanId.";
        }
      }
    }
  }
  return null;
}

function extractStringAttr(attrs: unknown, key: string): string | undefined {
  if (!Array.isArray(attrs)) return undefined;
  for (const attr of attrs) {
    if (!attr || typeof attr !== "object") continue;
    const a = attr as Record<string, unknown>;
    if (a["key"] !== key) continue;
    const val = a["value"];
    if (typeof val === "string") return val;
    if (val && typeof val === "object" && typeof (val as Record<string, unknown>)["stringValue"] === "string") {
      return (val as Record<string, unknown>)["stringValue"] as string;
    }
  }
  return undefined;
}

const SPAN_KIND_KEYS = [
  "gen_ai.operation.name", "langfuse.observation.type", "openinference.span.kind", "traceloop.span.kind", "langsmith.span.kind",
  "ai.operationId", "gen_ai.tool.name", "tool.name", "toolName", "ai.toolCall.name",
];

function isOtlpToolSpan(span: Record<string, unknown>): boolean {
  const attrs = Object.fromEntries(SPAN_KIND_KEYS.map(key => [key, extractStringAttr(span["attributes"], key)]));
  const name = typeof span["name"] === "string" ? span["name"] : "";
  const type = classifySpan(attrs, name);
  return type === "TOOL" || (type === "SPAN" && looksLikeToolSpan(attrs, name));
}

function tallyOtlpPayload(
  payload: Record<string, unknown>,
  seenTraceIds: Set<string>,
): { spanCount: number; toolSpanCount: number } {
  let spanCount = 0;
  let toolSpanCount = 0;
  const resourceSpans = payload["resourceSpans"];
  if (!Array.isArray(resourceSpans)) return { spanCount, toolSpanCount };

  for (const rs of resourceSpans) {
    if (!rs || typeof rs !== "object" || Array.isArray(rs)) continue;
    const scopeSpans = (rs as Record<string, unknown>)["scopeSpans"];
    if (!Array.isArray(scopeSpans)) continue;
    for (const ss of scopeSpans) {
      if (!ss || typeof ss !== "object" || Array.isArray(ss)) continue;
      const spans = (ss as Record<string, unknown>)["spans"];
      if (!Array.isArray(spans)) continue;
      for (const sp of spans) {
        if (!sp || typeof sp !== "object" || Array.isArray(sp)) continue;
        const spanObj = sp as Record<string, unknown>;
        spanCount++;
        if (typeof spanObj["traceId"] === "string" && spanObj["traceId"].trim()) {
          seenTraceIds.add(spanObj["traceId"].trim());
        }
        if (isOtlpToolSpan(spanObj)) {
          toolSpanCount++;
        }
      }
    }
  }
  return { spanCount, toolSpanCount };
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(text, "utf8")),
    ...extraHeaders,
  });
  res.end(text);
}

function sendProtobufOk(res: ServerResponse): void {
  if (res.writableEnded) return;
  res.writeHead(200, {
    "Content-Type": "application/x-protobuf",
    "Content-Length": "0",
  });
  res.end();
}

async function writeAllBytes(handle: FileHandle, buf: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
    if (bytesWritten <= 0) {
      throw new Error("Short write to output file.");
    }
    offset += bytesWritten;
  }
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const contentLengthHeader = req.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        const err = new Error("Payload too large");
        (err as { code?: string }).code = "PAYLOAD_TOO_LARGE";
        req.resume();
        reject(err);
        return;
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        const err = new Error("Payload too large");
        (err as { code?: string }).code = "PAYLOAD_TOO_LARGE";
        req.resume();
        fail(err);
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });

    req.on("aborted", () => {
      fail(new Error("Request aborted"));
    });

    req.on("error", (err) => {
      fail(err);
    });
  });
}

/**
 * Starts an offline loopback-only (`127.0.0.1`) OTLP HTTP/JSON and HTTP/protobuf trace receiver
 * on an ephemeral port and appends every valid `ExportTraceServiceRequest` payload as one OTLP
 * JSONL line to `outPath`.
 */
export async function startOtlpLoopbackReceiver(
  options: OtlpLoopbackReceiverOptions,
): Promise<OtlpLoopbackReceiver> {
  const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_OTLP_PAYLOAD_BYTES;
  if (!Number.isFinite(maxPayloadBytes) || maxPayloadBytes <= 0) {
    throw new Error("maxPayloadBytes must be a positive number.");
  }
  const maxCaptureBytes = options.maxCaptureBytes ?? DEFAULT_MAX_OTLP_CAPTURE_BYTES;
  if (!Number.isFinite(maxCaptureBytes) || maxCaptureBytes <= 0) {
    throw new Error("maxCaptureBytes must be a positive number.");
  }

  const overwrite = Boolean(options.overwrite);
  const lazyOpen = Boolean(options.lazyOpen);

  let resolvedPath: string;
  let handle: FileHandle | null = null;
  let openingPromise: Promise<FileHandle> | null = null;

  if (lazyOpen) {
    resolvedPath = await validateSafeOutputPath(options.outPath, overwrite);
  } else {
    const opened = await openSafeOutputFile(options.outPath, overwrite);
    resolvedPath = opened.resolvedPath;
    handle = opened.handle;
  }

  const ensureHandle = async (): Promise<FileHandle> => {
    if (handle) return handle;
    if (!openingPromise) {
      openingPromise = openSafeOutputFile(resolvedPath, overwrite)
        .then((opened) => {
          handle = opened.handle;
          return handle;
        })
        .catch((err) => {
          openingPromise = null;
          throw err;
        });
    }
    return openingPromise;
  };

  const seenTraceIds = new Set<string>();
  let payloadsCaptured = 0;
  let rejectedRequests = 0;
  let writeErrors = 0;
  let bytesWritten = 0;
  let spanCount = 0;
  let toolSpanCount = 0;
  let writeChain: Promise<void> = Promise.resolve();
  let inFlight = 0;
  let closing = false;
  let closePromise: Promise<OtlpCaptureStats> | null = null;
  let drainResolvers: Array<() => void> = [];

  const notifyDrainIfIdle = () => {
    if (inFlight === 0 && drainResolvers.length > 0) {
      const resolvers = drainResolvers;
      drainResolvers = [];
      for (const fn of resolvers) fn();
    }
  };

  const currentStats = (): OtlpCaptureStats => ({
    outPath: resolvedPath,
    payloadsCaptured,
    rejectedRequests,
    writeErrors,
    bytesWritten,
    traceCount: seenTraceIds.size,
    spanCount,
    toolSpanCount,
  });

  const rejectRequest = (
    res: ServerResponse,
    statusCode: number,
    message: string,
    extraHeaders?: Record<string, string>,
  ) => {
    rejectedRequests++;
    sendJson(res, statusCode, { error: message }, extraHeaders);
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (closing) {
      rejectRequest(res, 503, "OTLP receiver is shutting down.", { Connection: "close" });
      return;
    }

    // Browsers add Origin to every cross-site post. OTLP exporters never send it, so a request
    // with one comes from a web page that guessed the port and could add invented runs.
    if (req.headers.origin !== undefined) {
      req.resume();
      rejectRequest(res, 403, "Requests from web pages are not accepted. Send traces from an OTLP exporter.");
      return;
    }

    if (req.method !== "POST") {
      req.resume();
      rejectRequest(res, 405, "Method not allowed. Send OTLP traces via POST /v1/traces.", { Allow: "POST" });
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      req.resume();
      rejectRequest(res, 400, "Invalid request URL.");
      return;
    }

    if (!["/v1/traces", "/v1/traces/", "/", LANGFUSE_TRACES_PATH].includes(pathname)) {
      req.resume();
      rejectRequest(res, 404, "Not found. Post OTLP trace payloads to /v1/traces.");
      return;
    }

    const rawEncoding = String(req.headers["content-encoding"] ?? "")
      .trim()
      .toLowerCase();
    if (rawEncoding && rawEncoding !== "identity" && rawEncoding !== "gzip" && rawEncoding !== "x-gzip") {
      req.resume();
      rejectRequest(res, 400, "Unsupported Content-Encoding. Use identity or gzip.");
      return;
    }

    const rawContentType = String(req.headers["content-type"] ?? "")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    const isProtobuf =
      rawContentType === "application/x-protobuf" || rawContentType === "application/protobuf";

    let rawBody: Buffer;
    try {
      rawBody = await readRequestBody(req, maxPayloadBytes);
    } catch (err) {
      if (errorCode(err) === "PAYLOAD_TOO_LARGE") {
        rejectRequest(res, 413, "Payload exceeds maximum allowed size.", { Connection: "close" });
      } else {
        rejectRequest(res, 400, "Failed to read request body.");
      }
      return;
    }

    let bodyBytes: Buffer = rawBody;
    if (rawEncoding === "gzip" || rawEncoding === "x-gzip") {
      try {
        bodyBytes = gunzipSync(rawBody, { maxOutputLength: maxPayloadBytes });
      } catch (err) {
        if (errorCode(err) === "ERR_BUFFER_TOO_LARGE") {
          rejectRequest(res, 413, "Decompressed payload exceeds maximum allowed size.", { Connection: "close" });
        } else {
          rejectRequest(res, 400, "Invalid gzip-compressed payload.");
        }
        return;
      }
    }

    let parsed: unknown;
    if (isProtobuf) {
      try {
        parsed = decodeOtlpProtobufTraces(bodyBytes);
      } catch {
        rejectRequest(res, 400, "Invalid OTLP protobuf payload.");
        return;
      }
    } else {
      try {
        parsed = parseJson(bodyBytes.toString("utf8"));
      } catch {
        rejectRequest(res, 400, "Invalid JSON payload.");
        return;
      }
    }

    const validationError = validateOtlpPayload(parsed);
    if (validationError) {
      rejectRequest(res, 400, validationError);
      return;
    }

    const payloadObj = parsed as Record<string, unknown>;
    const lineBuf = Buffer.from(`${JSON.stringify(payloadObj)}\n`, "utf8");

    let exceededCaptureLimit = false;
    const appendTask = writeChain
      .catch(() => {})
      .then(async () => {
        if (bytesWritten + lineBuf.length > maxCaptureBytes) {
          exceededCaptureLimit = true;
          return;
        }
        const fh = await ensureHandle();
        await writeAllBytes(fh, lineBuf);
        bytesWritten += lineBuf.length;
      });
    writeChain = appendTask;

    try {
      await appendTask;
    } catch {
      writeErrors++;
      sendJson(res, 500, { error: "Failed to write captured OTLP payload." });
      return;
    }

    if (exceededCaptureLimit) {
      rejectRequest(res, 413, "Aggregate capture byte limit exceeded.", { Connection: "close" });
      return;
    }

    payloadsCaptured++;
    const counts = tallyOtlpPayload(payloadObj, seenTraceIds);
    spanCount += counts.spanCount;
    toolSpanCount += counts.toolSpanCount;

    if (isProtobuf) {
      sendProtobufOk(res);
    } else {
      sendJson(res, 200, {});
    }
  };

  const server: Server = createServer((req, res) => {
    inFlight++;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      inFlight = Math.max(0, inFlight - 1);
      if (closing) {
        server.closeIdleConnections();
      }
      notifyDrainIfIdle();
    };
    res.once("finish", finish);
    res.once("close", finish);

    void handleRequest(req, res).catch(() => {
      sendJson(res, 500, { error: "Internal OTLP receiver error." });
    });
  });

  // Bind strictly to IPv4 loopback (127.0.0.1) on an ephemeral port (0).
  const port = await new Promise<number>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Loopback OTLP receiver failed to obtain a TCP port."));
        return;
      }
      resolve(addr.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  }).catch(async (err) => {
    if (handle) await handle.close().catch(() => {});
    throw err;
  });

  const endpoint = `http://127.0.0.1:${port}`;
  const tracesEndpoint = `${endpoint}/v1/traces`;

  const close = (): Promise<OtlpCaptureStats> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closing = true;

      const serverClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      server.closeIdleConnections();

      if (inFlight > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            server.closeAllConnections();
            resolve();
          }, 5_000);
          timer.unref?.();
          drainResolvers.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }

      server.closeIdleConnections();
      await serverClosed;

      let closeErr: unknown = null;
      try {
        await writeChain;
      } catch {
        // Per-request write error was already tallied in writeErrors.
      }

      if (handle) {
        try {
          await handle.close();
        } catch (err) {
          writeErrors++;
          closeErr = err;
        } finally {
          handle = null;
        }
      }

      if (closeErr) {
        throw new Error("Failed to flush and close captured OTLP trace file.");
      }

      return currentStats();
    })();
    return closePromise;
  };

  return {
    host: "127.0.0.1",
    port,
    endpoint,
    tracesEndpoint,
    outPath: resolvedPath,
    stats: currentStats,
    close,
  };
}

function exitCodeFromSignal(signal: NodeJS.Signals | null): number {
  if (!signal) return 1;
  const sigNum = os.constants.signals[signal];
  return typeof sigNum === "number" ? 128 + sigNum : 1;
}

function resolveWindowsExecutable(cmd: string, env: NodeJS.ProcessEnv): {
  executable: string;
  isBatchShim: boolean;
} {
  if (process.platform !== "win32") {
    return { executable: cmd, isBatchShim: false };
  }
  const hasExt = /\.[a-z0-9]+$/i.test(path.basename(cmd));
  if (hasExt) {
    return { executable: cmd, isBatchShim: /\.(?:cmd|bat)$/i.test(cmd) };
  }
  if (cmd.includes("\\") || cmd.includes("/")) {
    if (existsSync(`${cmd}.exe`)) return { executable: `${cmd}.exe`, isBatchShim: false };
    if (existsSync(`${cmd}.cmd`)) return { executable: `${cmd}.cmd`, isBatchShim: true };
    if (existsSync(`${cmd}.bat`)) return { executable: `${cmd}.bat`, isBatchShim: true };
    return { executable: cmd, isBatchShim: false };
  }
  const pathEnv = env["PATH"] ?? env["Path"] ?? "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const exePath = path.join(dir, `${cmd}.exe`);
    if (existsSync(exePath)) return { executable: exePath, isBatchShim: false };
  }
  for (const dir of dirs) {
    const cmdPath = path.join(dir, `${cmd}.cmd`);
    if (existsSync(cmdPath)) return { executable: cmdPath, isBatchShim: true };
    const batPath = path.join(dir, `${cmd}.bat`);
    if (existsSync(batPath)) return { executable: batPath, isBatchShim: true };
  }
  return { executable: cmd, isBatchShim: false };
}

/** Where the Langfuse SDKs send traces, under their base URL. */
const LANGFUSE_TRACES_PATH = "/api/public/otel/v1/traces";

/** Points the Langfuse SDKs at the receiver. The keys are placeholders, so the real ones aren't used. */
function langfuseEnv(endpoint: string): Record<string, string> {
  return {
    LANGFUSE_BASE_URL: endpoint,
    LANGFUSE_BASEURL: endpoint,
    LANGFUSE_HOST: endpoint,
    LANGFUSE_PUBLIC_KEY: "pk-lf-unused",
    LANGFUSE_SECRET_KEY: "sk-lf-unused",
    // Tests often turn tracing off, and a sample would leave out runs.
    LANGFUSE_TRACING_ENABLED: "true",
    LANGFUSE_SAMPLE_RATE: "1",
  };
}

/**
 * Python and some other programs send every http request to the proxy in HTTP_PROXY, also one for this computer. The
 * traces would then leave it and never arrive here. Without a proxy nothing is set, because Python on macOS reads the
 * system's proxy only if no variable is there.
 */
function keepOffProxy(env: NodeJS.ProcessEnv): void {
  const names = Object.keys(env);
  if (!names.some(name => /^(?:http|all)_proxy$/i.test(name) && env[name])) return;
  // Which of the two spellings a program reads differs, so both get the same hosts. Windows has only one of them.
  const hosts = names.filter(name => /^no_proxy$/i.test(name)).flatMap(name => (env[name] ?? "").split(",")).map(host => host.trim()).filter(Boolean);
  const value = hosts.includes("*") ? "*" : [...new Set([...hosts, "127.0.0.1"])].join(",");
  env.NO_PROXY = value;
  env.no_proxy = value;
}

/** The command never ran. Carries the exit code a shell gives: 127 when it isn't there, 126 when it can't be run. */
export class CommandStartError extends Error {
  constructor(message: string, readonly exitCode: number) {
    super(message);
  }
}

/**
 * Starts a loopback OTLP HTTP/JSON + HTTP/protobuf receiver, runs `command` with standard OTel OTLP
 * env vars pointed at `127.0.0.1:<port>`, flushes all writes after the child exits, and preserves
 * the child's exit code.
 */
export async function captureOtlpTraces(
  options: CaptureOtlpTracesOptions,
): Promise<CaptureOtlpTracesResult> {
  if (!Array.isArray(options.command) || options.command.length === 0 || !options.command[0]?.trim()) {
    throw new Error("A command is required to capture OTLP traces.");
  }

  // Use lazyOpen so a typoed command never creates a 0-byte file or truncates an existing file with --force.
  const receiver = await startOtlpLoopbackReceiver({
    outPath: options.outPath,
    overwrite: options.overwrite,
    maxPayloadBytes: options.maxPayloadBytes,
    maxCaptureBytes: options.maxCaptureBytes,
    lazyOpen: true,
  });

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: receiver.tracesEndpoint,
    // Every OpenTelemetry SDK can send protobuf over HTTP. The Python SDK stops at "http/json".
    OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
    OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: "http/protobuf",
    ...(options.langfuse ? langfuseEnv(receiver.endpoint) : {}),
  };
  keepOffProxy(childEnv);

  const rawCommand = options.command[0]!;
  const resolvedWin = resolveWindowsExecutable(rawCommand, childEnv);
  if (resolvedWin.isBatchShim) {
    await receiver.close().catch(() => {});
    throw new Error(
      `Command "${rawCommand}" resolves to a Windows batch shim (${path.basename(resolvedWin.executable)}). ` +
        `Run it via "cmd /c ${rawCommand} ..." or invoke the underlying executable directly (for example "node ...").`,
    );
  }

  const stdio = options.stdio ?? "inherit";
  const sharedTtyGroup = Boolean(process.stdin.isTTY && stdio === "inherit");

  let exitCode = 1;
  try {
    exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(resolvedWin.executable, options.command.slice(1), {
        cwd: options.cwd,
        env: childEnv,
        stdio,
      });

      let sigintForwarded = false;
      let sigtermForwarded = false;

      // When sharing a foreground TTY, Ctrl-C already delivers SIGINT to the child's process group.
      // Only forward SIGINT when not sharing the TTY (and at most once) so double-SIGINT cannot abort flush.
      const handleSigint = () => {
        if (!sharedTtyGroup && !sigintForwarded) {
          sigintForwarded = true;
          child.kill("SIGINT");
        }
      };
      const handleSigterm = () => {
        if (!sigtermForwarded) {
          sigtermForwarded = true;
          child.kill("SIGTERM");
        }
      };
      process.on("SIGINT", handleSigint);
      process.on("SIGTERM", handleSigterm);

      const cleanupListeners = () => {
        process.off("SIGINT", handleSigint);
        process.off("SIGTERM", handleSigterm);
      };

      child.once("error", (err) => {
        cleanupListeners();
        const code = errorCode(err);
        if (code === "ENOENT") {
          const winHint =
            process.platform === "win32"
              ? ` On Windows, batch shims like "${rawCommand}.cmd" require running via "cmd /c ${rawCommand} ...".`
              : "";
          reject(
            new CommandStartError(
              `Command not found: "${rawCommand}". Check that it is installed and on PATH.${winHint}`,
              127,
            ),
          );
          return;
        }
        if (code === "EACCES") {
          reject(new CommandStartError(`Permission denied executing "${rawCommand}".`, 126));
          return;
        }
        if (code === "EINVAL" && process.platform === "win32") {
          reject(
            new Error(
              `Cannot execute "${rawCommand}" directly on Windows. Run batch shims via "cmd /c ${rawCommand} ...".`,
            ),
          );
          return;
        }
        reject(new Error(`Failed to execute command "${rawCommand}".`));
      });

      child.once("close", (code, signal) => {
        cleanupListeners();
        if (typeof code === "number") {
          resolve(code);
        } else {
          resolve(exitCodeFromSignal(signal));
        }
      });
    });
  } catch (err) {
    await receiver.close().catch(() => {});
    throw err;
  }

  const stats = await receiver.close();
  return {
    exitCode,
    ...stats,
  };
}
