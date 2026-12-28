import type { FindingSeverity } from "@aguil/agents-core";

export const TRIAGE_ENVELOPE_SCHEMA_ID =
  "https://aguil.dev/schemas/agents/triage-envelope/v1" as const;

export interface TriageItemAnchor {
  readonly path: string;
  readonly line?: number;
}

export interface TriageItemV1 {
  readonly id: string;
  readonly kind: string;
  readonly severity: FindingSeverity;
  readonly title: string;
  readonly detail: string;
  readonly anchors: readonly TriageItemAnchor[];
  readonly source: Readonly<Record<string, string>>;
}

/** A code-review finding that ingest left out of `items`, and why (ADR 0030). */
export interface TriageOmittedFindingV1 {
  readonly id: string;
  readonly title: string;
  readonly severity: FindingSeverity;
  readonly reason: "not_reproduced";
}

export interface TriageEnvelopeV1 {
  readonly schemaId: typeof TRIAGE_ENVELOPE_SCHEMA_ID;
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly workspacePath: string;
  readonly outputSlug: string;
  readonly upstream?: Readonly<{
    producer: string;
    resultPath?: string;
    upstreamRunId?: string;
    metadataSubset?: Readonly<Record<string, string>>;
  }>;
  readonly items: readonly TriageItemV1[];
  /**
   * Findings that are not in `items`. Every code-review envelope carries the
   * list, empty or not, so that `items` and `omitted` together account for
   * each finding in `result.json`. Absent from `pr-feedback` envelopes, and
   * from code-review envelopes written before ADR 0030.
   */
  readonly omitted?: readonly TriageOmittedFindingV1[];
}
