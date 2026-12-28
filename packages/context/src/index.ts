import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type {
  AcceptanceCriteriaArtifactContent,
  ReviewTriageTier,
} from "@aguil/agents-core";
import {
  ACCEPTANCE_CRITERIA_ARTIFACT_ID,
  ensureDirectory,
  parseAcceptanceCriteria,
  readAcceptanceCriteriaArtifact,
  resolveGitAwarePath,
  writeJsonFile,
  writeTextFile,
} from "@aguil/agents-core";
import {
  DEFAULT_ARTIFACT_MAX_BYTES,
  readBoundedFile,
  resolveWorkspacePath,
  truncateArtifactContent,
} from "./fs-bounds";
import {
  KNOWLEDGE_MIN_MAX_BYTES,
  type KnowledgeProvenanceFilter,
  KnowledgeProvider,
  KnowledgeSearchProvider,
} from "./knowledge";
import type {
  ContextArtifact,
  ContextProvider,
  ContextProviderFactory,
  ContextProviderParams,
  ContextRequest,
} from "./provider-types";

export {
  compareKnowledgeNotesForAdmission,
  DEFAULT_KNOWLEDGE_MAX_BYTES,
  DEFAULT_KNOWLEDGE_MAX_NOTES,
  DEFAULT_KNOWLEDGE_MAX_SCANNED,
  DEFAULT_KNOWLEDGE_PATH,
  DEFAULT_KNOWLEDGE_READ_BYTES,
  DEFAULT_KNOWLEDGE_SEARCH_LIMIT,
  DEFAULT_MACHINE_ID_PREFIX,
  KNOWLEDGE_MIN_MAX_BYTES,
  type KnowledgeAdmission,
  type KnowledgeBoundHit,
  type KnowledgeContextMode,
  type KnowledgeNote,
  type KnowledgeNothingAdmittedState,
  type KnowledgeProvenanceFilter,
  KnowledgeProvider,
  type KnowledgeProviderOptions,
  KnowledgeSearchProvider,
  type KnowledgeSearchProviderOptions,
  type KnowledgeSkip,
  type KnowledgeSkipReason,
  type KnowledgeStoreLoad,
  type KnowledgeStoreRoot,
  knowledgeNothingAdmittedState,
  loadKnowledgeStore,
  noteIsMachineAuthored,
  noteMatchesProvenance,
  noteMatchesTags,
  parseKnowledgeNoteSource,
} from "./knowledge";
export type {
  ContextArtifact,
  ContextProvider,
  ContextProviderFactory,
  ContextProviderParams,
  ContextRequest,
} from "./provider-types";

export function contextRequestParam(
  request: ContextRequest,
  key: string,
): unknown {
  if (key === "diffPath" && request.diffPath !== undefined) {
    return request.diffPath;
  }
  if (key === "pullRequestNumber" && request.pullRequestNumber !== undefined) {
    return request.pullRequestNumber;
  }
  return request.params?.[key];
}

function numberRequestParam(
  request: ContextRequest,
  key: string,
): number | undefined {
  const value = contextRequestParam(request, key);
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function stringRequestParam(
  request: ContextRequest,
  key: string,
): string | undefined {
  const value = contextRequestParam(request, key);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export interface ContextBundle {
  readonly id: string;
  readonly artifacts: readonly ContextArtifact[];
}

export interface WrittenContextBundle {
  readonly bundle: ContextBundle;
  readonly jsonPath: string;
  readonly markdownPath: string;
}

export interface PullRequestMetadata {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly baseRefName?: string;
  readonly headRefOid?: string;
}

export interface RemoteScope {
  readonly remoteName: string;
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
}

export interface ParsedGitRemoteUrl {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
}

interface ReviewPrMetadata {
  readonly number: number;
  readonly headSha?: string;
  readonly reviewedAt: string;
}

/** Build posting metadata from `gh pr view` JSON when no `--pr` was passed to the harness. */
function reviewPrMetadataFromPullRequest(
  pullRequest: PullRequestMetadata | undefined,
): ReviewPrMetadata | undefined {
  if (pullRequest === undefined) {
    return undefined;
  }
  const headSha = pullRequest.headRefOid?.trim();
  return {
    number: pullRequest.number,
    ...(headSha !== undefined && headSha.length > 0 ? { headSha } : {}),
    reviewedAt: new Date().toISOString(),
  };
}

interface PullRequestRepoScope {
  readonly host?: string;
  readonly owner: string;
  readonly repo: string;
}

export interface PullRequestMetadataProviderOptions {
  readonly commandRunner?: CommandRunner;
}

export interface PullRequestReferencedDocsProviderOptions {
  readonly commandRunner?: CommandRunner;
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
}

export class StaticContextProvider implements ContextProvider {
  readonly name = "static";

  constructor(private readonly artifacts: readonly ContextArtifact[]) {}

  async collect(): Promise<readonly ContextArtifact[]> {
    return this.artifacts;
  }
}

export class AgentsInstructionsProvider implements ContextProvider {
  readonly name = "agents-instructions";

  async collect(request: ContextRequest): Promise<readonly ContextArtifact[]> {
    const path = join(request.workspacePath, "AGENTS.md");
    try {
      return [
        {
          id: "agents-md",
          title: "Repository AGENTS.md",
          path,
          content: await readFile(path, "utf8"),
        },
      ];
    } catch {
      return [];
    }
  }
}

export interface StaticFileProviderOptions {
  readonly id: string;
  readonly path: string;
  readonly title?: string;
  /** Fail the run when the file is missing (default: emit nothing). */
  readonly required?: boolean;
  readonly maxBytes?: number;
  /**
   * Permit paths that resolve outside the workspace root (absolute paths or
   * `..` traversal). Off by default: reading host files into LLM-bound
   * context artifacts is a disclosure vector, so escaping the workspace is
   * an explicit opt-in for e.g. fixture logs staged outside the repo.
   */
  readonly allowOutsideWorkspace?: boolean;
}

/** Generic provider: read one file (relative to workspace or absolute). */
export class StaticFileProvider implements ContextProvider {
  readonly name = "static-file";

  constructor(private readonly options: StaticFileProviderOptions) {}

  async collect(request: ContextRequest): Promise<readonly ContextArtifact[]> {
    const path = await resolveWorkspacePath(
      request.workspacePath,
      this.options.path,
      this.options.allowOutsideWorkspace === true,
    );
    if (path === undefined) {
      throw new Error(
        `static-file provider "${this.options.id}" refuses path outside the workspace: ${this.options.path} (set allowOutsideWorkspace to permit)`,
      );
    }
    let content: string;
    try {
      content = await readBoundedFile(path, this.options.maxBytes);
    } catch (error) {
      if (this.options.required === true) {
        throw new Error(
          `static-file provider "${this.options.id}" could not read required file ${path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return [];
    }
    return [
      {
        id: this.options.id,
        title: this.options.title ?? this.options.path,
        path,
        content: truncateArtifactContent(content, this.options.maxBytes),
      },
    ];
  }
}

export interface ShellCommandProviderOptions {
  readonly id: string;
  readonly cmd: readonly string[];
  readonly title?: string;
  readonly maxBytes?: number;
  /**
   * Wall-clock bound for the command (default 60s). Context collection
   * runs before any role executes, so a slow or non-terminating command
   * with little stdout would otherwise hold the whole run at startup —
   * the byte cap alone only fires when output flows.
   */
  readonly timeoutMs?: number;
  readonly commandRunner?: CommandRunner;
}

const DEFAULT_SHELL_COMMAND_TIMEOUT_MS = 60_000;

/**
 * Generic provider: run a command in the workspace and capture stdout.
 * A failing command yields an artifact recording the failure rather than
 * aborting context assembly (context is advisory, not a gate).
 */
export class ShellCommandProvider implements ContextProvider {
  readonly name = "shell-command";

  private readonly commandRunner: CommandRunner | undefined;

  /**
   * Injected runners retain full-output semantics for compatibility; only the
   * provider's default subprocess path bounds stdout before artifact truncation.
   */
  constructor(private readonly options: ShellCommandProviderOptions) {
    this.commandRunner = options.commandRunner;
  }

  async collect(request: ContextRequest): Promise<readonly ContextArtifact[]> {
    const stdout =
      this.commandRunner === undefined
        ? await runBoundedCommand(
            this.options.cmd,
            request.workspacePath,
            this.options.maxBytes,
            this.options.timeoutMs ?? DEFAULT_SHELL_COMMAND_TIMEOUT_MS,
          )
        : await this.commandRunner(this.options.cmd, request.workspacePath);
    const content =
      stdout === undefined
        ? `Command failed: ${this.options.cmd.join(" ")}`
        : stdout.trim().length === 0
          ? "(command produced no output)"
          : stdout;
    return [
      {
        id: this.options.id,
        title: this.options.title ?? this.options.cmd.join(" "),
        content: truncateArtifactContent(content, this.options.maxBytes),
      },
    ];
  }
}

export interface FileGlobProviderOptions {
  readonly id?: string;
  readonly pattern: string;
  readonly maxFiles?: number;
  readonly maxBytesPerFile?: number;
  /**
   * Stop scanning after this many matches (default 10000). Bounds scan time
   * for overly broad patterns; when hit, a warning artifact records that the
   * selection may be incomplete.
   */
  readonly maxScannedMatches?: number;
}

const DEFAULT_GLOB_MAX_SCANNED_MATCHES = 10_000;

/** Generic provider: collect files matching a glob under the workspace. */
export class FileGlobProvider implements ContextProvider {
  readonly name = "file-glob";

  constructor(private readonly options: FileGlobProviderOptions) {}

  async collect(request: ContextRequest): Promise<readonly ContextArtifact[]> {
    const glob = new Bun.Glob(this.options.pattern);
    const maxFiles = this.options.maxFiles ?? 5;
    const maxScanned =
      this.options.maxScannedMatches ?? DEFAULT_GLOB_MAX_SCANNED_MATCHES;
    // Bounded selection: keep only the lexicographically-first maxFiles
    // matches while scanning, so memory is O(maxFiles) instead of O(total
    // matches). Result is identical to sorting all matches and slicing.
    const limited: string[] = [];
    let scanned = 0;
    let scanTruncated = false;
    for await (const match of glob.scan({
      cwd: request.workspacePath,
      dot: false,
    })) {
      scanned += 1;
      if (scanned > maxScanned) {
        scanTruncated = true;
        break;
      }
      if (limited.length < maxFiles) {
        limited.push(match);
        limited.sort();
      } else if (match < limited[limited.length - 1]) {
        limited[limited.length - 1] = match;
        limited.sort();
      }
    }
    const idPrefix = this.options.id ?? "file-glob";

    const artifacts: ContextArtifact[] = [];
    for (const relativePath of limited) {
      // Glob matches must stay inside the workspace; a pattern containing
      // `..` could otherwise surface host files into LLM-bound context.
      const path = await resolveWorkspacePath(
        request.workspacePath,
        relativePath,
        false,
      );
      if (path === undefined) {
        continue;
      }
      try {
        artifacts.push({
          id: `${idPrefix}:${relativePath}`,
          title: relativePath,
          path,
          content: truncateArtifactContent(
            await readBoundedFile(path, this.options.maxBytesPerFile),
            this.options.maxBytesPerFile,
          ),
        });
      } catch {
        // Unreadable match (permissions, race); skip rather than abort.
      }
    }
    if (scanTruncated) {
      artifacts.push({
        id: `${idPrefix}:scan-truncated`,
        title: `Glob scan truncated: ${this.options.pattern}`,
        content: `Pattern "${this.options.pattern}" matched more than ${maxScanned} paths; selection may be incomplete. Narrow the pattern or raise maxScannedMatches.`,
      });
    }
    return artifacts;
  }
}

export const BUILTIN_CONTEXT_PROVIDER_NAMES: readonly string[] = [
  "git-diff",
  "pr-metadata",
  "pr-referenced-docs",
  "agents-md",
  "static-file",
  "shell-command",
  "file-glob",
  "knowledge",
  "knowledge-search",
  "acceptance-criteria",
];

const BUILD_TIME_ONLY_CONTEXT_PARAMS: ReadonlySet<string> = new Set([
  "allow_workspace_escape",
  "allowWorkspaceEscape",
  "allow_outside_workspace",
  "allowOutsideWorkspace",
  "command_runner",
  "commandRunner",
]);

function contextProviderParamsRecord(
  use: string,
  params: ContextProviderParams,
): Record<string, unknown> {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error(`context provider "${use}" params must be a mapping`);
  }
  return params as Record<string, unknown>;
}

function validateContextProviderParamKeys(
  use: string,
  params: Record<string, unknown>,
  supported: readonly string[],
): void {
  const buildTimeOnly = Object.keys(params).filter((key) =>
    BUILD_TIME_ONLY_CONTEXT_PARAMS.has(key),
  );
  if (buildTimeOnly.length > 0) {
    throw new Error(
      `context provider "${use}" params ${buildTimeOnly.join(", ")} are build-time-only and cannot be set in YAML`,
    );
  }
  const supportedSet = new Set(supported);
  const unknown = Object.keys(params).filter((key) => !supportedSet.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `context provider "${use}" has unsupported params: ${unknown.join(", ")} (supported: ${supported.length > 0 ? supported.join(", ") : "none"})`,
    );
  }
}

function requiredContextString(
  params: Record<string, unknown>,
  key: string,
  use: string,
): string {
  const value = params[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `context provider "${use}" param "${key}" must be a non-empty string`,
    );
  }
  return value;
}

function optionalContextString(
  params: Record<string, unknown>,
  key: string,
  use: string,
): string | undefined {
  if (params[key] === undefined) {
    return undefined;
  }
  return requiredContextString(params, key, use);
}

function optionalContextPositiveInt(
  params: Record<string, unknown>,
  key: string,
  use: string,
): number | undefined {
  const value = params[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(
      `context provider "${use}" param "${key}" must be a positive integer`,
    );
  }
  return value;
}

/**
 * A knowledge provider's `max_bytes`: a positive integer no smaller than the
 * shortest truncation marker, so the top-ranked note can always be truncated
 * into the budget and admitted (ADR 0022 §7). A smaller budget is malformed
 * configuration and fails here, at resolution (ADR 0022 §4).
 */
function optionalKnowledgeMaxBytes(
  params: Record<string, unknown>,
  use: string,
): number | undefined {
  const value = optionalContextPositiveInt(params, "max_bytes", use);
  if (value !== undefined && value < KNOWLEDGE_MIN_MAX_BYTES) {
    throw new Error(
      `context provider "${use}" param "max_bytes" must be at least ${KNOWLEDGE_MIN_MAX_BYTES}, the size of a truncation marker`,
    );
  }
  return value;
}

function optionalContextBoolean(
  params: Record<string, unknown>,
  key: string,
  use: string,
): boolean | undefined {
  const value = params[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new Error(
      `context provider "${use}" param "${key}" must be a boolean`,
    );
  }
  return value;
}

function requiredContextStringArray(
  params: Record<string, unknown>,
  key: string,
  use: string,
): readonly string[] {
  const value = params[key];
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string" || entry.length === 0)
  ) {
    throw new Error(
      `context provider "${use}" param "${key}" must be a list of non-empty strings`,
    );
  }
  return value as readonly string[];
}

function optionalContextProvenance(
  params: Record<string, unknown>,
  key: string,
  use: string,
): KnowledgeProvenanceFilter | undefined {
  const value = params[key];
  if (value === undefined) {
    return undefined;
  }
  if (value !== "any" && value !== "machine" && value !== "human") {
    throw new Error(
      `context provider "${use}" param "${key}" must be "any", "machine", or "human"`,
    );
  }
  return value;
}

function zeroParamProvider(
  use: string,
  params: ContextProviderParams,
  create: () => ContextProvider,
): ContextProvider {
  const record = contextProviderParamsRecord(use, params);
  validateContextProviderParamKeys(use, record, []);
  return create();
}

const CONTEXT_PROVIDER_FACTORIES: Readonly<
  Record<string, ContextProviderFactory>
> = {
  "git-diff": (params) =>
    zeroParamProvider("git-diff", params, () => new RepositoryDiffProvider()),
  "pr-metadata": (params) =>
    zeroParamProvider(
      "pr-metadata",
      params,
      () => new PullRequestMetadataProvider(),
    ),
  "pr-referenced-docs": (params) =>
    zeroParamProvider(
      "pr-referenced-docs",
      params,
      () => new PullRequestReferencedDocsProvider(),
    ),
  "agents-md": (params) =>
    zeroParamProvider(
      "agents-md",
      params,
      () => new AgentsInstructionsProvider(),
    ),
  "static-file": (params) => {
    const use = "static-file";
    const record = contextProviderParamsRecord(use, params);
    validateContextProviderParamKeys(use, record, [
      "id",
      "path",
      "title",
      "required",
      "max_bytes",
    ]);
    return new StaticFileProvider({
      id: requiredContextString(record, "id", use),
      path: requiredContextString(record, "path", use),
      ...(optionalContextString(record, "title", use) === undefined
        ? {}
        : { title: optionalContextString(record, "title", use) }),
      ...(optionalContextBoolean(record, "required", use) === undefined
        ? {}
        : { required: optionalContextBoolean(record, "required", use) }),
      ...(optionalContextPositiveInt(record, "max_bytes", use) === undefined
        ? {}
        : {
            maxBytes: optionalContextPositiveInt(record, "max_bytes", use),
          }),
    });
  },
  "shell-command": (params) => {
    const use = "shell-command";
    const record = contextProviderParamsRecord(use, params);
    validateContextProviderParamKeys(use, record, [
      "id",
      "cmd",
      "title",
      "max_bytes",
      "timeout_ms",
    ]);
    const cmd = record.cmd;
    if (
      !Array.isArray(cmd) ||
      cmd.length === 0 ||
      cmd.some((entry) => typeof entry !== "string" || entry.length === 0)
    ) {
      throw new Error(
        `context provider "${use}" param "cmd" must be a non-empty list of non-empty strings`,
      );
    }
    return new ShellCommandProvider({
      id: requiredContextString(record, "id", use),
      cmd: cmd as readonly string[],
      ...(optionalContextString(record, "title", use) === undefined
        ? {}
        : { title: optionalContextString(record, "title", use) }),
      ...(optionalContextPositiveInt(record, "max_bytes", use) === undefined
        ? {}
        : {
            maxBytes: optionalContextPositiveInt(record, "max_bytes", use),
          }),
      ...(optionalContextPositiveInt(record, "timeout_ms", use) === undefined
        ? {}
        : {
            timeoutMs: optionalContextPositiveInt(record, "timeout_ms", use),
          }),
    });
  },
  "file-glob": (params) => {
    const use = "file-glob";
    const record = contextProviderParamsRecord(use, params);
    validateContextProviderParamKeys(use, record, [
      "id",
      "pattern",
      "max_files",
      "max_bytes_per_file",
      "max_scanned_matches",
    ]);
    return new FileGlobProvider({
      ...(optionalContextString(record, "id", use) === undefined
        ? {}
        : { id: optionalContextString(record, "id", use) }),
      pattern: requiredContextString(record, "pattern", use),
      ...(optionalContextPositiveInt(record, "max_files", use) === undefined
        ? {}
        : {
            maxFiles: optionalContextPositiveInt(record, "max_files", use),
          }),
      ...(optionalContextPositiveInt(record, "max_bytes_per_file", use) ===
      undefined
        ? {}
        : {
            maxBytesPerFile: optionalContextPositiveInt(
              record,
              "max_bytes_per_file",
              use,
            ),
          }),
      ...(optionalContextPositiveInt(record, "max_scanned_matches", use) ===
      undefined
        ? {}
        : {
            maxScannedMatches: optionalContextPositiveInt(
              record,
              "max_scanned_matches",
              use,
            ),
          }),
    });
  },
  "acceptance-criteria": (params) => {
    const use = "acceptance-criteria";
    const record = contextProviderParamsRecord(use, params);
    validateContextProviderParamKeys(use, record, ["path", "max_bytes"]);
    const path = optionalContextString(record, "path", use);
    const maxBytes = optionalContextPositiveInt(record, "max_bytes", use);
    return new AcceptanceCriteriaProvider({
      ...(path === undefined ? {} : { path }),
      ...(maxBytes === undefined ? {} : { maxBytes }),
    });
  },
  knowledge: (params) => {
    const use = "knowledge";
    const record = contextProviderParamsRecord(use, params);
    validateContextProviderParamKeys(use, record, [
      "path",
      "max_notes",
      "max_bytes",
    ]);
    return new KnowledgeProvider({
      ...(optionalContextString(record, "path", use) === undefined
        ? {}
        : { path: optionalContextString(record, "path", use) }),
      ...(optionalContextPositiveInt(record, "max_notes", use) === undefined
        ? {}
        : {
            maxNotes: optionalContextPositiveInt(record, "max_notes", use),
          }),
      ...(optionalKnowledgeMaxBytes(record, use) === undefined
        ? {}
        : { maxBytes: optionalKnowledgeMaxBytes(record, use) }),
    });
  },
  "knowledge-search": (params) => {
    const use = "knowledge-search";
    const record = contextProviderParamsRecord(use, params);
    validateContextProviderParamKeys(use, record, [
      "tags",
      "limit",
      "provenance",
      "machine_id_prefix",
      "path",
      "max_bytes",
    ]);
    return new KnowledgeSearchProvider({
      tags: requiredContextStringArray(record, "tags", use),
      ...(optionalContextPositiveInt(record, "limit", use) === undefined
        ? {}
        : { limit: optionalContextPositiveInt(record, "limit", use) }),
      ...(optionalContextProvenance(record, "provenance", use) === undefined
        ? {}
        : {
            provenance: optionalContextProvenance(record, "provenance", use),
          }),
      ...(optionalContextString(record, "machine_id_prefix", use) === undefined
        ? {}
        : {
            machineIdPrefix: optionalContextString(
              record,
              "machine_id_prefix",
              use,
            ),
          }),
      ...(optionalContextString(record, "path", use) === undefined
        ? {}
        : { path: optionalContextString(record, "path", use) }),
      ...(optionalKnowledgeMaxBytes(record, use) === undefined
        ? {}
        : { maxBytes: optionalKnowledgeMaxBytes(record, use) }),
    });
  },
};

export function resolveContextProvider(
  use: string,
  params: ContextProviderParams,
): ContextProvider {
  const factory = CONTEXT_PROVIDER_FACTORIES[use];
  if (factory === undefined) {
    throw new Error(
      `unknown context provider "${use}" (available: ${BUILTIN_CONTEXT_PROVIDER_NAMES.join(", ")})`,
    );
  }
  return factory(params);
}

/**
 * Read at most maxBytes+1 bytes so oversized files never load fully into
 * memory; the extra byte lets truncateArtifactContent detect overflow and
 * append its truncation marker. Re-exported helpers live in fs-bounds.ts.
 */
async function runBoundedCommand(
  cmd: readonly string[],
  cwd: string,
  maxBytes: number = DEFAULT_ARTIFACT_MAX_BYTES,
  timeoutMs?: number,
): Promise<string | undefined> {
  try {
    const proc = Bun.spawn({
      cmd: [...cmd],
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    let hitCap = false;
    let timedOut = false;
    let hardKillTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (signal: "SIGTERM" | "SIGKILL"): void => {
      try {
        proc.kill(signal);
      } catch {}
    };
    const readers: { cancel(): Promise<void> }[] = [];
    const terminate = (): void => {
      kill("SIGTERM");
      // The signal reaches only the direct child. Anything it started can
      // outlive it with the pipes still open, so stop reading rather than wait
      // for them to close.
      for (const reader of readers) {
        void reader.cancel().catch(() => undefined);
      }
      hardKillTimer = setTimeout(() => kill("SIGKILL"), 1_000);
    };
    const timeoutTimer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            terminate();
          }, timeoutMs);

    const stdoutReader = (async (): Promise<string> => {
      if (!(proc.stdout instanceof ReadableStream)) {
        return "";
      }
      const reader = proc.stdout.getReader();
      readers.push(reader);
      const decoder = new TextDecoder();
      const chunks: string[] = [];
      const cap = maxBytes + 1;
      let bytesRead = 0;
      try {
        while (bytesRead < cap) {
          const { value, done } = await reader.read();
          if (done) {
            return chunks.join("") + decoder.decode();
          }
          const remaining = cap - bytesRead;
          const bounded = value.subarray(0, remaining);
          bytesRead += bounded.byteLength;
          chunks.push(decoder.decode(bounded, { stream: true }));
          if (bytesRead === cap) {
            hitCap = true;
            terminate();
            break;
          }
        }
        return chunks.join("") + decoder.decode();
      } finally {
        reader.releaseLock();
      }
    })();

    const stderrDrainer = (async (): Promise<void> => {
      if (!(proc.stderr instanceof ReadableStream)) {
        return;
      }
      const reader = proc.stderr.getReader();
      readers.push(reader);
      try {
        while (true) {
          if ((await reader.read()).done) {
            return;
          }
        }
      } catch {
      } finally {
        reader.releaseLock();
      }
    })();

    try {
      const [stdout, exitCode] = await Promise.all([
        stdoutReader,
        proc.exited,
        stderrDrainer,
      ]);
      // A timed-out command is a failure (unlike hitting the byte cap,
      // which returns the collected prefix): partial output from a command
      // that never finished is not trustworthy context.
      if (timedOut) {
        return undefined;
      }
      return exitCode === 0 || hitCap ? stdout : undefined;
    } finally {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
      }
      if (hardKillTimer !== undefined) {
        clearTimeout(hardKillTimer);
      }
    }
  } catch {
    return undefined;
  }
}

export class PullRequestMetadataProvider implements ContextProvider {
  readonly name = "pull-request-metadata";

  private readonly commandRunner: CommandRunner;

  constructor(options: PullRequestMetadataProviderOptions = {}) {
    this.commandRunner = options.commandRunner ?? runCommand;
  }

  async collect(request: ContextRequest): Promise<readonly ContextArtifact[]> {
    const pullRequest = await discoverPullRequest(
      request.workspacePath,
      this.commandRunner,
      numberRequestParam(request, "pullRequestNumber"),
    );
    if (pullRequest === undefined) {
      return [
        {
          id: "pr-metadata",
          title: "Pull Request Metadata",
          content:
            "Could not resolve pull request metadata for this workspace. Continuing with repository context only.",
        },
      ];
    }

    return [
      {
        id: "pr-metadata",
        title: "Pull Request Metadata",
        path: pullRequest.url,
        content: renderPullRequestMetadata(pullRequest),
      },
    ];
  }
}

export class PullRequestReferencedDocsProvider implements ContextProvider {
  readonly name = "pull-request-referenced-docs";

  private readonly commandRunner: CommandRunner;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;

  constructor(options: PullRequestReferencedDocsProviderOptions = {}) {
    this.commandRunner = options.commandRunner ?? runCommand;
    this.maxBytes = options.maxBytes ?? 50_000;
    this.timeoutMs = options.timeoutMs ?? 8_000;
  }

  async collect(request: ContextRequest): Promise<readonly ContextArtifact[]> {
    const pullRequest = await discoverPullRequest(
      request.workspacePath,
      this.commandRunner,
      numberRequestParam(request, "pullRequestNumber"),
    );
    if (pullRequest === undefined) {
      return [
        {
          id: "pr-referenced-docs",
          title: "PR Referenced Documentation",
          content:
            "PR metadata could not be resolved, so no PR-referenced documents were fetched.",
        },
      ];
    }

    const remoteScope = await resolvePreferredRemoteScope(
      request.workspacePath,
      this.commandRunner,
    );
    const references = extractReferencedDocumentation(pullRequest.body);
    if (references.length === 0) {
      return [
        {
          id: "pr-referenced-docs",
          title: "PR Referenced Documentation",
          content:
            "No documentation links or paths were found in the PR description.",
        },
      ];
    }

    const summaryLines = [
      `PR: #${pullRequest.number} ${pullRequest.url}`,
      remoteScope === undefined
        ? "Scope: unknown (no configured remote scope found)"
        : `Scope: ${remoteScope.remoteName} (${remoteScope.host}/${remoteScope.owner})`,
      "",
      "References:",
    ];
    const artifacts: ContextArtifact[] = [];

    for (let index = 0; index < references.length; index += 1) {
      const reference = references[index];
      if (reference.kind === "local-path") {
        const localArtifact = await collectLocalReferencedDoc(
          request.workspacePath,
          reference.value,
          index,
        );
        if (localArtifact === undefined) {
          summaryLines.push(
            `- [skipped] ${reference.value} (not found or outside workspace)`,
          );
          continue;
        }
        artifacts.push(localArtifact);
        summaryLines.push(`- [fetched] ${reference.value}`);
        continue;
      }

      const decision = shouldFetchReferencedUrl(reference.value, remoteScope);
      if (!decision.allowed) {
        summaryLines.push(
          `- [skipped] ${reference.value} (${decision.reason})`,
        );
        continue;
      }

      const fetched = await fetchReferencedUrl(reference.value, {
        timeoutMs: this.timeoutMs,
        maxBytes: this.maxBytes,
        remoteScope,
      });
      if (fetched === undefined) {
        summaryLines.push(
          `- [skipped] ${reference.value} (fetch failed or unsupported content)`,
        );
        continue;
      }

      artifacts.push({
        id: `pr-doc-url-${index + 1}`,
        title: `PR Referenced URL: ${reference.value}`,
        path: reference.value,
        content: fetched,
      });
      summaryLines.push(`- [fetched] ${reference.value}`);
    }

    return [
      {
        id: "pr-referenced-docs",
        title: "PR Referenced Documentation",
        content: summaryLines.join("\n"),
      },
      ...artifacts,
    ];
  }
}

export interface AcceptanceCriteriaProviderOptions {
  /** Workspace-relative criteria file declared in harness config. */
  readonly path?: string;
  readonly commandRunner?: CommandRunner;
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
}

/**
 * Most distinct `Acceptance-Criteria:` references one PR description may
 * name. The PR author controls the description, so the count of loads it
 * can start has to be bounded; a slice rarely needs more than a few files.
 */
export const MAX_ACCEPTANCE_CRITERIA_REFERENCES = 10;

/** PR-description line that points at a criteria file or URL. */
const ACCEPTANCE_CRITERIA_PR_LINE =
  /^[ \t]*Acceptance-Criteria:[ \t]*(\S+)[ \t]*$/gim;

/**
 * Load the acceptance-criteria rows a change is meant to satisfy (ADR 0025).
 *
 * Sources, first present wins: the operator's `acceptanceCriteriaPath`
 * request param (`--criteria`), this provider's `path` param, then
 * `Acceptance-Criteria: <path-or-url>` lines in the PR description. Always
 * emits exactly one artifact so a run without usable criteria records why.
 * Only the operator's own path is fatal when unusable; the others become
 * `invalid` with a reason, which the report surfaces.
 */
export class AcceptanceCriteriaProvider implements ContextProvider {
  readonly name = "acceptance-criteria";

  private readonly commandRunner: CommandRunner;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;

  constructor(
    private readonly options: AcceptanceCriteriaProviderOptions = {},
  ) {
    this.commandRunner = options.commandRunner ?? runCommand;
    this.maxBytes = options.maxBytes ?? DEFAULT_ARTIFACT_MAX_BYTES;
    this.timeoutMs = options.timeoutMs ?? 8_000;
  }

  async collect(request: ContextRequest): Promise<readonly ContextArtifact[]> {
    return [acceptanceCriteriaArtifact(await this.resolve(request))];
  }

  private async resolve(
    request: ContextRequest,
  ): Promise<AcceptanceCriteriaArtifactContent> {
    const operatorPath = stringRequestParam(request, "acceptanceCriteriaPath");
    if (operatorPath !== undefined) {
      const loaded = await this.loadLocal(request.workspacePath, operatorPath, {
        allowOutsideWorkspace: true,
        whenMissing: "invalid",
      });
      if (loaded.status !== "loaded") {
        throw new Error(
          `acceptance criteria ${operatorPath}: ${loaded.reason}`,
        );
      }
      return loaded;
    }

    if (this.options.path !== undefined) {
      // A harness may name a conventional location every change can opt
      // into; a change that has no file there simply has no criteria.
      return await this.loadLocal(request.workspacePath, this.options.path, {
        allowOutsideWorkspace: false,
        whenMissing: "absent",
      });
    }

    const pullRequest = await discoverPullRequest(
      request.workspacePath,
      this.commandRunner,
      numberRequestParam(request, "pullRequestNumber"),
    );
    if (pullRequest === undefined) {
      return absentCriteria(
        "no acceptance criteria supplied: no --criteria path, no provider `path`, and no pull request to read an `Acceptance-Criteria:` line from",
      );
    }
    const references = [
      ...new Set(
        [...pullRequest.body.matchAll(ACCEPTANCE_CRITERIA_PR_LINE)].map(
          (match) => match[1] ?? "",
        ),
      ),
    ];
    if (references.length > MAX_ACCEPTANCE_CRITERIA_REFERENCES) {
      return invalidCriteria(
        [],
        `PR #${pullRequest.number} names ${references.length} distinct \`Acceptance-Criteria:\` references; at most ${MAX_ACCEPTANCE_CRITERIA_REFERENCES} are read`,
      );
    }
    if (references.length === 0) {
      return absentCriteria(
        `no acceptance criteria supplied: PR #${pullRequest.number} has no \`Acceptance-Criteria:\` line, and no --criteria path or provider \`path\` was set`,
      );
    }

    const remoteScope = references.some(isHttpUrl)
      ? await resolvePreferredRemoteScope(
          request.workspacePath,
          this.commandRunner,
        )
      : undefined;
    // Loaded concurrently so fetch times do not stack; the first unusable
    // reference in PR order still decides the reported reason.
    const documents = await Promise.all(
      references.map((reference) =>
        isHttpUrl(reference)
          ? this.loadUrl(reference, remoteScope)
          : this.loadLocal(request.workspacePath, reference, {
              allowOutsideWorkspace: false,
              whenMissing: "invalid",
            }),
      ),
    );
    const unusable = documents.find((loaded) => loaded.status !== "loaded");
    return unusable ?? mergeLoadedCriteria(documents);
  }

  private async loadLocal(
    workspacePath: string,
    candidate: string,
    options: {
      /** Only the operator's own `--criteria` path may leave the workspace. */
      readonly allowOutsideWorkspace: boolean;
      readonly whenMissing: "absent" | "invalid";
    },
  ): Promise<AcceptanceCriteriaArtifactContent> {
    const path = await resolveWorkspacePath(
      workspacePath,
      candidate,
      options.allowOutsideWorkspace,
    );
    if (path === undefined) {
      return invalidCriteria(
        [candidate],
        `refused ${candidate}: resolves outside the workspace`,
      );
    }
    let text: string;
    try {
      text = await readBoundedFile(path, this.maxBytes);
    } catch {
      const reason = `missing or unreadable: ${candidate}`;
      return options.whenMissing === "absent"
        ? absentCriteria(`no acceptance criteria supplied: ${reason}`)
        : invalidCriteria([candidate], reason);
    }
    return loadedOrInvalid(candidate, text, this.maxBytes);
  }

  private async loadUrl(
    url: string,
    remoteScope: RemoteScope | undefined,
  ): Promise<AcceptanceCriteriaArtifactContent> {
    const decision = shouldFetchReferencedUrl(url, remoteScope);
    if (!decision.allowed) {
      return invalidCriteria([url], `not fetched (${decision.reason}): ${url}`);
    }
    const text = await fetchReferencedUrl(url, {
      timeoutMs: this.timeoutMs,
      maxBytes: this.maxBytes + 1,
      remoteScope,
    });
    if (text === undefined) {
      return invalidCriteria([url], `fetch failed: ${url}`);
    }
    return loadedOrInvalid(url, text, this.maxBytes);
  }
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

function absentCriteria(reason: string): AcceptanceCriteriaArtifactContent {
  return { status: "absent", reason, sources: [], criteria: [] };
}

function invalidCriteria(
  sources: readonly string[],
  reason: string,
): AcceptanceCriteriaArtifactContent {
  return { status: "invalid", reason, sources, criteria: [] };
}

function loadedOrInvalid(
  source: string,
  text: string,
  maxBytes: number,
): AcceptanceCriteriaArtifactContent {
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    return invalidCriteria([source], `${source} exceeds ${maxBytes} bytes`);
  }
  const parsed = parseAcceptanceCriteria(text);
  if (!parsed.ok) {
    return invalidCriteria([source], `${source}: ${parsed.error}`);
  }
  return {
    status: "loaded",
    reason: `${parsed.document.criteria.length} criteria from ${source}`,
    sources: [source],
    criteria: parsed.document.criteria,
  };
}

function mergeLoadedCriteria(
  documents: readonly AcceptanceCriteriaArtifactContent[],
): AcceptanceCriteriaArtifactContent {
  const sources = documents.flatMap((document) => document.sources);
  const criteria = documents.flatMap((document) => document.criteria);
  const seen = new Set<string>();
  for (const criterion of criteria) {
    if (seen.has(criterion.id)) {
      return invalidCriteria(
        sources,
        `duplicate criterion id "${criterion.id}" across ${sources.join(", ")}`,
      );
    }
    seen.add(criterion.id);
  }
  return {
    status: "loaded",
    reason: `${criteria.length} criteria from ${sources.join(", ")}`,
    sources,
    criteria,
  };
}

function acceptanceCriteriaArtifact(
  content: AcceptanceCriteriaArtifactContent,
): ContextArtifact {
  return {
    id: ACCEPTANCE_CRITERIA_ARTIFACT_ID,
    title: "Acceptance Criteria",
    content: JSON.stringify(content, null, 2),
  };
}

/** The bundle's `acceptance-criteria` artifact content, if it has a valid one. */
export function acceptanceCriteriaFromArtifacts(
  artifacts: readonly ContextArtifact[],
): AcceptanceCriteriaArtifactContent | undefined {
  const artifact = artifacts.find(
    (entry) => entry.id === ACCEPTANCE_CRITERIA_ARTIFACT_ID,
  );
  return artifact === undefined
    ? undefined
    : readAcceptanceCriteriaArtifact(artifact.content);
}

/**
 * The acceptance-criteria row count a bundle carries, for the CEL
 * `acceptance_criteria` binding (ADR 0025). Absent, unparseable, or
 * not-`loaded` artifacts count 0: no rows means nothing to check.
 */
export function acceptanceCriteriaRowCount(
  artifacts: readonly ContextArtifact[],
): number {
  const content = acceptanceCriteriaFromArtifacts(artifacts);
  return content?.status === "loaded" ? content.criteria.length : 0;
}

export class RepositoryDiffProvider implements ContextProvider {
  readonly name = "repository-diff";

  constructor(private readonly commandRunner: CommandRunner = runCommand) {}

  async collect(request: ContextRequest): Promise<readonly ContextArtifact[]> {
    const diffPath = stringRequestParam(request, "diffPath");
    const { diff, baseRef, strategy, reviewPr } = diffPath
      ? {
          diff: await readFile(diffPath, "utf8"),
          baseRef: undefined,
          strategy: "explicit_diff_path",
          reviewPr: undefined,
        }
      : await collectReviewDiff(
          request.workspacePath,
          this.commandRunner,
          numberRequestParam(request, "pullRequestNumber"),
        );

    if (strategy === "pr_diff_unavailable") {
      console.warn(
        "Warning: PR diff could not be collected from remote endpoints, and no safe local fallback was available.",
      );
    }

    const reviewLines =
      reviewPr === undefined
        ? []
        : [
            `PR Number: ${reviewPr.number}`,
            `PR Head SHA: ${reviewPr.headSha ?? "(unavailable)"}`,
            "Note: This PR head SHA is from remote metadata and may not match the local checkout.",
            `Reviewed At: ${reviewPr.reviewedAt}`,
          ];

    const workspaceDiffContent =
      diff.trim().length > 0
        ? diff
        : strategy === "pr_diff_unavailable"
          ? "PR diff could not be collected from remote endpoints, and no safe local fallback was available."
          : "No workspace diff detected.";
    const changedFilesContent =
      diff.trim().length > 0
        ? changedFilesFromDiff(diff).join("\n") || "No changed files detected."
        : strategy === "pr_diff_unavailable"
          ? "Changed files unavailable because PR diff could not be collected."
          : "No changed files detected.";

    return [
      {
        id: "diff-strategy",
        title: "Diff Strategy",
        content: [
          `Strategy: ${strategy}`,
          `Base Ref: ${baseRef ?? "(none)"}`,
          ...reviewLines,
        ].join("\n"),
      },
      {
        id: "workspace-diff",
        title: "Workspace Diff",
        content: workspaceDiffContent,
      },
      {
        id: "changed-files",
        title: "Changed Files",
        content: changedFilesContent,
      },
      {
        id: "triage",
        title: "Risk Triage",
        content: classifyDiff(diff),
      },
    ];
  }
}

export async function collectContextBundle(
  id: string,
  request: ContextRequest,
  providers: readonly ContextProvider[],
): Promise<ContextBundle> {
  const artifacts = (
    await Promise.all(providers.map((provider) => provider.collect(request)))
  ).flat();
  return { id, artifacts };
}

export async function writeContextBundle(
  bundle: ContextBundle,
  scratchpadPath: string,
): Promise<WrittenContextBundle> {
  const contextPath = join(scratchpadPath, "context");
  await ensureDirectory(contextPath);
  const jsonPath = await writeJsonFile(
    join(contextPath, "bundle.json"),
    bundle,
  );
  const markdownPath = await writeTextFile(
    join(contextPath, "bundle.md"),
    renderContextBundle(bundle),
  );
  return { bundle, jsonPath, markdownPath };
}

export function renderContextBundle(bundle: ContextBundle): string {
  const sections = bundle.artifacts.map((artifact) => {
    const source = artifact.path ? `\nSource: ${artifact.path}` : "";
    return `## ${artifact.title}${source}\n\n${artifact.content.trim()}\n`;
  });
  return `# Context Bundle: ${bundle.id}\n\n${sections.join("\n")}`;
}

export function classifyDiff(diff: string): ReviewTriageTier {
  const changedLines = diff
    .split(/\r?\n/)
    .filter(
      (line) =>
        /^[+-]/.test(line) &&
        !line.startsWith("+++") &&
        !line.startsWith("---"),
    ).length;
  const changedFiles = changedFilesFromDiff(diff).length;

  if (changedLines <= 10 && changedFiles <= 2) {
    return "trivial";
  }
  if (changedLines <= 250 && changedFiles <= 12) {
    return "lite";
  }
  return "full";
}

export function changedFilesFromDiff(diff: string): readonly string[] {
  const files = new Set<string>();
  for (const line of diff.split(/\r?\n/)) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (match) {
      files.add(match[2]);
    }
  }
  return [...files].sort();
}

export async function collectRepositoryDiff(
  workspacePath: string,
): Promise<string> {
  return (
    (await runCommand(["jj", "diff", "--git"], workspacePath)) ??
    (await runCommand(["git", "diff", "--no-ext-diff", "--"], workspacePath)) ??
    ""
  );
}

export async function collectReviewDiff(
  workspacePath: string,
  commandRunner: CommandRunner = runCommand,
  pullRequestNumber?: number,
): Promise<{
  readonly diff: string;
  readonly baseRef?: string;
  readonly strategy: string;
  readonly reviewPr?: ReviewPrMetadata;
}> {
  if (pullRequestNumber !== undefined) {
    const pullRequest = await discoverPullRequest(
      workspacePath,
      commandRunner,
      pullRequestNumber,
    );
    const remoteScope = await resolvePreferredRemoteScope(
      workspacePath,
      commandRunner,
    );
    const repoScope =
      pullRequest !== undefined
        ? parsePullRequestRepoScope(pullRequest.url)
        : undefined;
    const patch = await fetchPullRequestPatch(commandRunner, workspacePath, {
      number: pullRequestNumber,
      repoScope: repoScope ?? remoteScope,
    });
    const headSha =
      pullRequest?.headRefOid ??
      (await fetchPullRequestHeadSha(commandRunner, workspacePath, {
        number: pullRequestNumber,
        repoScope: repoScope ?? remoteScope,
      }));
    const requestedReviewPr: ReviewPrMetadata = {
      number: pullRequestNumber,
      headSha: headSha?.trim(),
      reviewedAt: new Date().toISOString(),
    };
    if (patch !== undefined) {
      return {
        diff: filterReviewDiff(patch),
        baseRef: undefined,
        strategy: "explicit_pr_patch",
        reviewPr: requestedReviewPr,
      };
    }

    const localHeadSha = requestedReviewPr.headSha;
    if (
      localHeadSha !== undefined &&
      localHeadSha.length > 0 &&
      (await commitExistsLocally(commandRunner, workspacePath, localHeadSha))
    ) {
      const fromLocal = await collectReviewDiffFromLocalHead(
        workspacePath,
        commandRunner,
        pullRequest?.baseRefName,
        localHeadSha,
        remoteScope?.remoteName,
        requestedReviewPr,
      );
      if (fromLocal !== undefined) {
        return fromLocal;
      }
    }
    // For explicit PR reviews, avoid synthesizing a diff from local HEAD/@ when the
    // PR head commit isn't available locally. That can accidentally include
    // unpublished local changes in the review bundle.
    return {
      diff: "",
      baseRef: undefined,
      strategy: "pr_diff_unavailable",
      reviewPr: requestedReviewPr,
    };
  }

  const pullRequest = await discoverPullRequest(
    workspacePath,
    commandRunner,
    pullRequestNumber,
  );
  const implicitReviewPr = reviewPrMetadataFromPullRequest(pullRequest);
  const remoteScope = await resolvePreferredRemoteScope(
    workspacePath,
    commandRunner,
  );
  const baseCandidates =
    pullRequest?.baseRefName !== undefined
      ? [pullRequest.baseRefName]
      : await resolvePreferredBaseBranchCandidates(
          workspacePath,
          commandRunner,
          remoteScope?.remoteName,
        );

  for (const baseRef of dedupeStrings(baseCandidates)) {
    const gitDiff = await commandRunner(
      ["git", "diff", "--no-ext-diff", `${baseRef}...HEAD`],
      workspacePath,
    );
    if (gitDiff !== undefined) {
      return {
        diff: filterReviewDiff(gitDiff),
        baseRef,
        strategy:
          pullRequest?.baseRefName !== undefined
            ? "pr_base_git"
            : "fallback_base_git",
        ...(implicitReviewPr !== undefined
          ? { reviewPr: implicitReviewPr }
          : {}),
      };
    }

    for (const jjBase of toJjBaseCandidates(baseRef, remoteScope?.remoteName)) {
      const jjDiff = await commandRunner(
        ["jj", "diff", "--git", "--from", jjBase, "--to", "@"],
        workspacePath,
      );
      if (jjDiff !== undefined) {
        return {
          diff: filterReviewDiff(jjDiff),
          baseRef: jjBase,
          strategy:
            pullRequest?.baseRefName !== undefined
              ? "pr_base_jj"
              : "fallback_base_jj",
          ...(implicitReviewPr !== undefined
            ? { reviewPr: implicitReviewPr }
            : {}),
        };
      }
    }
  }

  const workingDiff = await collectRepositoryDiff(workspacePath);
  return {
    diff: filterReviewDiff(workingDiff),
    baseRef: undefined,
    strategy: "working_copy_fallback",
    ...(implicitReviewPr !== undefined ? { reviewPr: implicitReviewPr } : {}),
  };
}

async function commitExistsLocally(
  commandRunner: CommandRunner,
  workspacePath: string,
  commit: string,
): Promise<boolean> {
  const gitCheck = await commandRunner(
    ["git", "cat-file", "-e", `${commit}^{commit}`],
    workspacePath,
    { gitAware: true },
  );
  if (gitCheck !== undefined) {
    return true;
  }
  const jjCheck = await commandRunner(
    ["jj", "log", "-r", commit, "--limit", "1"],
    workspacePath,
  );
  return jjCheck !== undefined;
}

async function collectReviewDiffFromLocalHead(
  workspacePath: string,
  commandRunner: CommandRunner,
  baseRefName: string | undefined,
  headSha: string,
  remoteName: string | undefined,
  reviewPr: ReviewPrMetadata,
): Promise<
  | {
      readonly diff: string;
      readonly baseRef?: string;
      readonly strategy: string;
      readonly reviewPr?: ReviewPrMetadata;
    }
  | undefined
> {
  const baseCandidates =
    baseRefName !== undefined
      ? [baseRefName]
      : await resolvePreferredBaseBranchCandidates(
          workspacePath,
          commandRunner,
          remoteName,
        );

  for (const baseRef of dedupeStrings(baseCandidates)) {
    if (isSafeGitRevision(baseRef)) {
      const gitDiff = await commandRunner(
        ["git", "diff", "--no-ext-diff", `${baseRef}...${headSha}`],
        workspacePath,
      );
      if (gitDiff !== undefined) {
        return {
          diff: filterReviewDiff(gitDiff),
          baseRef,
          strategy: "pr_base_git_head",
          reviewPr,
        };
      }
    }

    for (const jjBase of toJjBaseCandidates(baseRef, remoteName)) {
      const jjDiff = await commandRunner(
        ["jj", "diff", "--git", "--from", jjBase, "--to", headSha],
        workspacePath,
      );
      if (jjDiff !== undefined) {
        return {
          diff: filterReviewDiff(jjDiff),
          baseRef: jjBase,
          strategy: "pr_base_jj_head",
          reviewPr,
        };
      }
    }
  }

  return undefined;
}

function isSafeGitRevision(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.startsWith("-")) {
    return false;
  }
  if (/\s/.test(trimmed)) {
    return false;
  }
  return true;
}

async function fetchPullRequestHeadSha(
  commandRunner: CommandRunner,
  workspacePath: string,
  input: {
    readonly number: number;
    readonly repoScope?: PullRequestRepoScope;
  },
): Promise<string | undefined> {
  const ownerRepo =
    input.repoScope !== undefined
      ? `${input.repoScope.owner}/${input.repoScope.repo}`
      : undefined;
  if (ownerRepo === undefined) {
    return undefined;
  }

  const ghApiArgs = [
    "api",
    ...(input.repoScope?.host !== undefined
      ? ["--hostname", input.repoScope.host]
      : []),
    `repos/${ownerRepo}/pulls/${input.number}`,
    "--jq",
    ".head.sha",
  ];
  if (commandRunner !== runCommand) {
    return commandRunner(["gh", ...ghApiArgs], workspacePath, {
      gitAware: true,
    });
  }
  try {
    return await runGhWithRetry(ghApiArgs, workspacePath, { gitAware: true });
  } catch (error) {
    console.warn(
      `Warning: failed to fetch PR head sha via gh (${ownerRepo}#${input.number}): ${String(error)}`,
    );
    return undefined;
  }
}

async function fetchPullRequestPatch(
  commandRunner: CommandRunner,
  workspacePath: string,
  input: {
    readonly number: number;
    readonly repoScope?: PullRequestRepoScope;
  },
): Promise<string | undefined> {
  const ownerRepo =
    input.repoScope !== undefined
      ? `${input.repoScope.owner}/${input.repoScope.repo}`
      : undefined;
  if (ownerRepo === undefined) {
    return undefined;
  }

  const ghApiArgs = [
    "api",
    ...(input.repoScope?.host !== undefined
      ? ["--hostname", input.repoScope.host]
      : []),
    "-H",
    "Accept: application/vnd.github.v3.diff",
    `repos/${ownerRepo}/pulls/${input.number}`,
  ];
  if (commandRunner !== runCommand) {
    return commandRunner(["gh", ...ghApiArgs], workspacePath, {
      gitAware: true,
    });
  }
  try {
    return await runGhWithRetry(ghApiArgs, workspacePath, { gitAware: true });
  } catch (error) {
    console.warn(
      `Warning: failed to fetch PR patch via gh (${ownerRepo}#${input.number}): ${String(error)}`,
    );
    return undefined;
  }
}

/** `gh` subcommand argv only (no leading `gh`); spawn prepends the binary once. */
async function runGhWithRetry(
  ghArgs: readonly string[],
  workspacePath: string,
  options: { readonly gitAware?: boolean } = {},
): Promise<string | undefined> {
  const spawnCmd = ["gh", ...ghArgs];
  const attempts = 3;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const resolvedCwd =
      options.gitAware === true
        ? await resolveGitAwareCwd(workspacePath)
        : workspacePath;
    const proc = Bun.spawn({
      cmd: spawnCmd,
      cwd: resolvedCwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      readProcessText(proc.stdout),
      readProcessText(proc.stderr),
      proc.exited,
    ]);
    if (exitCode === 0) {
      return stdout;
    }

    const message = stderr.trim();
    const isTransientNetwork =
      /error connecting to api\.github\.com/i.test(message) ||
      /\bTLS handshake timeout\b/i.test(message) ||
      /\btimeout\b/i.test(message) ||
      /\btemporarily unavailable\b/i.test(message) ||
      /\bconnection reset\b/i.test(message) ||
      /\bconnection refused\b/i.test(message) ||
      /\bEOF\b/i.test(message) ||
      /\bno such host\b/i.test(message) ||
      /\bnetwork is unreachable\b/i.test(message);
    if (!isTransientNetwork) {
      throw new Error(
        `${spawnCmd.join(" ")} failed: ${message.length > 0 ? message : `exit code ${exitCode}`}`,
      );
    }
    if (attempt === attempts) {
      throw new Error(
        `${spawnCmd.join(" ")} failed: exhausted retries (last error: ${message.length > 0 ? message : `exit code ${exitCode}`})`,
      );
    }

    const backoffMs =
      250 * 2 ** (attempt - 1) + Math.floor(Math.random() * 250);
    await Bun.sleep(backoffMs);
  }
  throw new Error(`${spawnCmd.join(" ")} failed: exhausted retries`);
}

export function filterReviewDiff(diff: string): string {
  const lines = diff.split(/\r?\n/);
  const kept: string[] = [];
  let current: string[] = [];
  let currentPath: string | undefined;

  const flush = (): void => {
    if (current.length === 0) {
      return;
    }
    if (currentPath === undefined || !isHarnessArtifactPath(currentPath)) {
      kept.push(...current);
    }
    current = [];
    currentPath = undefined;
  };

  for (const line of lines) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (match) {
      flush();
      currentPath = match[2];
      current.push(line);
      continue;
    }
    current.push(line);
  }
  flush();

  return kept.join("\n").trimEnd();
}

export async function resolvePreferredBaseBranch(
  workspacePath: string,
  commandRunner: CommandRunner = runCommand,
  remoteName?: string,
): Promise<string | undefined> {
  if (remoteName !== undefined) {
    const headRef = await commandRunner(
      ["git", "symbolic-ref", `refs/remotes/${remoteName}/HEAD`],
      workspacePath,
      { gitAware: true },
    );
    const branch = parseRemoteHeadBranch(headRef);
    if (branch !== undefined) {
      return branch;
    }
  }

  const candidates = dedupeStrings([
    ...(remoteName !== undefined
      ? [`${remoteName}/main`, `${remoteName}/master`]
      : []),
    "main",
    "master",
  ]);
  for (const candidate of candidates) {
    const exists = await commandRunner(
      ["git", "rev-parse", "--verify", candidate],
      workspacePath,
      { gitAware: true },
    );
    if (exists !== undefined) {
      return candidate;
    }
  }
  return undefined;
}

export async function resolvePreferredBaseBranchCandidates(
  workspacePath: string,
  commandRunner: CommandRunner = runCommand,
  remoteName?: string,
): Promise<readonly string[]> {
  const preferred = await resolvePreferredBaseBranch(
    workspacePath,
    commandRunner,
    remoteName,
  );
  return dedupeStrings([
    ...(preferred !== undefined ? [preferred] : []),
    ...(remoteName !== undefined
      ? [`${remoteName}/main`, `${remoteName}/master`]
      : []),
    "main",
    "master",
  ]);
}

export function parseRemoteHeadBranch(
  value: string | undefined,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  const match = /^refs\/remotes\/[^/]+\/(.+)$/.exec(trimmed);
  return match?.[1];
}

const discoverPullRequestHits = new Map<string, PullRequestMetadata>();
const discoverPullRequestInFlight = new Map<
  string,
  Promise<PullRequestMetadata | undefined>
>();

const commandRunnerCacheSlots = new WeakMap<CommandRunner, number>();
let nextCommandRunnerCacheSlot = 0;

/** Same CommandRunner receives a stable slot (default runCommand shares one slot for process-wide hits). */
function commandRunnerCacheSlot(commandRunner: CommandRunner): number {
  let slot = commandRunnerCacheSlots.get(commandRunner);
  if (slot === undefined) {
    slot = nextCommandRunnerCacheSlot++;
    commandRunnerCacheSlots.set(commandRunner, slot);
  }
  return slot;
}

async function workspaceDiscoverRevisionForCacheKey(
  workspacePath: string,
  commandRunner: CommandRunner,
): Promise<string> {
  const preferJj = (await resolveGitAwarePath(workspacePath)).isJjWorkspace;
  if (preferJj) {
    const jjOid = await readJjCommitId(workspacePath, commandRunner);
    if (jjOid !== undefined) {
      return jjOid;
    }
  }

  const oid = (
    await commandRunner(["git", "rev-parse", "HEAD"], workspacePath, {
      gitAware: true,
    })
  )?.trim();
  if (oid !== undefined && oid.length > 0) {
    return oid;
  }

  if (!preferJj) {
    const jjOid = await readJjCommitId(workspacePath, commandRunner);
    if (jjOid !== undefined) {
      return jjOid;
    }
  }
  return "";
}

async function readJjCommitId(
  workspacePath: string,
  commandRunner: CommandRunner,
): Promise<string | undefined> {
  const jjOid = (
    await commandRunner(
      [
        "jj",
        "log",
        "-r",
        "@",
        "--no-graph",
        "-T",
        'commit_id ++ "\\n"',
        "--limit",
        "1",
      ],
      workspacePath,
    )
  )
    ?.trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return jjOid !== undefined && jjOid.length > 0 ? jjOid : undefined;
}

/**
 * Implicit `gh pr view` selectors: nearest local jj bookmarks reachable from `@`,
 * else the short Git symbolic HEAD ref. Needed for cache identity and lookup.
 */
async function workspaceImplicitPrSelectors(
  workspacePath: string,
  commandRunner: CommandRunner,
): Promise<readonly string[]> {
  const preferJj = (await resolveGitAwarePath(workspacePath)).isJjWorkspace;
  if (preferJj) {
    const jjBookmarks = await readJjImplicitPrSelectors(
      workspacePath,
      commandRunner,
    );
    if (jjBookmarks.length > 0) {
      return jjBookmarks;
    }
  }

  const sym = (
    await commandRunner(
      ["git", "symbolic-ref", "-q", "--short", "HEAD"],
      workspacePath,
      { gitAware: true },
    )
  )?.trim();
  if (sym !== undefined && sym.length > 0) {
    return [sym];
  }

  if (!preferJj) {
    return readJjImplicitPrSelectors(workspacePath, commandRunner);
  }
  return [];
}

async function readJjImplicitPrSelectors(
  workspacePath: string,
  commandRunner: CommandRunner,
): Promise<readonly string[]> {
  const jjBookmarks = (
    await commandRunner(
      [
        "jj",
        "bookmark",
        "list",
        "-r",
        "heads(::@ & bookmarks())",
        "-T",
        'name ++ "\\n"',
      ],
      workspacePath,
    )
  )
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (jjBookmarks === undefined || jjBookmarks.length === 0) {
    return [];
  }
  return [...new Set(jjBookmarks)].sort();
}

function formatGhRepoScope(
  scope: Pick<RemoteScope, "host" | "owner" | "repo">,
): string {
  if (scope.host === "github.com") {
    return `${scope.owner}/${scope.repo}`;
  }
  return `${scope.host}/${scope.owner}/${scope.repo}`;
}

function pullRequestDiscoverCacheKey(
  workspacePath: string,
  pullRequestNumber: number | undefined,
  commandRunner: CommandRunner,
  workspaceRevisionForCacheKey: string,
  implicitSelectorToken: string,
  remoteScopeToken: string,
): string {
  const prSlot =
    pullRequestNumber === undefined ? "" : String(pullRequestNumber);
  return `${resolve(workspacePath)}|${prSlot}|${commandRunnerCacheSlot(commandRunner)}|${workspaceRevisionForCacheKey}|${implicitSelectorToken}|${remoteScopeToken}`;
}

async function fetchPullRequestJson(
  workspacePath: string,
  commandRunner: CommandRunner,
  input: {
    readonly pullRequestNumber?: number;
    readonly selector?: string;
    readonly repoScope?: string;
  } = {},
): Promise<PullRequestMetadata | undefined> {
  const selectorArg =
    input.pullRequestNumber !== undefined
      ? String(input.pullRequestNumber)
      : input.selector;
  const json = await commandRunner(
    [
      "gh",
      "pr",
      "view",
      ...(selectorArg !== undefined && selectorArg.length > 0
        ? [selectorArg]
        : []),
      ...(input.repoScope !== undefined && input.repoScope.length > 0
        ? ["--repo", input.repoScope]
        : []),
      "--json",
      "number,title,body,url,baseRefName,headRefOid",
    ],
    workspacePath,
    { gitAware: true },
  );
  if (json === undefined) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(json) as Partial<PullRequestMetadata>;
    if (
      typeof parsed.number !== "number" ||
      typeof parsed.title !== "string" ||
      typeof parsed.body !== "string" ||
      typeof parsed.url !== "string"
    ) {
      return undefined;
    }

    return {
      number: parsed.number,
      title: parsed.title,
      body: parsed.body,
      url: parsed.url,
      baseRefName:
        typeof parsed.baseRefName === "string" ? parsed.baseRefName : undefined,
      headRefOid:
        typeof parsed.headRefOid === "string" ? parsed.headRefOid : undefined,
    };
  } catch {
    return undefined;
  }
}

export async function discoverPullRequest(
  workspacePath: string,
  commandRunner: CommandRunner = runCommand,
  pullRequestNumber?: number,
): Promise<PullRequestMetadata | undefined> {
  const revision = await workspaceDiscoverRevisionForCacheKey(
    workspacePath,
    commandRunner,
  );
  const implicitSelectors =
    pullRequestNumber === undefined
      ? await workspaceImplicitPrSelectors(workspacePath, commandRunner)
      : [];
  const remoteScope = await resolvePreferredRemoteScope(
    workspacePath,
    commandRunner,
  );
  const repoScope =
    remoteScope === undefined ? undefined : formatGhRepoScope(remoteScope);
  const key = pullRequestDiscoverCacheKey(
    workspacePath,
    pullRequestNumber,
    commandRunner,
    revision,
    implicitSelectors.join(","),
    repoScope ?? "",
  );
  const hit = discoverPullRequestHits.get(key);
  if (hit !== undefined) {
    return hit;
  }

  let inflight = discoverPullRequestInFlight.get(key);
  if (inflight !== undefined) {
    return inflight;
  }

  inflight = (async (): Promise<PullRequestMetadata | undefined> => {
    try {
      const meta =
        pullRequestNumber !== undefined
          ? await fetchPullRequestJson(workspacePath, commandRunner, {
              pullRequestNumber,
              repoScope,
            })
          : await fetchPullRequestJsonWithSelectors(
              workspacePath,
              commandRunner,
              implicitSelectors,
              repoScope,
            );
      if (meta !== undefined) {
        discoverPullRequestHits.set(key, meta);
      }
      return meta;
    } finally {
      discoverPullRequestInFlight.delete(key);
    }
  })();

  discoverPullRequestInFlight.set(key, inflight);

  return inflight;
}

async function fetchPullRequestJsonWithSelectors(
  workspacePath: string,
  commandRunner: CommandRunner,
  selectors: readonly string[],
  repoScope: string | undefined,
): Promise<PullRequestMetadata | undefined> {
  if (selectors.length === 0) {
    return fetchPullRequestJson(workspacePath, commandRunner, { repoScope });
  }

  const preferred = preferImplicitPrSelector(selectors);
  return fetchPullRequestJson(workspacePath, commandRunner, {
    selector: preferred,
    repoScope,
  });
}

/** One gh call: prefer non-default bookmarks, else a stable lexicographic pick. */
function preferImplicitPrSelector(selectors: readonly string[]): string {
  const nonDefault = selectors.filter(
    (name) => name !== "main" && name !== "master",
  );
  const pool = nonDefault.length > 0 ? nonDefault : selectors;
  return [...pool].sort()[0] ?? selectors[0] ?? "";
}

const preferredRemoteScopeHits = new Map<string, RemoteScope>();
const preferredRemoteScopeInFlight = new Map<
  string,
  Promise<RemoteScope | undefined>
>();

function preferredRemoteScopeCacheKey(
  workspacePath: string,
  commandRunner: CommandRunner,
): string {
  return `${resolve(workspacePath)}|${commandRunnerCacheSlot(commandRunner)}`;
}

export async function resolvePreferredRemoteScope(
  workspacePath: string,
  commandRunner: CommandRunner = runCommand,
): Promise<RemoteScope | undefined> {
  const key = preferredRemoteScopeCacheKey(workspacePath, commandRunner);
  const hit = preferredRemoteScopeHits.get(key);
  if (hit !== undefined) {
    return hit;
  }

  let inflight = preferredRemoteScopeInFlight.get(key);
  if (inflight !== undefined) {
    return inflight;
  }

  inflight = (async (): Promise<RemoteScope | undefined> => {
    try {
      const scope = await resolvePreferredRemoteScopeUncached(
        workspacePath,
        commandRunner,
      );
      if (scope !== undefined) {
        preferredRemoteScopeHits.set(key, scope);
      }
      return scope;
    } finally {
      preferredRemoteScopeInFlight.delete(key);
    }
  })();

  preferredRemoteScopeInFlight.set(key, inflight);
  return inflight;
}

async function resolvePreferredRemoteScopeUncached(
  workspacePath: string,
  commandRunner: CommandRunner,
): Promise<RemoteScope | undefined> {
  const trackingRemote = await resolveTrackingRemoteName(
    workspacePath,
    commandRunner,
  );
  let names = await listRemoteNames(workspacePath, commandRunner);
  let jjUrlByName: ReadonlyMap<string, string> | undefined;
  if (names.length === 0) {
    const jjRemotes = await listJjRemoteEntries(workspacePath, commandRunner);
    names = jjRemotes.map((remote) => remote.name);
    jjUrlByName = new Map(
      jjRemotes.map((remote) => [remote.name, remote.url] as const),
    );
  }
  const selected = selectPreferredRemoteName({
    trackingRemote,
    remoteNames: names,
  });
  if (selected === undefined) {
    return undefined;
  }

  const remoteUrl =
    jjUrlByName?.get(selected) ??
    (
      await commandRunner(
        ["git", "remote", "get-url", selected],
        workspacePath,
        {
          gitAware: true,
        },
      )
    )?.trim();
  if (remoteUrl === undefined || remoteUrl.length === 0) {
    return undefined;
  }
  const parsed = parseGitRemoteUrl(remoteUrl.trim());
  if (parsed === undefined) {
    return undefined;
  }

  return {
    remoteName: selected,
    host: parsed.host,
    owner: parsed.owner,
    repo: parsed.repo,
  };
}

async function listJjRemoteEntries(
  workspacePath: string,
  commandRunner: CommandRunner,
): Promise<readonly { readonly name: string; readonly url: string }[]> {
  const output = await commandRunner(
    ["jj", "git", "remote", "list"],
    workspacePath,
  );
  if (output === undefined) {
    return [];
  }

  const remotes: { name: string; url: string }[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const match = /^(\S+)\s+(\S+)$/.exec(trimmed);
    if (match === null) {
      continue;
    }
    remotes.push({ name: match[1] ?? "", url: match[2] ?? "" });
  }
  return remotes.filter(
    (remote) => remote.name.length > 0 && remote.url.length > 0,
  );
}

export async function resolveTrackingRemoteName(
  workspacePath: string,
  commandRunner: CommandRunner = runCommand,
): Promise<string | undefined> {
  const upstream = await commandRunner(
    ["git", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    workspacePath,
    { gitAware: true },
  );
  if (upstream === undefined) {
    return undefined;
  }

  const trimmed = upstream.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  return trimmed.slice(0, slash);
}

export function selectPreferredRemoteName(input: {
  readonly trackingRemote?: string;
  readonly remoteNames: readonly string[];
}): string | undefined {
  if (
    input.trackingRemote !== undefined &&
    input.remoteNames.includes(input.trackingRemote)
  ) {
    return input.trackingRemote;
  }
  if (input.remoteNames.includes("origin")) {
    return "origin";
  }
  return input.remoteNames.at(0);
}

export function parseGitRemoteUrl(
  value: string,
): ParsedGitRemoteUrl | undefined {
  try {
    const url = new URL(value);
    const parts = url.pathname
      .replace(/^\//, "")
      .replace(/\.git$/, "")
      .split("/");
    if (parts.length < 2) {
      return undefined;
    }
    return {
      host: url.host,
      owner: parts[0] ?? "",
      repo: parts[1] ?? "",
    };
  } catch {
    const sshLike = /^(?:[^@]+@)?([^:]+):([^/]+)\/(.+?)(?:\.git)?$/.exec(value);
    if (!sshLike) {
      return undefined;
    }
    return {
      host: sshLike[1] ?? "",
      owner: sshLike[2] ?? "",
      repo: sshLike[3] ?? "",
    };
  }
}

export function parsePullRequestRepoScope(
  url: string,
): PullRequestRepoScope | undefined {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.replace(/^\//, "").split("/");
    if ((parts[2] ?? "") !== "pull") {
      return undefined;
    }
    const owner = parts[0];
    const repo = parts[1];
    if (
      owner === undefined ||
      owner.length === 0 ||
      repo === undefined ||
      repo.length === 0
    ) {
      return undefined;
    }
    return {
      host: parsed.host,
      owner,
      repo,
    };
  } catch {
    return undefined;
  }
}

export interface ReferencedDoc {
  readonly kind: "url" | "local-path";
  readonly value: string;
}

export function extractReferencedDocumentation(
  prBody: string,
): readonly ReferencedDoc[] {
  const urls = new Set<string>();
  const localPaths = new Set<string>();

  const markdownLinkPattern = /\[[^\]]+\]\(([^)\s]+)\)/g;
  for (const match of prBody.matchAll(markdownLinkPattern)) {
    const value = normalizeReference(match[1]);
    if (value === undefined) {
      continue;
    }
    if (isUrl(value)) {
      urls.add(value);
    } else if (looksLikeDocumentationPath(value)) {
      localPaths.add(value);
    }
  }

  const bareUrlPattern = /https?:\/\/[^\s)\]]+/g;
  for (const match of prBody.matchAll(bareUrlPattern)) {
    const value = normalizeReference(match[0]);
    if (value !== undefined) {
      urls.add(value);
    }
  }

  const localDocPattern =
    /(?:^|[\s(])(docs\/[\w./-]+|README[\w./-]*)(?=$|[\s),])/gim;
  for (const match of prBody.matchAll(localDocPattern)) {
    const value = normalizeReference(match[1]);
    if (value !== undefined) {
      localPaths.add(value);
    }
  }

  return [
    ...[...localPaths]
      .sort()
      .map((value) => ({ kind: "local-path", value }) as const),
    ...[...urls].sort().map((value) => ({ kind: "url", value }) as const),
  ];
}

export function shouldFetchReferencedUrl(
  value: string,
  remoteScope: RemoteScope | undefined,
): { readonly allowed: boolean; readonly reason: string } {
  if (remoteScope === undefined) {
    return { allowed: false, reason: "remote scope unavailable" };
  }
  try {
    const url = new URL(value);
    if (url.host !== remoteScope.host) {
      return { allowed: false, reason: "different host" };
    }
    const owner = url.pathname.replace(/^\//, "").split("/")[0];
    if (owner === undefined || owner.length === 0) {
      return { allowed: false, reason: "missing owner path" };
    }
    if (owner !== remoteScope.owner) {
      return { allowed: false, reason: "different org/owner" };
    }
    return { allowed: true, reason: "same remote org" };
  } catch {
    return { allowed: false, reason: "invalid url" };
  }
}

function renderPullRequestMetadata(pr: PullRequestMetadata): string {
  return [
    `Number: #${pr.number}`,
    `URL: ${pr.url}`,
    `Title: ${pr.title}`,
    "",
    "Description:",
    pr.body.trim().length > 0 ? pr.body : "(empty)",
  ].join("\n");
}

async function listRemoteNames(
  workspacePath: string,
  commandRunner: CommandRunner,
): Promise<readonly string[]> {
  const output = await commandRunner(["git", "remote"], workspacePath, {
    gitAware: true,
  });
  if (output === undefined) {
    return [];
  }
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function collectLocalReferencedDoc(
  workspacePath: string,
  localPath: string,
  index: number,
): Promise<ContextArtifact | undefined> {
  const candidatePath = isAbsolute(localPath)
    ? localPath
    : resolve(workspacePath, localPath.replace(/^\.\//, ""));

  try {
    const [workspaceRealPath, candidateRealPath] = await Promise.all([
      realpath(workspacePath),
      realpath(candidatePath),
    ]);
    if (!isPathInsideWorkspace(candidateRealPath, workspaceRealPath)) {
      return undefined;
    }

    const content = await readFile(candidateRealPath, "utf8");
    return {
      id: `pr-doc-local-${index + 1}`,
      title: `PR Referenced Local Doc: ${localPath}`,
      path: candidateRealPath,
      content,
    };
  } catch {
    return undefined;
  }
}

/**
 * Fetch a PR-referenced URL. Redirects are followed, but the final URL must
 * pass the same host/owner check as the one requested: otherwise an allowed
 * same-owner URL could redirect anywhere and have that content imported.
 */
export async function fetchReferencedUrl(
  url: string,
  options: {
    readonly timeoutMs: number;
    readonly maxBytes: number;
    readonly remoteScope: RemoteScope | undefined;
  },
): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "user-agent": "agents-code-review-harness",
      },
    });
    if (!response.ok) {
      return undefined;
    }
    const finalUrl = response.url.length > 0 ? response.url : url;
    if (!shouldFetchReferencedUrl(finalUrl, options.remoteScope).allowed) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }

    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();
    if (
      contentType.length > 0 &&
      !contentType.includes("text") &&
      !contentType.includes("json") &&
      !contentType.includes("xml") &&
      !contentType.includes("markdown")
    ) {
      return undefined;
    }

    return await readBoundedResponseText(response, options.maxBytes);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read at most maxBytes of a response body, then cancel the stream, so a
 * large same-owner document cannot pull its whole body into memory before
 * being cut down (the abort timer was the only other bound).
 */
export async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytesRead = 0;
  try {
    while (bytesRead < maxBytes) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      const bounded = value.subarray(0, maxBytes - bytesRead);
      bytesRead += bounded.byteLength;
      chunks.push(decoder.decode(bounded, { stream: true }));
    }
    if (bytesRead >= maxBytes) {
      await reader.cancel().catch(() => undefined);
    }
  } finally {
    reader.releaseLock();
  }
  return chunks.join("") + decoder.decode();
}

function isPathInsideWorkspace(path: string, workspacePath: string): boolean {
  const normalizedWorkspace = workspacePath.endsWith("/")
    ? workspacePath
    : `${workspacePath}/`;
  return path === workspacePath || path.startsWith(normalizedWorkspace);
}

function toJjBaseCandidates(
  baseRef: string,
  remoteName: string | undefined,
): readonly string[] {
  const candidates = [baseRef];
  const slash = baseRef.indexOf("/");
  if (slash > 0) {
    const remote = baseRef.slice(0, slash);
    const branch = baseRef.slice(slash + 1);
    candidates.push(`${branch}@${remote}`);
  } else if (remoteName !== undefined) {
    candidates.push(`${baseRef}@${remoteName}`);
  }
  return dedupeStrings(candidates);
}

function dedupeStrings(values: readonly string[]): readonly string[] {
  return [...new Set(values.filter((value) => value.trim().length > 0))];
}

function normalizeReference(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value.trim().replace(/[.,;:]$/, "");
}

function isHarnessArtifactPath(path: string): boolean {
  return (
    path.startsWith(".agents-code-review/") || path.startsWith(".review-agent/")
  );
}

function isUrl(value: string): boolean {
  return value.startsWith("http://") || value.startsWith("https://");
}

function looksLikeDocumentationPath(value: string): boolean {
  return /^(?:\.\/)?(?:docs\/|README[\w./-]*)/i.test(value);
}

type CommandRunner = (
  cmd: readonly string[],
  cwd: string,
  options?: { readonly gitAware?: boolean },
) => Promise<string | undefined>;

const gitAwareWorkspaceCache = new Map<string, Promise<string>>();
const emittedGitAwareWarnings = new Set<string>();

async function resolveGitAwareCwd(cwd: string): Promise<string> {
  const cached = gitAwareWorkspaceCache.get(cwd);
  if (cached !== undefined) {
    return cached;
  }

  const pending = (async () => {
    const resolved = await resolveGitAwarePath(cwd);
    if (
      resolved.warning !== undefined &&
      !emittedGitAwareWarnings.has(resolved.warning)
    ) {
      emittedGitAwareWarnings.add(resolved.warning);
      console.warn(resolved.warning);
    }
    return resolved.gitAwarePath;
  })();

  gitAwareWorkspaceCache.set(cwd, pending);
  return pending;
}

async function runCommand(
  cmd: readonly string[],
  cwd: string,
  options: { readonly gitAware?: boolean } = {},
): Promise<string | undefined> {
  try {
    const resolvedCwd =
      options.gitAware === true ? await resolveGitAwareCwd(cwd) : cwd;
    const proc = Bun.spawn({
      cmd: [...cmd],
      cwd: resolvedCwd,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, _stderr, exitCode] = await Promise.all([
      readProcessText(proc.stdout),
      readProcessText(proc.stderr),
      proc.exited,
    ]);
    return exitCode === 0 ? stdout : undefined;
  } catch {
    return undefined;
  }
}

async function readProcessText(
  stream: ReadableStream<Uint8Array> | number | undefined,
): Promise<string> {
  if (!(stream instanceof ReadableStream)) {
    return "";
  }
  return new Response(stream).text();
}
