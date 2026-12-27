import type { RawTraceBundle } from "../src/ingest/normalizer.js";

export function triageCases(): Record<"train" | "holdout" | "clean" | "wrong" | "stopped", RawTraceBundle[]>;
