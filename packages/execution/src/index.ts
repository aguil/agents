import { appendFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  AgentEvent,
  Finding,
  HarnessOutcome,
  OutputSchemaShape,
  UnacceptedLineWarning,
} from "@aguil/agents-core";
import {
  createAgentEvent,
  ensureDirectory,
  isHarnessOutcome,
  writeJsonFile,
} from "@aguil/agents-core";

export interface AdapterCapabilities {
  readonly streaming: boolean;
  readonly structuredOutput: boolean;
  readonly readOnlyMode: boolean;
  readonly mcp: boolean;
  readonly cancellation: boolean;
}

/**
 * Which instructions an adapter appends after the role's own prompt (#211).
 * `code-review` is the reviewer envelope: read-only, findings only.
 * `harness-run` names the run's inputs and VCS, and gives no role, write or
 * output rule, so a harness role is told only what its harness says.
 */
export type PromptEnvelope = "code-review" | "harness-run";

export interface AgentRunRequest {
  readonly runId: string;
  readonly roleId: string;
  readonly prompt: string;
  readonly workspacePath: string;
  readonly contextBundlePath: string;
  readonly scratchpadPath: string;
  readonly timeoutMs: number;
  readonly allowedCommands: readonly string[];
  readonly metadata?: Readonly<Record<string, string>>;
  /**
   * The harness's declared output schemas, as the keys that mark a JSON
   * object as meant for one. An object carrying them outside any envelope is
   * reported as an unaccepted line rather than passed through as stdout (JC-8).
   */
  readonly outputSchemaShapes?: readonly OutputSchemaShape[];
  /**
   * The envelope the caller asks for. Absent means `code-review`, the
   * envelope every request got before the field existed.
   */
  readonly envelope?: PromptEnvelope;
  /**
   * Merged into the subprocess environment at spawn time. Per-role policy
   * enforcement identity travels here so hook processes spawned by the agent
   * CLI inherit it.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** When aborted, subprocess adapters terminate the child (SIGTERM then SIGKILL). */
  readonly signal?: AbortSignal;
}

export interface AgentRunResult {
  readonly status: "completed" | "failed" | "timed_out" | "cancelled";
  readonly findings: readonly Finding[];
  readonly artifacts: readonly string[];
}

export interface AgentAdapter {
  readonly name: string;
  capabilities(): AdapterCapabilities;
  run(request: AgentRunRequest): AsyncIterable<AgentEvent>;
}

export interface FindingValidationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

export function isFinding(value: unknown): value is Finding {
  return validateFinding(value).valid;
}

function coerceFindingShape(raw: Record<string, unknown>): Partial<Finding> {
  const o: Record<string, unknown> = { ...raw };

  // Derived pipeline state, never envelope input. Left alone, an agent could
  // set it on an evidenced finding and take that finding out of run status and
  // out of a posted review — a self-service version of the silent suppression
  // ADR 0019 exists to end. Triage reads the validation instead (ADR 0030 §2).
  // The classifier is the only writer.
  delete o.unsubstantiated;

  if (o.file === null || o.file === undefined) {
    delete o.file;
  } else if (typeof o.file === "string") {
    const t = o.file.trim();
    if (t.length === 0) {
      delete o.file;
    } else {
      o.file = t;
    }
  }

  if (o.line === null || o.line === undefined) {
    delete o.line;
  } else if (typeof o.line === "string") {
    const trimmed = o.line.trim();
    if (/^\d+$/.test(trimmed)) {
      o.line = Number.parseInt(trimmed, 10);
    }
  }

  return o as Partial<Finding>;
}

export function validateFinding(value: unknown): FindingValidationResult {
  const errors: string[] = [];
  if (typeof value !== "object" || value === null) {
    return { valid: false, errors: ["finding must be an object"] };
  }

  const candidate = coerceFindingShape(value as Record<string, unknown>);
  requireString(candidate.id, "id", errors);
  if (typeof candidate.id === "string" && candidate.id.includes("${")) {
    errors.push("id looks like an echoed prompt template");
  }
  if (candidate.severity !== "critical" && candidate.severity !== "warning") {
    errors.push("severity must be critical or warning");
  }
  requireString(candidate.title, "title", errors);
  requireString(candidate.description, "description", errors);
  requireString(candidate.evidence, "evidence", errors);
  requireString(candidate.sourceRole, "sourceRole", errors);

  if (candidate.file !== undefined) {
    if (typeof candidate.file !== "string") {
      errors.push("file must be a string when present");
    } else {
      requireString(candidate.file, "file", errors);
    }
  }
  if (
    candidate.line !== undefined &&
    (!Number.isInteger(candidate.line) || candidate.line < 1)
  ) {
    errors.push("line must be a positive integer when present");
  }

  if (
    typeof candidate.validation !== "object" ||
    candidate.validation === null
  ) {
    errors.push("validation must be an object");
  } else {
    const validation = candidate.validation as Partial<Finding["validation"]>;
    if (
      validation.status !== "verified" &&
      validation.status !== "not_reproduced" &&
      validation.status !== "not_run"
    ) {
      errors.push(
        "validation.status must be verified, not_reproduced, or not_run",
      );
    }
    requireString(validation.details, "validation.details", errors);
    validateEvidence(validation.evidence, errors);
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Structured evidence is optional (ADR 0019 §2) so that recordings predating
 * it still validate — but a present-and-malformed list is a protocol error,
 * same as any other bad envelope field. A finding that omits it is published
 * as unsubstantiated rather than rejected.
 */
function validateEvidence(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    errors.push("validation.evidence must be a list when present");
    return;
  }
  for (const [index, entry] of value.entries()) {
    const at = `validation.evidence[${index}]`;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      errors.push(`${at} must be an object`);
      continue;
    }
    const item = entry as Record<string, unknown>;
    switch (item.kind) {
      case "command":
        requireString(item.command, `${at}.command`, errors);
        if (
          item.exitCode !== undefined &&
          !Number.isInteger(item.exitCode as number)
        ) {
          errors.push(`${at}.exitCode must be an integer when present`);
        }
        break;
      case "source":
        requireString(item.file, `${at}.file`, errors);
        if (
          item.line !== undefined &&
          (!Number.isInteger(item.line as number) || (item.line as number) < 1)
        ) {
          errors.push(`${at}.line must be a positive integer when present`);
        }
        break;
      case "artifact":
        requireString(item.path, `${at}.path`, errors);
        break;
      default:
        errors.push(`${at}.kind must be command, source, or artifact`);
    }
  }
}

function requireString(value: unknown, field: string, errors: string[]): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    errors.push(`${field} must be a non-empty string`);
  }
}

export class FakeAgentAdapter implements AgentAdapter {
  readonly name = "fake";

  constructor(
    private readonly findingsByRole: Readonly<
      Record<string, readonly Finding[]>
    > = {},
  ) {}

  capabilities(): AdapterCapabilities {
    return {
      streaming: true,
      structuredOutput: true,
      readOnlyMode: true,
      mcp: false,
      cancellation: true,
    };
  }

  async *run(request: AgentRunRequest): AsyncIterable<AgentEvent> {
    yield createAgentEvent({
      runId: request.runId,
      roleId: request.roleId,
      type: "started",
      message: `${request.roleId} review started`,
    });

    for (const finding of this.findingsByRole[request.roleId] ?? []) {
      yield createAgentEvent({
        runId: request.runId,
        roleId: request.roleId,
        type: "finding",
        message: finding.title,
        data: finding,
      });
    }

    yield createAgentEvent({
      runId: request.runId,
      roleId: request.roleId,
      type: "completed",
      message: `${request.roleId} review completed`,
    });
  }
}

export interface ReplayAgentAdapterOptions {
  /**
   * Recorded run directory containing `roles/<roleId>/stdout.log` (the
   * layout `.agents-code-review/runs/<id>/` and harness scratchpads write).
   */
  readonly runDir: string;
}

/**
 * Replays a recorded agent run: each role's captured stdout is fed through
 * the same line normalization the live subprocess adapter uses, so every
 * downstream stage (envelope parsing, coercion, dedup, status) sees exactly
 * what it saw live. This is the deterministic side of differential testing
 * (#73 Tier 2): identical recorded inputs through two pipelines must yield
 * identical deterministic fields.
 *
 * A missing recording for a requested role is an error event (failed
 * role), not a silent skip — a corpus/config mismatch must fail loudly or
 * the differential comparison would quietly compare against nothing.
 */
export class ReplayAgentAdapter implements AgentAdapter {
  readonly name = "replay";

  constructor(private readonly options: ReplayAgentAdapterOptions) {}

  capabilities(): AdapterCapabilities {
    return {
      streaming: true,
      structuredOutput: true,
      readOnlyMode: true,
      mcp: false,
      cancellation: false,
    };
  }

  async *run(request: AgentRunRequest): AsyncIterable<AgentEvent> {
    const stdoutLogPath = join(
      this.options.runDir,
      "roles",
      request.roleId,
      "stdout.log",
    );
    const recording = Bun.file(stdoutLogPath);
    if (!(await recording.exists())) {
      yield createAgentEvent({
        runId: request.runId,
        roleId: request.roleId,
        type: "error",
        message: `replay: no recording for role "${request.roleId}"`,
        data: { reason: "recording_missing", stdoutLogPath },
      });
      return;
    }

    yield createAgentEvent({
      runId: request.runId,
      roleId: request.roleId,
      type: "started",
      message: `replay started ${request.roleId}`,
      data: { stdoutLogPath },
    });

    const text = await recording.text();
    for (const line of text.split(/\r?\n/)) {
      if (line.length === 0) {
        continue;
      }
      yield* normalizeAgentOutputLine(request, line);
    }

    yield createAgentEvent({
      runId: request.runId,
      roleId: request.roleId,
      type: "completed",
      message: `replay completed ${request.roleId}`,
      data: { stdoutLogPath },
    });
  }
}

export interface CommandSpec {
  readonly cmd: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface SubprocessAgentAdapterOptions {
  readonly name: string;
  readonly capabilities: AdapterCapabilities;
  buildCommand(request: AgentRunRequest, requestPath: string): CommandSpec;
  readonly heartbeatIntervalMs?: number;
  readonly idleWarningThresholdMs?: number;
}

export class SubprocessAgentAdapter implements AgentAdapter {
  readonly name: string;

  constructor(private readonly options: SubprocessAgentAdapterOptions) {
    this.name = options.name;
  }

  capabilities(): AdapterCapabilities {
    return this.options.capabilities;
  }

  async *run(request: AgentRunRequest): AsyncIterable<AgentEvent> {
    await ensureDirectory(request.scratchpadPath);
    const requestPath = join(
      request.scratchpadPath,
      `${request.roleId}.request.json`,
    );
    const stdoutLogPath = join(request.scratchpadPath, "stdout.log");
    const stderrLogPath = join(request.scratchpadPath, "stderr.log");
    await writeJsonFile(requestPath, request);

    yield createAgentEvent({
      runId: request.runId,
      roleId: request.roleId,
      type: "started",
      message: `${this.name} started ${request.roleId}`,
      data: { requestPath },
    });

    const command = this.options.buildCommand(request, requestPath);
    yield createAgentEvent({
      runId: request.runId,
      roleId: request.roleId,
      type: "tool",
      message: `${this.name} command prepared`,
      data: {
        kind: "command",
        phase: "before",
        cmd: command.cmd,
        cwd: command.cwd ?? request.workspacePath,
      },
    });
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn({
        cmd: [...command.cmd],
        cwd: command.cwd ?? request.workspacePath,
        stdin: "ignore",
        env: {
          ...Bun.env,
          ...request.env,
          ...command.env,
          AGENTS_REQUEST_PATH: requestPath,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (error) {
      yield createAgentEvent({
        runId: request.runId,
        roleId: request.roleId,
        type: "error",
        message: `${this.name} failed to start subprocess`,
        data: {
          reason: "spawn_failed",
          command: command.cmd,
          error: error instanceof Error ? error.message : String(error),
        },
      });
      return;
    }

    const queue = new AsyncEventQueue<AgentEvent>();
    let timedOut = false;
    let hardKillTimer: ReturnType<typeof setTimeout> | undefined;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let lastOutputTimestamp: string | undefined;
    const stdoutTail = createTailBuffer(25);
    const stderrTail = createTailBuffer(25);
    const startedAtMs = Date.now();

    let aborted = false;
    let abortHardKillTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      aborted = true;
      proc.kill("SIGTERM");
      abortHardKillTimer = setTimeout(() => proc.kill("SIGKILL"), 1_000);
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const timeoutTimer =
      request.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            proc.kill("SIGTERM");
            hardKillTimer = setTimeout(() => proc.kill("SIGKILL"), 1_000);
          }, request.timeoutMs)
        : undefined;

    const heartbeatInterval = this.options.heartbeatIntervalMs ?? 15_000;
    const idleWarningThresholdMs =
      this.options.idleWarningThresholdMs ?? 90_000;
    const heartbeatTimer = setInterval(() => {
      const elapsedMs = Date.now() - startedAtMs;
      const lastOutputMs =
        lastOutputTimestamp === undefined
          ? startedAtMs
          : Date.parse(lastOutputTimestamp);
      const idleDurationMs = Date.now() - lastOutputMs;
      const isIdle = idleDurationMs >= idleWarningThresholdMs;
      queue.push(
        createAgentEvent({
          runId: request.runId,
          roleId: request.roleId,
          type: "tool",
          message: isIdle
            ? `${this.name} idle warning (${Math.floor(idleDurationMs / 1000)}s without output)`
            : `${this.name} heartbeat`,
          data: {
            kind: isIdle ? "idle_warning" : "heartbeat",
            elapsedMs,
            stdoutBytes,
            stderrBytes,
            lastOutputTimestamp,
            ...(isIdle ? { idleDurationMs } : {}),
          },
        }),
      );
    }, heartbeatInterval);

    const stdoutWriter = new BatchedLogWriter(stdoutLogPath);
    const stderrWriter = new BatchedLogWriter(stderrLogPath);

    const stdoutDrainer = drainProcessStream(proc.stdout, async (line) => {
      stdoutBytes += Buffer.byteLength(line, "utf8") + 1;
      lastOutputTimestamp = new Date().toISOString();
      stdoutTail.push(line);
      await stdoutWriter.writeLine(line);
      for (const event of normalizeAgentOutputLine(request, line)) {
        queue.push(event);
      }
    });

    const stderrDrainer = drainProcessStream(proc.stderr, async (line) => {
      stderrBytes += Buffer.byteLength(line, "utf8") + 1;
      lastOutputTimestamp = new Date().toISOString();
      stderrTail.push(line);
      await stderrWriter.writeLine(line);
      queue.push(
        createAgentEvent({
          runId: request.runId,
          roleId: request.roleId,
          type: "stderr",
          message: line,
        }),
      );
    });

    let exitCode = 0;
    try {
      [exitCode] = await Promise.all([
        proc.exited,
        stdoutDrainer,
        stderrDrainer,
      ]);
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
      if (hardKillTimer !== undefined) {
        clearTimeout(hardKillTimer);
      }
      if (abortHardKillTimer !== undefined) {
        clearTimeout(abortHardKillTimer);
      }
      clearInterval(heartbeatTimer);
      await Promise.all([
        stdoutWriter.flushAndClose(),
        stderrWriter.flushAndClose(),
      ]);
    }

    if (aborted) {
      queue.push(
        createAgentEvent({
          runId: request.runId,
          roleId: request.roleId,
          type: "error",
          message: `${this.name} aborted`,
          data: {
            reason: "aborted",
            elapsedMs: Date.now() - startedAtMs,
            exitCode,
            command: command.cmd,
            cwd: command.cwd ?? request.workspacePath,
            stdoutBytes,
            stderrBytes,
            lastOutputTimestamp,
            stdoutTail: stdoutTail.values(),
            stderrTail: stderrTail.values(),
            stdoutLogPath,
            stderrLogPath,
          },
        }),
      );
      queue.close();
      for await (const event of queue) {
        yield event;
      }
      return;
    }

    if (timedOut) {
      queue.push(
        createAgentEvent({
          runId: request.runId,
          roleId: request.roleId,
          type: "error",
          message: `${this.name} timed out after ${request.timeoutMs}ms`,
          data: {
            reason: "timed_out",
            timeoutMs: request.timeoutMs,
            elapsedMs: Date.now() - startedAtMs,
            exitCode,
            command: command.cmd,
            cwd: command.cwd ?? request.workspacePath,
            stdoutBytes,
            stderrBytes,
            lastOutputTimestamp,
            stdoutTail: stdoutTail.values(),
            stderrTail: stderrTail.values(),
            stdoutLogPath,
            stderrLogPath,
          },
        }),
      );
      queue.close();
      for await (const event of queue) {
        yield event;
      }
      return;
    }

    if (exitCode === 0) {
      queue.push(
        createAgentEvent({
          runId: request.runId,
          roleId: request.roleId,
          type: "completed",
          message: `${this.name} completed ${request.roleId}`,
          data: {
            elapsedMs: Date.now() - startedAtMs,
            exitCode,
            command: command.cmd,
            cwd: command.cwd ?? request.workspacePath,
            stdoutBytes,
            stderrBytes,
            stdoutLogPath,
            stderrLogPath,
          },
        }),
      );
      queue.close();
      for await (const event of queue) {
        yield event;
      }
      return;
    }

    queue.push(
      createAgentEvent({
        runId: request.runId,
        roleId: request.roleId,
        type: "error",
        message: `${this.name} exited with code ${exitCode}`,
        data: {
          exitCode,
          elapsedMs: Date.now() - startedAtMs,
          command: command.cmd,
          cwd: command.cwd ?? request.workspacePath,
          stdoutBytes,
          stderrBytes,
          lastOutputTimestamp,
          stdoutTail: stdoutTail.values(),
          stderrTail: stderrTail.values(),
          stdoutLogPath,
          stderrLogPath,
        },
      }),
    );
    queue.close();
    for await (const event of queue) {
      yield event;
    }
  }
}

export interface CollectedAgentRun {
  readonly result: AgentRunResult;
  readonly events: readonly AgentEvent[];
}

export async function collectAgentRun(
  adapter: AgentAdapter,
  request: AgentRunRequest,
): Promise<CollectedAgentRun> {
  const events: AgentEvent[] = [];
  const findings: Finding[] = [];
  let status: AgentRunResult["status"] = "completed";

  for await (const event of adapter.run(request)) {
    events.push(event);
    if (event.type === "finding" && isFinding(event.data)) {
      findings.push(event.data);
    }
    if (event.type === "error") {
      if (hasTimedOut(event.data)) {
        status = "timed_out";
      } else if (hasAborted(event.data)) {
        status = "cancelled";
      } else {
        status = "failed";
      }
    }
  }

  return {
    events,
    result: {
      status,
      findings,
      artifacts: [request.scratchpadPath],
    },
  };
}

export function normalizeAgentOutputLine(
  request: AgentRunRequest,
  line: string,
): readonly AgentEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    return [
      createAgentEvent({
        runId: request.runId,
        roleId: request.roleId,
        type: "stdout",
        message: line,
      }),
    ];
  }
  const shapes = request.outputSchemaShapes ?? [];

  const findingEnvelope = readFindingEnvelope(parsed);
  if (findingEnvelope !== undefined) {
    if (!findingEnvelope.validation.valid) {
      return [
        unacceptedLineEvent(request, "invalid finding envelope", {
          reason: "invalid_finding",
          line,
          nested: false,
          errors: findingEnvelope.validation.errors,
        }),
      ];
    }
    return [
      createAgentEvent({
        runId: request.runId,
        roleId: request.roleId,
        type: "finding",
        message: findingEnvelope.value.title,
        data: findingEnvelope.value,
      }),
    ];
  }
  const outcomeEnvelope = readOutcomeEnvelope(parsed);
  if (outcomeEnvelope !== undefined) {
    if ("invalid" in outcomeEnvelope) {
      return [
        unacceptedLineEvent(request, "invalid outcome envelope", {
          reason: "invalid_outcome",
          line,
          nested: false,
        }),
      ];
    }
    return [
      createAgentEvent({
        runId: request.runId,
        roleId: request.roleId,
        type: "outcome",
        message: outcomeEnvelope.value.title,
        data: outcomeEnvelope.value,
      }),
    ];
  }
  if (isAgentEventEnvelope(parsed)) {
    return [
      createAgentEvent({
        runId: parsed.runId ?? request.runId,
        roleId: parsed.roleId ?? request.roleId,
        type: parsed.type,
        message: parsed.message,
        data: parsed.data,
      }),
    ];
  }

  const nested = extractNestedEnvelopes(parsed, shapes);
  const nestedEvents = [
    ...nested.findings.map((envelope) => {
      if (!envelope.validation.valid) {
        return unacceptedLineEvent(request, "invalid nested finding envelope", {
          reason: "invalid_finding",
          line: envelope.line,
          nested: true,
          errors: envelope.validation.errors,
        });
      }
      return createAgentEvent({
        runId: request.runId,
        roleId: request.roleId,
        type: "finding",
        message: envelope.value.title,
        data: envelope.value,
      });
    }),
    ...nested.outcomes.map((envelope) => {
      if ("invalid" in envelope) {
        return unacceptedLineEvent(request, "invalid nested outcome envelope", {
          reason: "invalid_outcome",
          line: envelope.line,
          nested: true,
        });
      }
      return createAgentEvent({
        runId: request.runId,
        roleId: request.roleId,
        type: "outcome",
        message: envelope.value.title,
        data: envelope.value,
      });
    }),
    ...nested.schemaShaped.map((match) =>
      schemaShapedLineEvent(request, match.kind, match.line, true),
    ),
  ];
  if (nestedEvents.length > 0) {
    return nestedEvents;
  }

  // A stream record of the agent CLI's own (an assistant message, a result)
  // is not role output to match against schemas; its text was scanned above.
  if (!isAgentStreamRecord(parsed)) {
    const kind = schemaShapedKind(parsed, shapes);
    if (kind !== undefined) {
      return [schemaShapedLineEvent(request, kind, line, false)];
    }
  }

  return [
    createAgentEvent({
      runId: request.runId,
      roleId: request.roleId,
      type: "stdout",
      message: line,
      data: parsed,
    }),
  ];
}

function unacceptedLineEvent(
  request: AgentRunRequest,
  what: string,
  warning: Omit<UnacceptedLineWarning, "kind">,
): AgentEvent {
  const data: UnacceptedLineWarning = { kind: "unaccepted_line", ...warning };
  return createAgentEvent({
    runId: request.runId,
    roleId: request.roleId,
    type: "warning",
    message: `unaccepted output line: ${what}`,
    data,
  });
}

function schemaShapedLineEvent(
  request: AgentRunRequest,
  kind: string,
  line: string,
  nested: boolean,
): AgentEvent {
  return unacceptedLineEvent(
    request,
    `JSON with the ${kind} schema's fields, outside an envelope`,
    { reason: "schema_shaped_json", line, nested, schemaKind: kind },
  );
}

/**
 * The declared kind whose shape a bare JSON object carries in full, if any.
 * Arrays and scalars are never schema-shaped.
 */
function schemaShapedKind(
  value: unknown,
  shapes: readonly OutputSchemaShape[],
): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return shapes.find(
    (shape) =>
      shape.keys.length > 0 &&
      shape.keys.every((key) => Object.hasOwn(value, key)),
  )?.kind;
}

interface ParsedFindingEnvelope {
  readonly value: Finding;
  readonly validation: FindingValidationResult;
}

type Lined<T> = T & { readonly line: string };

function readFindingEnvelope(
  value: unknown,
): ParsedFindingEnvelope | undefined {
  if (typeof value !== "object" || value === null || !("finding" in value)) {
    return undefined;
  }
  const rawFinding = (value as { readonly finding?: unknown }).finding;
  if (typeof rawFinding !== "object" || rawFinding === null) {
    return undefined;
  }
  const coerced = coerceFindingShape(rawFinding as Record<string, unknown>);
  const validation = validateFinding(rawFinding);
  return { value: coerced as Finding, validation };
}

/**
 * Read a `{"outcome":{...}}` envelope into a validated HarnessOutcome.
 * Returns undefined for non-outcome values; returns an invalid marker when
 * the envelope key holds an object that is not a valid HarnessOutcome.
 * A scalar `outcome` (e.g. Claude Code's `hook_response` records carry
 * `"outcome":"success"`) is ordinary JSON, not a malformed envelope.
 */
function readOutcomeEnvelope(
  value: unknown,
): { readonly value: HarnessOutcome } | { readonly invalid: true } | undefined {
  if (typeof value !== "object" || value === null || !("outcome" in value)) {
    return undefined;
  }
  const rawOutcome = (value as { readonly outcome?: unknown }).outcome;
  if (typeof rawOutcome !== "object" || rawOutcome === null) {
    return undefined;
  }
  if (isHarnessOutcome(rawOutcome)) {
    return { value: rawOutcome };
  }
  return { invalid: true };
}

type NestedOutcome =
  | { readonly value: HarnessOutcome }
  | { readonly invalid: true };

interface NestedEnvelopes {
  readonly findings: readonly Lined<ParsedFindingEnvelope>[];
  readonly outcomes: readonly Lined<NestedOutcome>[];
  /** JSON object lines matching no envelope but carrying a declared shape. */
  readonly schemaShaped: readonly {
    readonly kind: string;
    readonly line: string;
  }[];
}

/**
 * Scan nested text candidates once for both finding and outcome envelopes.
 * Real subprocess agents (e.g. Cursor stream-json) embed envelopes inside an
 * assistant message's text rather than as standalone stdout lines, so the
 * top-level checks in normalizeAgentOutputLine are not enough on their own.
 * Tool I/O and non-agent records are skipped (see NON_AGENT_OUTPUT_TYPES).
 * Both envelope types share a single tree walk + line parse to avoid
 * scanning and JSON-parsing the same blob twice.
 */
function extractNestedEnvelopes(
  value: unknown,
  shapes: readonly OutputSchemaShape[],
): NestedEnvelopes {
  const findings: Lined<ParsedFindingEnvelope>[] = [];
  const outcomes: Lined<NestedOutcome>[] = [];
  const schemaShaped: { kind: string; line: string }[] = [];
  for (const text of extractTextCandidates(value)) {
    for (const line of text.split(/\r?\n/).filter(Boolean)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        // Non-JSON text inside an agent event is expected.
        continue;
      }
      const finding = readFindingEnvelope(parsed);
      if (finding !== undefined) {
        findings.push({ ...finding, line });
        continue;
      }
      const outcome = readOutcomeEnvelope(parsed);
      if (outcome !== undefined) {
        outcomes.push({ ...outcome, line });
        continue;
      }
      const kind = schemaShapedKind(parsed, shapes);
      if (kind !== undefined) {
        schemaShaped.push({ kind, line });
      }
    }
  }
  return { findings, outcomes, schemaShaped };
}

/**
 * Stream-event `type` values whose subtree is not the agent's own output:
 * tool calls and their results (Claude Code `tool_use`/`tool_result`,
 * Cursor `tool_call`, OpenCode `tool_use` events and `tool` parts), echoed
 * user turns, and CLI system records such as hook responses and Claude
 * Code's `rate_limit_event`. Files a role reads land in these, and must not
 * surface as that role's envelopes.
 */
const NON_AGENT_OUTPUT_TYPES: ReadonlySet<string> = new Set([
  "tool_use",
  "tool_result",
  "tool_call",
  "tool",
  "user",
  "system",
  "rate_limit_event",
]);

/**
 * Object keys that hold tool I/O outside a typed block. Claude Code's stream
 * repeats each call's input in an assistant record's `wire_tool_inputs`, and
 * each denied call's input in its `result` record's `permission_denials`.
 */
const NON_AGENT_OUTPUT_KEYS: ReadonlySet<string> = new Set([
  "tool_use_result",
  "tool_call",
  "wire_tool_inputs",
  "permission_denials",
]);

/**
 * Top-level record types the agent CLIs stream around the model's text:
 * Claude Code and Cursor `assistant`/`result`/`thinking`, OpenCode
 * `text`/`step_start`/`step_finish`, plus the non-agent types above.
 */
const AGENT_STREAM_RECORD_TYPES: ReadonlySet<string> = new Set([
  ...NON_AGENT_OUTPUT_TYPES,
  "assistant",
  "result",
  "thinking",
  "text",
  "reasoning",
  "step_start",
  "step_finish",
]);

function isAgentStreamRecord(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const type = (value as { readonly type?: unknown }).type;
  return typeof type === "string" && AGENT_STREAM_RECORD_TYPES.has(type);
}

function isNonAgentOutput(node: object): boolean {
  const type = (node as { readonly type?: unknown }).type;
  return typeof type === "string" && NON_AGENT_OUTPUT_TYPES.has(type);
}

function extractTextCandidates(value: unknown): readonly string[] {
  const texts: string[] = [];
  const visit = (node: unknown): void => {
    if (typeof node === "string") {
      texts.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    if (typeof node === "object" && node !== null) {
      if (isNonAgentOutput(node)) {
        return;
      }
      for (const [key, child] of Object.entries(node)) {
        if (!NON_AGENT_OUTPUT_KEYS.has(key)) {
          visit(child);
        }
      }
    }
  };
  visit(value);
  return texts;
}

function isAgentEventEnvelope(
  value: unknown,
): value is Partial<AgentEvent> & Pick<AgentEvent, "type"> {
  if (typeof value !== "object" || value === null || !("type" in value)) {
    return false;
  }

  const event = value as Partial<AgentEvent>;
  return (
    event.type === "started" ||
    event.type === "stdout" ||
    event.type === "stderr" ||
    event.type === "tool" ||
    event.type === "finding" ||
    event.type === "outcome" ||
    event.type === "completed" ||
    event.type === "error"
  );
}

function hasTimedOut(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { readonly reason?: unknown }).reason === "timed_out"
  );
}

function hasAborted(data: unknown): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { readonly reason?: unknown }).reason === "aborted"
  );
}

export interface OpenCodeAdapterOptions {
  readonly executable?: string;
  readonly model?: string;
  /**
   * Per-role model overrides keyed by `AgentRunRequest.roleId`. A matching
   * entry beats `model`; roles without one fall back to `model`, then to
   * the CLI's own default. Resolution happens at spawn time — the session
   * itself can never re-route (`.agents/rules/model-routing.md`).
   */
  readonly models?: Readonly<Record<string, string>>;
  readonly variant?: string;
  readonly agent?: string;
  readonly pure?: boolean;
  readonly printLogs?: boolean;
}

export interface ClaudeCodeAdapterOptions {
  readonly executable?: string;
  readonly model?: string;
  /** Per-role model overrides; see {@link OpenCodeAdapterOptions.models}. */
  readonly models?: Readonly<Record<string, string>>;
  readonly argsTemplate?: readonly string[];
  /**
   * Path to a run-scoped Claude Code settings JSON file passed via
   * `--settings` (ADR 0023 decision 3). When set, the default argv
   * template includes `--settings {settings}` unless `argsTemplate` is
   * supplied.
   */
  readonly settingsPath?: string;
  /**
   * When true, refuse argv that would disable hooks (`--bare`, `--safe-mode`)
   * or omit the settings flag while a policy is declared (ADR 0023 decision 5).
   * Set by harness-run when the harness declares a policy.
   */
  readonly requireHookEnforcement?: boolean;
}

export interface CursorAdapterOptions {
  readonly executable?: string;
  readonly model?: string;
  /** Per-role model overrides; see {@link OpenCodeAdapterOptions.models}. */
  readonly models?: Readonly<Record<string, string>>;
  readonly argsTemplate?: readonly string[];
  readonly mode?: "agent" | "plan" | "ask";
  /**
   * Pass Cursor's `--force` (auto-allow unless explicitly denied). Default
   * off: an omitted flag must not collapse hook `ask` into allow (issue
   * #159 / ADR 0020). Opt in only when the operator has stated a weaker
   * posture.
   */
  readonly force?: boolean;
  /**
   * Cursor `--sandbox` mode. When omitted and `force` is not true, defaults
   * to `"enabled"` so policy-`allow` writes still run headlessly without
   * `--force` (ADR 0020 Decision §2). Explicit `"disabled"` turns that off.
   */
  readonly sandbox?: "enabled" | "disabled";
}

/**
 * Resolve the Cursor CLI approval flags from adapter options.
 *
 * `--force` only when `force === true`. Otherwise default `--sandbox enabled`
 * so a hook `allow` can authorise non-read-only commands without defeating
 * hook `ask` (measured on Cursor CLI `2026.07.23-e383d2b`; ADR 0020).
 */
export function resolveCursorApprovalFlags(
  options: Pick<CursorAdapterOptions, "force" | "sandbox"> = {},
): {
  readonly force: boolean;
  readonly sandbox: "enabled" | "disabled" | undefined;
} {
  const force = options.force === true;
  const sandbox = options.sandbox ?? (force ? undefined : "enabled");
  return { force, sandbox };
}

export class OpenCodeAdapter extends SubprocessAgentAdapter {
  constructor(options: OpenCodeAdapterOptions = {}) {
    super({
      name: "opencode",
      capabilities: {
        streaming: true,
        structuredOutput: true,
        readOnlyMode: true,
        mcp: false,
        cancellation: true,
      },
      buildCommand: (request, requestPath) => ({
        cmd: buildOpenCodeCommand(request, requestPath, options),
        cwd: request.workspacePath,
      }),
    });
  }
}

export class ClaudeCodeAdapter extends SubprocessAgentAdapter {
  constructor(options: ClaudeCodeAdapterOptions = {}) {
    super({
      name: "claude",
      capabilities: {
        streaming: true,
        structuredOutput: true,
        readOnlyMode: true,
        mcp: false,
        cancellation: true,
      },
      buildCommand: (request, requestPath) => ({
        cmd: buildClaudeCodeCommand(request, requestPath, options),
        cwd: request.workspacePath,
      }),
    });
  }
}

export class CursorAdapter extends SubprocessAgentAdapter {
  constructor(options: CursorAdapterOptions = {}) {
    super({
      name: "cursor",
      capabilities: {
        streaming: true,
        structuredOutput: true,
        readOnlyMode: true,
        mcp: true,
        cancellation: true,
      },
      buildCommand: (request, requestPath) => ({
        cmd: buildCursorCommand(request, requestPath, options),
        cwd: request.workspacePath,
      }),
    });
  }
}

/**
 * Pick the model for one spawn: the role's `models` entry, else the global
 * `model`, else undefined (the CLI's own default applies).
 */
export function resolveModelForRole(
  roleId: string,
  options: {
    readonly model?: string;
    readonly models?: Readonly<Record<string, string>>;
  },
): string | undefined {
  return options.models?.[roleId] ?? options.model;
}

export function buildOpenCodeCommand(
  request: AgentRunRequest,
  requestPath: string,
  options: OpenCodeAdapterOptions = {},
): readonly string[] {
  const model = resolveModelForRole(request.roleId, options);
  const cmd = [
    options.executable ?? "opencode",
    "run",
    "--format",
    "json",
    "--dir",
    request.workspacePath,
    "--file",
    request.contextBundlePath,
    "--file",
    requestPath,
    "--title",
    `${request.envelope ?? "code-review"}:${request.roleId}`,
  ];

  if (model !== undefined) {
    cmd.push("--model", model);
  }
  if (options.variant !== undefined) {
    cmd.push("--variant", options.variant);
  }
  if (options.agent !== undefined) {
    cmd.push("--agent", options.agent);
  }
  if (options.pure === true) {
    cmd.push("--pure");
  }
  if (options.printLogs === true) {
    cmd.push("--print-logs");
  }

  cmd.push(buildOpenCodePrompt(request));
  return cmd;
}

/**
 * How the envelope's `validation.evidence` is explained to an agent (ADR 0019
 * §7). Shared verbatim by every prompt builder: a role taught a different
 * envelope than its neighbours emits findings that classify differently for
 * no reason the operator can see.
 *
 * It states the consequence rather than only the schema, because the schema
 * alone gives a model no reason to spend tokens on the field.
 */
const FINDING_EVIDENCE_GUIDANCE = [
  "- `validation.evidence`: a list of what you actually did to check this, one entry per act. A finding with an empty or absent list is still reported, but is excluded from the run's status, and can reach the triage queue only marked as unsubstantiated — so a real issue with nothing here reads as an unproven one. Each entry is one of:",
  '  - `{"kind": "command", "command": "<the command you ran>", "exitCode": <integer>}` — `exitCode` optional',
  '  - `{"kind": "source", "file": "<path you read>", "line": <positive integer>}` — `line` optional',
  '  - `{"kind": "artifact", "path": "<context bundle entry you used>"}`',
  "  Cite only what you genuinely did. A fabricated citation is worse than an absent one.",
].join("\n");

function vcsGuidanceLine(request: AgentRunRequest): string {
  const vcsMode = request.metadata?.vcs_mode;
  return vcsMode === "jj"
    ? "- This workspace uses jujutsu. Prefer `jj diff`/`jj log` and avoid `git diff`/`git log` here."
    : vcsMode === "git"
      ? "- This workspace uses git. Prefer `git diff`/`git log`."
      : "";
}

/**
 * The `harness-run` envelope: the role's prompt, then only the inputs the run
 * attached and the workspace's VCS. No role, write or output rule (#211).
 */
function buildHarnessRunPrompt(
  request: AgentRunRequest,
  requestPath: string,
): string {
  const vcsGuidance = vcsGuidanceLine(request);
  const workspace = vcsGuidance === "" ? "" : `\n\nWorkspace:\n${vcsGuidance}`;
  return `${request.prompt}

Inputs attached to this run:
- Context bundle: ${request.contextBundlePath}
- Machine-readable run request: ${requestPath}${workspace}`;
}

export function buildOpenCodePrompt(request: AgentRunRequest): string {
  const requestPath = `${request.scratchpadPath}/${request.roleId}.request.json`;
  if (request.envelope === "harness-run") {
    return buildHarnessRunPrompt(request, requestPath);
  }
  const vcsGuidance = vcsGuidanceLine(request);

  return `${request.prompt}

You are running as the ${request.roleId} code-review specialist inside an autonomous review harness.

Inputs attached to this session:
- Context bundle: ${request.contextBundlePath}
- Machine-readable run request: ${requestPath}

Rules:
- Stay read-only. Do not edit files.
- Use generic repository commands only when useful: ${request.allowedCommands.join(", ") || "none"}.
- Prefer the provided context bundle and diff artifacts before ad-hoc shell exploration.
${vcsGuidance}
- Report only critical or warning issues with concrete evidence.
- Do not report nitpicks, style preferences, or speculative hardening ideas.
- Every finding must include validation details. Use validation.status "verified" only when you validated the issue.

- Formatting guidelines for findings:
- Break description into readable paragraphs when covering multiple aspects (use \n between sentences).
- For evidence with multiple code locations, list each reference on a new line with line numbers.
- Keep validation details concise but specific; separate distinct validation steps with newlines.
- Use natural prose for single-point findings; use bullet points (- prefix) only when listing 3+ items.

Emit each finding as a single JSON line: a JSON object with a single top-level key \`finding\`, whose value has these fields:
- \`id\`: a stable slug prefixed with the role id (start it with \`${request.roleId}-\` followed by a hyphenated slug)
- \`severity\`: \`critical\` or \`warning\`
- \`title\`
- \`description\`
- \`evidence\`
- \`sourceRole\`: the string \`${request.roleId}\`
- \`validation\`: an object with \`status\` (\`verified\`, \`not_reproduced\`, or \`not_run\`), \`details\`, and \`evidence\`
${FINDING_EVIDENCE_GUIDANCE}
- optional \`file\`
- optional \`line\`: a positive integer

Emit the JSON line once per finding, with real values. Do not emit a template, placeholder, or example version of it.

If there are no verified critical or warning findings, do not emit a finding line.`;
}

export function buildClaudeCodeCommand(
  request: AgentRunRequest,
  requestPath: string,
  options: ClaudeCodeAdapterOptions = {},
): readonly string[] {
  const prompt = buildClaudeCodePrompt(request, requestPath);
  const substitutions: Record<string, string> = {
    workspace: request.workspacePath,
    context_bundle: request.contextBundlePath,
    request: requestPath,
    role: request.roleId,
    prompt,
    ...(options.settingsPath === undefined
      ? {}
      : { settings: options.settingsPath }),
  };

  const model = resolveModelForRole(request.roleId, options);
  const defaultTemplate: readonly string[] =
    options.settingsPath === undefined
      ? ["-p", "{prompt}", "--output-format", "stream-json", "--verbose"]
      : [
          "-p",
          "{prompt}",
          "--output-format",
          "stream-json",
          "--verbose",
          "--settings",
          "{settings}",
        ];
  const template = options.argsTemplate ?? defaultTemplate;
  assertClaudeHookEnforcementArgs(template, options);
  const args = template.map((arg) => substituteTemplateArg(arg, substitutions));
  const hasPrompt = template.some((arg) => arg.includes("{prompt}"));
  const cmd = [
    options.executable ?? "claude",
    ...args,
    ...claudeRunInputDirArgs(request, requestPath),
  ];

  if (model !== undefined) {
    cmd.push("--model", model);
  }
  if (!hasPrompt) {
    cmd.push(prompt);
  }

  return cmd;
}

/**
 * Grant Claude Code read access to the run inputs the prompt names, when they
 * sit outside the role's workspace. With `code-review --pr` the role runs in a
 * detached worktree while the run directory stays under the anchor
 * workspace, and Claude Code refuses to read outside its cwd; the conformance
 * role then cannot see its criteria and reports nothing (#277).
 *
 * The `--add-dir=<dir>` form keeps the variadic flag from swallowing a
 * trailing positional prompt.
 */
function claudeRunInputDirArgs(
  request: AgentRunRequest,
  requestPath: string,
): readonly string[] {
  const workspace = resolve(request.workspacePath);
  const dirs = new Set(
    [request.contextBundlePath, requestPath].map((path) =>
      dirname(resolve(workspace, path)),
    ),
  );
  return [...dirs]
    .filter((dir) => {
      const fromWorkspace = relative(workspace, dir);
      return (
        fromWorkspace === ".." ||
        fromWorkspace.startsWith(`..${sep}`) ||
        isAbsolute(fromWorkspace)
      );
    })
    .map((dir) => `--add-dir=${dir}`);
}

/**
 * Under a declared policy, refuse argv that disables hooks or drops the
 * settings flag (ADR 0023 decision 5). Without `requireHookEnforcement`, this
 * is a no-op so non-policy runs keep working.
 */
export function assertClaudeHookEnforcementArgs(
  template: readonly string[],
  options: Pick<
    ClaudeCodeAdapterOptions,
    "requireHookEnforcement" | "settingsPath"
  >,
): void {
  if (options.requireHookEnforcement !== true) {
    return;
  }
  for (const arg of template) {
    if (
      arg === "--bare" ||
      arg === "--safe-mode" ||
      arg.includes("--bare") ||
      arg.includes("--safe-mode")
    ) {
      throw new Error(
        "claude adapter: argsTemplate mentions --bare or --safe-mode, which disable hooks; refused under a declared policy (ADR 0023)",
      );
    }
  }
  // The generated file must be the flag's value: `--settings {settings}` as
  // adjacent tokens or `--settings={settings}`. Any other --settings value
  // (a different file, or the placeholder buried in another token) would
  // load settings without the generated hooks.
  let passesSettings = false;
  for (const [index, arg] of template.entries()) {
    const paired =
      (arg === "--settings" && template[index + 1] === "{settings}") ||
      arg === "--settings={settings}";
    if (paired) {
      passesSettings = true;
    } else if (arg === "--settings" || arg.startsWith("--settings=")) {
      passesSettings = false;
      break;
    }
  }
  if (!passesSettings || options.settingsPath === undefined) {
    throw new Error(
      "claude adapter: under a declared policy, argv must pass --settings {settings} with a settingsPath (ADR 0023)",
    );
  }
}

export function buildClaudeCodePrompt(
  request: AgentRunRequest,
  requestPath: string,
): string {
  if (request.envelope === "harness-run") {
    return buildHarnessRunPrompt(request, requestPath);
  }
  const vcsGuidance = vcsGuidanceLine(request);

  return `${request.prompt}

You are the ${request.roleId} specialist in an autonomous code-review harness.

Inputs:
- Context bundle: ${request.contextBundlePath}
- Machine-readable run request: ${requestPath}

Rules:
- Stay read-only. Do not edit files.
- Prefer the provided context bundle and diff artifacts before ad-hoc shell exploration.
${vcsGuidance}
- Report only critical or warning findings with concrete evidence.
- Ignore style-only feedback and speculative nitpicks.
- Emit each finding as a single JSON line with a top-level "finding" object.

- Formatting guidelines for findings:
- Break description into readable paragraphs when covering multiple aspects (use \n between sentences).
- For evidence with multiple code locations, list each reference on a new line with line numbers.
- Keep validation details concise but specific; separate distinct validation steps with newlines.
- Use natural prose for single-point findings; use bullet points (- prefix) only when listing 3+ items.

Emit each finding as a single JSON line: a JSON object with a single top-level key \`finding\`, whose value has these fields:
- \`id\`: a stable slug prefixed with the role id (start it with \`${request.roleId}-\` followed by a hyphenated slug)
- \`severity\`: \`critical\` or \`warning\`
- \`title\`
- \`description\`
- \`evidence\`
- \`sourceRole\`: the string \`${request.roleId}\`
- \`validation\`: an object with \`status\` (\`verified\`, \`not_reproduced\`, or \`not_run\`), \`details\`, and \`evidence\`
${FINDING_EVIDENCE_GUIDANCE}
- optional \`file\`
- optional \`line\`: a positive integer

Emit the JSON line once per finding, with real values. Do not emit a template, placeholder, or example version of it.

If no verified critical or warning findings exist, do not emit any finding JSON line.`;
}

/**
 * Apply resolved Cursor approval flags to argv after template expansion.
 *
 * Custom `argsTemplate` / `--cursor-args` must not reintroduce `--force`
 * (or omit the sandbox default) while `resolveCursorApprovalFlags` and run
 * metadata report the safe posture (issue #159 / ADR 0020 §1–§2).
 *
 * Call this on template-expanded args only — before any trailing prompt is
 * appended — so injected flags stay in the flag region.
 */
export function applyCursorApprovalToArgv(
  args: readonly string[],
  approval: {
    readonly force: boolean;
    readonly sandbox: "enabled" | "disabled" | undefined;
  },
): string[] {
  const out: string[] = [];
  let sawSandbox = false;
  let sawForce = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }
    if (
      arg === "--force" ||
      arg === "-f" ||
      arg === "--yolo" ||
      arg === "--auto-review"
    ) {
      // --auto-review collapses hook ask on writes the same way --force does
      // (ADR 0020); keep it off the argv unless force is an explicit opt-in.
      if (!approval.force) {
        continue;
      }
      if (arg !== "--auto-review") {
        sawForce = true;
      }
      out.push(arg);
      continue;
    }
    if (arg === "--sandbox") {
      sawSandbox = true;
      if (approval.sandbox !== undefined) {
        out.push("--sandbox", approval.sandbox);
        if (args[index + 1] === "enabled" || args[index + 1] === "disabled") {
          index += 1;
        }
        continue;
      }
    }
    out.push(arg);
  }
  if (approval.force && !sawForce) {
    out.push("--force");
  }
  if (approval.sandbox !== undefined && !sawSandbox) {
    out.push("--sandbox", approval.sandbox);
  }
  return out;
}

/**
 * Force the resolved model onto a flag argv: rewrite every existing
 * `--model <value>` / `--model=<value>` to the resolved model, or append
 * `--model` when the argv has none. Keeps a custom template's flag
 * placement while making it impossible for the template to pin a model
 * that disagrees with the configured `model`/`models` routing.
 */
function applyModelToArgv(
  argv: readonly string[],
  model: string,
): readonly string[] {
  const out: string[] = [];
  let saw = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--model") {
      out.push("--model", model);
      saw = true;
      if (index + 1 < argv.length) {
        index += 1;
      }
    } else if (arg.startsWith("--model=")) {
      out.push(`--model=${model}`);
      saw = true;
    } else {
      out.push(arg);
    }
  }
  if (!saw) {
    out.push("--model", model);
  }
  return out;
}

export function buildCursorCommand(
  request: AgentRunRequest,
  requestPath: string,
  options: CursorAdapterOptions = {},
): readonly string[] {
  const prompt = buildCursorPrompt(request, requestPath);
  const model = resolveModelForRole(request.roleId, options);
  const substitutions: Record<string, string> = {
    workspace: request.workspacePath,
    context_bundle: request.contextBundlePath,
    request: requestPath,
    role: request.roleId,
    model: model ?? "",
    prompt,
  };

  const approval = resolveCursorApprovalFlags(options);
  const template = options.argsTemplate ?? [
    "--print",
    "--output-format",
    "stream-json",
    "--workspace",
    "{workspace}",
    "--trust",
    ...(approval.force ? ["--force"] : []),
    ...(options.mode !== undefined && options.mode !== "agent"
      ? ["--mode", options.mode]
      : []),
    ...(approval.sandbox !== undefined ? ["--sandbox", approval.sandbox] : []),
    ...(model !== undefined ? ["--model", "{model}"] : []),
    "{prompt}",
  ];

  const promptSlot = template.findIndex(
    (arg) => arg === "{prompt}" || arg.includes("{prompt}"),
  );
  const expanded = template.map((arg) =>
    substituteTemplateArg(arg, substitutions),
  );
  const flagArgs =
    promptSlot >= 0
      ? expanded.filter((_, index) => index !== promptSlot)
      : expanded;
  const trailingPrompt =
    promptSlot >= 0 ? (expanded[promptSlot] ?? prompt) : prompt;
  // Enforce approval on flag argv only so injected --sandbox/--force stay
  // ahead of the prompt (and custom templates cannot disagree with metadata).
  const enforced = applyCursorApprovalToArgv(flagArgs, approval);
  // Configured model routing must reach the spawned argv exactly as
  // metadata and provenance record it (same posture as the approval-flag
  // enforcement above): a template's `{model}` slot substitutes the
  // resolved model, a literal `--model` value is overridden by it, and a
  // template with neither gets it appended. A template only pins its own
  // model when no `model`/`models` is configured for the run.
  const withModel =
    model === undefined ? enforced : applyModelToArgv(enforced, model);
  return [options.executable ?? "agent", ...withModel, trailingPrompt];
}

export {
  type AgentSessionClient,
  FakeAgentSessionClient,
  type FakeAgentSessionClientOptions,
  SessionAgentAdapterClient,
  type SessionAgentAdapterClientOptions,
  type SessionContinueParams,
  type SessionEvent,
  type SessionEventType,
  type SessionStartParams,
  sessionEventToAgentEvent,
} from "./agent-session-client";
export { JsonRpcAgentSessionClient } from "./json-rpc-session-client";
export {
  type AppServerAdapterOptions,
  AppServerAgentAdapter,
  CodexAppServerAdapter,
  type CodexAppServerAdapterOptions,
  SessionAgentAdapter,
  type SessionAgentAdapterOptions,
} from "./session-agent-adapter";
export function buildCursorPrompt(
  request: AgentRunRequest,
  requestPath: string,
): string {
  return buildClaudeCodePrompt(request, requestPath);
}

function substituteTemplateArg(
  arg: string,
  substitutions: Readonly<Record<string, string>>,
): string {
  return arg.replaceAll(
    /\{([a-z_]+)\}/g,
    (full, key: string) => substitutions[key] ?? full,
  );
}

function createTailBuffer(limit: number): {
  push(value: string): void;
  values(): readonly string[];
} {
  const lines: string[] = [];
  return {
    push(value: string) {
      lines.push(value);
      if (lines.length > limit) {
        lines.shift();
      }
    },
    values() {
      return [...lines];
    },
  };
}

class AsyncEventQueue<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(value: IteratorResult<T>) => void> = [];
  private closed = false;

  push(value: T): void {
    if (this.closed) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter({ done: false, value });
      return;
    }
    this.values.push(value);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ done: true, value: undefined as T });
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.values.length > 0) {
        const value = this.values.shift();
        if (value !== undefined) {
          yield value;
          continue;
        }
      }
      if (this.closed) {
        return;
      }
      const next = await new Promise<IteratorResult<T>>((resolve) => {
        this.waiters.push(resolve);
      });
      if (next.done) {
        return;
      }
      yield next.value;
    }
  }
}

class BatchedLogWriter {
  private buffer = "";
  private flushPromise: Promise<void> | undefined;
  private closed = false;

  constructor(
    private readonly path: string,
    private readonly flushThresholdBytes = 16_384,
    private readonly maxBufferBytes = 262_144,
  ) {}

  async writeLine(line: string): Promise<void> {
    if (this.closed) {
      return;
    }
    this.buffer += `${line}\n`;
    const bufferBytes = Buffer.byteLength(this.buffer, "utf8");
    if (bufferBytes >= this.flushThresholdBytes) {
      this.flushSoon();
    }
    if (bufferBytes >= this.maxBufferBytes && this.flushPromise !== undefined) {
      await this.flushPromise;
      if (Buffer.byteLength(this.buffer, "utf8") >= this.flushThresholdBytes) {
        this.flushSoon();
      }
    }
  }

  async flushAndClose(): Promise<void> {
    this.closed = true;
    this.flushSoon();
    if (this.flushPromise !== undefined) {
      await this.flushPromise;
    }
  }

  private flushSoon(): void {
    if (this.flushPromise !== undefined || this.buffer.length === 0) {
      return;
    }
    const chunk = this.buffer;
    this.buffer = "";
    this.flushPromise = appendFile(this.path, chunk, "utf8").finally(() => {
      this.flushPromise = undefined;
      if (this.buffer.length > 0) {
        this.flushSoon();
      }
    });
  }
}

async function drainProcessStream(
  stream: ReadableStream<Uint8Array> | number | undefined,
  onLine: (line: string) => Promise<void> | void,
): Promise<void> {
  if (!(stream instanceof ReadableStream)) {
    return;
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    if (value !== undefined) {
      buffer += decoder.decode(value, { stream: true });
    }
    while (true) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex < 0) {
        break;
      }
      const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        await onLine(line);
      }
    }
  }
  buffer += decoder.decode();
  const finalLine = buffer.replace(/\r$/, "").trim();
  if (finalLine.length > 0) {
    await onLine(finalLine);
  }
}
