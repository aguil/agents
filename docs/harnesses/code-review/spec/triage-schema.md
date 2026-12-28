# Triage Schema

Schemas for the output of `agents triage`. Defined in
`packages/triage/src/types.ts` and published as `@aguil/agents-triage`.

## Schema IDs

| Schema          | ID                                                    |
| --------------- | ----------------------------------------------------- |
| Triage envelope | `https://aguil.dev/schemas/agents/triage-envelope/v1` |

## `TriageEnvelopeV1`

Top-level document written to `triage-queue.json` (and optionally
`triage-queue.toon`) under `.agents-triage/<outputSlug>/`.

```typescript
interface TriageEnvelopeV1 {
  schemaId: "https://aguil.dev/schemas/agents/triage-envelope/v1";
  schemaVersion: 1;
  generatedAt: string; // ISO 8601
  workspacePath: string; // Absolute workspace path
  outputSlug: string; // Derived from producer + artifact fingerprint
  upstream?: {
    producer: string; // "code-review" | "pr-feedback"
    resultPath?: string; // Absolute path to ingress artifact
    upstreamRunId?: string; // Run ID from upstream harness result
    metadataSubset?: Record<string, string>;
  };
  items: TriageItemV1[];
  omitted?: TriageOmittedFindingV1[]; // Always present when producer is "code-review"
}
```

### Fields

| Field                     | Type                        | Description                                                                           |
| ------------------------- | --------------------------- | ------------------------------------------------------------------------------------- |
| `schemaId`                | `string`                    | Fixed schema URI for envelope version                                                 |
| `schemaVersion`           | `1`                         | Literal `1`; increment on breaking schema change                                      |
| `generatedAt`             | `string`                    | ISO 8601 timestamp when the envelope was written                                      |
| `workspacePath`           | `string`                    | Absolute path to the workspace root used during triage                                |
| `outputSlug`              | `string`                    | Stable directory name under `.agents-triage/`; encodes producer + ingress fingerprint |
| `upstream.producer`       | `string`                    | Which producer fed this envelope (`code-review` or `pr-feedback`)                     |
| `upstream.resultPath`     | `string?`                   | Absolute path to the ingress artifact                                                 |
| `upstream.upstreamRunId`  | `string?`                   | Run ID from the upstream harness result                                               |
| `upstream.metadataSubset` | `object?`                   | Key subset of upstream `result.json → metadata`                                       |
| `items`                   | `TriageItemV1[]`            | The queue: what someone has to clear                                                  |
| `omitted`                 | `TriageOmittedFindingV1[]?` | Code-review findings that are not in `items`, with the reason; may be empty           |

For a `code-review` envelope, `items.length + omitted.length` is the number of
findings in the `result.json` it was built from. A `pr-feedback` envelope has no
`omitted`. A code-review envelope with no `omitted` was written by an older CLI,
which left out every finding that `result.json` marks `unsubstantiated` and did
not say so.

## `TriageItemV1`

Individual finding within an envelope.

```typescript
interface TriageItemV1 {
  id: string;
  kind: string;
  severity: FindingSeverity; // "critical" | "high" | "medium" | "low" | "info"
  title: string;
  detail: string;
  anchors: TriageItemAnchor[];
  source: Record<string, string>;
}

interface TriageItemAnchor {
  path: string;
  line?: number;
}
```

### Fields

| Field      | Type                     | Description                                                          |
| ---------- | ------------------------ | -------------------------------------------------------------------- |
| `id`       | `string`                 | Stable unique identifier for the item within this envelope           |
| `kind`     | `string`                 | Item category (producer-defined, e.g. `finding`, `pr_review_thread`) |
| `severity` | `FindingSeverity`        | `critical`, `high`, `medium`, `low`, or `info`                       |
| `title`    | `string`                 | Short human-readable summary                                         |
| `detail`   | `string`                 | Full description of the issue                                        |
| `anchors`  | `TriageItemAnchor[]`     | File/line locations (may be empty)                                   |
| `source`   | `Record<string, string>` | Upstream provenance (e.g. role, thread ID, author)                   |

### `source` keys for `code-review`

| Key                | Description                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `producer`         | `code-review`                                                                                                      |
| `sourceRole`       | The reviewer role that reported the finding                                                                        |
| `validationStatus` | The finding's `validation.status`: `verified` or `not_run`. A `not_reproduced` finding is never an item            |
| `unsubstantiated`  | `"true"` when the finding is not `verified`, or is `verified` and cites no `validation.evidence`. Absent otherwise |

The finding's `validation` decides `unsubstantiated`, not the marker of the same
name in `result.json`, which older recordings do not have. A marked item is not
a tested defect, and it is still work: see
[Which code-review findings are queued](../../../guide/triage.md#which-code-review-findings-are-queued).

## `TriageOmittedFindingV1`

A code-review finding that triage left out of `items` (ADR 0030).

```typescript
interface TriageOmittedFindingV1 {
  id: string;
  title: string;
  severity: FindingSeverity;
  reason: "not_reproduced";
}
```

### Fields

| Field      | Type               | Description                                                                  |
| ---------- | ------------------ | ---------------------------------------------------------------------------- |
| `id`       | `string`           | The finding's `id` in `result.json`                                          |
| `title`    | `string`           | The finding's title                                                          |
| `severity` | `FindingSeverity`  | The finding's severity                                                       |
| `reason`   | `"not_reproduced"` | Why it was left out: the reviewer ran a check and the problem did not appear |

## Output files

| File                | Description                                                    |
| ------------------- | -------------------------------------------------------------- |
| `triage-queue.json` | JSON-serialized `TriageEnvelopeV1` (always written)            |
| `triage-queue.toon` | Toon-encoded envelope (optional; requires `@toon-format/toon`) |

Both files are written to `.agents-triage/<outputSlug>/` by default.

## Related

- [agents triage guide](../../../guide/triage.md) — usage and options
- [review-contract.md](review-contract.md) — upstream code-review schema
- [spec/events-catalog.md](events-catalog.md) — JSONL event catalog
