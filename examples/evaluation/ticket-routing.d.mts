import type { RawTraceBundle } from "../../src/ingest/normalizer.js";

export function ticketRoutingCases(): Record<"train" | "holdout" | "evaluation" | "before" | "repaired", RawTraceBundle[]>;
