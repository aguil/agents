import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export {
  ACCEPTANCE_CRITERIA_ARTIFACT_ID,
  ACCEPTANCE_CRITERIA_FORMAT_VERSION,
  type AcceptanceCriteriaArtifactContent,
  type AcceptanceCriteriaDocument,
  type AcceptanceCriterion,
  type AcceptanceCriterionCheck,
  CONFORMANCE_OUTCOME_KIND,
  CONFORMANCE_STATUSES,
  type ConformanceStatus,
  type ConformanceVerdict,
  type ParsedAcceptanceCriteria,
  parseAcceptanceCriteria,
  readAcceptanceCriteriaArtifact,
  readConformanceVerdict,
} from "./acceptance-criteria";
export {
  AGENTS_CODE_REVIEW_DIR,
  agentsCodeReviewDryRunRoot,
  agentsCodeReviewRunsRoot,
  LEGACY_AGENTS_CODE_REVIEW_DIR,
  legacyAgentsCodeReviewDryRunRoot,
  legacyAgentsCodeReviewRunsRoot,
} from "./agents-paths";

export type HarnessStatus = "passed" | "warnings" | "failed" | "error";
export type FindingSeverity = "critical" | "warning";
export type ValidationStatus = "verified" | "not_reproduced" | "not_run";
export const REVIEW_TRIAGE_TIERS = ["trivial", "lite", "full"] as const;

export type ReviewTriageTier = (typeof REVIEW_TRIAGE_TIERS)[number];

export function isReviewTriageTier(value: string): value is ReviewTriageTier {
  return (REVIEW_TRIAGE_TIERS as readonly string[]).includes(value);
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { readonly [key: string]: JsonValue };

export type JsonRecord = Readonly<Record<string, JsonValue>>;

export interface HarnessRunRequest {
  readonly runId: string;
  readonly harnessId: string;
  readonly workspacePath: string;
  readonly scratchpadPath: string;
  readonly contextBundlePath?: string;
  readonly strictMode?: boolean;
  readonly metadata?: Readonly<Record<string, string>>;
}

/**
 * One concrete evidentiary act behind a finding's validation (ADR 0019).
 *
 * The three kinds cover every case observed across the recorded review
 * history: naming files that were examined is by far the most common, running
 * a command is next, and citing a context-bundle artifact is the remainder.
 * `line` is optional because almost no finding carries one.
 */
export type ValidationEvidence =
  | {
      readonly kind: "command";
      readonly command: string;
      readonly exitCode?: number;
    }
  | { readonly kind: "source"; readonly file: string; readonly line?: number }
  | { readonly kind: "artifact"; readonly path: string };

export interface ValidationState {
  readonly status: ValidationStatus;
  readonly details: string;
  /**
   * Structured backing for `details`. Optional in the envelope so recordings
   * predating ADR 0019 still validate; a finding without it is published as
   * unsubstantiated rather than discarded.
   */
  readonly evidence?: readonly ValidationEvidence[];
}

export interface Finding {
  readonly id: string;
  readonly severity: FindingSeverity;
  readonly title: string;
  readonly description: string;
  readonly evidence: string;
  readonly sourceRole: string;
  readonly validation: ValidationState;
  readonly file?: string;
  readonly line?: number;
  /**
   * Set by the output pipeline when `validation.status` is not `verified`, or
   * when `validation.evidence` is absent or empty. Such findings are reported,
   * but excluded from run status (ADR 0019 §4). Triage does not read this: it
   * applies the same test to `validation`, queues the finding with a mark, and
   * leaves out only a `not_reproduced` one (ADR 0030).
   *
   * Derived state, not envelope input: the pipeline writes it on every finding
   * it classifies and clears any value that arrived with one, so an agent
   * cannot take its own evidenced finding out of the gate by setting it.
   */
  readonly unsubstantiated?: boolean;
}

/**
 * Generic per-role outcome. Harnesses define their own `kind` values and
 * carry domain fields in `data`, validated against the harness spec's
 * outcome schema. `Finding` is the code-review specialization; use
 * `findingToHarnessOutcome` / `harnessOutcomeToFinding` at the boundary.
 */
export interface HarnessOutcome {
  readonly id: string;
  readonly kind: string;
  readonly sourceRole: string;
  readonly title: string;
  readonly data: JsonRecord;
}

/** `kind` used for code-review findings represented as generic outcomes. */
export const FINDING_OUTCOME_KIND = "finding";

export function findingToHarnessOutcome(finding: Finding): HarnessOutcome {
  const { id, title, sourceRole, ...rest } = finding;
  return {
    id,
    kind: FINDING_OUTCOME_KIND,
    sourceRole,
    title,
    data: rest as unknown as JsonRecord,
  };
}

export function isFindingOutcome(outcome: HarnessOutcome): boolean {
  return (
    outcome.kind === FINDING_OUTCOME_KIND &&
    typeof outcome.data.severity === "string" &&
    typeof outcome.data.description === "string" &&
    typeof outcome.data.evidence === "string" &&
    typeof outcome.data.validation === "object" &&
    outcome.data.validation !== null
  );
}

export function harnessOutcomeToFinding(
  outcome: HarnessOutcome,
): Finding | undefined {
  if (!isFindingOutcome(outcome)) {
    return undefined;
  }
  return {
    id: outcome.id,
    title: outcome.title,
    sourceRole: outcome.sourceRole,
    ...(outcome.data as unknown as Omit<
      Finding,
      "id" | "title" | "sourceRole"
    >),
  };
}

export interface HarnessRunResult {
  readonly runId: string;
  readonly status: HarnessStatus;
  readonly findings: readonly Finding[];
  /**
   * Generic outcomes for non-code-review harnesses. Optional during the
   * migration window; code-review continues to populate `findings`.
   */
  readonly outcomes?: readonly HarnessOutcome[];
  readonly artifacts: readonly string[];
  readonly metadata?: Readonly<Record<string, string>>;
}

export type AgentEventType =
  | "started"
  | "stdout"
  | "stderr"
  | "tool"
  | "finding"
  | "outcome"
  | "completed"
  | "error"
  | "warning";

/**
 * Why a line of role output was not accepted (JC-8, #238): an invalid finding
 * or outcome envelope, or a JSON object that matches no envelope but carries a
 * declared output schema's required fields.
 */
export type UnacceptedLineReason =
  | "invalid_finding"
  | "invalid_outcome"
  | "schema_shaped_json";

/**
 * `data` of a `warning` event for an unaccepted line. The run continues and
 * records it; under `--strict` it fails the role (JC-3, JC-5).
 */
export interface UnacceptedLineWarning {
  readonly kind: "unaccepted_line";
  readonly reason: UnacceptedLineReason;
  /** The line as the role emitted it; for a nested line, the inner text line. */
  readonly line: string;
  /** True when the line was found inside an agent stream record's text. */
  readonly nested: boolean;
  readonly errors?: readonly string[];
  /** For `schema_shaped_json`, the declared outcome kind whose fields it carries. */
  readonly schemaKind?: string;
}

export function isUnacceptedLineWarning(
  data: unknown,
): data is UnacceptedLineWarning {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { readonly kind?: unknown }).kind === "unaccepted_line" &&
    typeof (data as { readonly reason?: unknown }).reason === "string" &&
    typeof (data as { readonly line?: unknown }).line === "string"
  );
}

/**
 * Keys that mark a JSON object as meant for a declared output schema: an
 * object carrying every one of them, outside any envelope, is unaccepted
 * output of that kind (JC-8).
 */
export interface OutputSchemaShape {
  readonly kind: string;
  readonly keys: readonly string[];
}

/** Structural guard for generic outcomes arriving as event data. */
export function isHarnessOutcome(value: unknown): value is HarnessOutcome {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<HarnessOutcome>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.kind === "string" &&
    candidate.kind.length > 0 &&
    typeof candidate.sourceRole === "string" &&
    candidate.sourceRole.length > 0 &&
    typeof candidate.title === "string" &&
    candidate.title.length > 0 &&
    typeof candidate.data === "object" &&
    candidate.data !== null &&
    !Array.isArray(candidate.data)
  );
}

export interface AgentEvent {
  readonly timestamp: string;
  readonly runId: string;
  readonly roleId: string;
  readonly type: AgentEventType;
  readonly message?: string;
  readonly data?: unknown;
}

export interface GitAwarePathResult {
  readonly gitAwarePath: string;
  readonly isJjWorkspace: boolean;
  readonly resolvedFromPointer: boolean;
  readonly warning?: string;
}

export function nowIso(date: Date = new Date()): string {
  return date.toISOString();
}

export function createRunId(prefix = "run", date: Date = new Date()): string {
  const timestamp = date
    .toISOString()
    .replaceAll(/[-:.TZ]/g, "")
    .slice(0, 14);
  const suffix = crypto.randomUUID().slice(0, 8);
  return `${prefix}-${timestamp}-${suffix}`;
}

export function createAgentEvent(
  input: Omit<AgentEvent, "timestamp"> & { readonly timestamp?: string },
): AgentEvent {
  return {
    timestamp: input.timestamp ?? nowIso(),
    runId: input.runId,
    roleId: input.roleId,
    type: input.type,
    message: input.message,
    data: input.data,
  };
}

export async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

export async function writeTextFile(
  path: string,
  content: string,
): Promise<string> {
  await ensureDirectory(dirname(path));
  await writeFile(path, content, "utf8");
  return path;
}

export async function writeJsonFile(
  path: string,
  value: unknown,
): Promise<string> {
  return writeTextFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readJsonFile<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

export async function resolveGitAwarePath(
  workspacePath: string,
): Promise<GitAwarePathResult> {
  const resolvedWorkspacePath = resolve(workspacePath);
  const gitPath = join(resolvedWorkspacePath, ".git");
  try {
    await access(gitPath);
    return {
      gitAwarePath: resolvedWorkspacePath,
      isJjWorkspace: false,
      resolvedFromPointer: false,
    };
  } catch {
    // Continue and check for a jj workspace pointer.
  }

  const jjRepoPointerPath = join(resolvedWorkspacePath, ".jj", "repo");
  let pointer: string;
  try {
    pointer = (await readFile(jjRepoPointerPath, "utf8")).trim();
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? String((error as { readonly code?: unknown }).code)
        : undefined;
    if (code === "ENOENT") {
      return {
        gitAwarePath: resolvedWorkspacePath,
        isJjWorkspace: false,
        resolvedFromPointer: false,
      };
    }
    return {
      gitAwarePath: resolvedWorkspacePath,
      isJjWorkspace: false,
      resolvedFromPointer: false,
      warning: `Warning: failed to read jj workspace pointer at ${jjRepoPointerPath}; using workspace path for git/gh commands.`,
    };
  }

  if (pointer.length === 0) {
    return {
      gitAwarePath: resolvedWorkspacePath,
      isJjWorkspace: true,
      resolvedFromPointer: false,
      warning: `Warning: jj workspace pointer at ${jjRepoPointerPath} is empty; using workspace path for git/gh commands.`,
    };
  }

  const canonicalJjRepoPath = resolve(dirname(jjRepoPointerPath), pointer);
  const canonicalRepoPath = dirname(dirname(canonicalJjRepoPath));
  const canonicalGitPath = join(canonicalRepoPath, ".git");
  try {
    await access(canonicalGitPath);
    return {
      gitAwarePath: canonicalRepoPath,
      isJjWorkspace: true,
      resolvedFromPointer: true,
    };
  } catch {
    return {
      gitAwarePath: resolvedWorkspacePath,
      isJjWorkspace: true,
      resolvedFromPointer: false,
      warning: `Warning: jj workspace pointer resolved to ${canonicalRepoPath}, but ${canonicalGitPath} was not found; using workspace path for git/gh commands.`,
    };
  }
}
