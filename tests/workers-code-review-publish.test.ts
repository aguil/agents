import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { agentsCodeReviewRunsRoot, type Finding } from "@aguil/agents-core";

/**
 * Runs the real code-review worker up to the pull request. A stub `gh` on PATH
 * answers the publish step's reads and records every call, so a test can see
 * whether a review was posted without reaching GitHub.
 */

const HEAD_SHA = "a".repeat(40);

let dir: string;
let host: string;
let itemWorkspace: string;
let ghLog: string;
let stubBin: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentsd-cr-worker-"));
  host = join(dir, "host");
  // Beside the host checkout, not in it: `workspace.root` defaults to a
  // directory under the system temp directory.
  itemWorkspace = join(dir, "workspaces", "item-1");
  ghLog = join(dir, "gh-calls.log");
  stubBin = join(dir, "bin");
  const harnessDir = join(dir, "agents", "harnesses", "code-review");
  for (const path of [host, itemWorkspace, stubBin, harnessDir]) {
    await mkdir(path, { recursive: true });
  }
  await writeFile(
    join(harnessDir, "harness.yaml"),
    [
      'spec_version: "0.2"',
      "kind: harness",
      "harness: { id: code-review }",
      "roles: { quality: { description: Quality } }",
      'filtering: { findings: ["builtin:actionable"] }',
      "reporting:",
      "  template: builtin:code-review-markdown",
    ].join("\n"),
  );
  const gh = join(stubBin, "gh");
  await writeFile(
    gh,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> '${ghLog}'`,
      'case "$*" in',
      `  "pr view"*) echo '{"headRefOid":"${HEAD_SHA}"}' ;;`,
      `  "repo view"*) echo '{"nameWithOwner":"org/repo"}' ;;`,
      `  "api user") echo '{"login":"reviewer"}' ;;`,
      `  *"--method POST"*) echo '{"id":1,"html_url":"https://example.test/r/1"}' ;;`,
      `  *"--jq .head.sha") echo '${HEAD_SHA}' ;;`,
      "  *) echo '[]' ;;",
      "esac",
    ].join("\n"),
  );
  await chmod(gh, 0o755);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const warning: Finding = {
  id: "f1",
  severity: "warning",
  title: "Stale state",
  description: "The changed branch returns stale state.",
  evidence: "Reproduced.",
  sourceRole: "quality",
  validation: {
    status: "verified",
    details: "Reproduced.",
    evidence: [{ kind: "command", command: "bun test", exitCode: 1 }],
  },
};

async function runWorker(input: {
  readonly findings: readonly Finding[];
  readonly frontMatter?: string;
}) {
  await writeFile(
    join(host, "WORKFLOW.md"),
    `---\npublish:\n  code_review:\n    mode: pending\n${input.frontMatter ?? ""}---\nWork\n`,
  );
  const proc = Bun.spawn({
    cmd: [
      process.execPath,
      join(import.meta.dir, "fixtures", "run-code-review-worker.ts"),
      host,
      itemWorkspace,
      JSON.stringify(input.findings),
    ],
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      PATH: [stubBin, process.env.PATH ?? ""].join(delimiter),
      AGENTS_CODE_REVIEW_AGENTS_DIR: join(dir, "agents"),
      AGENTS_CODE_REVIEW_IMPL: "",
      AGENTSD_PUBLISH: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const events = `${stdout}\n${stderr}`
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const find = (name: string) => events.find((event) => event.event === name);
  const ghCalls = await readFile(ghLog, "utf8").catch(() => "");
  return {
    status: find("worker_outcome")?.status,
    decision: find("publish_decision"),
    triageFailed: find("code_review_triage_failed") !== undefined,
    posted: ghCalls.includes("--method POST"),
  };
}

/** Critical, so only being unproven keeps it from failing the run (ADR 0030). */
const notRun: Finding = {
  ...warning,
  severity: "critical",
  validation: {
    status: "not_run",
    details: "The command was refused.",
    evidence: [{ kind: "source", file: "src/app.ts" }],
  },
};

/** Puts the run's `result.json` where triage refuses to read it. */
async function makeTriageCountFail(): Promise<void> {
  const elsewhere = join(dir, "elsewhere");
  const runsRoot = agentsCodeReviewRunsRoot(itemWorkspace);
  await mkdir(elsewhere);
  await mkdir(join(runsRoot, ".."), { recursive: true });
  await symlink(elsewhere, runsRoot);
}

test("a workspace outside the host checkout still has its triage items counted", async () => {
  const run = await runWorker({ findings: [warning] });
  expect(run.triageFailed).toBe(false);
  expect(run.decision?.triage_item_count).toBe(1);
  expect(run.decision?.publish_skipped_reason).toBe("triage_items_nonzero");
  expect(run.posted).toBe(false);
});

test("a clean review in a workspace outside the host checkout is posted", async () => {
  const run = await runWorker({ findings: [] });
  expect(run.triageFailed).toBe(false);
  expect(run.decision?.triage_item_count).toBe(0);
  expect(run.posted).toBe(true);
  expect(run.status).toBe("succeeded");
});

test("a failed triage count holds the review back", async () => {
  await makeTriageCountFail();
  const run = await runWorker({ findings: [warning] });
  expect(run.triageFailed).toBe(true);
  expect(run.posted).toBe(false);
  expect(run.decision?.publish_skipped_reason).toBe("triage_count_failed");
  expect(run.decision?.triage_item_count).toBeNull();
});

for (const [name, frontMatter] of [
  ["require_empty_triage: false", "    require_empty_triage: false\n"],
  [
    "publish_with_findings: true",
    "policy:\n  code_review:\n    publish_with_findings: true\n",
  ],
] as const) {
  test(`a failed triage count still posts under ${name}`, async () => {
    await makeTriageCountFail();
    const run = await runWorker({ findings: [warning], frontMatter });
    expect(run.triageFailed).toBe(true);
    expect(run.posted).toBe(true);
    expect(run.status).toBe("succeeded");
  });
}

test("agentsd holds back a review whose only finding is not_run", async () => {
  const run = await runWorker({ findings: [notRun] });
  expect(run.decision?.triage_item_count).toBe(1);
  // Not `status_failed`: the run passed, so only the queue holds it back.
  expect(run.decision?.publish_skipped_reason).toBe("triage_items_nonzero");
  expect(run.posted).toBe(false);
});

test("agentsd posts a review whose only finding is not_reproduced", async () => {
  const run = await runWorker({
    findings: [
      {
        ...notRun,
        validation: {
          status: "not_reproduced",
          details: "The test passed.",
          evidence: [{ kind: "command", command: "bun test", exitCode: 0 }],
        },
      },
    ],
  });
  expect(run.triageFailed).toBe(false);
  expect(run.decision?.findings_count).toBe(1);
  expect(run.decision?.triage_item_count).toBe(0);
  expect(run.posted).toBe(true);
  expect(run.status).toBe("succeeded");
});

test("agentsd posts a not_run finding's review when the workflow allows findings", async () => {
  for (const frontMatter of [
    "    require_empty_triage: false\n",
    "policy:\n  code_review:\n    publish_with_findings: true\n",
  ]) {
    await rm(ghLog, { force: true });
    const run = await runWorker({ findings: [notRun], frontMatter });
    expect(run.decision?.triage_item_count).toBe(1);
    expect(run.posted).toBe(true);
    expect(run.status).toBe("succeeded");
  }
});
