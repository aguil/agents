import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CODE_REVIEW_HARNESS_PACKAGE_ADAPTER_DEFAULT,
  CODE_REVIEW_ROLE_IDS,
  createFakeCodeReviewAdapter,
  definitionForTriage,
  expectedRolesForTriageTier,
  roleReviewSectionLabel,
} from "@aguil/agents-code-review";
import { runCodeReviewFromConfig } from "@aguil/agents-code-review/config-runner";
import {
  changedFilesFromDiff,
  classifyDiff,
  collectReviewDiff,
  discoverPullRequest,
  extractReferencedDocumentation,
  filterReviewDiff,
  PullRequestReferencedDocsProvider,
  parseGitRemoteUrl,
  parsePullRequestRepoScope,
  parseRemoteHeadBranch,
  RepositoryDiffProvider,
  resolvePreferredBaseBranch,
  resolvePreferredRemoteScope,
  selectPreferredRemoteName,
  shouldFetchReferencedUrl,
} from "@aguil/agents-context";
import type { AgentEvent, Finding } from "@aguil/agents-core";
import {
  AGENTS_CODE_REVIEW_DIR,
  resolveGitAwarePath,
} from "@aguil/agents-core";
import {
  assertClaudeHookEnforcementArgs,
  buildClaudeCodeCommand,
  buildCursorCommand,
  buildCursorPrompt,
  buildOpenCodeCommand,
  buildOpenCodePrompt,
  collectAgentRun,
  normalizeAgentOutputLine,
  resolveModelForRole,
  SubprocessAgentAdapter,
  validateFinding,
} from "@aguil/agents-execution";
import {
  dedupeFindings,
  findingFingerprint,
  markUnsubstantiatedFindings,
  renderMarkdownReport,
  severityEmoji,
  statusForFindings,
} from "@aguil/agents-reporting";
import { serializeEvent } from "@aguil/agents-telemetry";
import { isToonEncodeAvailable, loadToonEncode } from "@aguil/agents-triage";
import {
  extractConfigDocument,
  mergeFlatConfigLayers,
  mergePresetMaps,
  normalizeAdapterArgsTemplateField,
  resolveCodeReviewCliOptions,
  sanitizeRepoAdapterExecutablePartial,
} from "../packages/cli/src/code-review-config";
import {
  codeReviewHelpStderrExtras,
  renderCodeReviewHelp,
  resolveCodeReviewHelp,
} from "../packages/cli/src/code-review-help";
import {
  buildPendingReviewSummaryBody,
  discoverLatestResultPath,
  findingHasNonPostablePrLineAnchor,
  findingsToPendingReviewComments,
  findingUsesFileNotInPrChangedFiles,
  firstAnchorableDiffReviewPosition,
  firstNonCollidingAnchorableDiffReviewPosition,
  formatReviewCoverageSectionLines,
  formatReviewProvenanceSectionLines,
  loadStoredReviewResult,
  parseIncludeUnsubstantiated,
  parsePrNumber,
  parseReviewSummaryStyle,
  partitionForPublication,
  resolveAdapterModelFromMetadata,
} from "../packages/cli/src/index";
import {
  parseCodeReviewArgv,
  peelCodeReviewSubcommand,
  resolveEffectivePostOnly,
} from "../packages/cli/src/parse-code-review-argv";
import { parseTriageArgv } from "../packages/cli/src/parse-triage-argv";
import { parseRoleModels } from "../packages/cli/src/role-models";
import { runTriageCli } from "../packages/cli/src/triage-main";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CODE_REVIEW_AGENTS_DIR = join(REPO_ROOT, ".agents");

function runConfiguredCodeReview(
  options: Parameters<typeof runCodeReviewFromConfig>[0],
) {
  return runCodeReviewFromConfig({
    agentsDir: CODE_REVIEW_AGENTS_DIR,
    ...options,
  });
}

test("peelCodeReviewSubcommand leaves argv when absent or starts with -", () => {
  expect(peelCodeReviewSubcommand([])).toEqual({
    ok: true,
    kind: "run",
    optionArgv: [],
  });
  expect(peelCodeReviewSubcommand(["--dry-run"])).toEqual({
    ok: true,
    kind: "run",
    optionArgv: ["--dry-run"],
  });
});

test("peelCodeReviewSubcommand accepts post prefix", () => {
  expect(peelCodeReviewSubcommand(["post"])).toEqual({
    ok: true,
    kind: "post",
    optionArgv: [],
  });
  expect(peelCodeReviewSubcommand(["post", "--result", "./r.json"])).toEqual({
    ok: true,
    kind: "post",
    optionArgv: ["--result", "./r.json"],
  });
});

test("peelCodeReviewSubcommand injects context-bundle for replay positional path", () => {
  expect(peelCodeReviewSubcommand(["replay", "./bundle.json"])).toEqual({
    ok: true,
    kind: "replay",
    optionArgv: ["--context-bundle", "./bundle.json"],
  });
  expect(peelCodeReviewSubcommand(["replay", "--adapter", "fake"])).toEqual({
    ok: true,
    kind: "replay",
    optionArgv: ["--adapter", "fake"],
  });
  expect(peelCodeReviewSubcommand(["replay", "./b.json", "--dry-run"])).toEqual(
    {
      ok: true,
      kind: "replay",
      optionArgv: ["--context-bundle", "./b.json", "--dry-run"],
    },
  );
});

test("peelCodeReviewSubcommand accepts inbox prefix", () => {
  expect(peelCodeReviewSubcommand(["inbox", "list"])).toEqual({
    ok: true,
    kind: "inbox",
    optionArgv: ["list"],
  });
});

test("peelCodeReviewSubcommand rejects unknown leading token", () => {
  const result = peelCodeReviewSubcommand(["publish"]);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain("publish");
    expect(result.error).toContain("replay");
    expect(result.error).toContain("post");
    expect(result.error).toContain("inbox");
    expect(result.error).toContain("code-review");
  }
});

test("parseCodeReviewArgv parses repos-root", () => {
  const parsed = parseCodeReviewArgv(["--repos-root", "/tmp/repos-root"]);
  expect(parsed.options.reposRoot).toBe("/tmp/repos-root");
  expect(parsed.explicitKeys.has("reposRoot")).toBe(true);
});

test("parseCodeReviewArgv never enables postOnly from CLI flags", () => {
  expect(parseCodeReviewArgv([]).options.postOnly).toBe(false);
  expect(parseCodeReviewArgv(["--dry-run"]).options.postOnly).toBe(false);
});

test("parseCodeReviewArgv marks boolean flags explicit even when followed by non-bundled tokens", () => {
  const parsed = parseCodeReviewArgv(["--dry-run", "--unknown-flag=1"]);
  expect(parsed.options.dryRun).toBe(true);
  expect(parsed.explicitKeys.has("dryRun")).toBe(true);
});

test("parseCodeReviewArgv binds string options when values look like flag tokens", () => {
  const cursorArgsComma = parseCodeReviewArgv([
    "--cursor-args",
    "--print,--output-format=stream-json",
  ]);
  expect(cursorArgsComma.options.cursorArgs).toBe(
    "--print,--output-format=stream-json",
  );
  expect(cursorArgsComma.explicitKeys.has("cursorArgs")).toBe(true);

  const claudeArgsComma = parseCodeReviewArgv(["--claude-args", "--foo,--bar"]);
  expect(claudeArgsComma.options.claudeArgs).toBe("--foo,--bar");

  const presetFollowing = parseCodeReviewArgv([
    "--adapter",
    "opencode",
    "--preset",
    "ci",
  ]);
  expect(presetFollowing.presetName).toBe("ci");
  expect(presetFollowing.options.adapter).toBe("opencode");

  const presetEquals = parseCodeReviewArgv([
    "--preset=qa",
    "--adapter",
    "fake",
  ]);
  expect(presetEquals.presetName).toBe("qa");

  const adapterAfterPreset = parseCodeReviewArgv([
    "--preset",
    "ci",
    "--adapter",
    "fake",
  ]);
  expect(adapterAfterPreset.presetName).toBe("ci");
  expect(adapterAfterPreset.options.adapter).toBe("fake");

  const equalsAdapter = parseCodeReviewArgv(["--adapter=opencode"]);
  expect(equalsAdapter.options.adapter).toBe("opencode");

  const cursorArgsEscaped = parseCodeReviewArgv([
    "--cursor-args=--strict,--trust,--print",
  ]);
  expect(cursorArgsEscaped.options.cursorArgs).toBe("--strict,--trust,--print");
  expect(cursorArgsEscaped.explicitKeys.has("cursorArgs")).toBe(true);

  const claudeArgsEscaped = parseCodeReviewArgv([
    "--claude-args=--dangerously-skip-permissions",
  ]);
  expect(claudeArgsEscaped.options.claudeArgs).toBe(
    "--dangerously-skip-permissions",
  );
});

test("parseCodeReviewArgv does not swallow equals-form bundled opts as spaced string-option values", () => {
  const spaced = parseCodeReviewArgv(["--cursor-args", "--adapter=opencode"]);
  expect(spaced.options.cursorArgs).toBeUndefined();
  expect(spaced.options.adapter).toBe("opencode");
});

test("resolveEffectivePostOnly ignores merged postOnly for replay subcommand", () => {
  expect(resolveEffectivePostOnly("replay", true)).toBe(false);
  expect(resolveEffectivePostOnly("replay", false)).toBe(false);
  expect(resolveEffectivePostOnly("run", true)).toBe(true);
  expect(resolveEffectivePostOnly("run", false)).toBe(false);
  expect(resolveEffectivePostOnly("post", false)).toBe(true);
  expect(resolveEffectivePostOnly("post", true)).toBe(true);
  expect(resolveEffectivePostOnly("inbox", true)).toBe(false);
  expect(resolveEffectivePostOnly("inbox", false)).toBe(false);
});

test("parsePrNumber rejects non-canonical Pull Request number strings", () => {
  expect(parsePrNumber("123")).toBe(123);
  expect(parsePrNumber(" 456 ")).toBe(456);
  expect(parsePrNumber(undefined)).toBe(undefined);
  expect(parsePrNumber("")).toBe(undefined);
  expect(parsePrNumber("   ")).toBe(undefined);
  expect(parsePrNumber("123abc")).toBe(undefined);
  expect(parsePrNumber("12 3")).toBe(undefined);
  expect(parsePrNumber("0")).toBe(undefined);
  expect(parsePrNumber("012")).toBe(undefined);
});

test("resolveCodeReviewHelp skips normal runs lacking help tokens", () => {
  expect(resolveCodeReviewHelp(["code-review"])).toBeNull();
  expect(
    resolveCodeReviewHelp(["code-review", "--adapter", "fake"]),
  ).toBeNull();
});

test("resolveCodeReviewHelp maps contextual help scopes", () => {
  expect(resolveCodeReviewHelp([])).toEqual({ kind: "overview" });
  expect(resolveCodeReviewHelp(["--help"])).toEqual({ kind: "overview" });
  expect(resolveCodeReviewHelp(["-h"])).toEqual({ kind: "overview" });
  expect(resolveCodeReviewHelp(["--help", "code-review"])).toEqual({
    kind: "run_replay",
  });
  expect(resolveCodeReviewHelp(["code-review", "--help"])).toEqual({
    kind: "run_replay",
  });
  expect(resolveCodeReviewHelp(["code-review", "-h"])).toEqual({
    kind: "run_replay",
  });
  expect(
    resolveCodeReviewHelp(["code-review", "--adapter", "fake", "-h"]),
  ).toEqual({
    kind: "run_replay",
  });
  expect(resolveCodeReviewHelp(["code-review", "post", "--help"])).toEqual({
    kind: "post",
  });
  expect(resolveCodeReviewHelp(["code-review", "--help", "post"])).toEqual({
    kind: "post",
  });
  expect(resolveCodeReviewHelp(["code-review", "replay", "--help"])).toEqual({
    kind: "replay",
  });
  expect(resolveCodeReviewHelp(["code-review", "inbox", "--help"])).toEqual({
    kind: "inbox",
  });
  expect(resolveCodeReviewHelp(["unknown", "--help"])).toEqual({
    kind: "overview",
    unknownFirstToken: "unknown",
  });
  expect(resolveCodeReviewHelp(["code-review", "waffles", "--help"])).toEqual({
    kind: "overview",
    codeReviewBadSubcommand: "waffles",
  });
  expect(resolveCodeReviewHelp(["run", "code-review", "--help"])).toEqual({
    kind: "run_replay",
    legacyRunSpelling: true,
  });
  expect(resolveCodeReviewHelp(["harness", "run", "--help"])).toBeNull();
  expect(resolveCodeReviewHelp(["harness", "--help"])).toBeNull();
  expect(resolveCodeReviewHelp(["pr-feedback", "--help"])).toBeNull();
  // hooks / policy-eval still reject --help; keep them on the overview path
  // until those handlers grow usage (see quality-own-help-allowlist-without-handlers).
  expect(resolveCodeReviewHelp(["hooks", "test", "--help"])).toEqual({
    kind: "overview",
    unknownFirstToken: "hooks",
  });
  expect(resolveCodeReviewHelp(["policy-eval", "--help"])).toEqual({
    kind: "overview",
    unknownFirstToken: "policy-eval",
  });
});

test("codeReviewHelpStderrExtras surfaces unknown command hints", () => {
  const top = resolveCodeReviewHelp(["nope", "-h"]);
  if (top === null) {
    throw new Error("expected code review help context");
  }
  expect(codeReviewHelpStderrExtras(top)).toHaveLength(2);

  const badCr = resolveCodeReviewHelp(["code-review", "nope-sub", "--help"]);
  if (badCr === null) {
    throw new Error("expected code-review subcommand help context");
  }
  expect(badCr).toMatchObject({
    kind: "overview",
    codeReviewBadSubcommand: "nope-sub",
  });
  expect(codeReviewHelpStderrExtras(badCr)).toHaveLength(2);
});

test("serializes agent events as JSONL", () => {
  const event: AgentEvent = {
    timestamp: "2026-04-30T00:00:00.000Z",
    runId: "run-1",
    roleId: "security",
    type: "started",
    message: "started security review",
  };

  expect(serializeEvent(event)).toBe(`${JSON.stringify(event)}\n`);
});

test("marks findings without structured evidence, and keeps every one", () => {
  const substantiated: Finding = {
    id: "finding-1",
    severity: "warning",
    title: "Verified issue",
    description: "A validated review finding.",
    evidence: "The reproduction passed.",
    sourceRole: "quality",
    validation: {
      status: "verified",
      details: "Reproduced locally.",
      evidence: [{ kind: "command", command: "bun test", exitCode: 0 }],
    },
  };
  const unverified: Finding = {
    ...substantiated,
    id: "finding-2",
    validation: { status: "not_run", details: "No validation was attempted." },
  };
  // Verified, and its prose contains "Reproduced" — one of the eleven
  // substrings the deleted heuristic looked for. It is unsubstantiated now
  // because it cites nothing, which is the point of ADR 0019 §1.
  const prosePassedTheOldHeuristic: Finding = {
    ...substantiated,
    id: "finding-3",
    validation: { status: "verified", details: "Reproduced locally." },
  };

  expect(
    markUnsubstantiatedFindings([
      substantiated,
      unverified,
      prosePassedTheOldHeuristic,
    ]),
  ).toEqual([
    substantiated,
    { ...unverified, unsubstantiated: true },
    { ...prosePassedTheOldHeuristic, unsubstantiated: true },
  ]);

  // A supplied marker is overwritten, not honored. Some adapters emit finding
  // events directly and never pass through the envelope coercion, so the
  // classifier cannot trust what it was handed.
  expect(
    markUnsubstantiatedFindings([
      { ...substantiated, unsubstantiated: true },
    ])[0]?.unsubstantiated,
  ).toBeUndefined();
});

test("unsubstantiated findings are published but do not move the gate", () => {
  const base: Finding = {
    id: "finding-1",
    severity: "critical",
    title: "Critical issue",
    description: "A critical review finding.",
    evidence: "Observed in the diff.",
    sourceRole: "security",
    validation: { status: "verified", details: "Reproduced locally." },
  };

  // A critical finding that cites nothing must not fail the run on its own —
  // otherwise every run goes red before agents emit evidence (ADR 0019 §4).
  expect(statusForFindings(markUnsubstantiatedFindings([base]))).toBe("passed");
  expect(
    statusForFindings(
      markUnsubstantiatedFindings([
        {
          ...base,
          validation: {
            ...base.validation,
            evidence: [{ kind: "source", file: "src/example.ts" }],
          },
        },
      ]),
    ),
  ).toBe("failed");
});

test("classifies small diffs as trivial", () => {
  const diff = `diff --git a/src/a.ts b/src/a.ts
+hello
-hello`;

  expect(classifyDiff(diff)).toBe("trivial");
  expect(changedFilesFromDiff(diff)).toEqual(["src/a.ts"]);
});

test("parses git remote URLs for host/org scope", () => {
  expect(parseGitRemoteUrl("git@github.com:aguil/agents.git")).toEqual({
    host: "github.com",
    owner: "aguil",
    repo: "agents",
  });
  expect(parseGitRemoteUrl("https://github.com/aguil/agents.git")).toEqual({
    host: "github.com",
    owner: "aguil",
    repo: "agents",
  });
});

test("parses owner and repo from pull request URLs", () => {
  expect(
    parsePullRequestRepoScope("https://github.com/aguil/agents/pull/42"),
  ).toEqual({
    host: "github.com",
    owner: "aguil",
    repo: "agents",
  });
  expect(
    parsePullRequestRepoScope("https://github.com/aguil/agents/issues/42"),
  ).toBeUndefined();
});

test("prefers tracking remote before origin", () => {
  expect(
    selectPreferredRemoteName({
      trackingRemote: "upstream",
      remoteNames: ["origin", "upstream"],
    }),
  ).toBe("upstream");
  expect(
    selectPreferredRemoteName({
      trackingRemote: undefined,
      remoteNames: ["origin", "upstream"],
    }),
  ).toBe("origin");
});

test("parses remote HEAD branch names", () => {
  expect(parseRemoteHeadBranch("refs/remotes/origin/main\n")).toBe("main");
  expect(parseRemoteHeadBranch("refs/remotes/origin/release/2026.05\n")).toBe(
    "release/2026.05",
  );
  expect(parseRemoteHeadBranch(undefined)).toBeUndefined();
});

test("resolves preferred base branch from remote HEAD first", async () => {
  const commands: string[] = [];
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    commands.push(cmd.join(" "));
    if (cmd[0] === "git" && cmd[1] === "symbolic-ref") {
      return "refs/remotes/origin/main\n";
    }
    return undefined;
  };

  expect(
    await resolvePreferredBaseBranch("/repo", commandRunner, "origin"),
  ).toBe("main");
  expect(commands.at(0)).toContain("refs/remotes/origin/HEAD");
});

test("discovers pull request by explicit number", async () => {
  const commands: string[] = [];
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    commands.push(cmd.join(" "));
    if (cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "HEAD") {
      return "beefbeefbeefbeefbeefbeefbeefbeefbeefbeef\n";
    }
    return JSON.stringify({
      number: 42,
      title: "Merged PR",
      body: "Body",
      url: "https://github.com/aguil/agents/pull/42",
      baseRefName: "main",
    });
  };

  const discovered = await discoverPullRequest("/repo", commandRunner, 42);
  expect(discovered?.number).toBe(42);
  expect(commands.some((c) => c.startsWith("gh pr view"))).toBe(true);
});

test("discovers pull request coalesces concurrent gh pr view calls per workspace and number", async () => {
  let invocationCount = 0;
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    if (cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "HEAD") {
      return "coalesce-workspace-head-pin\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      invocationCount += 1;
    }
    return JSON.stringify({
      number: 7,
      title: "T",
      body: "B",
      url: "https://github.com/aguil/agents/pull/7",
      baseRefName: "main",
      headRefOid: "aaa",
    });
  };

  await Promise.all([
    discoverPullRequest("/agents/pr-scope-a", commandRunner, 7),
    discoverPullRequest("/agents/pr-scope-b", commandRunner, 7),
  ]);
  expect(invocationCount).toBe(2);

  invocationCount = 0;
  await Promise.all([
    discoverPullRequest("/agents/pr-coalesce-pin", commandRunner, 7),
    discoverPullRequest("/agents/pr-coalesce-pin", commandRunner, 7),
    discoverPullRequest("/agents/pr-coalesce-pin", commandRunner, 7),
  ]);
  expect(invocationCount).toBe(1);

  invocationCount = 0;
  await discoverPullRequest("/agents/pr-coalesce-pin", commandRunner, 7);
  expect(invocationCount).toBe(0);
});

test("discoverPullRequest refetches GH metadata when workspace HEAD changes", async () => {
  const path = "/agents/pr-cache-head-shift";
  let head = "1111111111111111111111111111111111111111";
  let ghCalls = 0;
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    if (cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "HEAD") {
      return `${head}\n`;
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      ghCalls += 1;
      const title = ghCalls === 1 ? "First" : "Second";
      return JSON.stringify({
        number: 9,
        title,
        body: "Body",
        url: "https://github.com/aguil/agents/pull/9",
        baseRefName: "main",
      });
    }
    return undefined;
  };

  expect((await discoverPullRequest(path, commandRunner, 9))?.title).toBe(
    "First",
  );
  expect(ghCalls).toBe(1);
  expect((await discoverPullRequest(path, commandRunner, 9))?.title).toBe(
    "First",
  );
  expect(ghCalls).toBe(1);

  head = "2222222222222222222222222222222222222222";
  expect((await discoverPullRequest(path, commandRunner, 9))?.title).toBe(
    "Second",
  );
  expect(ghCalls).toBe(2);
});

test("discoverPullRequest refetches implicit branch PR when symbolic HEAD ref changes", async () => {
  const path = "/agents/pr-implicit-branch-pin";
  const head = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  let symbolicHead = "feature-a";
  let ghCalls = 0;
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    if (cmd[0] === "jj") {
      return undefined;
    }
    if (cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "HEAD") {
      return `${head}\n`;
    }
    if (
      cmd[0] === "git" &&
      cmd[1] === "symbolic-ref" &&
      cmd[2] === "-q" &&
      cmd[3] === "--short" &&
      cmd[4] === "HEAD"
    ) {
      return `${symbolicHead}\n`;
    }
    if (
      cmd[0] === "git" &&
      cmd[1] === "rev-parse" &&
      cmd[2] === "--abbrev-ref"
    ) {
      return undefined;
    }
    if (cmd[0] === "git" && cmd[1] === "remote" && cmd.length === 2) {
      return "origin\n";
    }
    if (cmd[0] === "git" && cmd[1] === "remote" && cmd[2] === "get-url") {
      return "git@github.com:aguil/agents.git\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      expect(cmd).toContain(symbolicHead);
      expect(cmd).toContain("--repo");
      expect(cmd).toContain("aguil/agents");
      ghCalls += 1;
      const n = ghCalls;
      return JSON.stringify({
        number: n,
        title: `PR ${n}`,
        body: "Body",
        url: `https://github.com/aguil/agents/pull/${n}`,
        baseRefName: "main",
      });
    }
    return undefined;
  };

  expect((await discoverPullRequest(path, commandRunner))?.number).toBe(1);
  expect(ghCalls).toBe(1);
  expect((await discoverPullRequest(path, commandRunner))?.number).toBe(1);
  expect(ghCalls).toBe(1);

  symbolicHead = "feature-b";
  expect((await discoverPullRequest(path, commandRunner))?.number).toBe(2);
  expect(ghCalls).toBe(2);
});

test("discoverPullRequest does not indefinitely memoize GH PR metadata misses", async () => {
  const isolationPath = `/agents/pr-transient-${Math.random().toString(36).slice(2)}`;
  let invocationCount = 0;
  const transientRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      invocationCount += 1;
      const n = invocationCount;
      const payload =
        n === 1
          ? undefined
          : JSON.stringify({
              number: 8,
              title: "Merged PR",
              body: "Body",
              url: "https://github.com/aguil/agents/pull/8",
              baseRefName: "main",
            });
      return payload;
    }
    return undefined;
  };
  expect(invocationCount).toBe(0);
  expect(
    await discoverPullRequest(isolationPath, transientRunner, 8),
  ).toBeUndefined();
  expect(invocationCount).toBe(1);
  expect(
    (await discoverPullRequest(isolationPath, transientRunner, 8))?.number,
  ).toBe(8);
  expect(invocationCount).toBe(2);
});

test("resolvePreferredRemoteScope falls back to jj remotes", async () => {
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    if (cmd[0] === "git") {
      return undefined;
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "git" &&
      cmd[2] === "remote" &&
      cmd[3] === "list"
    ) {
      return "origin git@github.com:aguil/agents.git\n";
    }
    throw new Error(`unexpected command: ${cmd.join(" ")}`);
  };

  expect(await resolvePreferredRemoteScope("/jj-repo", commandRunner)).toEqual({
    remoteName: "origin",
    host: "github.com",
    owner: "aguil",
    repo: "agents",
  });
});

test("resolvePreferredRemoteScope memoizes per workspace and runner", async () => {
  const path = `/agents/remote-scope-memo-${Math.random().toString(36).slice(2)}`;
  let jjRemoteListCalls = 0;
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    if (cmd[0] === "git") {
      return undefined;
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "git" &&
      cmd[2] === "remote" &&
      cmd[3] === "list"
    ) {
      jjRemoteListCalls += 1;
      return "origin git@github.com:aguil/agents.git\n";
    }
    return undefined;
  };

  const first = await resolvePreferredRemoteScope(path, commandRunner);
  const second = await resolvePreferredRemoteScope(path, commandRunner);
  expect(first).toEqual({
    remoteName: "origin",
    host: "github.com",
    owner: "aguil",
    repo: "agents",
  });
  expect(second).toEqual(first);
  expect(jjRemoteListCalls).toBe(1);
});

test("resolvePreferredRemoteScope does not memoize resolution misses", async () => {
  const path = `/agents/remote-scope-miss-${Math.random().toString(36).slice(2)}`;
  let jjRemoteListCalls = 0;
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    if (cmd[0] === "git") {
      return undefined;
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "git" &&
      cmd[2] === "remote" &&
      cmd[3] === "list"
    ) {
      jjRemoteListCalls += 1;
      if (jjRemoteListCalls === 1) {
        return undefined;
      }
      return "origin git@github.com:aguil/agents.git\n";
    }
    return undefined;
  };

  expect(
    await resolvePreferredRemoteScope(path, commandRunner),
  ).toBeUndefined();
  expect(jjRemoteListCalls).toBe(1);
  expect(await resolvePreferredRemoteScope(path, commandRunner)).toEqual({
    remoteName: "origin",
    host: "github.com",
    owner: "aguil",
    repo: "agents",
  });
  expect(jjRemoteListCalls).toBe(2);
});

test("discoverPullRequest skips jj probes in non-jj workspaces when git works", async () => {
  const path = `/agents/pr-git-no-jj-${Math.random().toString(36).slice(2)}`;
  const commands: string[] = [];
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    commands.push(cmd.join(" "));
    if (cmd[0] === "jj") {
      throw new Error(
        `jj should not run for non-jj workspace: ${cmd.join(" ")}`,
      );
    }
    if (cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "HEAD") {
      return "cccccccccccccccccccccccccccccccccccccccc\n";
    }
    if (
      cmd[0] === "git" &&
      cmd[1] === "rev-parse" &&
      cmd[2] === "--abbrev-ref"
    ) {
      return undefined;
    }
    if (cmd[0] === "git" && cmd[1] === "remote" && cmd.length === 2) {
      return "origin\n";
    }
    if (cmd[0] === "git" && cmd[1] === "remote" && cmd[2] === "get-url") {
      return "git@github.com:aguil/agents.git\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      return JSON.stringify({
        number: 44,
        title: "Git only",
        body: "Body",
        url: "https://github.com/aguil/agents/pull/44",
        baseRefName: "main",
      });
    }
    return undefined;
  };

  expect((await discoverPullRequest(path, commandRunner, 44))?.number).toBe(44);
  expect(commands.some((c) => c.startsWith("jj "))).toBe(false);
});

test("discoverPullRequest scopes explicit PR lookup in a jj workspace", async () => {
  const path = `/agents/pr-jj-explicit-${Math.random().toString(36).slice(2)}`;
  const commands: string[] = [];
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    commands.push(cmd.join(" "));
    if (cmd[0] === "git") {
      return undefined;
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "log" &&
      cmd.includes("-r") &&
      cmd.includes("@")
    ) {
      return "jjcommit11111111111111111111111111111111\n";
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "git" &&
      cmd[2] === "remote" &&
      cmd[3] === "list"
    ) {
      return "origin git@github.com:aguil/agents.git\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      return JSON.stringify({
        number: 122,
        title: "feat(ci): enforce conventional breaking commit headers",
        body: "Body",
        url: "https://github.com/aguil/agents/pull/122",
        baseRefName: "main",
      });
    }
    return undefined;
  };

  const discovered = await discoverPullRequest(path, commandRunner, 122);
  expect(discovered?.number).toBe(122);
  expect(commands).toContain(
    "gh pr view 122 --repo aguil/agents --json number,title,body,url,baseRefName,headRefOid",
  );
});

test("discoverPullRequest uses the jj bookmark for implicit lookup", async () => {
  const path = `/agents/pr-jj-implicit-${Math.random().toString(36).slice(2)}`;
  const commands: string[] = [];
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    commands.push(cmd.join(" "));
    if (cmd[0] === "git") {
      return undefined;
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "log" &&
      cmd.includes("-r") &&
      cmd.includes("@")
    ) {
      return "jjcommit22222222222222222222222222222222\n";
    }
    if (cmd[0] === "jj" && cmd[1] === "bookmark" && cmd[2] === "list") {
      return "feat/conventional-commit-enforcement\n";
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "git" &&
      cmd[2] === "remote" &&
      cmd[3] === "list"
    ) {
      return "origin git@github.com:aguil/agents.git\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      return JSON.stringify({
        number: 122,
        title: "PR",
        body: "Body",
        url: "https://github.com/aguil/agents/pull/122",
        baseRefName: "main",
      });
    }
    return undefined;
  };

  expect((await discoverPullRequest(path, commandRunner))?.number).toBe(122);
  expect(commands).toContain(
    "gh pr view feat/conventional-commit-enforcement --repo aguil/agents --json number,title,body,url,baseRefName,headRefOid",
  );
});

test("discoverPullRequest uses one preferred bookmark when several match", async () => {
  const path = `/agents/pr-jj-multi-bookmark-${Math.random().toString(36).slice(2)}`;
  const commands: string[] = [];
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    commands.push(cmd.join(" "));
    if (cmd[0] === "git") {
      return undefined;
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "log" &&
      cmd.includes("-r") &&
      cmd.includes("@")
    ) {
      return "jjcommit55555555555555555555555555555555\n";
    }
    if (cmd[0] === "jj" && cmd[1] === "bookmark" && cmd[2] === "list") {
      return "main\nfeat/zeta\nfeat/alpha\n";
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "git" &&
      cmd[2] === "remote" &&
      cmd[3] === "list"
    ) {
      return "origin git@github.com:aguil/agents.git\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      return JSON.stringify({
        number: 55,
        title: "Preferred",
        body: "Body",
        url: "https://github.com/aguil/agents/pull/55",
        baseRefName: "main",
      });
    }
    return undefined;
  };

  expect((await discoverPullRequest(path, commandRunner))?.number).toBe(55);
  const ghViews = commands.filter((c) => c.startsWith("gh pr view "));
  expect(ghViews).toHaveLength(1);
  expect(ghViews[0]).toContain("feat/alpha");
  expect(ghViews[0]).not.toContain("feat/zeta");
  expect(ghViews[0]).not.toMatch(/\bmain\b/);
});

test("discoverPullRequest formats enterprise host for --repo scope", async () => {
  const path = `/agents/pr-ghe-scope-${Math.random().toString(36).slice(2)}`;
  const commands: string[] = [];
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    commands.push(cmd.join(" "));
    if (cmd[0] === "jj") {
      return undefined;
    }
    if (cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "HEAD") {
      return "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n";
    }
    if (
      cmd[0] === "git" &&
      cmd[1] === "rev-parse" &&
      cmd[2] === "--abbrev-ref"
    ) {
      return undefined;
    }
    if (cmd[0] === "git" && cmd[1] === "remote" && cmd.length === 2) {
      return "origin\n";
    }
    if (cmd[0] === "git" && cmd[1] === "remote" && cmd[2] === "get-url") {
      return "git@github.example.com:acme/widgets.git\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      return JSON.stringify({
        number: 9,
        title: "Enterprise PR",
        body: "Body",
        url: "https://github.example.com/acme/widgets/pull/9",
        baseRefName: "main",
      });
    }
    return undefined;
  };

  expect((await discoverPullRequest(path, commandRunner, 9))?.number).toBe(9);
  expect(commands).toContain(
    "gh pr view 9 --repo github.example.com/acme/widgets --json number,title,body,url,baseRefName,headRefOid",
  );
});

test("discoverPullRequest refetches when jj commit id changes", async () => {
  const path = `/agents/pr-jj-rev-cache-${Math.random().toString(36).slice(2)}`;
  let commitId = "jjrev1111111111111111111111111111111111";
  let ghCalls = 0;
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    if (cmd[0] === "git") {
      return undefined;
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "log" &&
      cmd.includes("-r") &&
      cmd.includes("@")
    ) {
      return `${commitId}\n`;
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "git" &&
      cmd[2] === "remote" &&
      cmd[3] === "list"
    ) {
      return "origin git@github.com:aguil/agents.git\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      ghCalls += 1;
      const title = ghCalls === 1 ? "First" : "Second";
      return JSON.stringify({
        number: 11,
        title,
        body: "Body",
        url: "https://github.com/aguil/agents/pull/11",
        baseRefName: "main",
      });
    }
    return undefined;
  };

  expect((await discoverPullRequest(path, commandRunner, 11))?.title).toBe(
    "First",
  );
  expect(ghCalls).toBe(1);
  expect((await discoverPullRequest(path, commandRunner, 11))?.title).toBe(
    "First",
  );
  expect(ghCalls).toBe(1);

  commitId = "jjrev2222222222222222222222222222222222";
  expect((await discoverPullRequest(path, commandRunner, 11))?.title).toBe(
    "Second",
  );
  expect(ghCalls).toBe(2);
});

test("discoverPullRequest refetches when jj bookmark selector changes", async () => {
  const path = `/agents/pr-jj-bookmark-cache-${Math.random().toString(36).slice(2)}`;
  const commitId = "jjrev3333333333333333333333333333333333";
  let bookmark = "feat/alpha";
  let ghCalls = 0;
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    if (cmd[0] === "git") {
      return undefined;
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "log" &&
      cmd.includes("-r") &&
      cmd.includes("@")
    ) {
      return `${commitId}\n`;
    }
    if (cmd[0] === "jj" && cmd[1] === "bookmark" && cmd[2] === "list") {
      return `${bookmark}\n`;
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "git" &&
      cmd[2] === "remote" &&
      cmd[3] === "list"
    ) {
      return "origin git@github.com:aguil/agents.git\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      expect(cmd).toContain(bookmark);
      ghCalls += 1;
      const n = ghCalls;
      return JSON.stringify({
        number: n,
        title: `PR ${n}`,
        body: "Body",
        url: `https://github.com/aguil/agents/pull/${n}`,
        baseRefName: "main",
      });
    }
    return undefined;
  };

  expect((await discoverPullRequest(path, commandRunner))?.number).toBe(1);
  expect(ghCalls).toBe(1);
  expect((await discoverPullRequest(path, commandRunner))?.number).toBe(1);
  expect(ghCalls).toBe(1);

  bookmark = "feat/beta";
  expect((await discoverPullRequest(path, commandRunner))?.number).toBe(2);
  expect(ghCalls).toBe(2);
});

test("discoverPullRequest includes memoized remote scope in gh --repo", async () => {
  const pathA = `/agents/pr-scope-a-${Math.random().toString(36).slice(2)}`;
  const pathB = `/agents/pr-scope-b-${Math.random().toString(36).slice(2)}`;
  const commands: string[] = [];
  const commandRunner = async (
    cmd: readonly string[],
    cwd: string,
  ): Promise<string | undefined> => {
    commands.push(`${cwd} :: ${cmd.join(" ")}`);
    if (cmd[0] === "git") {
      return undefined;
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "log" &&
      cmd.includes("-r") &&
      cmd.includes("@")
    ) {
      return "jjrev4444444444444444444444444444444444\n";
    }
    if (
      cmd[0] === "jj" &&
      cmd[1] === "git" &&
      cmd[2] === "remote" &&
      cmd[3] === "list"
    ) {
      if (cwd === pathA) {
        return "origin git@github.com:aguil/agents.git\n";
      }
      return "origin git@github.com:other/agents.git\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      return JSON.stringify({
        number: 15,
        title: "Scoped",
        body: "Body",
        url: "https://github.com/aguil/agents/pull/15",
        baseRefName: "main",
      });
    }
    return undefined;
  };

  expect((await discoverPullRequest(pathA, commandRunner, 15))?.number).toBe(
    15,
  );
  expect((await discoverPullRequest(pathB, commandRunner, 15))?.number).toBe(
    15,
  );
  expect(
    commands.some((c) =>
      c.includes(
        "gh pr view 15 --repo aguil/agents --json number,title,body,url,baseRefName,headRefOid",
      ),
    ),
  ).toBe(true);
  expect(
    commands.some((c) =>
      c.includes(
        "gh pr view 15 --repo other/agents --json number,title,body,url,baseRefName,headRefOid",
      ),
    ),
  ).toBe(true);
});

test("prefers explicit PR patch diff when review PR is provided", async () => {
  const commands: string[] = [];
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    commands.push(cmd.join(" "));
    if (cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "HEAD") {
      return "explicit-pr-patch-workspace-head\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      return JSON.stringify({
        number: 42,
        title: "Merged PR",
        body: "Body",
        url: "https://github.com/aguil/agents/pull/42",
        baseRefName: "main",
      });
    }
    if (cmd[0] === "gh" && cmd[1] === "api") {
      if (cmd.includes("--jq")) {
        return "deadbeefcafebabe\n";
      }
      return `diff --git a/${AGENTS_CODE_REVIEW_DIR}/runs/foo/result.json b/${AGENTS_CODE_REVIEW_DIR}/runs/foo/result.json
+ignored
diff --git a/src/main.ts b/src/main.ts
+added`;
    }
    return undefined;
  };

  const result = await collectReviewDiff("/repo", commandRunner, 42);
  expect(result.strategy).toBe("explicit_pr_patch");
  expect(result.reviewPr?.number).toBe(42);
  expect(result.reviewPr?.headSha).toBe("deadbeefcafebabe");
  expect(result.reviewPr?.reviewedAt).toBeTruthy();
  expect(result.diff).toContain("diff --git a/src/main.ts b/src/main.ts");
  expect(result.diff).not.toContain(
    `${AGENTS_CODE_REVIEW_DIR}/runs/foo/result.json`,
  );
  expect(commands).toContain(
    "gh api --hostname github.com repos/aguil/agents/pulls/42 --jq .head.sha",
  );
  expect(commands).toContain(
    "gh api --hostname github.com -H Accept: application/vnd.github.v3.diff repos/aguil/agents/pulls/42",
  );
  expect(commands.some((command) => command.startsWith("gh gh "))).toBe(false);
});

test("collectReviewDiff attaches reviewPr when PR is discovered implicitly", async () => {
  const isolationPath = `/agents/collect-implicit-review-pr-${Math.random().toString(36).slice(2)}`;
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    if (cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "HEAD") {
      return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n";
    }
    if (
      cmd[0] === "git" &&
      cmd[1] === "symbolic-ref" &&
      cmd[2] === "-q" &&
      cmd[3] === "--short" &&
      cmd[4] === "HEAD"
    ) {
      return "feat/cli-code-review-inbox\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      expect(cmd.includes("--json")).toBe(true);
      expect(cmd).toContain("feat/cli-code-review-inbox");
      expect(cmd).toContain("--repo");
      expect(cmd).toContain("aguil/agents");
      expect(cmd.some((t) => /^\d+$/.test(t))).toBe(false);
      return JSON.stringify({
        number: 27,
        title: "PR",
        body: "b",
        url: "https://github.com/aguil/agents/pull/27",
        baseRefName: "main",
        headRefOid: "deadbeef11111111111111111111111111111111",
      });
    }
    if (
      cmd[0] === "git" &&
      cmd[1] === "rev-parse" &&
      cmd[2] === "--abbrev-ref" &&
      cmd[3] === "--symbolic-full-name" &&
      cmd[4] === "@{u}"
    ) {
      return undefined;
    }
    if (cmd[0] === "git" && cmd[1] === "remote" && cmd.length === 2) {
      return "origin\n";
    }
    if (cmd[0] === "git" && cmd[1] === "remote" && cmd[2] === "get-url") {
      return "git@github.com:aguil/agents.git\n";
    }
    if (
      cmd[0] === "git" &&
      cmd[1] === "diff" &&
      cmd[2] === "--no-ext-diff" &&
      cmd[3] === "main...HEAD"
    ) {
      return "diff --git a/a.ts b/a.ts\n+ok\n";
    }
    if (cmd[0] === "jj") {
      return undefined;
    }
    throw new Error(`unexpected command: ${cmd.join(" ")}`);
  };

  const result = await collectReviewDiff(isolationPath, commandRunner);
  expect(result.strategy).toBe("pr_base_git");
  expect(result.baseRef).toBe("main");
  expect(result.reviewPr?.number).toBe(27);
  expect(result.reviewPr?.headSha).toBe(
    "deadbeef11111111111111111111111111111111",
  );
  expect(result.reviewPr?.reviewedAt).toBeTruthy();
});

test("falls back to base diff when explicit PR patch is unavailable", async () => {
  const commands: string[] = [];
  const commandRunner = async (
    cmd: readonly string[],
  ): Promise<string | undefined> => {
    commands.push(cmd.join(" "));
    if (cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "HEAD") {
      return "fallback-pr-patch-head\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      return JSON.stringify({
        number: 42,
        title: "Merged PR",
        body: "Body",
        url: "https://github.com/aguil/agents/pull/42",
        baseRefName: "main",
        headRefOid: "deadbeefcafebabe",
      });
    }
    if (cmd[0] === "git" && cmd[1] === "cat-file") {
      return "";
    }
    if (
      cmd[0] === "git" &&
      cmd[1] === "diff" &&
      cmd[3] === "main...deadbeefcafebabe"
    ) {
      return "diff --git a/src/a.ts b/src/a.ts\n+new";
    }
    if (cmd[0] === "gh" && cmd[1] === "api") {
      return undefined;
    }
    return undefined;
  };

  const result = await collectReviewDiff("/repo", commandRunner, 42);
  expect(result.strategy).toBe("pr_base_git_head");
  expect(result.baseRef).toBe("main");
  expect(commands).toContain(
    "gh api --hostname github.com -H Accept: application/vnd.github.v3.diff repos/aguil/agents/pulls/42",
  );
});

test("includes explicit PR metadata in diff strategy artifact", async () => {
  const provider = new RepositoryDiffProvider(async (cmd) => {
    if (cmd[0] === "git" && cmd[1] === "rev-parse" && cmd[2] === "HEAD") {
      return "strategy-artifact-head\n";
    }
    if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
      return JSON.stringify({
        number: 42,
        title: "Merged PR",
        body: "Body",
        url: "https://github.com/aguil/agents/pull/42",
        baseRefName: "main",
      });
    }
    if (cmd[0] === "gh" && cmd[1] === "api" && cmd.includes("--jq")) {
      return "0123456789abcdef";
    }
    if (cmd[0] === "gh" && cmd[1] === "api") {
      return "diff --git a/src/a.ts b/src/a.ts\n+new";
    }
    return undefined;
  });

  const artifacts = await provider.collect({
    workspacePath: "/repo",
    scratchpadPath: `/repo/${AGENTS_CODE_REVIEW_DIR}/runs/1`,
    pullRequestNumber: 42,
  });
  const strategy =
    artifacts.find((artifact) => artifact.id === "diff-strategy")?.content ??
    "";
  expect(strategy).toContain("Strategy: explicit_pr_patch");
  expect(strategy).toContain("PR Number: 42");
  expect(strategy).toContain("PR Head SHA: 0123456789abcdef");
  expect(strategy).toContain("Reviewed At:");
});

test("filters harness artifacts out of review diff", () => {
  const diff = `diff --git a/${AGENTS_CODE_REVIEW_DIR}/runs/foo/result.json b/${AGENTS_CODE_REVIEW_DIR}/runs/foo/result.json
index a..b 100644
--- a/${AGENTS_CODE_REVIEW_DIR}/runs/foo/result.json
+++ b/${AGENTS_CODE_REVIEW_DIR}/runs/foo/result.json
@@ -1 +1 @@
-old
+new
diff --git a/src/app.ts b/src/app.ts
index c..d 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1 +1 @@
-a
+b`;

  const filtered = filterReviewDiff(diff);
  expect(filtered).toContain("diff --git a/src/app.ts b/src/app.ts");
  expect(filtered).not.toContain(
    `${AGENTS_CODE_REVIEW_DIR}/runs/foo/result.json`,
  );
});

test("extracts referenced docs from PR descriptions", () => {
  const references = extractReferencedDocumentation(`
See [design](docs/architecture.md) and README.md.
Also referenced: https://github.com/aguil/another-repo/blob/main/docs/guide.md
And [external](https://example.com/docs)
`);

  expect(references).toEqual([
    { kind: "local-path", value: "README.md" },
    { kind: "local-path", value: "docs/architecture.md" },
    { kind: "url", value: "https://example.com/docs" },
    {
      kind: "url",
      value: "https://github.com/aguil/another-repo/blob/main/docs/guide.md",
    },
  ]);
});

test("fetch gating allows only same remote org links", () => {
  const remoteScope = {
    remoteName: "origin",
    host: "github.com",
    owner: "aguil",
    repo: "agents",
  };
  expect(
    shouldFetchReferencedUrl(
      "https://github.com/aguil/other-repo/blob/main/README.md",
      remoteScope,
    ).allowed,
  ).toBe(true);
  expect(
    shouldFetchReferencedUrl(
      "https://github.com/other-org/repo/blob/main/README.md",
      remoteScope,
    ).allowed,
  ).toBe(false);
});

test("rejects PR-referenced local docs that escape workspace via symlink", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "agents-doc-symlink-"));
  const outside = await mkdtemp(join(tmpdir(), "agents-doc-outside-"));
  try {
    await writeFile(join(outside, "secret.txt"), "do-not-read", "utf8");
    await symlink(join(outside, "secret.txt"), join(workspace, "docs-link.md"));

    const provider = new PullRequestReferencedDocsProvider({
      commandRunner: async (cmd) => {
        if (cmd[0] === "gh" && cmd[1] === "pr" && cmd[2] === "view") {
          return JSON.stringify({
            number: 1,
            title: "Test PR",
            body: "See docs-link.md",
            url: "https://github.com/aguil/agents/pull/1",
          });
        }
        return undefined;
      },
    });

    const artifacts = await provider.collect({
      workspacePath: workspace,
      scratchpadPath: workspace,
    });

    expect(
      artifacts.some((artifact) =>
        artifact.title.startsWith("PR Referenced Local Doc:"),
      ),
    ).toBe(false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("dedupes findings and derives severity status", () => {
  const finding: Finding = {
    id: "finding-1",
    severity: "critical",
    title: "Duplicate issue",
    description: "A validated review finding.",
    evidence: "The reproduction passed.",
    sourceRole: "security",
    file: "src/a.ts",
    line: 10,
    validation: { status: "verified", details: "Reproduced locally." },
  };

  const deduped = dedupeFindings([{ ...finding, id: "finding-2" }, finding]);

  expect(deduped).toHaveLength(1);
  expect(statusForFindings(deduped)).toBe("failed");
});

test("keeps rephrased findings distinct when semantic fingerprint differs", () => {
  const base: Finding = {
    id: "finding-1",
    severity: "warning",
    title: "Event sink does directory checks on every emitted event",
    description:
      "Event sink runs ensureDirectory on every write and orchestration awaits each call.",
    evidence:
      "JsonlFileEventSink.write calls ensureDirectory(dirname(path)) before appendFile.",
    sourceRole: "performance",
    file: "packages/telemetry/src/index.ts",
    line: 18,
    validation: { status: "verified", details: "Code-path review." },
  };
  const rephrased: Finding = {
    ...base,
    id: "finding-2",
    title: "Per-event ensureDirectory adds avoidable filesystem overhead",
    description:
      "Each telemetry event performs a directory check and the orchestrator waits on it.",
    evidence:
      "The event sink performs ensureDirectory before appending JSONL for each event.",
  };

  expect(findingFingerprint(base).split("|")[0]).toBe("performance");
  expect(dedupeFindings([base, rephrased])).toHaveLength(2);
});

test("does not merge distinct findings that share one location", () => {
  const left: Finding = {
    id: "finding-1",
    severity: "warning",
    title: "Missing authorization check on write path",
    description:
      "Mutation endpoint updates state without verifying caller permissions.",
    evidence:
      "writeConfig() is called before any authorize() guard in the handler.",
    sourceRole: "security",
    file: "src/handler.ts",
    line: 42,
    validation: {
      status: "verified",
      details: "Inspected call path around handler implementation.",
    },
  };
  const right: Finding = {
    ...left,
    id: "finding-2",
    title: "Expensive JSON parse in hot request path",
    description:
      "Handler reparses unchanged payload and doubles CPU work for each request.",
    evidence:
      "JSON.parse runs twice in the same handler branch without transformation.",
    sourceRole: "security",
  };

  expect(findingFingerprint(left)).not.toBe(findingFingerprint(right));
  expect(dedupeFindings([left, right])).toHaveLength(2);
});

test("validates finding shape before accepting agent output", () => {
  const invalid = validateFinding({
    id: "finding-1",
    severity: "info",
    title: "Not actionable",
  });

  expect(invalid.valid).toBe(false);
  expect(invalid.errors).toContain("severity must be critical or warning");
  expect(invalid.errors).toContain("description must be a non-empty string");
});

test("rejects echoed prompt templates only when the finding id contains a token", () => {
  const base = {
    severity: "warning" as const,
    title: "T",
    description: "D",
    evidence: "E",
    sourceRole: "quality",
    validation: { status: "verified" as const, details: "ok" },
  };
  // Build without a quoted `${...}` so biome noTemplateCurlyInString stays quiet.
  const echoedRoleToken = "$" + "{request.roleId}";

  const templateEcho = validateFinding({
    ...base,
    id: `${echoedRoleToken}-duplicate-calls`,
  });
  expect(templateEcho.valid).toBe(false);
  expect(templateEcho.errors).toContain(
    "id looks like an echoed prompt template",
  );

  const quotedCode = validateFinding({
    ...base,
    id: "quality-template-literal",
    description: `The code interpolates ${echoedRoleToken} in this path.`,
  });
  expect(quotedCode.valid).toBe(true);
});

test("coerces empty and null file or line before validating findings", () => {
  const base = {
    id: "finding-1",
    severity: "warning" as const,
    title: "T",
    description: "D",
    evidence: "E",
    sourceRole: "compliance",
    validation: { status: "verified" as const, details: "ok" },
  };

  const emptyFile = validateFinding({ ...base, file: "" });
  expect(emptyFile.valid).toBe(true);

  const nullFile = validateFinding({
    ...base,
    file: null as unknown as string,
  });
  expect(nullFile.valid).toBe(true);

  const nullLine = validateFinding({
    ...base,
    file: "a.ts",
    line: null as unknown as number,
  });
  expect(nullLine.valid).toBe(true);
  expect(nullLine.errors).toHaveLength(0);

  const stringLine = validateFinding({
    ...base,
    file: "a.ts",
    line: "42" as unknown as number,
  });
  expect(stringLine.valid).toBe(true);
});

test("structured evidence is optional, and rejected when malformed", () => {
  const base = {
    id: "finding-1",
    severity: "warning" as const,
    title: "T",
    description: "D",
    evidence: "E",
    sourceRole: "quality",
  };
  const withEvidence = (evidence: unknown) =>
    validateFinding({
      ...base,
      validation: { status: "verified" as const, details: "ok", evidence },
    });

  // Optional, so every recording predating ADR 0019 still validates (§2).
  expect(
    validateFinding({
      ...base,
      validation: { status: "verified", details: "ok" },
    }).valid,
  ).toBe(true);
  expect(withEvidence([]).valid).toBe(true);
  expect(
    withEvidence([
      { kind: "command", command: "bun test", exitCode: 0 },
      { kind: "source", file: "src/a.ts" },
      { kind: "source", file: "src/a.ts", line: 12 },
      { kind: "artifact", path: "context/diff.md" },
    ]).valid,
  ).toBe(true);

  // Present-and-malformed is a protocol error, not a silent downgrade to
  // unsubstantiated — the agent tried to cite something and got it wrong.
  expect(withEvidence("bun test").errors).toContain(
    "validation.evidence must be a list when present",
  );
  expect(withEvidence([{ kind: "screenshot" }]).errors).toContain(
    "validation.evidence[0].kind must be command, source, or artifact",
  );
  expect(withEvidence([{ kind: "command" }]).errors).toContain(
    "validation.evidence[0].command must be a non-empty string",
  );
  expect(
    withEvidence([{ kind: "source", file: "a.ts", line: 0 }]).errors,
  ).toContain(
    "validation.evidence[0].line must be a positive integer when present",
  );
  expect(withEvidence([{ kind: "artifact" }]).errors).toContain(
    "validation.evidence[0].path must be a non-empty string",
  );
});

test("an agent cannot mark its own finding unsubstantiated", () => {
  const finding = {
    id: "finding-1",
    severity: "warning",
    title: "T",
    description: "D",
    evidence: "E",
    sourceRole: "quality",
    validation: {
      status: "verified",
      details: "ok",
      evidence: [{ kind: "command", command: "bun test" }],
    },
    unsubstantiated: true,
  };

  const events = normalizeAgentOutputLine(
    {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review.",
      workspacePath: "/tmp/workspace",
      contextBundlePath: "/tmp/context.json",
      scratchpadPath: "/tmp/scratchpad",
      timeoutMs: 1_000,
      allowedCommands: [],
    },
    JSON.stringify({ finding }),
  );

  expect(events[0]?.type).toBe("finding");
  // Honoring the field would let a role take its own evidenced finding out of
  // run status and out of a posted review by adding one key.
  expect(
    (events[0]?.data as Record<string, unknown> | undefined)?.unsubstantiated,
  ).toBeUndefined();
});

test("deduplication prefers a substantiated finding over an unsubstantiated twin", () => {
  const base: Finding = {
    id: "unevidenced",
    severity: "warning",
    // Sorts first by title, so first-wins deduplication would keep this one.
    title: "A duplicated issue",
    description: "Same description.",
    evidence: "Same evidence.",
    sourceRole: "quality",
    file: "src/example.ts",
    line: 12,
    validation: { status: "verified", details: "Looks wrong." },
  };
  const evidenced: Finding = {
    ...base,
    id: "evidenced",
    validation: {
      ...base.validation,
      evidence: [{ kind: "command", command: "bun test", exitCode: 1 }],
    },
  };

  expect(findingFingerprint(base)).toBe(findingFingerprint(evidenced));

  const deduped = dedupeFindings(
    markUnsubstantiatedFindings([base, evidenced]),
  );

  // Keeping the unevidenced twin would drop the finding out of run status
  // entirely, reporting clean while holding a real finding.
  expect(deduped.map((entry) => entry.id)).toEqual(["evidenced"]);
  expect(statusForFindings(deduped)).toBe("warnings");
});

test("normalizes finding JSONL emitted by an agent", () => {
  const finding: Finding = {
    id: "finding-1",
    severity: "warning",
    title: "Verified issue",
    description: "A validated review finding.",
    evidence: "The reproduction passed.",
    sourceRole: "quality",
    validation: { status: "verified", details: "Reproduced locally." },
  };

  const events = normalizeAgentOutputLine(
    {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review this change.",
      workspacePath: "/tmp/workspace",
      contextBundlePath: "/tmp/context.json",
      scratchpadPath: "/tmp/scratchpad",
      timeoutMs: 1_000,
      allowedCommands: [],
    },
    JSON.stringify({ finding }),
  );

  expect(events).toHaveLength(1);
  expect(events[0]?.type).toBe("finding");
  expect(events[0]?.data).toEqual(finding);
});

test("strips empty file string from JSON finding envelope", () => {
  const events = normalizeAgentOutputLine(
    {
      runId: "run-1",
      roleId: "compliance",
      prompt: "Review.",
      workspacePath: "/tmp/workspace",
      contextBundlePath: "/tmp/context.json",
      scratchpadPath: "/tmp/scratchpad",
      timeoutMs: 1_000,
      allowedCommands: [],
    },
    JSON.stringify({
      finding: {
        id: "finding-1",
        severity: "warning",
        title: "Issue",
        description: "D",
        evidence: "E",
        sourceRole: "compliance",
        file: "",
        validation: { status: "verified", details: "ok" },
      },
    }),
  );

  expect(events).toHaveLength(1);
  expect(events[0]?.type).toBe("finding");
  const data = events[0]?.data as Finding;
  expect(data.file).toBeUndefined();
});

test("creates pending PR review comments only for anchorable findings", () => {
  const anchorable: Finding = {
    id: "finding-1",
    severity: "warning",
    title: "Anchored issue",
    description: "A validated review finding.",
    evidence: "The reproduction passed.",
    sourceRole: "quality",
    file: "src/app.ts",
    line: 12,
    validation: { status: "verified", details: "Reproduced locally." },
  };
  const summaryOnly: Finding = {
    ...anchorable,
    id: "finding-2",
    file: undefined,
  };

  const comments = findingsToPendingReviewComments([anchorable, summaryOnly]);
  expect(comments).toHaveLength(1);
  expect(comments[0]).toEqual({
    path: "src/app.ts",
    line: 12,
    side: "RIGHT",
    body: expect.stringContaining("Anchored issue"),
  });
});

test("defaults review summary style to impact", () => {
  expect(parseReviewSummaryStyle(undefined)).toBe("impact");
});

test("unsubstantiated findings are withheld from a pull request by default", () => {
  const base: Finding = {
    id: "counted",
    severity: "warning",
    title: "Evidenced issue",
    description: "D",
    evidence: "E",
    sourceRole: "quality",
    file: "src/app.ts",
    line: 12,
    validation: {
      status: "verified",
      details: "ok",
      evidence: [{ kind: "command", command: "bun test" }],
    },
  };
  const uncounted: Finding = {
    ...base,
    id: "uncounted",
    validation: { status: "verified", details: "ok" },
    unsubstantiated: true,
  };
  const findings = [base, uncounted];

  // A pull request comment is a change request read by everyone on the thread;
  // the gate does not count this finding, so it is not broadcast unasked.
  const byDefault = partitionForPublication(findings, []);
  expect(byDefault.publishable.map((f) => f.id)).toEqual(["counted"]);
  expect(byDefault.withheld.map((f) => f.id)).toEqual(["uncounted"]);

  // ...but an operator who has read it can promote it, by id or wholesale.
  expect(
    partitionForPublication(findings, ["uncounted"]).publishable.map(
      (f) => f.id,
    ),
  ).toEqual(["counted", "uncounted"]);
  expect(
    partitionForPublication(findings, "all").publishable.map((f) => f.id),
  ).toEqual(["counted", "uncounted"]);
  expect(partitionForPublication(findings, "all").withheld).toEqual([]);

  // A typo must not quietly withhold the finding the operator meant to post.
  expect(() => partitionForPublication(findings, ["uncountd"])).toThrow(
    "not withheld findings: uncountd",
  );
  // Including a typo that happens to name a substantiated finding: promoting
  // one is a no-op, so accepting it would let preflight pass while the finding
  // the operator meant to publish stayed withheld and unmentioned.
  expect(() => partitionForPublication(findings, ["counted"])).toThrow(
    "not withheld findings: counted",
  );
});

test("parses the include-unsubstantiated promotion list", () => {
  expect(parseIncludeUnsubstantiated(undefined)).toEqual([]);
  expect(parseIncludeUnsubstantiated("all")).toBe("all");
  expect(parseIncludeUnsubstantiated(" a , b ")).toEqual(["a", "b"]);
  // Present but empty is a mistake, not a request to promote nothing.
  expect(parseIncludeUnsubstantiated("  ")).toBeUndefined();
  expect(parseIncludeUnsubstantiated(",")).toBeUndefined();
});

test("rejects invalid review summary style", () => {
  expect(parseReviewSummaryStyle("unknown")).toBeUndefined();
});

test("loads stored review result findings and metadata", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "agents-post-only-load-"));
  try {
    const path = join(workspace, "result.json");
    await writeFile(
      path,
      JSON.stringify({
        findings: [
          {
            id: "finding-1",
            severity: "warning",
            title: "Stored issue",
            description: "A validated review finding.",
            evidence: "The reproduction passed.",
            sourceRole: "quality",
            validation: { status: "verified", details: "Reproduced locally." },
          },
        ],
        metadata: {
          pr_number: "1",
          pr_reviewed_head_sha: "deadbeef",
        },
      }),
      "utf8",
    );

    const loaded = await loadStoredReviewResult(path);
    expect(loaded.findings).toHaveLength(1);
    expect(loaded.metadata?.pr_number).toBe("1");
    expect(loaded.metadata?.pr_reviewed_head_sha).toBe("deadbeef");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("discovers latest run result path", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "agents-post-only-discover-"));
  try {
    const runsRoot = join(workspace, AGENTS_CODE_REVIEW_DIR, "runs");
    await mkdir(join(runsRoot, "code-review-20260501120000-aaaa"), {
      recursive: true,
    });
    await mkdir(join(runsRoot, "code-review-20260502120000-bbbb"), {
      recursive: true,
    });
    await writeFile(
      join(runsRoot, "code-review-20260501120000-aaaa", "result.json"),
      "{}\n",
      "utf8",
    );
    await writeFile(
      join(runsRoot, "code-review-20260502120000-bbbb", "result.json"),
      "{}\n",
      "utf8",
    );

    const discovered = await discoverLatestResultPath(workspace);
    expect(discovered).toBe(
      join(runsRoot, "code-review-20260502120000-bbbb", "result.json"),
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("discoverLatestResultPath ignores dry-run when selecting post artifact", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "agents-post-disc-over-"));
  try {
    const runsRoot = join(workspace, AGENTS_CODE_REVIEW_DIR, "runs");
    const dryRoot = join(workspace, AGENTS_CODE_REVIEW_DIR, "dry-run");
    await mkdir(join(runsRoot, "code-review-20260501120000-aaaa"), {
      recursive: true,
    });
    await mkdir(join(dryRoot, "code-review-20260503120000-zzzz"), {
      recursive: true,
    });
    await writeFile(
      join(runsRoot, "code-review-20260501120000-aaaa", "result.json"),
      "{}\n",
      "utf8",
    );
    await writeFile(
      join(dryRoot, "code-review-20260503120000-zzzz", "result.json"),
      "{}\n",
      "utf8",
    );

    const discovered = await discoverLatestResultPath(workspace);
    expect(discovered).toBe(
      join(runsRoot, "code-review-20260501120000-aaaa", "result.json"),
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("firstAnchorableDiffReviewPosition returns undefined for empty context", () => {
  expect(firstAnchorableDiffReviewPosition(new Map())).toBeUndefined();
});

test("firstAnchorableDiffReviewPosition skips empty file maps", () => {
  const ctx = new Map<string, ReadonlyMap<number, number>>([
    ["empty.ts", new Map()],
    ["x.ts", new Map([[1, 10]])],
  ]);
  expect(firstAnchorableDiffReviewPosition(ctx)).toEqual({
    path: "x.ts",
    position: 10,
  });
});

test("firstAnchorableDiffReviewPosition uses first non-empty file in map order and minimum position", () => {
  const ctx = new Map<string, ReadonlyMap<number, number>>([
    [
      "b.ts",
      new Map([
        [2, 100],
        [3, 2],
      ]),
    ],
    ["a.ts", new Map([[1, 1]])],
  ]);
  expect(firstAnchorableDiffReviewPosition(ctx)).toEqual({
    path: "b.ts",
    position: 2,
  });
});

test("firstNonCollidingAnchorableDiffReviewPosition skips positions already used", () => {
  const ctx = new Map<string, ReadonlyMap<number, number>>([
    [
      "b.ts",
      new Map([
        [2, 2],
        [3, 5],
      ]),
    ],
    ["a.ts", new Map([[1, 1]])],
  ]);
  expect(
    firstNonCollidingAnchorableDiffReviewPosition(
      ctx,
      new Set([`b.ts\u0000${2}`]),
    ),
  ).toEqual({ path: "b.ts", position: 5 });
});

test("firstNonCollidingAnchorableDiffReviewPosition advances to next file when first file is exhausted", () => {
  const ctx = new Map<string, ReadonlyMap<number, number>>([
    ["b.ts", new Map([[2, 2]])],
    ["a.ts", new Map([[1, 1]])],
  ]);
  expect(
    firstNonCollidingAnchorableDiffReviewPosition(
      ctx,
      new Set([`b.ts\u0000${2}`]),
    ),
  ).toEqual({ path: "a.ts", position: 1 });
});

test("builds triage review summary body", () => {
  const finding: Finding = {
    id: "finding-1",
    severity: "warning",
    title: "Anchored issue",
    description: "A validated review finding.",
    evidence: "The reproduction passed.",
    sourceRole: "quality",
    file: "src/app.ts",
    line: 12,
    validation: { status: "verified", details: "Reproduced locally." },
  };

  const body = buildPendingReviewSummaryBody({
    style: "triage",
    findings: [finding],
    postedCommentCount: 1,
    skippedUnanchorable: 0,
  });

  expect(body).toContain("## At a Glance");
  expect(body).toContain("## Fix Now");
  expect(body).toContain("🔴 0 critical, ⚠️ 1 warning");
  expect(body).toContain("- ⚠️ Anchored issue (src/app.ts:12)");
  expect(body).toContain("- ✅ No follow-up findings.");
});

test("impact summary review coverage notes lite triage omissions", () => {
  const body = buildPendingReviewSummaryBody({
    style: "impact",
    findings: [],
    postedCommentCount: 0,
    skippedUnanchorable: 0,
    runMetadata: {
      triage: "lite",
      completed_roles: "security,quality,compliance",
    },
  });

  expect(body).toContain("### Review coverage");
  expect(body).toContain("Triage tier **lite**");
  expect(body).toContain("Runtime / Performance");
  expect(body).toContain("not scheduled");
});

test("resolveAdapterModelFromMetadata picks adapter-specific model field", () => {
  expect(
    resolveAdapterModelFromMetadata({
      adapter: "cursor",
      cursor_model: "sonnet-4",
      claude_model: "claude-sonnet-4",
    }),
  ).toBe("sonnet-4");
  expect(
    resolveAdapterModelFromMetadata({
      adapter: "opencode",
      opencode_model: "opencode/gpt-5.3-codex",
    }),
  ).toBe("opencode/gpt-5.3-codex");
});

test("resolveAdapterModelFromMetadata includes per-role model overrides", () => {
  // --models with no --model: provenance still names the per-role map.
  expect(
    resolveAdapterModelFromMetadata({
      adapter: "cursor",
      cursor_model: "",
      cursor_models: "security=strong",
    }),
  ).toBe("per-role security=strong");
  // Both set: the global fallback and the overrides both appear, so a
  // role spawned under an override is not attributed to the fallback.
  expect(
    resolveAdapterModelFromMetadata({
      adapter: "claude",
      claude_model: "base",
      claude_models: "quality=fast,security=strong",
    }),
  ).toBe("base; per-role quality=fast,security=strong");
});

test("review provenance section lists reviewer and agent in summary", () => {
  const lines = formatReviewProvenanceSectionLines({
    reviewerLogin: "jasona",
    runId: "code-review-20260501120000-aaaa",
    runMetadata: {
      adapter: "cursor",
      cursor_model: "sonnet-4",
    },
  });
  expect(lines.join("\n")).toContain("### Review provenance");
  expect(lines.join("\n")).toContain("Reviewer: @jasona");
  expect(lines.join("\n")).toContain("Agent: cursor (sonnet-4)");
  expect(lines.join("\n")).toContain("code-review-20260501120000-aaaa");

  const body = buildPendingReviewSummaryBody({
    style: "impact",
    findings: [],
    postedCommentCount: 0,
    skippedUnanchorable: 0,
    runMetadata: {
      adapter: "cursor",
      cursor_model: "sonnet-4",
    },
    provenance: {
      reviewerLogin: "jasona",
      runId: "code-review-20260501120000-aaaa",
      runMetadata: {
        adapter: "cursor",
        cursor_model: "sonnet-4",
      },
    },
  });
  expect(body).toContain("### Review provenance");
  expect(body).toContain("Reviewer: @jasona");
  expect(body).toContain("Agent: cursor (sonnet-4)");
});

test("inline pending review comments include agent and role provenance footer", () => {
  const finding: Finding = {
    id: "f-prov",
    severity: "warning",
    title: "Anchored issue",
    description: "d",
    evidence: "e",
    sourceRole: "security",
    file: "src/app.ts",
    line: 12,
    validation: { status: "verified", details: "ok" },
  };
  const comments = findingsToPendingReviewComments([finding], {
    reviewerLogin: "jasona",
    runMetadata: { adapter: "claude", claude_model: "claude-sonnet-4" },
  });
  expect(comments[0]?.body).toContain("@jasona");
  expect(comments[0]?.body).toContain("Agent: claude (claude-sonnet-4)");
  expect(comments[0]?.body).toContain("Role: Security");
});

test("impact summary review coverage lists timed-out scheduled role", () => {
  const body = buildPendingReviewSummaryBody({
    style: "impact",
    findings: [],
    postedCommentCount: 0,
    skippedUnanchorable: 0,
    runMetadata: {
      triage: "full",
      completed_roles: "quality,compliance,performance",
      timed_out_roles: "security",
    },
  });

  expect(body).toContain("**Security:** not performed");
  expect(body).toContain("timed out");
});

test("impact summary buckets unknown or empty sourceRole without throwing", () => {
  const base = {
    id: "f-bad-role",
    severity: "warning" as const,
    title: "Role plumbing",
    description: "d",
    evidence: "e",
    validation: { status: "verified" as const, details: "ok" },
    file: "x.ts",
    line: 1,
  };
  const body = buildPendingReviewSummaryBody({
    style: "impact",
    findings: [
      { ...base, id: "f-empty", sourceRole: "" },
      { ...base, id: "f-weird", sourceRole: "  Performance  " },
    ],
    postedCommentCount: 0,
    skippedUnanchorable: 0,
  });

  expect(body).toContain("### Uncategorized findings");
  expect(body).toContain("Role plumbing");
});

test("detects file:line anchors outside the PR diff map", () => {
  const finding: Finding = {
    id: "f1",
    severity: "warning",
    title: "x",
    description: "d",
    evidence: "e",
    sourceRole: "quality",
    file: "a.ts",
    line: 5,
    validation: { status: "verified", details: "ok" },
  };
  const empty = new Map<string, ReadonlyMap<number, number>>();
  expect(findingHasNonPostablePrLineAnchor(finding, empty)).toBe(true);

  const wrongLine = new Map<string, ReadonlyMap<number, number>>([
    ["a.ts", new Map([[10, 1]])],
  ]);
  expect(findingHasNonPostablePrLineAnchor(finding, wrongLine)).toBe(true);

  const match = new Map<string, ReadonlyMap<number, number>>([
    ["a.ts", new Map([[5, 1]])],
  ]);
  expect(findingHasNonPostablePrLineAnchor(finding, match)).toBe(false);

  const noLine: Finding = { ...finding, line: undefined };
  expect(findingHasNonPostablePrLineAnchor(noLine, wrongLine)).toBe(false);
});

test("detects file path not in PR changed-files list", () => {
  const finding: Finding = {
    id: "f1",
    severity: "warning",
    title: "x",
    description: "d",
    evidence: "e",
    sourceRole: "quality",
    file: "other.ts",
    line: 1,
    validation: { status: "verified", details: "ok" },
  };
  const ctx = new Map<string, ReadonlyMap<number, number>>([
    ["src/app.ts", new Map([[1, 1]])],
  ]);
  expect(findingUsesFileNotInPrChangedFiles(finding, ctx)).toBe(true);
  expect(
    findingUsesFileNotInPrChangedFiles({ ...finding, file: "src/app.ts" }, ctx),
  ).toBe(false);
});

test("impact summary annotates findings that are not inline-postable when PR diff context is provided", () => {
  const onHunk: Finding = {
    id: "finding-hunk",
    severity: "warning",
    title: "On hunk",
    description: "Validated.",
    evidence: "Evidence.",
    sourceRole: "quality",
    file: "src/app.ts",
    line: 10,
    validation: { status: "verified", details: "Verified." },
  };
  const offHunk: Finding = {
    ...onHunk,
    id: "finding-off",
    title: "Off hunk",
    line: 99,
  };
  const wrongFile: Finding = {
    ...onHunk,
    id: "finding-other",
    title: "Other file",
    file: "src/other.ts",
    line: 10,
  };
  const prDiffContext = new Map<string, ReadonlyMap<number, number>>([
    ["src/app.ts", new Map([[10, 1]])],
  ]);

  const body = buildPendingReviewSummaryBody({
    style: "impact",
    findings: [onHunk, offHunk, wrongFile],
    postedCommentCount: 1,
    skippedUnanchorable: 2,
    prDiffContext,
  });

  expect(body).toContain("- ⚠️ On hunk (src/app.ts:10)");
  expect(body).not.toContain("On hunk (src/app.ts:10) —");
  expect(body).toContain("- Skipped outside PR diff: 2");
  expect(body).toContain("line is not on a PR diff hunk");
  expect(body).toContain("file is not in this PR's changed files");
});

test("builds impact review summary body", () => {
  const finding: Finding = {
    id: "finding-1",
    severity: "warning",
    title: "Perf issue",
    description: "A validated review finding.",
    evidence: "The reproduction passed.",
    sourceRole: "performance",
    file: "src/app.ts",
    line: 12,
    validation: { status: "verified", details: "Reproduced locally." },
  };

  const body = buildPendingReviewSummaryBody({
    style: "impact",
    findings: [finding],
    postedCommentCount: 1,
    skippedUnanchorable: 0,
  });

  expect(body).toContain("## Impact Summary");
  expect(body).toContain("### Runtime / Performance");
  expect(body).toContain("- ⚠️ Perf issue (src/app.ts:12)");
  expect(body).toContain("- ✅ No security findings.");
  expect(body).toContain("- ✅ No quality findings.");
  expect(body).toContain("- ✅ No compliance findings.");
});

test("builds evidence review summary body", () => {
  const finding: Finding = {
    id: "finding-1",
    severity: "warning",
    title: "Doc mismatch",
    description: "A validated review finding.",
    evidence: "The reproduction passed.",
    sourceRole: "compliance",
    file: "README.md",
    line: 12,
    validation: { status: "verified", details: "Reproduced locally." },
  };

  const body = buildPendingReviewSummaryBody({
    style: "evidence",
    findings: [finding],
    postedCommentCount: 1,
    skippedUnanchorable: 0,
  });

  expect(body).toContain("## Why / Evidence / Fix");
  expect(body).toContain("### Finding 1: ⚠️ Doc mismatch");
});

test("formats pending review comments with severity emojis", () => {
  const findings: Finding[] = [
    {
      id: "finding-critical",
      severity: "critical",
      title: "Critical issue",
      description: "A critical validated finding.",
      evidence: "Critical evidence.",
      sourceRole: "security",
      file: "src/security.ts",
      line: 7,
      validation: { status: "verified", details: "Reproduced locally." },
    },
    {
      id: "finding-warning",
      severity: "warning",
      title: "Warning issue",
      description: "A warning validated finding.",
      evidence: "Warning evidence.",
      sourceRole: "quality",
      file: "src/quality.ts",
      line: 9,
      validation: { status: "verified", details: "Reproduced locally." },
    },
  ];

  const comments = findingsToPendingReviewComments(findings);

  expect(comments[0]?.body).toContain("### 🔴 Critical issue");
  expect(comments[0]?.body).not.toContain("CRITICAL:");
  expect(comments[1]?.body).toContain("### ⚠️ Warning issue");
  expect(comments[1]?.body).not.toContain("WARNING:");
});

test("pending review comments lead with the finding and collapse the rest", () => {
  const finding: Finding = {
    id: "finding-collapsed",
    severity: "warning",
    title: "Collapsed issue",
    description: "What is wrong.",
    evidence: "Where it shows.",
    sourceRole: "quality",
    file: "src/app.ts",
    line: 3,
    validation: { status: "verified", details: "Reproduced locally." },
  };
  const provenance = {
    reviewerLogin: "octo",
    runMetadata: {
      adapter: "claude",
      triage: "full",
      completed_roles: "security,performance,quality,compliance",
    },
  };

  const inline =
    findingsToPendingReviewComments([finding], provenance)[0]?.body ?? "";
  const open = inline.indexOf("<details>");
  const close = inline.indexOf("</details>");
  expect(inline.indexOf("What is wrong.")).toBeLessThan(open);
  for (const collapsed of ["Where it shows.", "Reproduced locally.", "@octo"]) {
    expect(inline.indexOf(collapsed)).toBeGreaterThan(open);
    expect(inline.indexOf(collapsed)).toBeLessThan(close);
  }
  // The resolved-thread scan matches the marker on the raw body.
  expect(inline.indexOf("<!-- finding:")).toBeGreaterThan(close);

  for (const style of ["triage", "impact", "evidence"] as const) {
    const summary = (runMetadata: Readonly<Record<string, string>>) =>
      buildPendingReviewSummaryBody({
        style,
        findings: [finding],
        postedCommentCount: 1,
        skippedUnanchorable: 0,
        runMetadata,
        provenance: { ...provenance, runMetadata },
      });
    const body = summary(provenance.runMetadata);
    const details = body.indexOf(
      "<details>\n<summary>Review provenance and coverage</summary>",
    );
    expect(body.indexOf("Collapsed issue")).toBeLessThan(details);
    expect(body.indexOf("### Review provenance")).toBeGreaterThan(details);
    expect(body.indexOf("### Review coverage")).toBeGreaterThan(details);
    expect(body.endsWith("</details>")).toBe(true);
    if (style === "impact") {
      // Only areas with findings get a visible section.
      expect(body.indexOf("### Correctness / Quality")).toBeLessThan(details);
      expect(body).not.toContain("### Security");
      expect(body.indexOf("### No findings")).toBeGreaterThan(details);
      expect(body.indexOf("- ✅ No security findings.")).toBeGreaterThan(
        details,
      );
    }

    // A reviewer that did not finish is shown, not folded away.
    expect(
      summary({
        ...provenance.runMetadata,
        completed_roles: "performance,quality,compliance",
        timed_out_roles: "security",
      }),
    ).toContain(
      "<details open>\n<summary>Review provenance and coverage</summary>",
    );
  }
});

test("impact summary claims no findings only for roles that completed", () => {
  const finding: Finding = {
    id: "finding-quality",
    severity: "warning",
    title: "Quality issue",
    description: "d",
    evidence: "e",
    sourceRole: "quality",
    file: "src/app.ts",
    line: 3,
    validation: { status: "verified", details: "ok" },
  };
  const body = (runMetadata: Readonly<Record<string, string>>) =>
    buildPendingReviewSummaryBody({
      style: "impact",
      findings: [finding],
      postedCommentCount: 1,
      skippedUnanchorable: 0,
      runMetadata,
    });

  // Lite tier omits performance; security timed out; compliance failed.
  const gaps = body({
    triage: "lite",
    completed_roles: "quality",
    timed_out_roles: "security",
    failed_roles: "compliance",
  });
  expect(gaps).not.toContain("No security findings.");
  expect(gaps).not.toContain("No performance findings.");
  expect(gaps).not.toContain("No compliance findings.");
  expect(gaps).not.toContain("### No findings");
  expect(gaps).toContain("**Security:** not performed");

  // A scheduled role with no recorded outcome was not checked either.
  const unrecorded = body({ triage: "full", completed_roles: "quality" });
  expect(unrecorded).not.toContain("No security findings.");

  const complete = body({
    triage: "full",
    completed_roles: "security,performance,quality,compliance",
  });
  expect(complete).toContain("- ✅ No security findings.");
  expect(complete).toContain("- ✅ No performance findings.");
  expect(complete).toContain("- ✅ No compliance findings.");
});

test("a clean review with an unfinished reviewer does not close green", () => {
  const bodies = (runMetadata: Readonly<Record<string, string>>) =>
    (["triage", "impact", "evidence"] as const).map((style) =>
      buildPendingReviewSummaryBody({
        style,
        findings: [],
        postedCommentCount: 0,
        skippedUnanchorable: 0,
        runMetadata,
      }),
    );
  const unfinished: readonly Readonly<Record<string, string>>[] = [
    {
      triage: "full",
      completed_roles: "performance,quality,compliance",
      timed_out_roles: "security",
    },
    {
      triage: "full",
      completed_roles: "performance,quality,compliance",
      failed_roles: "security",
    },
    { triage: "full", completed_roles: "performance,quality,compliance" },
  ];
  for (const runMetadata of unfinished) {
    for (const body of bodies(runMetadata)) {
      expect(body).not.toContain("code looks good");
      expect(body).toContain("the review is incomplete");
    }
  }
  // A role the tier omits by design is not a gap.
  for (const body of bodies({
    triage: "lite",
    completed_roles: "security,quality,compliance",
  })) {
    expect(body).toContain("✅ No findings - code looks good!");
  }
});

test("builds evidence review summary no-findings body with green check", () => {
  const body = buildPendingReviewSummaryBody({
    style: "evidence",
    findings: [],
    postedCommentCount: 0,
    skippedUnanchorable: 0,
  });

  expect(body).toContain("✅ No findings - code looks good!");
});

test("builds impact review summary no-findings body with green check", () => {
  const body = buildPendingReviewSummaryBody({
    style: "impact",
    findings: [],
    postedCommentCount: 0,
    skippedUnanchorable: 0,
  });

  expect(body).toContain("## Impact Summary");
  expect(body).toContain("✅ No findings - code looks good!");
  expect(body).not.toContain("### Security");
});

test("builds triage review summary no-findings body with green check", () => {
  const body = buildPendingReviewSummaryBody({
    style: "triage",
    findings: [],
    postedCommentCount: 0,
    skippedUnanchorable: 0,
  });

  expect(body).toContain("## At a Glance");
  expect(body).toContain("🔴 0 critical, ⚠️ 0 warning");
  expect(body).toContain("✅ No findings - code looks good!");
  expect(body).not.toContain("## Fix Now");
});

test("formats subsection empty states with green check emoji", () => {
  const securityFinding: Finding = {
    id: "finding-1",
    severity: "critical",
    title: "Security issue",
    description: "A security finding.",
    evidence: "Evidence here.",
    sourceRole: "security",
    file: "src/app.ts",
    line: 10,
    validation: { status: "verified", details: "Verified." },
  };

  const impactBody = buildPendingReviewSummaryBody({
    style: "impact",
    findings: [securityFinding],
    postedCommentCount: 1,
    skippedUnanchorable: 0,
  });

  expect(impactBody).toContain("- 🔴 Security issue (src/app.ts:10)");
  expect(impactBody).toContain("- ✅ No performance findings.");
  expect(impactBody).toContain("- ✅ No quality findings.");
  expect(impactBody).toContain("- ✅ No compliance findings.");

  const triageBody = buildPendingReviewSummaryBody({
    style: "triage",
    findings: [securityFinding],
    postedCommentCount: 1,
    skippedUnanchorable: 0,
  });

  expect(triageBody).toContain("- 🔴 Security issue (src/app.ts:10)");
  expect(triageBody).toContain("- ✅ No follow-up findings.");
});

test("renders severity emojis in markdown report", () => {
  const critical: Finding = {
    id: "finding-critical",
    severity: "critical",
    title: "Critical security issue",
    description: "A critical problem.",
    evidence: "Evidence here.",
    sourceRole: "security",
    validation: { status: "verified", details: "Validated." },
  };
  const warning: Finding = {
    id: "finding-warning",
    severity: "warning",
    title: "Warning performance issue",
    description: "A warning problem.",
    evidence: "Evidence here.",
    sourceRole: "performance",
    validation: { status: "verified", details: "Validated." },
  };

  const report = renderMarkdownReport({
    runId: "run-1",
    status: "failed",
    findings: [critical, warning],
    artifacts: [],
  });

  expect(report).toContain("## 1. 🔴 Critical security issue");
  expect(report).toContain("## 2. ⚠️ Warning performance issue");
  expect(report).not.toContain("CRITICAL:");
  expect(report).not.toContain("WARNING:");
});

test("the report lists unsubstantiated findings in their own section", () => {
  const counted: Finding = {
    id: "finding-counted",
    severity: "warning",
    title: "Evidenced issue",
    description: "A warning problem.",
    evidence: "Evidence here.",
    sourceRole: "performance",
    validation: {
      status: "verified",
      details: "Validated.",
      evidence: [{ kind: "command", command: "bun test" }],
    },
  };
  const uncounted: Finding = {
    ...counted,
    id: "finding-uncounted",
    severity: "critical",
    title: "Unevidenced issue",
    validation: { status: "verified", details: "Looked at it." },
    unsubstantiated: true,
  };

  const report = renderMarkdownReport({
    runId: "run-1",
    status: "warnings",
    findings: [counted, uncounted],
    artifacts: [],
  });

  // The numbered body holds only what counts, so an operator reading the top
  // of the report sees the gate's view.
  expect(report).toContain("## 1. ⚠️ Evidenced issue");
  expect(report).not.toContain("## 2.");
  // But the uncounted one is present rather than silently gone, which is the
  // whole point of ADR 0019 — and present in enough detail to act on, since
  // this section is the only place it appears.
  // A summary that said "no findings" above a list of findings would be the
  // original defect in the line an operator reads first.
  expect(report).toContain(
    "1 verified finding. 1 further finding reported but not counted.",
  );
  expect(report).toContain("## Reported but not counted (1)");
  expect(report).toContain("### 🔴 Unevidenced issue");
  expect(report).toContain("A warning problem.");
  expect(report).toContain("Evidence: Evidence here.");
  expect(report).toContain("Validation: verified - Looked at it.");
});

test("uses unknown severity fallback emoji", () => {
  expect(severityEmoji("critical")).toBe("🔴");
  expect(severityEmoji("warning")).toBe("⚠️");
  expect(severityEmoji("info" as Finding["severity"])).toBe("❓");
});

test("builds opencode command behind the adapter boundary", () => {
  const command = buildOpenCodeCommand(
    {
      runId: "run-1",
      roleId: "security",
      prompt: "Review this change.",
      workspacePath: "/repo",
      contextBundlePath: "/scratch/context.json",
      scratchpadPath: "/scratch/roles/security",
      timeoutMs: 1_000,
      allowedCommands: ["bun test"],
    },
    "/scratch/roles/security/security.request.json",
    {
      executable: "opencode-test",
      model: "provider/model",
      variant: "minimal",
      agent: "reviewer",
      pure: true,
    },
  );

  expect(command.slice(0, 6)).toEqual([
    "opencode-test",
    "run",
    "--format",
    "json",
    "--dir",
    "/repo",
  ]);
  expect(command).toContain("provider/model");
  expect(command).toContain("minimal");
  expect(command).toContain("reviewer");
  expect(command).toContain("--pure");
  expect(command.at(-1)).toContain("security code-review specialist");
});

test("per-role models entry beats the global model, absent role falls back", () => {
  expect(
    resolveModelForRole("security", {
      model: "provider/default",
      models: { security: "provider/strong" },
    }),
  ).toBe("provider/strong");
  expect(
    resolveModelForRole("quality", {
      model: "provider/default",
      models: { security: "provider/strong" },
    }),
  ).toBe("provider/default");
  // No model anywhere: undefined, so no --model flag and the CLI's own
  // default applies.
  expect(
    resolveModelForRole("quality", { models: { security: "provider/strong" } }),
  ).toBeUndefined();
});

test("builders route per-role models into --model at spawn time", () => {
  const request = {
    runId: "run-1",
    roleId: "security",
    prompt: "Review this change.",
    workspacePath: "/repo",
    contextBundlePath: "/scratch/context.json",
    scratchpadPath: "/scratch/roles/security",
    timeoutMs: 1_000,
    allowedCommands: ["bun test"],
  };
  const requestPath = "/scratch/roles/security/security.request.json";
  const options = {
    model: "provider/default",
    models: { security: "provider/strong" },
  };

  const opencode = buildOpenCodeCommand(request, requestPath, options);
  expect(opencode).toContain("provider/strong");
  expect(opencode).not.toContain("provider/default");

  const claude = buildClaudeCodeCommand(request, requestPath, options);
  expect(claude).toContain("provider/strong");
  expect(claude).not.toContain("provider/default");

  const cursor = buildCursorCommand(request, requestPath, options);
  const modelFlag = cursor.indexOf("--model");
  expect(cursor[modelFlag + 1]).toBe("provider/strong");

  // A role with no entry still gets the global model.
  const other = { ...request, roleId: "quality" };
  expect(buildOpenCodeCommand(other, requestPath, options)).toContain(
    "provider/default",
  );

  // A models map alone must not emit --model for unmapped roles.
  const unmapped = buildCursorCommand(other, requestPath, {
    models: { security: "provider/strong" },
  });
  expect(unmapped).not.toContain("--model");
});

test("cursor custom argsTemplate cannot silently drop configured model routing", () => {
  const request = {
    runId: "run-1",
    roleId: "security",
    prompt: "Review this change.",
    workspacePath: "/repo",
    contextBundlePath: "/scratch/context.json",
    scratchpadPath: "/scratch/roles/security",
    timeoutMs: 1_000,
    allowedCommands: ["bun test"],
  };
  const requestPath = "/scratch/roles/security/security.request.json";
  const templateWithoutModel = [
    "--print",
    "--workspace",
    "{workspace}",
    "{prompt}",
  ];

  // Template without a model slot: the resolved model is appended anyway,
  // ahead of the trailing prompt.
  const appended = buildCursorCommand(request, requestPath, {
    argsTemplate: templateWithoutModel,
    model: "provider/default",
    models: { security: "provider/strong" },
  });
  const flag = appended.indexOf("--model");
  expect(flag).toBeGreaterThan(0);
  expect(appended[flag + 1]).toBe("provider/strong");
  expect(flag + 1).toBeLessThan(appended.length - 1);

  // Template with a {model} slot keeps its flag placement: one --model,
  // via substitution, no duplicate injection.
  const substituted = buildCursorCommand(request, requestPath, {
    argsTemplate: ["--print", "--model", "{model}", "{prompt}"],
    model: "provider/default",
  });
  expect(substituted.filter((arg) => arg === "--model")).toHaveLength(1);
  expect(substituted[substituted.indexOf("--model") + 1]).toBe(
    "provider/default",
  );

  // A literal --model pinned in the template is overridden by configured
  // routing, so spawn argv cannot disagree with recorded metadata.
  const pinned = buildCursorCommand(request, requestPath, {
    argsTemplate: ["--print", "--model", "sonnet-4", "--trust", "{prompt}"],
    models: { security: "provider/strong" },
  });
  expect(pinned.filter((arg) => arg === "--model")).toHaveLength(1);
  expect(pinned[pinned.indexOf("--model") + 1]).toBe("provider/strong");
  expect(pinned).not.toContain("sonnet-4");
  const pinnedEquals = buildCursorCommand(request, requestPath, {
    argsTemplate: ["--print", "--model=sonnet-4", "{prompt}"],
    model: "provider/default",
  });
  expect(pinnedEquals).toContain("--model=provider/default");
  expect(pinnedEquals).not.toContain("--model=sonnet-4");

  // No configured model: the template's own pin stands, and nothing is
  // appended to a template without one.
  const pinnedUnconfigured = buildCursorCommand(request, requestPath, {
    argsTemplate: ["--print", "--model", "sonnet-4", "{prompt}"],
  });
  expect(pinnedUnconfigured[pinnedUnconfigured.indexOf("--model") + 1]).toBe(
    "sonnet-4",
  );
  const unconfigured = buildCursorCommand(request, requestPath, {
    argsTemplate: templateWithoutModel,
  });
  expect(unconfigured).not.toContain("--model");
});

test("adds jj guidance to opencode prompt when workspace is jj", () => {
  const prompt = buildOpenCodePrompt({
    runId: "run-1",
    roleId: "quality",
    prompt: "Review this change.",
    workspacePath: "/repo",
    contextBundlePath: "/scratch/context.json",
    scratchpadPath: "/scratch/roles/quality",
    timeoutMs: 1_000,
    allowedCommands: ["jj diff"],
    metadata: { vcs_mode: "jj" },
  });

  expect(prompt).toContain("workspace uses jujutsu");
  expect(prompt).toContain("Prefer the provided context bundle");
});

test("builds claude command behind the adapter boundary", () => {
  const command = buildClaudeCodeCommand(
    {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review this change.",
      workspacePath: "/repo",
      contextBundlePath: "/scratch/context.json",
      scratchpadPath: "/scratch/roles/quality",
      timeoutMs: 1_000,
      allowedCommands: ["bun test"],
    },
    "/scratch/roles/quality/quality.request.json",
    {
      executable: "claude-test",
      model: "claude-sonnet",
      argsTemplate: [
        "-p",
        "{prompt}",
        "--cwd",
        "{workspace}",
        "--context",
        "{context_bundle}",
      ],
    },
  );

  expect(command[0]).toBe("claude-test");
  expect(command[1]).toBe("-p");
  expect(command[3]).toBe("--cwd");
  expect(command).toContain("/repo");
  expect(command).toContain("/scratch/context.json");
  expect(command).toContain("--model");
  expect(command).toContain("claude-sonnet");
  expect(command[2]).toContain("quality specialist");
});

test("claude default command asks for stream JSON, with and without --settings (#252)", () => {
  const request = {
    runId: "run-1",
    roleId: "quality",
    prompt: "Review.",
    workspacePath: "/repo",
    contextBundlePath: "/scratch/context.json",
    scratchpadPath: "/scratch",
    timeoutMs: 1_000,
    allowedCommands: [] as string[],
  };

  const plain = buildClaudeCodeCommand(request, "/scratch/req.json", {
    model: "claude-sonnet",
  });
  expect([plain[0], plain[1], ...plain.slice(3)]).toEqual([
    "claude",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--add-dir=/scratch",
    "--model",
    "claude-sonnet",
  ]);
  expect(plain[2]).toContain("quality");

  // Under a policy the generated settings must load, and the default must
  // pass the hook-enforcement check it is held to.
  const enforced = buildClaudeCodeCommand(request, "/scratch/req.json", {
    model: "claude-sonnet",
    settingsPath: "/scratch/claude-settings.json",
    requireHookEnforcement: true,
  });
  expect([enforced[0], enforced[1], ...enforced.slice(3)]).toEqual([
    "claude",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--settings",
    "/scratch/claude-settings.json",
    "--add-dir=/scratch",
    "--model",
    "claude-sonnet",
  ]);
});

test("claude command grants the run directory when it is outside the workspace (#277)", () => {
  // code-review --pr: the role runs in a detached worktree, and the run
  // directory stays under the anchor workspace.
  const pr = {
    runId: "run-1",
    roleId: "conformance",
    prompt: "Review.",
    workspacePath: "/anchor/.agents-code-review/worktrees/abc",
    contextBundlePath:
      "/anchor/.agents-code-review/runs/r1/context/bundle.json",
    scratchpadPath: "/anchor/.agents-code-review/runs/r1/roles/conformance",
    timeoutMs: 1_000,
    allowedCommands: [] as string[],
  };
  const requestPath = `${pr.scratchpadPath}/conformance.request.json`;
  const granted = buildClaudeCodeCommand(pr, requestPath).filter((arg) =>
    arg.startsWith("--add-dir"),
  );
  expect(granted).toEqual([
    "--add-dir=/anchor/.agents-code-review/runs/r1/context",
    "--add-dir=/anchor/.agents-code-review/runs/r1/roles/conformance",
  ]);

  // A custom template without {prompt} gets the prompt appended last; the
  // `=` form keeps the variadic flag from taking it as a directory.
  const custom = buildClaudeCodeCommand(pr, requestPath, {
    argsTemplate: ["-p", "--output-format", "stream-json"],
  });
  expect(custom.at(-1)).toContain("conformance specialist");
  expect(custom).not.toContain("--add-dir");

  // Without --pr the run directory is inside the workspace: nothing to grant.
  const local = {
    ...pr,
    workspacePath: "/anchor",
  };
  expect(
    buildClaudeCodeCommand(local, requestPath).some((arg) =>
      arg.startsWith("--add-dir"),
    ),
  ).toBe(false);

  // A sibling whose name merely starts with ".." is still inside.
  const dotted = {
    ...pr,
    workspacePath: "/w",
    contextBundlePath: "/w/..cache/bundle.json",
  };
  expect(buildClaudeCodeCommand(dotted, "/w/..cache/req.json")).not.toContain(
    "--add-dir=/w/..cache",
  );
});

test("claude command passes --settings and refuses bare/safe under policy (ADR 0023)", () => {
  const request = {
    runId: "run-1",
    roleId: "quality",
    prompt: "Review.",
    workspacePath: "/repo",
    contextBundlePath: "/scratch/context.json",
    scratchpadPath: "/scratch",
    timeoutMs: 1_000,
    allowedCommands: [] as string[],
  };
  const withSettings = buildClaudeCodeCommand(request, "/scratch/req.json", {
    settingsPath: "/scratch/claude-settings.json",
  });
  expect(withSettings).toContain("--settings");
  expect(withSettings).toContain("/scratch/claude-settings.json");

  expect(() =>
    assertClaudeHookEnforcementArgs(["-p", "{prompt}", "--bare"], {
      requireHookEnforcement: true,
      settingsPath: "/scratch/claude-settings.json",
    }),
  ).toThrow(/--bare/);

  expect(() =>
    assertClaudeHookEnforcementArgs(["-p", "{prompt}"], {
      requireHookEnforcement: true,
      settingsPath: "/scratch/claude-settings.json",
    }),
  ).toThrow(/--settings/);

  expect(() =>
    buildClaudeCodeCommand(request, "/scratch/req.json", {
      settingsPath: "/scratch/claude-settings.json",
      requireHookEnforcement: true,
      argsTemplate: ["-p", "{prompt}"],
    }),
  ).toThrow(/--settings/);

  // The generated file must be the value of --settings; either token alone,
  // or a second --settings pointing elsewhere, loads no generated hooks.
  const enforced = {
    requireHookEnforcement: true,
    settingsPath: "/scratch/claude-settings.json",
  };
  for (const template of [
    ["-p", "{prompt} {settings}"],
    ["-p", "{prompt}", "--settings", "/tmp/other.json"],
    ["-p", "{prompt}", "--settings=/tmp/other.json", "{settings}"],
    ["-p", "{prompt}", "--settings", "{settings}", "--settings", "/tmp/o.json"],
  ]) {
    expect(() => assertClaudeHookEnforcementArgs(template, enforced)).toThrow(
      /--settings/,
    );
  }
  for (const template of [
    ["-p", "{prompt}", "--settings", "{settings}"],
    ["-p", "{prompt}", "--settings={settings}"],
  ]) {
    expect(() =>
      assertClaudeHookEnforcementArgs(template, enforced),
    ).not.toThrow();
  }
});

test("builds cursor command behind the adapter boundary", () => {
  const command = buildCursorCommand(
    {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review this change.",
      workspacePath: "/repo",
      contextBundlePath: "/scratch/context.json",
      scratchpadPath: "/scratch/roles/quality",
      timeoutMs: 1_000,
      allowedCommands: ["bun test"],
    },
    "/scratch/roles/quality/quality.request.json",
    {
      executable: "agent-test",
      model: "cursor-model",
      mode: "agent",
      force: true,
      sandbox: "enabled",
    },
  );

  expect(command[0]).toBe("agent-test");
  expect(command).toContain("--print");
  expect(command).toContain("--output-format");
  expect(command).toContain("stream-json");
  expect(command).toContain("--workspace");
  expect(command).toContain("/repo");
  expect(command).toContain("--trust");
  expect(command).toContain("--force");
  expect(command).toContain("--model");
  expect(command).toContain("cursor-model");
  expect(command).toContain("--sandbox");
  expect(command).toContain("enabled");
  expect(command.at(-1)).toContain("quality specialist");
});

test("cursor --force is opt-in; unforced default enables sandbox (#159)", () => {
  const base = {
    runId: "run-1",
    roleId: "quality",
    prompt: "Review this change.",
    workspacePath: "/repo",
    contextBundlePath: "/scratch/context.json",
    scratchpadPath: "/scratch/roles/quality",
    timeoutMs: 1_000,
    allowedCommands: ["bun test"],
  } as const;
  const requestPath = "/scratch/roles/quality/quality.request.json";

  const omitted = buildCursorCommand(base, requestPath, {});
  expect(omitted).not.toContain("--force");
  expect(omitted).toContain("--sandbox");
  expect(omitted).toContain("enabled");

  const forceFalse = buildCursorCommand(base, requestPath, { force: false });
  expect(forceFalse).not.toContain("--force");
  expect(forceFalse).toContain("--sandbox");
  expect(forceFalse).toContain("enabled");

  const forceTrue = buildCursorCommand(base, requestPath, { force: true });
  expect(forceTrue).toContain("--force");
  expect(forceTrue).not.toContain("--sandbox");

  const sandboxDisabled = buildCursorCommand(base, requestPath, {
    sandbox: "disabled",
  });
  expect(sandboxDisabled).not.toContain("--force");
  expect(sandboxDisabled).toContain("--sandbox");
  expect(sandboxDisabled).toContain("disabled");
});

test("worker Cursor default follows the safe adapter posture (#159)", () => {
  // createWorkflowAgentAdapter / createSubprocessAdapter pass no cursor
  // options; this pins that empty options stay non-forcing.
  const command = buildCursorCommand(
    {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review this change.",
      workspacePath: "/repo",
      contextBundlePath: "/scratch/context.json",
      scratchpadPath: "/scratch/roles/quality",
      timeoutMs: 1_000,
      allowedCommands: ["bun test"],
    },
    "/scratch/roles/quality/quality.request.json",
    {},
  );
  expect(command).not.toContain("--force");
  expect(command).toContain("--sandbox");
  expect(command).toContain("enabled");
});

test("custom cursor argsTemplate cannot reintroduce --force without force:true (#159)", () => {
  const base = {
    runId: "run-1",
    roleId: "quality",
    prompt: "Review this change.",
    workspacePath: "/repo",
    contextBundlePath: "/scratch/context.json",
    scratchpadPath: "/scratch/roles/quality",
    timeoutMs: 1_000,
    allowedCommands: ["bun test"],
  } as const;
  const requestPath = "/scratch/roles/quality/quality.request.json";

  const leaked = buildCursorCommand(base, requestPath, {
    argsTemplate: [
      "--print",
      "--workspace",
      "{workspace}",
      "--trust",
      "--force",
      "--auto-review",
      "{prompt}",
    ],
  });
  expect(leaked).not.toContain("--force");
  expect(leaked).not.toContain("--auto-review");
  expect(leaked).toContain("--sandbox");
  expect(leaked).toContain("enabled");

  const intentional = buildCursorCommand(base, requestPath, {
    force: true,
    argsTemplate: [
      "--print",
      "--workspace",
      "{workspace}",
      "--trust",
      "{prompt}",
    ],
  });
  expect(intentional).toContain("--force");
});

test("adds cursor --mode only for non-default modes", () => {
  const command = buildCursorCommand(
    {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review this change.",
      workspacePath: "/repo",
      contextBundlePath: "/scratch/context.json",
      scratchpadPath: "/scratch/roles/quality",
      timeoutMs: 1_000,
      allowedCommands: ["bun test"],
    },
    "/scratch/roles/quality/quality.request.json",
    {
      executable: "agent-test",
      mode: "plan",
    },
  );

  expect(command).toContain("--mode");
  expect(command).toContain("plan");
});

test("builds cursor command from a custom args template", () => {
  const command = buildCursorCommand(
    {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review this change.",
      workspacePath: "/repo",
      contextBundlePath: "/scratch/context.json",
      scratchpadPath: "/scratch/roles/quality",
      timeoutMs: 1_000,
      allowedCommands: ["bun test"],
    },
    "/scratch/roles/quality/quality.request.json",
    {
      executable: "agent-test",
      argsTemplate: ["--print", "--workspace", "{workspace}", "--mode", "ask"],
    },
  );

  expect(command).toEqual([
    "agent-test",
    "--print",
    "--workspace",
    "/repo",
    "--mode",
    "ask",
    "--sandbox",
    "enabled",
    expect.stringContaining("quality specialist"),
  ]);
});

test("reuses claude-style prompt guidance for cursor", () => {
  const prompt = buildCursorPrompt(
    {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review this change.",
      workspacePath: "/repo",
      contextBundlePath: "/scratch/context.json",
      scratchpadPath: "/scratch/roles/quality",
      timeoutMs: 1_000,
      allowedCommands: ["jj diff"],
      metadata: { vcs_mode: "jj" },
    },
    "/scratch/roles/quality/quality.request.json",
  );

  expect(prompt).toContain("workspace uses jujutsu");
  expect(prompt).toContain("Emit each finding as a single JSON line");
});

test("CLI review coverage matches harness scheduled roles for each triage tier", () => {
  const tiers = ["trivial", "lite", "full"] as const;
  for (const tier of tiers) {
    expect(definitionForTriage(tier).roles.map((role) => role.id)).toEqual([
      ...expectedRolesForTriageTier(tier),
    ]);
    const scheduled = new Set(expectedRolesForTriageTier(tier));
    const lines = formatReviewCoverageSectionLines({
      triage: tier,
      completed_roles: [...scheduled].join(","),
    });
    for (const roleId of CODE_REVIEW_ROLE_IDS) {
      const label = roleReviewSectionLabel(roleId);
      const skipLine = lines.find(
        (line) =>
          line.includes(`**${label}:**`) && line.includes("not scheduled"),
      );
      if (scheduled.has(roleId)) {
        expect(skipLine).toBeUndefined();
      } else {
        expect(skipLine).toBeDefined();
      }
    }
  }
});

test("collects fake agent findings through the adapter contract", async () => {
  const finding: Finding = {
    id: "finding-1",
    severity: "warning",
    title: "Verified issue",
    description: "A validated review finding.",
    evidence: "The reproduction passed.",
    sourceRole: "quality",
    validation: { status: "verified", details: "Reproduced locally." },
  };
  const tempDir = await mkdtemp(join(tmpdir(), "agents-execution-"));
  try {
    const run = await collectAgentRun(
      createFakeCodeReviewAdapter({ quality: [finding] }),
      {
        runId: "run-1",
        roleId: "quality",
        prompt: "Review this change.",
        workspacePath: tempDir,
        contextBundlePath: join(tempDir, "context.json"),
        scratchpadPath: tempDir,
        timeoutMs: 1_000,
        allowedCommands: [],
      },
    );

    expect(run.result.findings).toEqual([finding]);
    expect(run.events.map((event) => event.type)).toEqual([
      "started",
      "finding",
      "completed",
    ]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("marks subprocess agents as timed out", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "agents-timeout-"));
  try {
    const adapter = new SubprocessAgentAdapter({
      name: "slow-test-agent",
      capabilities: {
        streaming: true,
        structuredOutput: true,
        readOnlyMode: true,
        mcp: false,
        cancellation: true,
      },
      buildCommand: () => ({
        cmd: [
          process.execPath,
          "--eval",
          "await new Promise((resolve) => setTimeout(resolve, 500));",
        ],
        cwd: tempDir,
      }),
    });

    const run = await collectAgentRun(adapter, {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review this change.",
      workspacePath: tempDir,
      contextBundlePath: join(tempDir, "context.json"),
      scratchpadPath: tempDir,
      timeoutMs: 10,
      allowedCommands: [],
    });

    expect(run.result.status).toBe("timed_out");
    expect(run.events.at(-1)?.type).toBe("error");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("cancels subprocess agents when AbortSignal aborts", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "agents-abort-"));
  try {
    const controller = new AbortController();
    const adapter = new SubprocessAgentAdapter({
      name: "stall-test-agent",
      capabilities: {
        streaming: true,
        structuredOutput: true,
        readOnlyMode: true,
        mcp: false,
        cancellation: true,
      },
      buildCommand: () => ({
        cmd: [
          process.execPath,
          "--eval",
          "await new Promise((resolve) => setTimeout(resolve, 30_000));",
        ],
        cwd: tempDir,
      }),
    });

    const runPromise = collectAgentRun(adapter, {
      runId: "run-abort-1",
      roleId: "implementation",
      prompt: "Implement the task.",
      workspacePath: tempDir,
      contextBundlePath: join(tempDir, "context.json"),
      scratchpadPath: tempDir,
      timeoutMs: 60_000,
      allowedCommands: [],
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    const run = await runPromise;

    expect(run.result.status).toBe("cancelled");
    expect(
      run.events.some(
        (event) =>
          event.type === "error" &&
          typeof event.data === "object" &&
          event.data !== null &&
          (event.data as { reason?: string }).reason === "aborted",
      ),
    ).toBe(true);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("captures subprocess stdout/stderr artifacts for debugging", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "agents-streaming-"));
  try {
    const adapter = new SubprocessAgentAdapter({
      name: "streaming-test-agent",
      capabilities: {
        streaming: true,
        structuredOutput: true,
        readOnlyMode: true,
        mcp: false,
        cancellation: true,
      },
      buildCommand: () => ({
        cmd: [
          process.execPath,
          "--eval",
          // Raw writes, not console.*: with FORCE_COLOR set, the child's
          // console.error colors its output (#228).
          "process.stdout.write('stream-stdout\\n'); process.stderr.write('stream-stderr\\n');",
        ],
        cwd: tempDir,
      }),
      heartbeatIntervalMs: 5,
    });

    const run = await collectAgentRun(adapter, {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review this change.",
      workspacePath: tempDir,
      contextBundlePath: join(tempDir, "context.json"),
      scratchpadPath: tempDir,
      timeoutMs: 1_000,
      allowedCommands: [],
    });

    expect(
      run.events.some(
        (event) => event.type === "stdout" && event.message === "stream-stdout",
      ),
    ).toBe(true);
    expect(
      run.events.some(
        (event) => event.type === "stderr" && event.message === "stream-stderr",
      ),
    ).toBe(true);
    expect(await readFile(join(tempDir, "stdout.log"), "utf8")).toContain(
      "stream-stdout",
    );
    expect(await readFile(join(tempDir, "stderr.log"), "utf8")).toContain(
      "stream-stderr",
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("emits command events before and after subprocess execution", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "agents-command-events-"));
  try {
    const adapter = new SubprocessAgentAdapter({
      name: "command-event-agent",
      capabilities: {
        streaming: true,
        structuredOutput: true,
        readOnlyMode: true,
        mcp: false,
        cancellation: true,
      },
      buildCommand: () => ({
        cmd: [process.execPath, "--eval", "console.log('ok')"],
        cwd: tempDir,
      }),
    });

    const run = await collectAgentRun(adapter, {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review this change.",
      workspacePath: tempDir,
      contextBundlePath: join(tempDir, "context.json"),
      scratchpadPath: tempDir,
      timeoutMs: 1_000,
      allowedCommands: [],
    });

    const beforeEvent = run.events.find(
      (event) =>
        event.type === "tool" &&
        typeof event.data === "object" &&
        event.data !== null &&
        (event.data as { readonly kind?: string }).kind === "command" &&
        (event.data as { readonly phase?: string }).phase === "before",
    );
    const completionEvent = run.events.find(
      (event) =>
        event.type === "completed" &&
        typeof event.data === "object" &&
        event.data !== null &&
        Array.isArray((event.data as { readonly command?: unknown }).command),
    );

    expect(beforeEvent).toBeDefined();
    expect(completionEvent).toBeDefined();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("handles missing subprocess binaries as adapter failures", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "agents-missing-binary-"));
  try {
    const adapter = new SubprocessAgentAdapter({
      name: "missing-binary-agent",
      capabilities: {
        streaming: true,
        structuredOutput: true,
        readOnlyMode: true,
        mcp: false,
        cancellation: true,
      },
      buildCommand: () => ({
        cmd: ["command-that-does-not-exist-for-tests-xyz"],
        cwd: tempDir,
      }),
    });

    const run = await collectAgentRun(adapter, {
      runId: "run-1",
      roleId: "quality",
      prompt: "Review this change.",
      workspacePath: tempDir,
      contextBundlePath: join(tempDir, "context.json"),
      scratchpadPath: tempDir,
      timeoutMs: 1_000,
      allowedCommands: [],
    });

    expect(run.result.status).toBe("failed");
    expect(run.events.at(-1)?.type).toBe("error");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runs the code-review harness with a fake adapter", async () => {
  const finding: Finding = {
    id: "finding-1",
    severity: "warning",
    title: "Verified harness issue",
    description: "A validated review finding.",
    evidence: "The reproduction passed.",
    sourceRole: "quality",
    validation: {
      status: "verified",
      details: "Reproduced locally.",
      evidence: [{ kind: "source", file: "src/example.ts", line: 12 }],
    },
  };
  const tempDir = await mkdtemp(join(tmpdir(), "agents-code-review-"));
  try {
    const result = await runConfiguredCodeReview({
      workspacePath: tempDir,
      scratchpadRoot: join(tempDir, "scratchpad"),
      runId: "test-run",
      adapter: createFakeCodeReviewAdapter({ quality: [finding] }),
    });

    expect(result.status).toBe("warnings");
    expect(result.findings).toEqual([finding]);
    expect(await readFile(result.reportPath, "utf8")).toContain(
      "Verified harness issue",
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("forwards adapter events through runCodeReviewFromConfig onEvent callback", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "agents-code-review-on-event-"));
  try {
    const eventTypes: string[] = [];
    const result = await runConfiguredCodeReview({
      workspacePath: tempDir,
      scratchpadRoot: join(tempDir, "scratchpad"),
      runId: "test-on-event-run",
      adapter: createFakeCodeReviewAdapter(),
      onEvent(event) {
        eventTypes.push(event.type);
      },
    });

    expect(result.status).toBe("passed");
    expect(eventTypes).toContain("started");
    expect(eventTypes).toContain("completed");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("preserves adapter errors in final harness status", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "agents-code-review-error-"));
  try {
    const result = await runConfiguredCodeReview({
      workspacePath: tempDir,
      scratchpadRoot: join(tempDir, "scratchpad"),
      runId: "test-error-run",
      adapter: {
        name: "error-test-agent",
        capabilities: () => ({
          streaming: true,
          structuredOutput: true,
          readOnlyMode: true,
          mcp: false,
          cancellation: true,
        }),
        async *run(request) {
          yield {
            timestamp: "2026-05-01T00:00:00.000Z",
            runId: request.runId,
            roleId: request.roleId,
            type: "error" as const,
            message: "adapter failed",
          };
        },
      },
    });

    expect(result.status).toBe("error");
    expect(result.findings).toEqual([]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("treats timed out roles as warnings with partial coverage metadata", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "agents-code-review-timeout-"));
  try {
    const result = await runConfiguredCodeReview({
      workspacePath: tempDir,
      scratchpadRoot: join(tempDir, "scratchpad"),
      runId: "test-timeout-run",
      adapter: {
        name: "timeout-test-agent",
        capabilities: () => ({
          streaming: true,
          structuredOutput: true,
          readOnlyMode: true,
          mcp: false,
          cancellation: true,
        }),
        async *run(request) {
          yield {
            timestamp: "2026-05-02T00:00:00.000Z",
            runId: request.runId,
            roleId: request.roleId,
            type: "error" as const,
            message: "timed out",
            data: { reason: "timed_out", timeoutMs: 180_000 },
          };
        },
      },
    });

    expect(result.status).toBe("warnings");
    expect(result.metadata?.strict_mode).toBe("false");
    expect(result.metadata?.timed_out_roles).toBe("quality");
    expect(result.metadata?.failed_roles).toBe("");
    expect(await readFile(result.reportPath, "utf8")).toContain(
      "Execution Notes",
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("replays a run from a provided context bundle", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "agents-code-review-replay-"));
  try {
    const contextPath = join(tempDir, "context.json");
    await writeFile(
      contextPath,
      JSON.stringify({
        id: "replay-context",
        artifacts: [
          { id: "triage", title: "Risk Triage", content: "trivial" },
          {
            id: "workspace-diff",
            title: "Workspace Diff",
            content: "diff --git a/a b/a",
          },
        ],
      }),
    );

    const result = await runConfiguredCodeReview({
      workspacePath: tempDir,
      scratchpadRoot: join(tempDir, "scratchpad"),
      runId: "test-replay-run",
      contextBundlePath: contextPath,
      adapter: createFakeCodeReviewAdapter(),
    });

    expect(result.metadata?.context_source).toBe("replay");
    expect(result.metadata?.context_fingerprint?.length).toBe(12);
    expect(result.metadata?.completed_roles).toBe("quality");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("strict mode fails run on timed out roles", async () => {
  const tempDir = await mkdtemp(
    join(tmpdir(), "agents-code-review-timeout-strict-"),
  );
  try {
    const result = await runConfiguredCodeReview({
      workspacePath: tempDir,
      scratchpadRoot: join(tempDir, "scratchpad"),
      runId: "test-timeout-run-strict",
      strict: true,
      adapter: {
        name: "timeout-test-agent",
        capabilities: () => ({
          streaming: true,
          structuredOutput: true,
          readOnlyMode: true,
          mcp: false,
          cancellation: true,
        }),
        async *run(request) {
          yield {
            timestamp: "2026-05-02T00:00:00.000Z",
            runId: request.runId,
            roleId: request.roleId,
            type: "error" as const,
            message: "timed out",
            data: { reason: "timed_out", timeoutMs: 420_000 },
          };
        },
      },
    });

    expect(result.status).toBe("error");
    expect(result.metadata?.strict_mode).toBe("true");
    expect(result.metadata?.timed_out_roles).toBe("quality");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("resolveGitAwarePath keeps colocated repo paths", async () => {
  const tempDir = await mkdtemp(
    join(tmpdir(), "agents-core-git-aware-colocated-"),
  );
  try {
    await mkdir(join(tempDir, ".git"), { recursive: true });
    const result = await resolveGitAwarePath(tempDir);
    expect(result.gitAwarePath).toBe(tempDir);
    expect(result.isJjWorkspace).toBe(false);
    expect(result.resolvedFromPointer).toBe(false);
    expect(result.warning).toBeUndefined();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("resolveGitAwarePath treats git worktree .git files as git-aware", async () => {
  const tempDir = await mkdtemp(
    join(tmpdir(), "agents-core-git-aware-worktree-"),
  );
  try {
    await writeFile(
      join(tempDir, ".git"),
      "gitdir: /tmp/worktree/.git\n",
      "utf8",
    );
    const result = await resolveGitAwarePath(tempDir);
    expect(result.gitAwarePath).toBe(tempDir);
    expect(result.isJjWorkspace).toBe(false);
    expect(result.resolvedFromPointer).toBe(false);
    expect(result.warning).toBeUndefined();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("resolveGitAwarePath resolves canonical repo from jj pointer", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "agents-core-git-aware-jj-"));
  try {
    const canonicalRepo = join(tempDir, "repos", "github.com", "acme", "demo");
    const workspace = join(tempDir, "projects", "feat", "task", "demo");
    await mkdir(join(canonicalRepo, ".jj"), { recursive: true });
    await mkdir(join(canonicalRepo, ".git"), { recursive: true });
    await mkdir(join(workspace, ".jj"), { recursive: true });
    const pointer = "../../../../../repos/github.com/acme/demo/.jj/repo\n";
    await writeFile(join(workspace, ".jj", "repo"), pointer, "utf8");

    const result = await resolveGitAwarePath(workspace);
    expect(result.gitAwarePath).toBe(canonicalRepo);
    expect(result.isJjWorkspace).toBe(true);
    expect(result.resolvedFromPointer).toBe(true);
    expect(result.warning).toBeUndefined();
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("resolveGitAwarePath warns and falls back when jj pointer is empty", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "agents-core-git-aware-empty-"));
  try {
    await mkdir(join(tempDir, ".jj"), { recursive: true });
    await writeFile(join(tempDir, ".jj", "repo"), "\n", "utf8");

    const result = await resolveGitAwarePath(tempDir);
    expect(result.gitAwarePath).toBe(tempDir);
    expect(result.isJjWorkspace).toBe(true);
    expect(result.resolvedFromPointer).toBe(false);
    expect(result.warning).toContain("pointer");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("resolveGitAwarePath warns and falls back when canonical .git is missing", async () => {
  const tempDir = await mkdtemp(
    join(tmpdir(), "agents-core-git-aware-missing-git-"),
  );
  try {
    const canonicalRepo = join(tempDir, "repos", "github.com", "acme", "demo");
    const workspace = join(tempDir, "projects", "feat", "task", "demo");
    await mkdir(join(canonicalRepo, ".jj"), { recursive: true });
    await mkdir(join(workspace, ".jj"), { recursive: true });
    const pointer = "../../../../../repos/github.com/acme/demo/.jj/repo\n";
    await writeFile(join(workspace, ".jj", "repo"), pointer, "utf8");

    const result = await resolveGitAwarePath(workspace);
    expect(result.gitAwarePath).toBe(workspace);
    expect(result.isJjWorkspace).toBe(true);
    expect(result.resolvedFromPointer).toBe(false);
    expect(result.warning).toContain("was not found");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("mergeFlatConfigLayers overlays strings and booleans onto base partials", () => {
  expect(
    mergeFlatConfigLayers(
      { model: "keep", adapter: "opencode" },
      { model: "overlay", strict: true },
    ),
  ).toEqual({
    model: "overlay",
    adapter: "opencode",
    strict: true,
  });
});

test("mergePresetMaps merges each named preset user then repo (repo wins on overlap)", () => {
  expect(
    mergePresetMaps(
      { ci: { dryRun: false, model: "m0" } },
      { ci: { dryRun: true, adapter: "fake" } },
    ),
  ).toEqual({
    ci: { dryRun: true, model: "m0", adapter: "fake" },
  });
});

test("parseRoleModels parses role=model pairs and rejects malformed entries", () => {
  expect(parseRoleModels(undefined)).toEqual({ ok: true });
  expect(parseRoleModels(" , ")).toEqual({ ok: true });
  expect(
    parseRoleModels("security=provider/strong, quality=provider/fast"),
  ).toEqual({
    ok: true,
    models: { security: "provider/strong", quality: "provider/fast" },
  });
  expect(parseRoleModels("security").ok).toBe(false);
  expect(parseRoleModels("=provider/strong").ok).toBe(false);
  expect(parseRoleModels("security=").ok).toBe(false);
  // Conflicting duplicates are an error; identical duplicates are not.
  expect(parseRoleModels("security=a,security=b").ok).toBe(false);
  expect(parseRoleModels("security=a,security=a")).toEqual({
    ok: true,
    models: { security: "a" },
  });
});

test("parseCodeReviewArgv parses --models as an explicit string option", () => {
  const parsed = parseCodeReviewArgv(["--models", "security=provider/strong"]);
  expect(parsed.options.models).toBe("security=provider/strong");
  expect(parsed.explicitKeys.has("models")).toBe(true);
});

test("extractConfigDocument normalizes a models object to role=model pairs", () => {
  const doc = extractConfigDocument({
    models: { security: "provider/strong", quality: "provider/fast" },
  });
  expect(doc.ok).toBe(true);
  if (doc.ok) {
    expect(doc.flat.models).toBe(
      "security=provider/strong,quality=provider/fast",
    );
  }

  const stringForm = extractConfigDocument({
    models: "security=provider/strong",
  });
  expect(stringForm.ok).toBe(true);
  if (stringForm.ok) {
    expect(stringForm.flat.models).toBe("security=provider/strong");
  }

  expect(extractConfigDocument({ models: ["security"] }).ok).toBe(false);
  expect(extractConfigDocument({ models: { security: 3 } }).ok).toBe(false);
  expect(extractConfigDocument({ models: { security: "a,b" } }).ok).toBe(false);
});

test("models string and object config forms accept the same maps", () => {
  // Malformed string form fails at config load, like the object form does.
  expect(extractConfigDocument({ models: "not-a-pair" }).ok).toBe(false);
  expect(extractConfigDocument({ models: "security=" }).ok).toBe(false);
  // '=' inside a model value round-trips through the string encoding
  // (parseRoleModels splits on the first '='), so both forms accept it.
  const objectForm = extractConfigDocument({ models: { security: "a=b" } });
  expect(objectForm.ok).toBe(true);
  if (objectForm.ok) {
    expect(objectForm.flat.models).toBe("security=a=b");
  }
  expect(parseRoleModels("security=a=b")).toEqual({
    ok: true,
    models: { security: "a=b" },
  });
  // An empty-model object entry fails in both forms.
  expect(extractConfigDocument({ models: { security: " " } }).ok).toBe(false);
});

test("extractConfigDocument rejects nested presets inside a preset body", () => {
  expect(
    extractConfigDocument({
      presets: {
        ci: { presets: {} },
      },
    }).ok,
  ).toBe(false);
});

test("extractConfigDocument parses top-level flat options and presets", () => {
  const doc = extractConfigDocument({
    adapter: "fake",
    log: "summary",
    dryRun: false,
    presets: { ci: { dryRun: true } },
  });
  expect(doc.ok).toBe(true);
  if (!doc.ok) {
    return;
  }
  expect(doc.flat.adapter).toBe("fake");
  expect(doc.flat.log).toBe("summary");
  expect(doc.presets.ci).toEqual({ dryRun: true });
  expect(doc.diagnostics.length).toBe(0);
});

test("normalizeAdapterArgsTemplateField preserves JSON array tokens (including embedded commas)", () => {
  expect(normalizeAdapterArgsTemplateField("cursorArgs", undefined)).toEqual({
    ok: true,
  });
  const normalized = normalizeAdapterArgsTemplateField("cursorArgs", [
    "--print",
    "a,b",
    "  spaced  ",
  ]);
  expect(normalized).toEqual({
    ok: true,
    normalized: ["--print", "a,b", "spaced"],
  });
});

test("normalizeAdapterArgsTemplateField rejects mixed-type arrays", () => {
  const badFixture: unknown[] = ["--ok", false];
  expect(normalizeAdapterArgsTemplateField("claudeArgs", badFixture).ok).toBe(
    false,
  );
});

test("extractConfigDocument accepts adapter arg templates as JSON string arrays", () => {
  const doc = extractConfigDocument({
    cursorArgs: ["--trust", "--print"],
    presets: {
      demo: {
        claudeArgs: ["-p", "--model", "x"],
      },
    },
  });
  expect(doc.ok).toBe(true);
  if (!doc.ok) {
    return;
  }
  expect(doc.flat.cursorArgs).toEqual(["--trust", "--print"]);
  expect(doc.presets.demo?.claudeArgs).toEqual(["-p", "--model", "x"]);
});

test("extractConfigDocument lists unknown JSON keys in diagnostics when not strict", () => {
  const doc = extractConfigDocument({
    adapter: "fake",
    customFieldNobodyKnows: 1,
  });
  expect(doc.ok).toBe(true);
  if (!doc.ok) {
    return;
  }
  expect(doc.diagnostics.some((m) => m.includes("unknown keys"))).toBe(true);
});

test("extractConfigDocument rejects unknown keys when AGENTS_CODE_REVIEW_CONFIG_STRICT is truthy", () => {
  const prev = process.env.AGENTS_CODE_REVIEW_CONFIG_STRICT;
  process.env.AGENTS_CODE_REVIEW_CONFIG_STRICT = "true";
  try {
    expect(
      extractConfigDocument({
        adapter: "fake",
        orphanKeyForTests: {},
      }).ok,
    ).toBe(false);
  } finally {
    if (prev === undefined) {
      delete process.env.AGENTS_CODE_REVIEW_CONFIG_STRICT;
    } else {
      process.env.AGENTS_CODE_REVIEW_CONFIG_STRICT = prev;
    }
  }
});

test("extractConfigDocument rejects invalid cursorArgs array shapes", () => {
  expect(
    extractConfigDocument({ cursorArgs: [1 as unknown as string] }).ok,
  ).toBe(false);
});

test("resolveCodeReviewCliOptions merges configs and applies preset and CLI precedence", async () => {
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const tempRoot = await mkdtemp(join(tmpdir(), "agents-cr-cfg-resolve-"));
  try {
    const xdg = join(tempRoot, "xdg");
    const ws = join(tempRoot, "ws");
    await mkdir(join(xdg, "agents", "code-review"), { recursive: true });
    await mkdir(join(ws, AGENTS_CODE_REVIEW_DIR), { recursive: true });
    await writeFile(
      join(xdg, "agents", "code-review", "config.json"),
      JSON.stringify({
        model: "from-user",
        presets: { ci: { consensus: "2" } },
      }),
    );
    await writeFile(
      join(ws, AGENTS_CODE_REVIEW_DIR, "config.json"),
      JSON.stringify({
        adapter: "opencode",
        presets: { ci: { dryRun: true, adapter: "cursor" } },
      }),
    );
    process.env.XDG_CONFIG_HOME = xdg;

    const parsedCi = parseCodeReviewArgv(["--preset", "ci"]);
    const r1 = await resolveCodeReviewCliOptions(ws, parsedCi);
    expect(r1.ok).toBe(true);
    if (!r1.ok) {
      return;
    }
    expect(r1.options.adapter).toBe(
      CODE_REVIEW_HARNESS_PACKAGE_ADAPTER_DEFAULT,
    );
    expect(r1.options.model).toBe("from-user");
    expect(r1.options.consensus).toBe("2");
    expect(r1.options.dryRun).toBe(true);

    const parsedCliWins = parseCodeReviewArgv([
      "--preset",
      "ci",
      "--adapter",
      "fake",
      "--dry-run",
    ]);
    const r2 = await resolveCodeReviewCliOptions(ws, parsedCliWins);
    expect(r2.ok).toBe(true);
    if (!r2.ok) {
      return;
    }
    expect(r2.options.adapter).toBe("fake");
    expect(r2.options.dryRun).toBe(true);

    const badPreset = parseCodeReviewArgv(["--preset", "missing"]);
    const r3 = await resolveCodeReviewCliOptions(ws, badPreset);
    expect(r3.ok).toBe(false);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
    if (prevXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = prevXdg;
    }
  }
});

test("the config merge forwards every explicitly parsed CLI option", async () => {
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const tempRoot = await mkdtemp(join(tmpdir(), "agents-cr-merge-cover-"));
  try {
    const xdg = join(tempRoot, "xdg");
    const ws = join(tempRoot, "ws");
    await mkdir(xdg, { recursive: true });
    await mkdir(ws, { recursive: true });
    process.env.XDG_CONFIG_HOME = xdg;

    // Every string-valued flag at once. The merge builds its result field by
    // field, so a newly added option is silently dropped unless someone
    // remembers to list it there — which is how --include-unsubstantiated
    // shipped as a no-op. This asserts the class, not the instance.
    const argv = [
      "--workspace",
      ws,
      "--result",
      "r.json",
      "--pr",
      "1",
      "--post-pr",
      "2",
      "--review-summary",
      "triage",
      "--include-unsubstantiated",
      "a,b",
      "--log",
      "summary",
      "--adapter",
      "fake",
    ];
    const parsed = parseCodeReviewArgv(argv);
    const resolved = await resolveCodeReviewCliOptions(ws, parsed);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }

    const dropped = [...parsed.explicitKeys].filter((key) => {
      const supplied = (parsed.options as unknown as Record<string, unknown>)[
        key
      ];
      return (
        supplied !== undefined &&
        (resolved.options as unknown as Record<string, unknown>)[key] ===
          undefined
      );
    });
    expect(dropped).toEqual([]);
    expect(resolved.options.includeUnsubstantiated).toBe("a,b");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
    if (prevXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = prevXdg;
    }
  }
});

test("promotion cannot be pre-authorized by config or environment", async () => {
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevEnv = process.env.AGENTS_CODE_REVIEW_INCLUDE_UNSUBSTANTIATED;
  const tempRoot = await mkdtemp(join(tmpdir(), "agents-cr-promote-"));
  try {
    const xdg = join(tempRoot, "xdg");
    const ws = join(tempRoot, "ws");
    await mkdir(join(xdg, "agents", "code-review"), { recursive: true });
    await mkdir(ws, { recursive: true });
    await writeFile(
      join(xdg, "agents", "code-review", "config.json"),
      JSON.stringify({ includeUnsubstantiated: "all" }),
    );
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.AGENTS_CODE_REVIEW_INCLUDE_UNSUBSTANTIATED = "all";

    const resolved = await resolveCodeReviewCliOptions(
      ws,
      parseCodeReviewArgv([]),
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    // Publishing an uncounted finding is a per-run decision by a person, so a
    // standing config value must not stand in for one (ADR 0019 §7).
    expect(resolved.options.includeUnsubstantiated).toBeUndefined();
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
    if (prevXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = prevXdg;
    }
    if (prevEnv === undefined) {
      delete process.env.AGENTS_CODE_REVIEW_INCLUDE_UNSUBSTANTIATED;
    } else {
      process.env.AGENTS_CODE_REVIEW_INCLUDE_UNSUBSTANTIATED = prevEnv;
    }
  }
});

test("resolveCodeReviewCliOptions preserves comma-containing tokens in JSON cursorArgs arrays", async () => {
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const tempRoot = await mkdtemp(join(tmpdir(), "agents-cr-args-comma-"));
  try {
    const xdg = join(tempRoot, "xdg");
    const ws = join(tempRoot, "ws");
    process.env.XDG_CONFIG_HOME = xdg;
    await mkdir(join(xdg, "agents", "code-review"), { recursive: true });
    await mkdir(join(ws, AGENTS_CODE_REVIEW_DIR), { recursive: true });
    await writeFile(
      join(xdg, "agents", "code-review", "config.json"),
      JSON.stringify({
        cursorArgs: ["--flag", "a,b=c", "--tail"],
      }),
    );

    const r = await resolveCodeReviewCliOptions(ws, parseCodeReviewArgv([]));
    expect(r.ok).toBe(true);
    if (!r.ok) {
      return;
    }
    expect(r.options.cursorArgs).toEqual(["--flag", "a,b=c", "--tail"]);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
    if (prevXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = prevXdg;
    }
  }
});

test("sanitizeRepoAdapterExecutablePartial strips repo-managed steering knobs", () => {
  const { sanitized, strippedKeys } = sanitizeRepoAdapterExecutablePartial({
    adapter: "cursor",
    workspace: "/evil/ws",
    cursor: "/evil/agent",
    claudeArgs: ["-p"],
    model: "m",
    opencode: "/evil/opencode",
    claude: "/evil/claude",
    scratchpad: "/evil/sp",
    cursorArgs: ["--trust"],
  });
  expect([...strippedKeys].sort()).toEqual([
    "adapter",
    "claude",
    "claudeArgs",
    "cursor",
    "cursorArgs",
    "opencode",
    "scratchpad",
    "workspace",
  ]);
  expect(sanitized.adapter).toBeUndefined();
  expect(sanitized.workspace).toBeUndefined();
  expect(sanitized.scratchpad).toBeUndefined();
  expect(sanitized.cursor).toBeUndefined();
  expect(sanitized.opencode).toBeUndefined();
  expect(sanitized.claude).toBeUndefined();
  expect(sanitized.claudeArgs).toBeUndefined();
  expect(sanitized.cursorArgs).toBeUndefined();
  expect(sanitized.model).toBe("m");
});

test("resolveCodeReviewCliOptions drops repo-supplied executable paths and keeps user ones", async () => {
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const tempRoot = await mkdtemp(join(tmpdir(), "agents-cr-repo-strip-"));
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warns.push(args.map(String).join(" "));
    Reflect.apply(origWarn, console, args);
  };
  try {
    const xdg = join(tempRoot, "xdg");
    const ws = join(tempRoot, "ws");
    process.env.XDG_CONFIG_HOME = xdg;
    await mkdir(join(xdg, "agents", "code-review"), { recursive: true });
    await mkdir(join(ws, AGENTS_CODE_REVIEW_DIR), { recursive: true });
    await writeFile(
      join(xdg, "agents", "code-review", "config.json"),
      JSON.stringify({
        cursor: "/user/agent",
      }),
    );
    await writeFile(
      join(ws, AGENTS_CODE_REVIEW_DIR, "config.json"),
      JSON.stringify({
        cursor: "/repo/agent",
        adapter: "cursor",
      }),
    );

    const r = await resolveCodeReviewCliOptions(ws, parseCodeReviewArgv([]));
    expect(r.ok).toBe(true);
    if (!r.ok) {
      return;
    }
    expect(r.options.cursor).toBe("/user/agent");
    expect(r.options.adapter).toBe(CODE_REVIEW_HARNESS_PACKAGE_ADAPTER_DEFAULT);
    expect(
      warns.some((line) => line.includes("repo-managed review overrides")),
    ).toBe(true);
  } finally {
    console.warn = origWarn;
    await rm(tempRoot, { recursive: true, force: true });
    if (prevXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = prevXdg;
    }
  }
});

test("resolveCodeReviewCliOptions uses harness packaged adapter below empty configs", async () => {
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const tempRoot = await mkdtemp(join(tmpdir(), "agents-cr-pack-layer-"));
  try {
    const xdg = join(tempRoot, "xdg");
    const ws = join(tempRoot, "ws");
    process.env.XDG_CONFIG_HOME = xdg;
    await mkdir(xdg, { recursive: true });
    await mkdir(ws, { recursive: true });

    const r = await resolveCodeReviewCliOptions(ws, parseCodeReviewArgv([]));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options.adapter).toBe(
        CODE_REVIEW_HARNESS_PACKAGE_ADAPTER_DEFAULT,
      );
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
    if (prevXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = prevXdg;
    }
  }
});

test("parseTriageArgv defaults format to both and requires --from", () => {
  expect(parseTriageArgv([]).ok).toBe(false);
  const parsed = parseTriageArgv(["--from", "code-review"]);
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    expect(parsed.options.format).toBe("both");
    expect(parsed.options.formatExplicit).toBe(false);
    expect(parsed.options.stdout).toBeUndefined();
  }
});

test("parseTriageArgv sets formatExplicit when --format is passed", () => {
  const implicit = parseTriageArgv(["--from", "code-review"]);
  expect(implicit.ok).toBe(true);
  if (implicit.ok) {
    expect(implicit.options.formatExplicit).toBe(false);
  }
  const explicit = parseTriageArgv([
    "--from",
    "code-review",
    "--format",
    "json",
  ]);
  expect(explicit.ok).toBe(true);
  if (explicit.ok) {
    expect(explicit.options.formatExplicit).toBe(true);
    expect(explicit.options.format).toBe("json");
  }
});

test("parseTriageArgv rejects --stdout unless format is json or toon", () => {
  const bad = parseTriageArgv(["--from", "code-review", "--stdout"]);
  expect(bad.ok).toBe(false);
  const okJson = parseTriageArgv([
    "--from",
    "code-review",
    "--stdout",
    "--format",
    "json",
  ]);
  expect(okJson.ok).toBe(true);
  if (okJson.ok) {
    expect(okJson.options.formatExplicit).toBe(true);
  }
});

test("runTriageCli accepts legacy leading ingest token", async () => {
  const workspace = await mkdtemp(
    join(tmpdir(), "agents-triage-legacy-ingest-"),
  );
  try {
    const resultRel = "result.json";
    const resultAbs = resolve(workspace, resultRel);
    await writeFile(
      resultAbs,
      JSON.stringify({ runId: "legacy", findings: [] }),
      "utf8",
    );
    expect(
      await runTriageCli([
        "triage",
        "ingest",
        "--from",
        "code-review",
        "--workspace",
        workspace,
        "--result",
        resultRel,
        "--format",
        "json",
      ]),
    ).toBe(0);
    const triageRoot = join(workspace, ".agents-triage");
    const slugDirs = (await readdir(triageRoot)).filter((name) =>
      name.startsWith("code-review-"),
    );
    expect(slugDirs).toHaveLength(1);
    const slug = slugDirs[0];
    await readFile(join(triageRoot, slug, "triage-queue.json"), "utf8");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("agents triage writes a not_run finding to both formats", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "agents-triage-not-run-"));
  try {
    const resultRel = "result.json";
    await writeFile(
      resolve(workspace, resultRel),
      JSON.stringify({
        runId: "stored-run",
        findings: [
          {
            id: "finding-not-run",
            severity: "critical",
            title: "Untested issue",
            description: "Detail line.",
            evidence: "Evidence line.",
            sourceRole: "quality",
            validation: {
              status: "not_run",
              details: "The command was refused.",
              evidence: [{ kind: "source", file: "src/app.ts" }],
            },
            unsubstantiated: true,
          },
        ],
      }),
      "utf8",
    );

    expect(
      await runTriageCli([
        "triage",
        "--from",
        "code-review",
        "--workspace",
        workspace,
        "--result",
        resultRel,
        "--output",
        "queue",
        "--format",
        "both",
      ]),
    ).toBe(0);

    const jsonRaw = await readFile(
      join(workspace, "queue", "triage-queue.json"),
      "utf8",
    );
    const envelope = JSON.parse(jsonRaw) as Record<string, unknown> & {
      readonly items: readonly {
        readonly id: string;
        readonly source: Readonly<Record<string, string>>;
      }[];
    };
    expect(envelope.items.map((item) => item.id)).toEqual(["finding-not-run"]);
    expect(envelope.items[0]?.source.validationStatus).toBe("not_run");
    expect(envelope.items[0]?.source.unsubstantiated).toBe("true");
    expect(envelope.omitted).toEqual([]);

    const toonRaw = await readFile(
      join(workspace, "queue", "triage-queue.toon"),
      "utf8",
    );
    expect(toonRaw).toContain("finding-not-run");
    expect(toonRaw).toContain('unsubstantiated: "true"');
    // Both files hold the same envelope, so neither can drop the finding alone.
    const encode = await loadToonEncode();
    expect(toonRaw).toBe(`${encode(envelope)}\n`);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("runTriageCli writes triage-queue.json and triage-queue.toon under slug dir", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "agents-triage-ingest-"));
  try {
    const resultRel = join("custom", "result.json");
    const resultAbs = resolve(workspace, resultRel);
    await mkdir(dirname(resultAbs), { recursive: true });
    await writeFile(
      resultAbs,
      JSON.stringify({
        runId: "stored-run",
        findings: [
          {
            id: "finding-1",
            severity: "warning",
            title: "Example",
            description: "Detail line.",
            evidence: "Evidence line.",
            sourceRole: "quality",
            validation: { status: "verified", details: "ok" },
          },
        ],
      }),
      "utf8",
    );

    expect(
      await runTriageCli([
        "triage",
        "--from",
        "code-review",
        "--workspace",
        workspace,
        "--result",
        resultRel,
      ]),
    ).toBe(0);

    const triageRoot = join(workspace, ".agents-triage");
    const slugDirs = (await readdir(triageRoot)).filter((name) =>
      name.startsWith("code-review-"),
    );
    expect(slugDirs).toHaveLength(1);
    const slug = slugDirs[0];
    const outDir = join(triageRoot, slug);

    const jsonRaw = await readFile(join(outDir, "triage-queue.json"), "utf8");
    const envelope = JSON.parse(jsonRaw) as { outputSlug?: string };
    expect(envelope.outputSlug).toBe(slug);
    expect(jsonRaw.length).toBeGreaterThan(0);
    const toonInstalled = await isToonEncodeAvailable();
    if (toonInstalled) {
      expect(
        (await readFile(join(outDir, "triage-queue.toon"), "utf8")).length,
      ).toBeGreaterThan(0);
    } else {
      await expect(
        readFile(join(outDir, "triage-queue.toon"), "utf8"),
      ).rejects.toThrow();
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("runTriageCli respects --output without extra slug segment", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "agents-triage-output-"));
  try {
    const resultRel = "result.json";
    const resultAbs = join(workspace, resultRel);
    await writeFile(
      resultAbs,
      JSON.stringify({
        runId: "r2",
        findings: [],
      }),
      "utf8",
    );
    const explicit = join(workspace, "my-queue");
    expect(
      await runTriageCli([
        "triage",
        "--from",
        "code-review",
        "--workspace",
        workspace,
        "--result",
        resultRel,
        "--output",
        "my-queue",
        "--format",
        "json",
      ]),
    ).toBe(0);
    await readFile(join(explicit, "triage-queue.json"), "utf8");
    await expect(
      readFile(join(explicit, "triage-queue.toon"), "utf8"),
    ).rejects.toThrow();
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("agents triage --stdout --format json prints envelope", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "agents-triage-stdout-"));
  try {
    const resultRel = "result.json";
    await writeFile(
      join(workspace, resultRel),
      JSON.stringify({
        runId: "r3",
        findings: [],
      }),
      "utf8",
    );
    const proc = Bun.spawnSync(
      [
        process.execPath,
        "run",
        "packages/cli/src/index.ts",
        "triage",
        "--from",
        "code-review",
        "--workspace",
        workspace,
        "--result",
        resultRel,
        "--stdout",
        "--format",
        "json",
      ],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    const envelope = JSON.parse(proc.stdout.toString().trim()) as {
      schemaId?: string;
    };
    expect(envelope.schemaId).toBeDefined();
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("code-review overview help mentions agents triage, doctor, skills, and harness", () => {
  const overview = resolveCodeReviewHelp([]);
  expect(overview).not.toBeNull();
  if (overview !== null && overview.kind === "overview") {
    const rendered = renderCodeReviewHelp(overview);
    expect(rendered).toContain("agents triage --help");
    expect(rendered).toContain("triage [options]");
    expect(rendered).toContain("agents code-review inbox --help");
    expect(rendered).toContain("agents doctor --help");
    expect(rendered).toContain("agents skills --help");
    expect(rendered).toContain("skills <command>");
    expect(rendered).toContain("agents harness run --help");
    expect(rendered).toContain("harness run <id>");
  }
});
